/**
 * Generates an ILLUSTRATIVE sample lifecycle log through the real renderer so
 * reviewers can see the exact output format. The slots/signatures here are
 * SYNTHETIC and clearly labelled — the submitted log must be produced live.
 */
import { LifecycleLog } from "../logging/lifecycleLog.js";
import { FailureClass, LifecycleStage, type LifecycleRecord } from "../types/index.js";

const cfg = { logDir: "./logs", cluster: "mainnet-beta (SAMPLE — synthetic data)" } as any;
const log = new LifecycleLog(cfg, "SAMPLE_FORMAT");
const t = Date.now();

const success: LifecycleRecord = {
  txId: "tx-SAMPLE-success", cluster: cfg.cluster, createdAt: t,
  finalStage: LifecycleStage.Finalized, landedSlot: 290_134_551, landedSignature: "bundle-abc123", totalAttempts: 1,
  attempts: [{
    attempt: 1, tipLamports: 52_000, blockhash: "9xQeWvG...SAMPLE", bundleId: "bundle-abc123",
    stages: [
      { stage: LifecycleStage.Submitted, at: t, source: "stack", slot: 290_134_549 },
      { stage: LifecycleStage.Processed, at: t + 420, source: "jito-stream", slot: 290_134_551 },
      { stage: LifecycleStage.Confirmed, at: t + 1180, source: "yellowstone-stream", slot: 290_134_553 },
      { stage: LifecycleStage.Finalized, at: t + 13900, source: "yellowstone-stream", slot: 290_134_585 },
    ],
    latency: { submitToProcessedMs: 420, processedToConfirmedMs: 760, confirmedToFinalizedMs: 12720, submitToConfirmedMs: 1180, submitToFinalizedMs: 13900 },
  }],
};

const faultRecovered: LifecycleRecord = {
  txId: "tx-SAMPLE-faultrecovery", cluster: cfg.cluster, createdAt: t, faultInjected: true,
  finalStage: LifecycleStage.Confirmed, landedSlot: 290_134_640, landedSignature: "bundle-def456", totalAttempts: 2,
  attempts: [
    {
      attempt: 1, tipLamports: 50_000, blockhash: "BOGUS-injected-nonexistent-SAMPLE", bundleId: "bundle-zzz000",
      stages: [
        { stage: LifecycleStage.Submitted, at: t, source: "stack", slot: 290_134_600 },
        { stage: LifecycleStage.Failed, at: t + 45000, source: "jito-stream", slot: 290_134_630, note: "Dropped: BlockhashExpired" },
      ],
      latency: {},
      failure: { class: FailureClass.ExpiredBlockhash, raw: "Dropped: BlockhashExpired", retryable: true, slot: 290_134_630, at: t + 45000 },
      agentDecision: {
        shouldRetry: true, refreshBlockhash: true, newTipLamports: 61_000, waitForLeaderWindow: false,
        diagnosedCause: FailureClass.ExpiredBlockhash, confidence: 0.92,
        reasoning: "The bundle was dropped with a BlockhashExpired reason and the blockhash age exceeded the ~150-slot window, so the same hash can never land — a fresh blockhash is mandatory. Landing odds were otherwise fine, so I keep the tip near the p75 of the live floor (61,000 lamports) rather than overpaying.",
      },
    },
    {
      attempt: 2, tipLamports: 61_000, blockhash: "Fk2m... refreshed-SAMPLE", bundleId: "bundle-def456",
      stages: [
        { stage: LifecycleStage.Submitted, at: t + 45200, source: "stack", slot: 290_134_638 },
        { stage: LifecycleStage.Processed, at: t + 45650, source: "jito-stream", slot: 290_134_640 },
        { stage: LifecycleStage.Confirmed, at: t + 46500, source: "yellowstone-stream", slot: 290_134_642 },
      ],
      latency: { submitToProcessedMs: 450, processedToConfirmedMs: 850, submitToConfirmedMs: 1300 },
    },
  ],
};

log.record(success);
log.record(faultRecovered);
log.summarise();
console.log("wrote logs/SAMPLE_FORMAT.log and logs/SAMPLE_FORMAT.jsonl");
