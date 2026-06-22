import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config/index.js";
import {
  LifecycleStage,
  type AttemptRecord,
  type LifecycleRecord,
} from "../types/index.js";
import { logger } from "../util/logger.js";

/**
 * LifecycleLog — the audit trail judges cross-reference against explorers.
 *
 * Every settled transaction is appended as one line of JSON to a `.jsonl`
 * file (machine-verifiable) and a parallel human-readable `.log` summary is
 * emitted so reviewers can read slot numbers, commitment progression,
 * timestamps, tips, and failure classifications at a glance.
 */
export class LifecycleLog {
  private readonly jsonlPath: string;
  private readonly textPath: string;
  private records: LifecycleRecord[] = [];

  constructor(private readonly cfg: AppConfig, runId = `run-${Date.now()}`) {
    mkdirSync(cfg.logDir, { recursive: true });
    this.jsonlPath = join(cfg.logDir, `${runId}.jsonl`);
    this.textPath = join(cfg.logDir, `${runId}.log`);
    writeFileSync(this.textPath, this.banner(runId));
  }

  record(rec: LifecycleRecord): void {
    this.records.push(rec);
    appendFileSync(this.jsonlPath, JSON.stringify(rec) + "\n");
    appendFileSync(this.textPath, this.renderRecord(rec));
    logger.info(
      { txId: rec.txId, finalStage: rec.finalStage, landedSlot: rec.landedSlot },
      "lifecycle record written",
    );
  }

  get all(): LifecycleRecord[] {
    return this.records;
  }

  summarise(): string {
    const total = this.records.length;
    const landed = this.records.filter(
      (r) => r.finalStage === LifecycleStage.Confirmed || r.finalStage === LifecycleStage.Finalized,
    ).length;
    const failed = this.records.filter((r) => r.finalStage === LifecycleStage.Failed).length;
    const lines = [
      "",
      "═".repeat(72),
      `CAMPAIGN SUMMARY  —  ${total} submissions`,
      `  landed (confirmed/finalized): ${landed}`,
      `  failed:                       ${failed}`,
      `  files: ${this.jsonlPath}`,
      "═".repeat(72),
      "",
    ];
    const out = lines.join("\n");
    appendFileSync(this.textPath, out);
    return out;
  }

  private banner(runId: string): string {
    return [
      "═".repeat(72),
      `SOLANA SMART TX STACK — LIFECYCLE LOG`,
      `run: ${runId}`,
      `cluster: ${this.cfg.cluster}`,
      `started: ${new Date().toISOString()}`,
      "═".repeat(72),
      "",
    ].join("\n");
  }

  private renderRecord(rec: LifecycleRecord): string {
    const lines: string[] = [];
    lines.push("─".repeat(72));
    lines.push(
      `TX ${rec.txId}   final=${rec.finalStage}` +
        (rec.faultInjected ? "   [FAULT INJECTED]" : ""),
    );
    if (rec.landedSlot) lines.push(`  landed slot: ${rec.landedSlot}`);
    if (rec.landedSignature) lines.push(`  signature:   ${rec.landedSignature}`);
    for (const a of rec.attempts) lines.push(this.renderAttempt(a));
    lines.push("");
    return lines.join("\n");
  }

  private renderAttempt(a: AttemptRecord): string {
    const out: string[] = [];
    out.push(
      `  attempt #${a.attempt}  tip=${a.tipLamports} lamports  bundle=${a.bundleId ?? "-"}`,
    );
    out.push(`    blockhash: ${a.blockhash}`);
    if (a.signature) out.push(`    signature: ${a.signature}`);
    for (const s of a.stages) {
      const iso = new Date(s.at).toISOString();
      out.push(`    ${pad(s.stage)} @ ${iso}  slot=${s.slot ?? "-"}  src=${s.source}`);
    }
    const L = a.latency;
    const deltas = [
      L.submitToProcessedMs !== undefined ? `submit→processed=${L.submitToProcessedMs}ms` : null,
      L.processedToConfirmedMs !== undefined
        ? `processed→confirmed=${L.processedToConfirmedMs}ms`
        : null,
      L.confirmedToFinalizedMs !== undefined
        ? `confirmed→finalized=${L.confirmedToFinalizedMs}ms`
        : null,
    ].filter(Boolean);
    if (deltas.length) out.push(`    latency: ${deltas.join("  ")}`);
    if (a.failure) {
      out.push(
        `    FAILURE: ${a.failure.class}  retryable=${a.failure.retryable}  raw="${truncate(a.failure.raw, 160)}"`,
      );
    }
    if (a.agentDecision) {
      const d = a.agentDecision;
      out.push(
        `    AGENT: diagnosed=${d.diagnosedCause} conf=${d.confidence.toFixed(2)} ` +
          `retry=${d.shouldRetry} refreshBlockhash=${d.refreshBlockhash} ` +
          `newTip=${d.newTipLamports} wait=${d.waitForLeaderWindow}`,
      );
      out.push(`    AGENT REASONING: ${d.reasoning}`);
    }
    return out.join("\n");
  }
}

function pad(s: string): string {
  return s.padEnd(10, " ");
}
function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}
