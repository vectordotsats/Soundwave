import type { JitoBundleClient } from "../jito/bundleClient.js";
import type { SlotStream } from "../streaming/yellowstone.js";
import { logger } from "../util/logger.js";
import { now, sleep } from "../util/time.js";

export interface LeaderView {
  currentSlot: number;
  nextLeaderSlot: number;
  nextLeaderIdentity: string;
  /** Slots from the live stream's processed slot to the next leader slot. */
  slotsToNextLeader: number;
  fetchedAt: number;
}

/**
 * LeaderTracker — knows when our next Jito-connected leader is, and whether we
 * are inside a favourable submission window.
 *
 * It blends two sources: the block engine's `getNextScheduledLeader` (who/when)
 * and the Yellowstone slot stream (where the chain actually is right now). The
 * stream is authoritative for the *current* slot because it has lower latency
 * than polling, so `slotsToNextLeader` is computed against the live slot.
 *
 * A Jito leader owns 4 consecutive slots. We treat submission as favourable
 * when the next leader is within `windowLeadSlots` ahead (so the bundle arrives
 * in time to be auctioned) and not already behind us.
 */
export class LeaderTracker {
  private view?: LeaderView;
  private polling = false;

  constructor(
    private readonly jito: JitoBundleClient,
    private readonly slots: SlotStream,
    private readonly opts: { pollMs?: number; windowLeadSlots?: number } = {},
  ) {}

  private get pollMs(): number {
    return this.opts.pollMs ?? 2_000;
  }
  private get windowLeadSlots(): number {
    return this.opts.windowLeadSlots ?? 8;
  }

  get current(): LeaderView | undefined {
    return this.view;
  }

  async start(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    void this.loop();
    await this.refresh();
  }

  stop(): void {
    this.polling = false;
  }

  private async loop(): Promise<void> {
    while (this.polling) {
      try {
        await this.refresh();
      } catch (err) {
        logger.warn({ err: String(err) }, "LeaderTracker poll failed");
      }
      await sleep(this.pollMs);
    }
  }

  private async refresh(): Promise<LeaderView> {
    const sched = await this.jito.getNextScheduledLeader();
    const liveSlot = this.slots.processedSlot || sched.currentSlot;
    const view: LeaderView = {
      currentSlot: liveSlot,
      nextLeaderSlot: sched.nextLeaderSlot,
      nextLeaderIdentity: sched.nextLeaderIdentity,
      slotsToNextLeader: sched.nextLeaderSlot - liveSlot,
      fetchedAt: now(),
    };
    this.view = view;
    return view;
  }

  /** Number of slots from the live slot to the next connected leader. */
  slotsToNextLeader(): number | undefined {
    if (!this.view) return undefined;
    const liveSlot = this.slots.processedSlot || this.view.currentSlot;
    return this.view.nextLeaderSlot - liveSlot;
  }

  /** Is now a good time to submit a bundle? */
  isFavourableWindow(): boolean {
    const d = this.slotsToNextLeader();
    if (d === undefined) return false;
    // Favourable when the leader is upcoming and close: 0..windowLeadSlots.
    // A small negative tolerance covers the leader's own 4-slot block.
    return d <= this.windowLeadSlots && d >= -4;
  }

  /**
   * Wait until a favourable submission window (or timeout). Returns true if a
   * window was reached, false on timeout. Used by the timing-aware path; the
   * agent can also consult `slotsToNextLeader()` directly when reasoning.
   */
  async waitForWindow(timeoutMs: number): Promise<boolean> {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      if (this.isFavourableWindow()) return true;
      await sleep(150);
    }
    return false;
  }
}
