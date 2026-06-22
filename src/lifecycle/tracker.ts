import type { JitoBundleClient, BundleOutcome } from "../jito/bundleClient.js";
import type { SlotStream, SlotUpdate } from "../streaming/yellowstone.js";
import {
  LifecycleStage,
  type LatencyDeltas,
  type StageEvent,
} from "../types/index.js";
import { logger } from "../util/logger.js";
import { now } from "../util/time.js";

export interface TrackResult {
  reached: LifecycleStage;
  stages: StageEvent[];
  latency: LatencyDeltas;
  landedSlot?: number;
  /** True if we timed out before reaching the requested target stage. */
  timedOut: boolean;
}

/**
 * LifecycleTracker — observes a single bundle/transaction through
 * submitted → processed → confirmed → finalized using STREAM subscriptions.
 *
 * Critically, confirmation is NOT established by polling getSignatureStatuses.
 * Landing is detected from the Jito bundle-result stream (which gives us the
 * landed slot), and commitment progression (confirmed/finalized) is detected by
 * watching the Yellowstone slot stream's commitment frontier advance past the
 * landed slot. RPC is only ever a last-resort fallback, never the primary path.
 *
 * Each instance tracks exactly one attempt and records timestamps + slots for
 * every transition, from which latency deltas are derived.
 */
export class LifecycleTracker {
  constructor(
    private readonly slots: SlotStream,
    private readonly jito: JitoBundleClient,
  ) {}

  trackAttempt(params: {
    bundleId: string;
    submittedSlot: number;
  }): TrackedAttempt {
    return new TrackedAttempt(this.slots, this.jito, params.bundleId, params.submittedSlot);
  }
}

export class TrackedAttempt {
  private readonly stages: StageEvent[] = [];
  private landedSlot?: number;
  private unsubResult: () => void;
  private slotHandler: (s: SlotUpdate) => void;
  private waiters: Array<{ target: LifecycleStage; resolve: () => void }> = [];

  constructor(
    private readonly slots: SlotStream,
    private readonly jito: JitoBundleClient,
    private readonly bundleId: string,
    submittedSlot: number,
  ) {
    this.push(LifecycleStage.Submitted, submittedSlot, "stack");

    this.unsubResult = this.jito.onResult(this.bundleId, (o) => this.onBundleOutcome(o));
    this.slotHandler = (s: SlotUpdate) => this.onSlot(s);
    this.slots.on("slot", this.slotHandler);
  }

  private push(stage: LifecycleStage, slot: number | undefined, source: string, note?: string) {
    if (this.stages.some((e) => e.stage === stage)) return; // record each stage once
    const ev: StageEvent = { stage, at: now(), source, ...(slot ? { slot } : {}), ...(note ? { note } : {}) };
    this.stages.push(ev);
    logger.debug({ bundleId: this.bundleId, stage, slot, source }, "lifecycle transition");
    this.resolveWaiters(stage);
  }

  private onBundleOutcome(o: BundleOutcome): void {
    switch (o.kind) {
      case "accepted":
        // Forwarded to a validator — not yet on-chain; informative only.
        break;
      case "processed":
        if (o.slot) this.landedSlot = o.slot;
        this.push(LifecycleStage.Processed, o.slot, "jito-stream");
        this.maybeAdvanceCommitment();
        break;
      case "finalized":
        this.push(LifecycleStage.Finalized, this.landedSlot, "jito-stream");
        break;
      case "dropped":
      case "rejected":
        this.push(LifecycleStage.Failed, o.slot, "jito-stream", o.detail);
        break;
    }
  }

  private onSlot(_s: SlotUpdate): void {
    this.maybeAdvanceCommitment();
  }

  /**
   * Advance confirmed/finalized purely from the slot stream's commitment
   * frontier relative to the slot the bundle landed in.
   */
  private maybeAdvanceCommitment(): void {
    if (this.landedSlot === undefined) return;
    if (!this.has(LifecycleStage.Confirmed) && this.slots.confirmedSlot >= this.landedSlot) {
      this.push(LifecycleStage.Confirmed, this.slots.confirmedSlot, "yellowstone-stream");
    }
    if (!this.has(LifecycleStage.Finalized) && this.slots.finalizedSlot >= this.landedSlot) {
      this.push(LifecycleStage.Finalized, this.slots.finalizedSlot, "yellowstone-stream");
    }
  }

  private has(stage: LifecycleStage): boolean {
    return this.stages.some((e) => e.stage === stage);
  }

  private resolveWaiters(reached: LifecycleStage): void {
    const order = stageOrder(reached);
    const remaining: typeof this.waiters = [];
    for (const w of this.waiters) {
      if (reached === LifecycleStage.Failed || order >= stageOrder(w.target)) w.resolve();
      else remaining.push(w);
    }
    this.waiters = remaining;
  }

  /** Wait until the attempt reaches `target` (or Failed), or times out. */
  async waitFor(target: LifecycleStage, timeoutMs: number): Promise<TrackResult> {
    if (this.has(target) || this.has(LifecycleStage.Failed)) {
      return this.snapshot(target, false);
    }
    let timedOut = false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      this.waiters.push({
        target,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
    return this.snapshot(target, timedOut);
  }

  /** Detach all stream listeners. Call once the attempt is settled. */
  dispose(): void {
    this.unsubResult();
    this.slots.off("slot", this.slotHandler);
    this.waiters = [];
  }

  private snapshot(target: LifecycleStage, timedOut: boolean): TrackResult {
    const reached = this.highestStage();
    return {
      reached,
      stages: [...this.stages],
      latency: computeLatency(this.stages),
      ...(this.landedSlot ? { landedSlot: this.landedSlot } : {}),
      timedOut: timedOut && reached !== target,
    };
  }

  private highestStage(): LifecycleStage {
    if (this.has(LifecycleStage.Failed)) return LifecycleStage.Failed;
    let best = LifecycleStage.Created;
    for (const e of this.stages) if (stageOrder(e.stage) > stageOrder(best)) best = e.stage;
    return best;
  }
}

function stageOrder(s: LifecycleStage): number {
  switch (s) {
    case LifecycleStage.Created:
      return 0;
    case LifecycleStage.Submitted:
      return 1;
    case LifecycleStage.Processed:
      return 2;
    case LifecycleStage.Confirmed:
      return 3;
    case LifecycleStage.Finalized:
      return 4;
    case LifecycleStage.Failed:
      return -1;
  }
}

function at(stages: StageEvent[], s: LifecycleStage): number | undefined {
  return stages.find((e) => e.stage === s)?.at;
}

export function computeLatency(stages: StageEvent[]): LatencyDeltas {
  const sub = at(stages, LifecycleStage.Submitted);
  const proc = at(stages, LifecycleStage.Processed);
  const conf = at(stages, LifecycleStage.Confirmed);
  const fin = at(stages, LifecycleStage.Finalized);
  const d: LatencyDeltas = {};
  if (sub !== undefined && proc !== undefined) d.submitToProcessedMs = proc - sub;
  if (proc !== undefined && conf !== undefined) d.processedToConfirmedMs = conf - proc;
  if (conf !== undefined && fin !== undefined) d.confirmedToFinalizedMs = fin - conf;
  if (sub !== undefined && conf !== undefined) d.submitToConfirmedMs = conf - sub;
  if (sub !== undefined && fin !== undefined) d.submitToFinalizedMs = fin - sub;
  return d;
}
