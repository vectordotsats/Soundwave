import { z } from "zod";
import type { AppConfig } from "../config/index.js";
import {
  FailureClass,
  type AgentDecision,
  type FailureContext,
} from "../types/index.js";
import { logger } from "../util/logger.js";
import type { LLMProvider } from "./provider.js";

/**
 * RetryAgent — owns ONE real operational decision in the stack:
 *   "Given a failed bundle and live network conditions, what should change
 *    before we retry — and should we retry at all?"
 *
 * This is the autonomous-retry-with-fault-injection demo. The agent:
 *   1. is handed a structured FailureContext (cause, history, tip used,
 *      blockhash age, live tip-floor distribution, leader proximity),
 *   2. reasons in natural language about the most likely cause and remedy,
 *   3. emits a structured AgentDecision the orchestrator then executes.
 *
 * The orchestrator contains NO retry policy of its own. It cannot retry,
 * change a tip, refresh a blockhash, or hold for a leader window unless the
 * agent says so. That is what makes this real decision-making rather than a
 * sequential wrapper. The only non-agent rule is a hard safety clamp on the
 * tip (so a hallucinated number can't drain the wallet) and the max-attempt
 * ceiling (a budget, not a decision).
 */

const DecisionSchema = z.object({
  shouldRetry: z.boolean(),
  refreshBlockhash: z.boolean(),
  newTipLamports: z.number().int().nonnegative(),
  newComputeUnitLimit: z.number().int().positive().optional(),
  waitForLeaderWindow: z.boolean(),
  diagnosedCause: z.nativeEnum(FailureClass),
  confidence: z.number().min(0).max(1),
  reasoning: z.string().min(1),
});

export class RetryAgent {
  constructor(
    private readonly cfg: AppConfig,
    private readonly llm: LLMProvider,
  ) {}

  async decide(ctx: FailureContext): Promise<AgentDecision> {
    const raw = await this.llm.complete(SYSTEM_PROMPT, buildUserPrompt(ctx));

    // The mock provider returns a sentinel; fall back to a transparent
    // heuristic that still produces genuine, inspectable reasoning.
    if (isMockSentinel(raw)) {
      const d = heuristicDecision(ctx);
      return this.finalise(d, ctx);
    }

    try {
      const parsed = DecisionSchema.parse(extractJson(raw));
      return this.finalise(parsed, ctx);
    } catch (err) {
      logger.warn(
        { err: String(err), raw: raw.slice(0, 400) },
        "Agent returned unparseable decision; using heuristic fallback",
      );
      return this.finalise(heuristicDecision(ctx), ctx);
    }
  }

  /** Apply safety rails (tip clamp) without overriding the agent's intent. */
  private finalise(d: z.infer<typeof DecisionSchema>, ctx: FailureContext): AgentDecision {
    const clamped = Math.max(
      this.cfg.tipMinLamports,
      Math.min(this.cfg.tipMaxLamports, Math.round(d.newTipLamports)),
    );
    if (clamped !== d.newTipLamports) {
      logger.debug(
        { proposed: d.newTipLamports, clamped },
        "Agent tip clamped to safety bounds",
      );
    }
    // Respect the attempt budget without overriding a "don't retry" decision.
    const withinBudget = ctx.attempt < ctx.maxAttempts;
    return {
      shouldRetry: d.shouldRetry && withinBudget,
      refreshBlockhash: d.refreshBlockhash,
      newTipLamports: clamped,
      ...(d.newComputeUnitLimit ? { newComputeUnitLimit: d.newComputeUnitLimit } : {}),
      waitForLeaderWindow: d.waitForLeaderWindow,
      reasoning: d.reasoning,
      diagnosedCause: d.diagnosedCause,
      confidence: d.confidence,
    };
  }
}

const SYSTEM_PROMPT = `You are the autonomous retry controller for a Solana transaction
infrastructure stack that submits transactions as Jito bundles. A bundle has just
failed. Your job is to diagnose WHY and decide what must change before retrying.

You understand Solana deeply:
- Blockhashes expire after ~150 blocks (~60-90s). If the failure is an expired
  blockhash, retrying with the SAME blockhash is futile — it MUST be refreshed.
- Jito bundles win an auction by tip. If the bundle was dropped/rejected for a
  low bid or never landed in a congested window, the tip likely needs to rise
  toward a higher percentile of the live landed-tip distribution you are given.
- Compute-exceeded means the compute-unit limit was too low; raise it, not the tip.
- Tipping is a cost. Do not overpay: choose the LOWEST tip that gives a good
  landing probability given current conditions. Balance cost vs landing odds.
- If no connected leader is near (slotsToNextLeader is large), holding briefly
  for a better leader window can be wiser than burning a retry immediately.
- Some failures are not worth retrying (insufficient funds, already processed).

You are given live tip-floor percentiles (lamports), the tip you just used, the
blockhash age, current slot, slots to next Jito leader, and recent network health.

Respond with ONLY a JSON object, no prose around it, matching exactly:
{
  "shouldRetry": boolean,
  "refreshBlockhash": boolean,
  "newTipLamports": integer,         // your chosen tip for the next attempt
  "newComputeUnitLimit": integer?,   // include ONLY for compute-exceeded
  "waitForLeaderWindow": boolean,
  "diagnosedCause": one of ["expired_blockhash","fee_too_low","compute_exceeded","bundle_failure","timeout","account_in_use","already_processed","insufficient_funds","unknown"],
  "confidence": number 0..1,
  "reasoning": "2-4 sentences explaining your diagnosis and the specific changes and WHY"
}`;

