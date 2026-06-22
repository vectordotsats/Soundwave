import {
  Keypair,
  PublicKey,
  type VersionedTransaction,
} from "@solana/web3.js";
import { searcherClient as makeSearcherClient } from "jito-ts/dist/sdk/block-engine/searcher.js";
import type { SearcherClient } from "jito-ts/dist/sdk/block-engine/searcher.js";
import { Bundle } from "jito-ts/dist/sdk/block-engine/types.js";
import type { BundleResult } from "jito-ts/dist/gen/block-engine/bundle.js";
import type { AppConfig } from "../config/index.js";
import { logger } from "../util/logger.js";
import { now } from "../util/time.js";

/** Normalised view of a Jito bundle result coming off the result stream. */
export interface BundleOutcome {
  bundleId: string;
  kind: "accepted" | "processed" | "finalized" | "dropped" | "rejected";
  slot?: number;
  detail?: string;
  at: number;
}

const MAX_TXS_PER_BUNDLE = 5;

/**
 * JitoBundleClient — thin, well-typed wrapper over the jito-ts searcher client.
 *
 * It owns: tip-account discovery, bundle construction (payload txs + tip tx),
 * submission, and a single shared subscription to the bundle-result stream that
 * fans results out to per-bundle listeners. It does NOT decide tips or when to
 * submit — those live in the tip engine, leader tracker, and agent.
 */
export class JitoBundleClient {
  private readonly client: SearcherClient;
  private tipAccounts: PublicKey[] = [];
  private resultListeners = new Map<string, (o: BundleOutcome) => void>();
  private resultStreamStarted = false;

  constructor(private readonly cfg: AppConfig, authKeypair?: Keypair) {
    this.client = makeSearcherClient(cfg.jitoBlockEngineUrl, authKeypair);
  }

  get raw(): SearcherClient {
    return this.client;
  }

  /** Discover and cache the current tip accounts (refreshed lazily). */
  async getTipAccounts(force = false): Promise<PublicKey[]> {
    if (this.tipAccounts.length > 0 && !force) return this.tipAccounts;
    const res = await this.client.getTipAccounts();
    if (!res.ok) throw new Error(`getTipAccounts failed: ${String(res.error)}`);
    this.tipAccounts = res.value.map((a) => new PublicKey(a));
    return this.tipAccounts;
  }

  /** Pick a random tip account to spread tips across Jito's accounts. */
  async pickTipAccount(): Promise<PublicKey> {
    const accts = await this.getTipAccounts();
    const idx = Math.floor(Math.random() * accts.length);
    const acct = accts[idx];
    if (!acct) throw new Error("No Jito tip accounts available");
    return acct;
  }

  /**
   * Build a bundle from payload transactions plus a tip transaction.
   * The tip tx is appended by the SDK using the signer, tip amount, tip
   * account, and the same recent blockhash the payload uses.
   */
  async buildBundle(params: {
    payload: VersionedTransaction[];
    tipperKeypair: Keypair;
    tipLamports: number;
    recentBlockhash: string;
  }): Promise<Bundle> {
    const { payload, tipperKeypair, tipLamports, recentBlockhash } = params;
    const tipAccount = await this.pickTipAccount();
    let bundle = new Bundle(payload, MAX_TXS_PER_BUNDLE);

    const withTip = bundle.addTipTx(tipperKeypair, tipLamports, tipAccount, recentBlockhash);
    if (withTip instanceof Error) throw withTip;
    bundle = withTip;

    logger.debug(
      { tipLamports, tipAccount: tipAccount.toBase58(), txCount: payload.length },
      "Built Jito bundle",
    );
    return bundle;
  }

  /** Submit a bundle. Returns the bundleId assigned by the block engine. */
  async submit(bundle: Bundle): Promise<string> {
    const res = await this.client.sendBundle(bundle);
    if (!res.ok) throw new Error(`sendBundle failed: ${String(res.error)}`);
    return res.value;
  }

  /** Register a listener for a specific bundleId's outcomes. */
  onResult(bundleId: string, cb: (o: BundleOutcome) => void): () => void {
    this.ensureResultStream();
    this.resultListeners.set(bundleId, cb);
    return () => this.resultListeners.delete(bundleId);
  }

  /** Ask the block engine when our next connected leader is scheduled. */
  async getNextScheduledLeader(): Promise<{
    currentSlot: number;
    nextLeaderSlot: number;
    nextLeaderIdentity: string;
  }> {
    const res = await this.client.getNextScheduledLeader();
    if (!res.ok) throw new Error(`getNextScheduledLeader failed: ${String(res.error)}`);
    return res.value;
  }

  /** Start the single shared bundle-result subscription (idempotent). */
  private ensureResultStream(): void {
    if (this.resultStreamStarted) return;
    this.resultStreamStarted = true;
    this.client.onBundleResult(
      (r: BundleResult) => this.dispatch(r),
      (e: Error) => logger.warn({ err: String(e) }, "Bundle result stream error"),
    );
  }

  private dispatch(r: BundleResult): void {
    const outcome = normaliseResult(r);
    if (!outcome) return;
    const cb = this.resultListeners.get(outcome.bundleId);
    if (cb) cb(outcome);
  }
}

function normaliseResult(r: BundleResult): BundleOutcome | undefined {
  const base = { bundleId: r.bundleId, at: now() };
  if (r.finalized) return { ...base, kind: "finalized" };
  if (r.processed)
    return { ...base, kind: "processed", slot: Number(r.processed.slot ?? 0) };
  if (r.accepted) return { ...base, kind: "accepted", slot: Number(r.accepted.slot ?? 0) };
  if (r.dropped)
    return { ...base, kind: "dropped", detail: JSON.stringify(r.dropped) };
  if (r.rejected)
    return { ...base, kind: "rejected", detail: JSON.stringify(r.rejected) };
  return undefined;
}
