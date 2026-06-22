/**
 * selfTest — offline validation of the decision-making core with NO network.
 * Proves the classifier, the agent's reasoning path, the tip math, and the
 * lifecycle latency computation behave correctly. Run: tsx src/scripts/selfTest.ts
 */
import { RetryAgent } from "../agent/retryAgent.js";
import { MockProvider } from "../agent/provider.js";
import { classifyFailure } from "../failures/classifier.js";
import { computeLatency } from "../lifecycle/tracker.js";
import {
  FailureClass,
  LifecycleStage,
  type FailureContext,
  type NetworkSnapshot,
  type StageEvent,
} from "../types/index.js";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}`, detail ?? "");
  }
}

const cfg = {
  tipMinLamports: 1_000,
  tipMaxLamports: 2_000_000,
  maxRetries: 3,
} as unknown as import("../config/index.js").AppConfig;

function snapshot(over: Partial<NetworkSnapshot> = {}): NetworkSnapshot {
  return {
    currentSlot: 1_000_200,
    slotsToNextLeader: 4,
    recentConfirmLatencyMs: 800,
    recentFailureRate: 0.1,
    tipFloor: { p25: 1_000, p50: 10_000, p75: 50_000, p95: 200_000, p99: 500_000, ema: 12_000, at: Date.now() },
    at: Date.now(),
    ...over,
  };
}

async function main(): Promise<void> {
  console.log("\n[1] Failure classifier");
  check("expired blockhash", classifyFailure("Error: Blockhash not found").class === FailureClass.ExpiredBlockhash);
  check("block height exceeded → expired", classifyFailure("TransactionExpiredBlockheightExceededError: block height exceeded").class === FailureClass.ExpiredBlockhash);
  check("compute exceeded", classifyFailure("Program failed: exceeded CUs meter").class === FailureClass.ComputeExceeded);
  check("bid rejected → fee too low", classifyFailure("bundle WinningBatchBidRejected").class === FailureClass.FeeTooLow);
  check("insufficient funds (not retryable)", classifyFailure("insufficient funds for rent").retryable === false);
  check("unknown is retryable", classifyFailure("some novel error").class === FailureClass.Unknown);

  console.log("\n[2] Agent reasoning (mock provider, transparent heuristic)");
  const agent = new RetryAgent(cfg, new MockProvider());

  const expiredCtx: FailureContext = {
    txId: "t1", attempt: 1, maxAttempts: 4,
    failure: { class: FailureClass.ExpiredBlockhash, raw: "Blockhash not found", retryable: true, at: Date.now() },
    stageHistory: [], tipUsedLamports: 10_000, blockhashUsed: "abc", blockhashFetchedAtSlot: 1_000_000,
    network: snapshot(),
  };
  const d1 = await agent.decide(expiredCtx);
  check("expired → shouldRetry", d1.shouldRetry === true, d1);
  check("expired → refreshBlockhash", d1.refreshBlockhash === true, d1);
  check("expired → diagnosed correctly", d1.diagnosedCause === FailureClass.ExpiredBlockhash, d1);
  check("expired → reasoning present", d1.reasoning.length > 20);

  const computeCtx: FailureContext = { ...expiredCtx, failure: { class: FailureClass.ComputeExceeded, raw: "exceeded CUs", retryable: true, at: Date.now() } };
  const d2 = await agent.decide(computeCtx);
  check("compute → raises CU limit, not blockhash", d2.refreshBlockhash === false && (d2.newComputeUnitLimit ?? 0) > 200_000, d2);

  const feeCtx: FailureContext = { ...expiredCtx, attempt: 2, failure: { class: FailureClass.FeeTooLow, raw: "bid rejected", retryable: true, at: Date.now() } };
  const d3 = await agent.decide(feeCtx);
  check("fee-too-low → tip escalates", d3.newTipLamports > feeCtx.tipUsedLamports, d3);
  check("tip never exceeds safety ceiling", d3.newTipLamports <= cfg.tipMaxLamports);

  const fundsCtx: FailureContext = { ...expiredCtx, failure: { class: FailureClass.InsufficientFunds, raw: "insufficient funds", retryable: false, at: Date.now() } };
  const d4 = await agent.decide(fundsCtx);
  check("insufficient funds → do NOT retry", d4.shouldRetry === false, d4);

  const budgetCtx: FailureContext = { ...feeCtx, attempt: 4, maxAttempts: 4 };
  const d5 = await agent.decide(budgetCtx);
  check("attempt budget exhausted → shouldRetry false", d5.shouldRetry === false, d5);

  console.log("\n[3] Lifecycle latency math");
  const base = Date.now();
  const stages: StageEvent[] = [
    { stage: LifecycleStage.Submitted, at: base, source: "stack" },
    { stage: LifecycleStage.Processed, at: base + 400, source: "jito" },
    { stage: LifecycleStage.Confirmed, at: base + 1200, source: "yellowstone" },
    { stage: LifecycleStage.Finalized, at: base + 14000, source: "yellowstone" },
  ];
  const L = computeLatency(stages);
  check("submit→processed = 400ms", L.submitToProcessedMs === 400, L);
  check("processed→confirmed = 800ms", L.processedToConfirmedMs === 800, L);
  check("confirmed→finalized = 12800ms", L.confirmedToFinalizedMs === 12800, L);

  console.log(`\nRESULT: ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