function buildUserPrompt(ctx: FailureContext): string {
  const f = ctx.network.tipFloor;
  return JSON.stringify(
    {
      attempt: ctx.attempt,
      maxAttempts: ctx.maxAttempts,
      failureClassPrior: ctx.failure.class,
      failureRetryablePrior: ctx.failure.retryable,
      failureRaw: ctx.failure.raw.slice(0, 500),
      tipUsedLamports: ctx.tipUsedLamports,
      blockhashUsed: ctx.blockhashUsed,
      blockhashFetchedAtSlot: ctx.blockhashFetchedAtSlot,
      currentSlot: ctx.network.currentSlot,
      blockhashAgeSlots:
        ctx.blockhashFetchedAtSlot !== undefined
          ? ctx.network.currentSlot - ctx.blockhashFetchedAtSlot
          : undefined,
      slotsToNextLeader: ctx.network.slotsToNextLeader,
      recentConfirmLatencyMs: ctx.network.recentConfirmLatencyMs,
      recentFailureRate: ctx.network.recentFailureRate,
      liveTipFloorLamports: { p25: f.p25, p50: f.p50, p75: f.p75, p95: f.p95, p99: f.p99, ema: f.ema },
      stageHistory: ctx.stageHistory.map((s) => ({ stage: s.stage, slot: s.slot })),
    },
    null,
    2,
  );
}

function extractJson(raw: string): unknown {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1]! : raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("no JSON object in agent output");
  return JSON.parse(body.slice(start, end + 1));
}

function isMockSentinel(raw: string): boolean {
  try {
    return (JSON.parse(raw) as { __mock__?: boolean }).__mock__ === true;
  } catch {
    return false;
  }
}

/**
 * Transparent heuristic used only by the offline mock provider. It mirrors the
 * agent's stated reasoning so dry-runs still exercise the full pipeline with an
 * inspectable rationale (rather than silent hardcoded behaviour).
 */
function heuristicDecision(ctx: FailureContext): z.infer<typeof DecisionSchema> {
  const f = ctx.network.tipFloor;
  const cls = ctx.failure.class;

  if (cls === FailureClass.InsufficientFunds || cls === FailureClass.AlreadyProcessed) {
    return {
      shouldRetry: false,
      refreshBlockhash: false,
      newTipLamports: ctx.tipUsedLamports,
      waitForLeaderWindow: false,
      diagnosedCause: cls,
      confidence: 0.9,
      reasoning: `[heuristic] ${cls} is not resolved by retrying; the underlying state must change first. Aborting retries to avoid wasted submissions.`,
    };
  }

  if (cls === FailureClass.ExpiredBlockhash) {
    return {
      shouldRetry: true,
      refreshBlockhash: true,
      // Keep tip roughly at p75 — landing odds, not blockhash, were the issue.
      newTipLamports: Math.max(ctx.tipUsedLamports, f.p75),
      waitForLeaderWindow: (ctx.network.slotsToNextLeader ?? 0) > 12,
      diagnosedCause: FailureClass.ExpiredBlockhash,
      confidence: 0.85,
      reasoning:
        "[heuristic] The blockhash expired (age exceeded the ~150-block validity window), so the same hash can never land — a fresh blockhash is mandatory. Tip is held near p75 because landing probability, not bid, was adequate; only the blockhash was stale.",
    };
  }

  if (cls === FailureClass.ComputeExceeded) {
    return {
      shouldRetry: true,
      refreshBlockhash: false,
      newTipLamports: ctx.tipUsedLamports,
      newComputeUnitLimit: 1_400_000,
      waitForLeaderWindow: false,
      diagnosedCause: FailureClass.ComputeExceeded,
      confidence: 0.8,
      reasoning:
        "[heuristic] Execution exceeded the compute-unit limit, so raising the CU limit (not the tip) is the fix. Blockhash is still fresh, so no refresh needed.",
    };
  }

  // fee_too_low / bundle_failure / timeout / unknown → escalate tip toward a
  // higher percentile of the live floor, proportional to attempt number.
  const target = ctx.attempt <= 1 ? f.p75 : ctx.attempt === 2 ? f.p95 : f.p99;
  const newTip = Math.max(Math.round(ctx.tipUsedLamports * 1.5), target);
  return {
    shouldRetry: true,
    refreshBlockhash: ctx.failure.class === FailureClass.Timeout,
    newTipLamports: newTip,
    waitForLeaderWindow: (ctx.network.slotsToNextLeader ?? 0) > 12,
    diagnosedCause: cls,
    confidence: 0.6,
    reasoning: `[heuristic] Bundle did not land (${cls}); under current conditions the bid was likely too low, so the tip is raised toward the p${ctx.attempt <= 1 ? 75 : ctx.attempt === 2 ? 95 : 99} of the live landed-tip floor to improve auction odds while avoiding gross overpayment.`,
  };
}
