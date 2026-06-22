import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import type { AppConfig } from "../config/index.js";
import { RetryAgent } from "../agent/retryAgent.js";
import { classifyFailure } from "../failures/classifier.js";
import { FaultInjector } from "../faultinjection/faults.js";
import { JitoBundleClient } from "../jito/bundleClient.js";
import { buildPayloadTx } from "../jito/txBuilder.js";
import { LeaderTracker } from "../leader/leaderWindow.js";
import { LifecycleTracker } from "../lifecycle/tracker.js";
import { LifecycleLog } from "../logging/lifecycleLog.js";
import { SlotStream } from "../streaming/yellowstone.js";
import { TipEngine } from "../tips/tipEngine.js";
import {
  FailureClass,
  LifecycleStage,
  type AgentDecision,
  type AttemptRecord,
  type ClassifiedFailure,
  type FailureContext,
  type LifecycleRecord,
  type NetworkSnapshot,
} from "../types/index.js";
import { logger } from "../util/logger.js";
import { now } from "../util/time.js";
import { NetworkStats } from "./networkStats.js";

export interface SubmitOptions {
  memo: string;
  /** Optional fault injector for this submission (demo). */
  fault?: FaultInjector;
}

/**
 * Orchestrator — drives one transaction from build to landing, consulting the
 * agent on every failure. It deliberately contains NO retry policy: whether to
 * retry, whether to refresh the blockhash, what tip to use next, and whether to
 * hold for a leader window are ALL read from the agent's AgentDecision. The
 * orchestrator only executes decisions and records what happened.
 */
export class Orchestrator {
  constructor(
    private readonly cfg: AppConfig,
    private readonly conn: Connection,
    private readonly wallet: Keypair,
    private readonly slots: SlotStream,
    private readonly leader: LeaderTracker,
    private readonly jito: JitoBundleClient,
    private readonly tips: TipEngine,
    private readonly lifecycle: LifecycleTracker,
    private readonly agent: RetryAgent,
    private readonly log: LifecycleLog,
    private readonly stats: NetworkStats,
  ) {}

  async submit(opts: SubmitOptions): Promise<LifecycleRecord> {
    const txId = `tx-${now()}-${Math.floor(Math.random() * 1e4)}`;
    const attempts: AttemptRecord[] = [];
    const faultInjected = opts.fault?.active ?? false;

    // Mutable state carried across attempts. Initial values are produced by the
    // tip engine / RPC; every *subsequent* value is dictated by the agent.
    let blockhash = "";
    let blockhashSlot: number | undefined;
    let tipLamports = 0;
    let computeUnitLimit: number | undefined;
    let lastDecision: AgentDecision | undefined;

    for (let attempt = 1; attempt <= this.cfg.maxRetries + 1; attempt++) {
      // ── Resolve blockhash ──────────────────────────────────────────────
      // Fresh on attempt 1, or whenever the agent asked to refresh.
      if (attempt === 1 || lastDecision?.refreshBlockhash) {
        const got = await this.conn.getLatestBlockhashAndContext("confirmed");
        blockhash = got.value.blockhash;
        blockhashSlot = got.context.slot;
      }
      // Fault injection may corrupt the blockhash for the targeted attempt.
      const effectiveBlockhash = opts.fault
        ? opts.fault.maybeCorruptBlockhash(attempt, blockhash)
        : blockhash;

      // ── Resolve tip ────────────────────────────────────────────────────
      const snapshot = await this.snapshot();
      if (attempt === 1) {
        tipLamports = this.tips.computeBaselineTip(snapshot);
      } else if (lastDecision) {
        tipLamports = lastDecision.newTipLamports;
        computeUnitLimit = lastDecision.newComputeUnitLimit ?? computeUnitLimit;
      }

      // ── Optional hold for a favourable leader window (agent-directed) ───
      if (lastDecision?.waitForLeaderWindow) {
        const reached = await this.leader.waitForWindow(this.cfg.stageTimeoutMs / 2);
        logger.info({ reached }, "Waited for leader window per agent decision");
      }

      // ── Build + submit bundle ──────────────────────────────────────────
      const payload = buildPayloadTx({
        payer: this.wallet,
        recentBlockhash: effectiveBlockhash,
        memo: `${opts.memo} | ${txId} | attempt ${attempt}`,
        ...(computeUnitLimit ? { computeUnitLimit } : {}),
      });

      // The real on-chain signature of the payload tx (base58 of its first
      // signature). Lets judges verify the landed tx directly on an explorer.
      const signature = bs58.encode(payload.signatures[0]!);

      const attemptRecord: AttemptRecord = {
        attempt,
        tipLamports,
        blockhash: effectiveBlockhash,
        signature,
        stages: [],
        latency: {},
      };

      let bundleId: string;
      try {
        const bundle = await this.jito.buildBundle({
          payload: [payload],
          tipperKeypair: this.wallet,
          tipLamports,
          recentBlockhash: effectiveBlockhash,
        });
        const submittedSlot = this.slots.processedSlot;
        bundleId = await this.jito.submit(bundle);
        attemptRecord.bundleId = bundleId;
        logger.info({ txId, attempt, bundleId, tipLamports, submittedSlot }, "Bundle submitted");

        // ── Track lifecycle via streams ─────────────────────────────────
        const tracked = this.lifecycle.trackAttempt({ bundleId, submittedSlot });
        const result = await tracked.waitFor(LifecycleStage.Confirmed, this.cfg.stageTimeoutMs);

        // Best-effort finalize capture without blocking the campaign long.
        if (!result.timedOut && result.reached !== LifecycleStage.Failed) {
          await tracked.waitFor(LifecycleStage.Finalized, 15_000);
        }
        const finalResult = await tracked.waitFor(LifecycleStage.Confirmed, 0);
        tracked.dispose();

        attemptRecord.stages = finalResult.stages;
        attemptRecord.latency = finalResult.latency;

        const landed =
          finalResult.reached === LifecycleStage.Confirmed ||
          finalResult.reached === LifecycleStage.Finalized;

        if (landed) {
          // ── SUCCESS ───────────────────────────────────────────────────
          this.stats.recordOutcome(true);
          if (finalResult.latency.submitToConfirmedMs !== undefined) {
            this.stats.recordConfirmLatency(finalResult.latency.submitToConfirmedMs);
          }
          attempts.push(attemptRecord);
          const rec = this.buildRecord(txId, attempts, finalResult.reached, {
            landedSlot: finalResult.landedSlot,
            faultInjected,
          });
          this.log.record(rec);
          return rec;
        }

        // ── FAILURE (timeout or dropped/rejected) ────────────────────────
        const failure = this.deriveFailure(finalResult.stages, finalResult.timedOut);
        attemptRecord.failure = failure;
        this.stats.recordOutcome(false);

        const decision = await this.consultAgent({
          txId,
          attempt,
          failure,
          stageHistory: finalResult.stages,
          tipLamports,
          blockhash: effectiveBlockhash,
          blockhashSlot,
        });
        attemptRecord.agentDecision = decision;
        attempts.push(attemptRecord);
        lastDecision = decision;

        if (!decision.shouldRetry) {
          const rec = this.buildRecord(txId, attempts, LifecycleStage.Failed, { faultInjected });
          this.log.record(rec);
          return rec;
        }
        // else: loop continues with agent-dictated blockhash/tip/compute/wait.
      } catch (err) {
        // Submission-path error (build/send). Classify, ask the agent, continue.
        const failure = classifyFailure(err, this.slots.processedSlot);
        attemptRecord.failure = failure;
        this.stats.recordOutcome(false);
        const decision = await this.consultAgent({
          txId,
          attempt,
          failure,
          stageHistory: [],
          tipLamports,
          blockhash: effectiveBlockhash,
          blockhashSlot,
        });
        attemptRecord.agentDecision = decision;
        attempts.push(attemptRecord);
        lastDecision = decision;
        if (!decision.shouldRetry) {
          const rec = this.buildRecord(txId, attempts, LifecycleStage.Failed, { faultInjected });
          this.log.record(rec);
          return rec;
        }
      }
    }

    // Attempt budget exhausted.
    const rec = this.buildRecord(txId, attempts, LifecycleStage.Failed, { faultInjected });
    this.log.record(rec);
    return rec;
  }

