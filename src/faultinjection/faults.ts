import { randomBytes } from "node:crypto";
import bs58 from "bs58";
import { logger } from "../util/logger.js";

/** Faults that can be deliberately injected to exercise recovery paths. */
export enum FaultKind {
  ExpiredBlockhash = "expired_blockhash",
}

/**
 * FaultInjector — deliberately induces failures so we can demonstrate the
 * agent's autonomous recovery on real infrastructure.
 *
 * The headline demo is a blockhash-expiry fault: on the targeted attempt we
 * substitute a syntactically valid but non-existent blockhash. The network
 * cannot find it, the bundle is dropped with a BlockhashExpired-class error,
 * and the agent must detect the cause, refresh the blockhash, recalculate the
 * tip, and resubmit — with no hardcoded retry path.
 */
export class FaultInjector {
  private armed = new Set<FaultKind>();
  /** Which attempt number the fault should fire on (1-indexed). */
  constructor(private readonly fireOnAttempt = 1) {}

  arm(kind: FaultKind): void {
    this.armed.add(kind);
    logger.warn({ kind, fireOnAttempt: this.fireOnAttempt }, "Fault armed");
  }

  isArmed(kind: FaultKind): boolean {
    return this.armed.has(kind);
  }

  /**
   * Possibly corrupt the blockhash for this attempt. Returns the blockhash to
   * actually use. Disarms after firing so subsequent (agent-driven) attempts
   * use the real refreshed blockhash.
   */
  maybeCorruptBlockhash(attempt: number, realBlockhash: string): string {
    if (this.isArmed(FaultKind.ExpiredBlockhash) && attempt === this.fireOnAttempt) {
      this.armed.delete(FaultKind.ExpiredBlockhash);
      const bogus = bs58.encode(randomBytes(32));
      logger.warn(
        { attempt, bogus },
        "FAULT INJECTED: substituting a non-existent (expired) blockhash",
      );
      return bogus;
    }
    return realBlockhash;
  }

  get active(): boolean {
    return this.armed.size > 0;
  }
}
