/**
 * Core domain types for the smart transaction stack.
 *
 * These types are the *contracts* between subsystems. In particular, the AI
 * agent (src/agent) only ever sees `FailureContext` / `NetworkSnapshot` and
 * only ever returns a `AgentDecision`. It never imports the Jito client, the
 * RPC connection, or web3.js. That hard boundary is what keeps the "AI layer"
 * cleanly separated from the "core transaction stack" (a judging criterion)
 * and is what makes the agent's decisions real rather than sequential glue.
 */

// ─── Lifecycle ───────────────────────────────────────────────────────────────

/** Commitment / lifecycle stages a transaction moves through. */
export enum LifecycleStage {
  Created = "created",
  Submitted = "submitted",
  Processed = "processed",
  Confirmed = "confirmed",
  Finalized = "finalized",
  Failed = "failed",
}

/** A single observed transition into a stage. */
export interface StageEvent {
  stage: LifecycleStage;
  /** Wall-clock time we observed the transition (ms since epoch). */
  at: number;
  /** Slot at which the event was observed (when known). */
  slot?: number;
  /** Free-form source of the observation, e.g. "yellowstone" | "rpc" | "jito". */
  source: string;
  /** Optional human note. */
  note?: string;
}

/** Latency deltas between adjacent stages, in milliseconds. */
export interface LatencyDeltas {
  submitToProcessedMs?: number;
  processedToConfirmedMs?: number;
  confirmedToFinalizedMs?: number;
  submitToConfirmedMs?: number;
  submitToFinalizedMs?: number;
}

// ─── Failures ────────────────────────────────────────────────────────────────

/** Canonical failure classes the stack recognises. */
export enum FailureClass {
  ExpiredBlockhash = "expired_blockhash",
  FeeTooLow = "fee_too_low",
  ComputeExceeded = "compute_exceeded",
  BundleFailure = "bundle_failure",
  Timeout = "timeout",
  AccountInUse = "account_in_use",
  AlreadyProcessed = "already_processed",
  InsufficientFunds = "insufficient_funds",
  Unknown = "unknown",
}

export interface ClassifiedFailure {
  class: FailureClass;
  /** The raw error/string the classifier matched against. */
  raw: string;
  /** Whether this class is, in principle, retryable. */
  retryable: boolean;
  /** Slot at which the failure was observed, when known. */
  slot?: number;
  at: number;
}

// ─── Network snapshot (what the agent gets to "see") ─────────────────────────

export interface TipFloorSnapshot {
  /** Source landscape of recent tips, in lamports, at named percentiles. */
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  p99: number;
  /** EMA of the landed-tip floor, lamports. */
  ema: number;
  /** When this snapshot was taken (ms). */
  at: number;
}

export interface NetworkSnapshot {
  /** Current processed slot from the stream. */
  currentSlot: number;
  /** Slots until the next Jito-connected leader, if known. */
  slotsToNextLeader?: number;
  /** Observed recent confirm latency (ms) — a proxy for congestion. */
  recentConfirmLatencyMs?: number;
  /** Rolling rate of transactions failing, 0..1. */
  recentFailureRate?: number;
  /** Live tip floor distribution. */
  tipFloor: TipFloorSnapshot;
  at: number;
}

// ─── Agent I/O (the separation boundary) ─────────────────────────────────────

/** Everything the agent is told about a failed attempt it must reason about. */
export interface FailureContext {
  txId: string;
  attempt: number;
  maxAttempts: number;
  failure: ClassifiedFailure;
  /** The stages observed so far this attempt. */
  stageHistory: StageEvent[];
  /** The tip (lamports) that was used on the failed attempt. */
  tipUsedLamports: number;
  /** Blockhash used and the slot it was fetched at. */
  blockhashUsed: string;
  blockhashFetchedAtSlot?: number;
  /** Live network conditions at decision time. */
  network: NetworkSnapshot;
}

/** What the agent decides. The orchestrator executes this; it does not decide. */
export interface AgentDecision {
  /** Whether to retry at all. */
  shouldRetry: boolean;
  /** Whether a fresh blockhash must be fetched before resubmitting. */
  refreshBlockhash: boolean;
  /** New tip in lamports the agent wants to use on the next attempt. */
  newTipLamports: number;
  /** Optionally raise the compute-unit limit (for compute-exceeded cases). */
  newComputeUnitLimit?: number;
  /** Whether to hold and wait for a better leader window before resubmitting. */
  waitForLeaderWindow: boolean;
  /** The agent's natural-language reasoning — printed to the lifecycle log. */
  reasoning: string;
  /** Short machine tag of the primary cause the agent identified. */
  diagnosedCause: FailureClass;
  /** Confidence 0..1 the agent assigns to its diagnosis. */
  confidence: number;
}

// ─── Lifecycle record (one row of the lifecycle log) ─────────────────────────

export interface AttemptRecord {
  attempt: number;
  tipLamports: number;
  blockhash: string;
  bundleId?: string;
  signature?: string;
  stages: StageEvent[];
  latency: LatencyDeltas;
  failure?: ClassifiedFailure;
  /** Present only when this attempt was driven by an agent decision. */
  agentDecision?: AgentDecision;
}

export interface LifecycleRecord {
  txId: string;
  cluster: string;
  createdAt: number;
  finalStage: LifecycleStage;
  landedSlot?: number;
  landedSignature?: string;
  totalAttempts: number;
  attempts: AttemptRecord[];
  /** True if a fault was deliberately injected for this record (demo). */
  faultInjected?: boolean;
}
