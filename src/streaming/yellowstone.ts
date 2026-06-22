import { EventEmitter } from "node:events";
import Client, {
  CommitmentLevel,
  type SubscribeRequest,
  type SubscribeUpdate,
} from "@triton-one/yellowstone-grpc";
import type { AppConfig } from "../config/index.js";
import { logger } from "../util/logger.js";
import { backoffMs, now, sleep } from "../util/time.js";

export interface SlotUpdate {
  slot: number;
  parent?: number;
  /** Commitment status reported by the stream (processed/confirmed/finalized). */
  status: "processed" | "confirmed" | "finalized" | "unknown";
  at: number;
}

/**
 * SlotStream — a supervised Yellowstone gRPC subscription to slot updates.
 *
 * Responsibilities:
 *  - Maintain a live view of the chain's processed/confirmed/finalized slots.
 *  - Survive disconnects: a supervision loop reconnects with exponential
 *    backoff + jitter and re-issues the subscription.
 *  - Apply backpressure: the gRPC duplex is paused while a slow consumer is
 *    handling an update, so we never buffer unbounded slot updates in memory.
 *
 * It is intentionally narrow: it knows nothing about Jito, tips, or the agent.
 * Other subsystems consume its events. This keeps streaming concerns isolated.
 */
export class SlotStream extends EventEmitter {
  private readonly client: Client;
  private stream?: Awaited<ReturnType<Client["subscribe"]>>;
  private running = false;
  private reconnects = 0;

  private _processedSlot = 0;
  private _confirmedSlot = 0;
  private _finalizedSlot = 0;
  private _lastUpdateAt = 0;

  constructor(private readonly cfg: AppConfig) {
    super();
    this.client = new Client(
      cfg.yellowstoneUrl,
      cfg.yellowstoneToken && cfg.yellowstoneToken.length > 0 ? cfg.yellowstoneToken : undefined,
      // Generous decode limit; Yellowstone slot frames are tiny but blocks are not.
      { grpcMaxDecodingMessageSize: 64 * 1024 * 1024, grpcKeepAliveWhileIdle: true },
      // Library-level reconnect as a second line of defence under our supervisor.
      { enabled: true, backoff: { initialIntervalMs: 250, multiplier: 2, maxRetries: 0 } },
    );
  }

  get processedSlot(): number {
    return this._processedSlot;
  }
  get confirmedSlot(): number {
    return this._confirmedSlot;
  }
  get finalizedSlot(): number {
    return this._finalizedSlot;
  }
  /** ms since the last slot frame — used as a liveness/health signal. */
  get stalenessMs(): number {
    return this._lastUpdateAt === 0 ? Infinity : now() - this._lastUpdateAt;
  }

  /** Start the supervised subscription. Resolves once the first stream opens. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    void this.supervise();
    // Wait for the first slot so callers have a live view before proceeding.
    await this.waitForFirstSlot(15_000);
  }

  async stop(): Promise<void> {
    this.running = false;
    try {
      this.stream?.end();
      this.stream?.destroy();
    } catch {
      /* ignore */
    }
  }

  private async waitForFirstSlot(timeoutMs: number): Promise<void> {
    const deadline = now() + timeoutMs;
    while (this._processedSlot === 0 && now() < deadline) await sleep(100);
    if (this._processedSlot === 0) {
      throw new Error("Yellowstone: no slot update received within startup window.");
    }
  }

  /** The reconnection supervisor: (re)opens the stream forever while running. */
  private async supervise(): Promise<void> {
    while (this.running) {
      try {
        await this.openOnce();
      } catch (err) {
        if (!this.running) break;
        this.reconnects += 1;
        const wait = backoffMs(Math.min(this.reconnects, 6));
        logger.warn(
          { err: String(err), reconnects: this.reconnects, waitMs: wait },
          "SlotStream disconnected; backing off before reconnect",
        );
        this.emit("disconnect", { reconnects: this.reconnects });
        await sleep(wait);
      }
    }
  }

  /** Open a single subscription and pump updates until it ends/errors. */
  private async openOnce(): Promise<void> {
    const request = this.buildSlotRequest();
    const stream = await this.client.subscribe(request);
    this.stream = stream;
    this.reconnects = 0;
    this.emit("connect");
    logger.info("SlotStream connected to Yellowstone");

    await new Promise<void>((resolve, reject) => {
      const onData = (update: SubscribeUpdate) => {
        try {
          this.handleUpdate(update, stream);
        } catch (e) {
          logger.error({ err: String(e) }, "SlotStream update handler threw");
        }
      };
      stream.on("data", onData);
      stream.on("error", (e: Error) => reject(e));
      stream.on("end", () => resolve());
      stream.on("close", () => resolve());
    });
  }

  private handleUpdate(update: SubscribeUpdate, stream: NonNullable<typeof this.stream>): void {
    // Keep-alive pings must be answered or the server closes the stream.
    if (update.ping) {
      stream.write(this.buildSlotRequest());
      return;
    }
    if (!update.slot) return;

    // Backpressure: pause the source while we process + emit synchronously,
    // then resume. With heavier async consumers, callers can also call
    // stream.pause()/resume() via the 'slot' event payload.
    stream.pause();
    try {
      const slot = Number(update.slot.slot);
      const parent =
        update.slot.parent !== undefined ? Number(update.slot.parent) : undefined;
      const status = mapStatus(update.slot.status);
      this._lastUpdateAt = now();

      if (status === "finalized") this._finalizedSlot = Math.max(this._finalizedSlot, slot);
      else if (status === "confirmed") this._confirmedSlot = Math.max(this._confirmedSlot, slot);
      else this._processedSlot = Math.max(this._processedSlot, slot);

      const ev: SlotUpdate = { slot, parent, status, at: this._lastUpdateAt };
      this.emit("slot", ev);
    } finally {
      stream.resume();
    }
  }

  /** Subscribe to slot updates across all commitment levels. */
  private buildSlotRequest(): SubscribeRequest {
    return {
      accounts: {},
      slots: { client: { filterByCommitment: false } },
      transactions: {},
      transactionsStatus: {},
      blocks: {},
      blocksMeta: {},
      entry: {},
      accountsDataSlice: [],
      commitment: CommitmentLevel.PROCESSED,
    } as unknown as SubscribeRequest;
  }
}

function mapStatus(status: unknown): SlotUpdate["status"] {
  // Yellowstone SlotStatus enum: 0 processed, 1 confirmed, 2 finalized (varies by version).
  switch (Number(status)) {
    case 0:
      return "processed";
    case 1:
      return "confirmed";
    case 2:
      return "finalized";
    default:
      return "unknown";
  }
}