  /** Build the live NetworkSnapshot the agent and tip engine reason over. */
  private async snapshot(): Promise<NetworkSnapshot> {
    const tipFloor = await this.tips.getTipFloor();
    const snap: NetworkSnapshot = {
      currentSlot: this.slots.processedSlot,
      tipFloor,
      at: now(),
    };
    const stl = this.leader.slotsToNextLeader();
    if (stl !== undefined) snap.slotsToNextLeader = stl;
    const lat = this.stats.medianConfirmLatencyMs;
    if (lat !== undefined) snap.recentConfirmLatencyMs = lat;
    const fr = this.stats.failureRate;
    if (fr !== undefined) snap.recentFailureRate = fr;
    return snap;
  }

  private async consultAgent(p: {
    txId: string;
    attempt: number;
    failure: ClassifiedFailure;
    stageHistory: FailureContext["stageHistory"];
    tipLamports: number;
    blockhash: string;
    blockhashSlot?: number;
  }): Promise<AgentDecision> {
    const ctx: FailureContext = {
      txId: p.txId,
      attempt: p.attempt,
      maxAttempts: this.cfg.maxRetries + 1,
      failure: p.failure,
      stageHistory: p.stageHistory,
      tipUsedLamports: p.tipLamports,
      blockhashUsed: p.blockhash,
      ...(p.blockhashSlot !== undefined ? { blockhashFetchedAtSlot: p.blockhashSlot } : {}),
      network: await this.snapshot(),
    };
    const decision = await this.agent.decide(ctx);
    logger.info(
      {
        txId: p.txId,
        attempt: p.attempt,
        cause: decision.diagnosedCause,
        retry: decision.shouldRetry,
        refreshBlockhash: decision.refreshBlockhash,
        newTip: decision.newTipLamports,
      },
      "Agent decision",
    );
    logger.info({ reasoning: decision.reasoning }, "Agent reasoning");
    return decision;
  }

  private deriveFailure(
    stages: FailureContext["stageHistory"],
    timedOut: boolean,
  ): ClassifiedFailure {
    const failedStage = stages.find((s) => s.stage === LifecycleStage.Failed);
    if (failedStage?.note) return classifyFailure(failedStage.note, failedStage.slot);
    if (timedOut)
      return {
        class: FailureClass.Timeout,
        raw: "lifecycle stage timeout: bundle did not reach confirmed in time",
        retryable: true,
        at: now(),
      };
    return classifyFailure("bundle dropped: did not land", this.slots.processedSlot);
  }

  private buildRecord(
    txId: string,
    attempts: AttemptRecord[],
    finalStage: LifecycleStage,
    extra: { landedSlot?: number; faultInjected?: boolean },
  ): LifecycleRecord {
    const last = attempts[attempts.length - 1];
    return {
      txId,
      cluster: this.cfg.cluster,
      createdAt: now(),
      finalStage,
      totalAttempts: attempts.length,
      attempts,
      ...(extra.landedSlot ? { landedSlot: extra.landedSlot } : {}),
      ...(last?.signature ? { landedSignature: last.signature } : last?.bundleId ? { landedSignature: last.bundleId } : {}),
      ...(extra.faultInjected ? { faultInjected: true } : {}),
    };
  }
}
