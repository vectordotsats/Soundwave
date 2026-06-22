import { Connection } from "@solana/web3.js";
import { makeProvider } from "./agent/provider.js";
import { RetryAgent } from "./agent/retryAgent.js";
import { loadConfig, type AppConfig } from "./config/index.js";
import { JitoBundleClient } from "./jito/bundleClient.js";
import { LeaderTracker } from "./leader/leaderWindow.js";
import { LifecycleTracker } from "./lifecycle/tracker.js";
import { LifecycleLog } from "./logging/lifecycleLog.js";
import { Orchestrator } from "./retry/orchestrator.js";
import { NetworkStats } from "./retry/networkStats.js";
import { SlotStream } from "./streaming/yellowstone.js";
import { TipEngine } from "./tips/tipEngine.js";
import { logger } from "./util/logger.js";
import { loadJitoAuthKeypair, loadWallet } from "./util/wallet.js";

/**
 * SmartTransactionStack — top-level wiring. Constructs every subsystem, starts
 * the live streams, and exposes the orchestrator for submitting transactions.
 */
export class SmartTransactionStack {
  readonly cfg: AppConfig;
  readonly slots: SlotStream;
  readonly leader: LeaderTracker;
  readonly jito: JitoBundleClient;
  readonly tips: TipEngine;
  readonly orchestrator: Orchestrator;
  readonly log: LifecycleLog;

  private constructor(parts: {
    cfg: AppConfig;
    slots: SlotStream;
    leader: LeaderTracker;
    jito: JitoBundleClient;
    tips: TipEngine;
    orchestrator: Orchestrator;
    log: LifecycleLog;
  }) {
    this.cfg = parts.cfg;
    this.slots = parts.slots;
    this.leader = parts.leader;
    this.jito = parts.jito;
    this.tips = parts.tips;
    this.orchestrator = parts.orchestrator;
    this.log = parts.log;
  }

  static build(runId?: string): SmartTransactionStack {
    const cfg = loadConfig();
    const wallet = loadWallet(cfg);
    const jitoAuth = loadJitoAuthKeypair(cfg);

    const conn = new Connection(cfg.rpcHttpUrl, {
      commitment: "confirmed",
      ...(cfg.rpcWsUrl ? { wsEndpoint: cfg.rpcWsUrl } : {}),
    });
    const slots = new SlotStream(cfg);
    const jito = new JitoBundleClient(cfg, jitoAuth);
    const leader = new LeaderTracker(jito, slots);
    const tips = new TipEngine(cfg);
    const lifecycle = new LifecycleTracker(slots, jito);
    const agent = new RetryAgent(cfg, makeProvider(cfg));
    const log = new LifecycleLog(cfg, runId);
    const stats = new NetworkStats();
    const orchestrator = new Orchestrator(
      cfg, conn, wallet, slots, leader, jito, tips, lifecycle, agent, log, stats,
    );

    logger.info(
      { cluster: cfg.cluster, wallet: wallet.publicKey.toBase58(), agent: cfg.agentProvider },
      "SmartTransactionStack constructed",
    );
    return new SmartTransactionStack({ cfg, slots, leader, jito, tips, orchestrator, log });
  }

  /** Start live streams and warm caches. */
  async start(): Promise<void> {
    await this.slots.start();
    await this.leader.start();
    await this.jito.getTipAccounts(); // warm tip-account cache
    logger.info(
      {
        processedSlot: this.slots.processedSlot,
        slotsToNextLeader: this.leader.slotsToNextLeader(),
      },
      "Stack live",
    );
  }

  async stop(): Promise<void> {
    this.leader.stop();
    await this.slots.stop();
  }
}

export * from "./types/index.js";
