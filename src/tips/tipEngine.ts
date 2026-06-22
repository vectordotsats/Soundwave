import type { AppConfig } from "../config/index.js";
import type { NetworkSnapshot, TipFloorSnapshot } from "../types/index.js";
import { logger } from "../util/logger.js";
import { now } from "../util/time.js";

const TIP_FLOOR_URL = "https://bundles.jito.wtf/api/v1/bundles/tip_floor";
const LAMPORTS_PER_SOL = 1_000_000_000;

interface TipFloorApiRow {
  time: string;
  landed_tips_25th_percentile: number;
  landed_tips_50th_percentile: number;
  landed_tips_75th_percentile: number;
  landed_tips_95th_percentile: number;
  landed_tips_99th_percentile: number;
  ema_landed_tips_50th_percentile: number;
}

/**
 * TipEngine — produces *dynamic* tip values from live data only.
 *
 * Source of truth is Jito's public tip-floor feed (landed-tip percentiles over
 * a recent window). We convert SOL→lamports and cache briefly so a burst of
 * submissions doesn't hammer the endpoint, but the values are always real and
 * recent. There are NO hardcoded tip amounts anywhere; the only constants are
 * the operator's safety floor/ceiling from config, which merely clamp the
 * computed value so a bad reading can't drain the wallet.
 */
export class TipEngine {
  private last?: TipFloorSnapshot;
  private lastFetchAt = 0;
  private readonly cacheMs = 2_000;

  constructor(private readonly cfg: AppConfig) {}

  /** Fetch (or return cached) live tip-floor distribution in lamports. */
  async getTipFloor(): Promise<TipFloorSnapshot> {
    if (this.last && now() - this.lastFetchAt < this.cacheMs) return this.last;
    const res = await fetch(TIP_FLOOR_URL);
    if (!res.ok) throw new Error(`tip_floor HTTP ${res.status}`);
    const rows = (await res.json()) as TipFloorApiRow[];
    const row = rows[0];
    if (!row) throw new Error("tip_floor returned no rows");
    const toLamports = (sol: number) => Math.round(sol * LAMPORTS_PER_SOL);
    const snap: TipFloorSnapshot = {
      p25: toLamports(row.landed_tips_25th_percentile),
      p50: toLamports(row.landed_tips_50th_percentile),
      p75: toLamports(row.landed_tips_75th_percentile),
      p95: toLamports(row.landed_tips_95th_percentile),
      p99: toLamports(row.landed_tips_99th_percentile),
      ema: toLamports(row.ema_landed_tips_50th_percentile),
      at: now(),
    };
    this.last = snap;
    this.lastFetchAt = now();
    logger.debug({ snap }, "Fetched live Jito tip floor");
    return snap;
  }

  /** Interpolate the tip floor at an arbitrary percentile (0..100). */
  private atPercentile(f: TipFloorSnapshot, pct: number): number {
    const points: Array<[number, number]> = [
      [25, f.p25],
      [50, f.p50],
      [75, f.p75],
      [95, f.p95],
      [99, f.p99],
    ];
    if (pct <= 25) return f.p25;
    if (pct >= 99) return f.p99;
    for (let i = 0; i < points.length - 1; i++) {
      const [lp, lv] = points[i]!;
      const [hp, hv] = points[i + 1]!;
      if (pct >= lp && pct <= hp) {
        const t = (pct - lp) / (hp - lp);
        return Math.round(lv + t * (hv - lv));
      }
    }
    return f.p50;
  }

  /**
   * Compute a baseline tip for a *fresh* submission from live conditions.
   * The AI agent owns the retry-time tip; this is the first-attempt baseline.
   *
   * Logic: start at the configured percentile of the live floor, then nudge
   * upward when the network looks congested (high recent failure rate or high
   * confirm latency) because landing probability drops in those conditions.
   */
  computeBaselineTip(network: NetworkSnapshot): number {
    const floor = network.tipFloor;
    let tip = this.atPercentile(floor, this.cfg.tipBaselinePercentile);

    const failureRate = network.recentFailureRate ?? 0;
    const latency = network.recentConfirmLatencyMs ?? 0;
    // Congestion multiplier in [1.0, ~1.8].
    const congestion = 1 + Math.min(0.6, failureRate * 0.8) + Math.min(0.2, latency / 10_000);
    tip = Math.round(tip * congestion);

    return this.clamp(tip);
  }

  /** Clamp any tip to the operator's configured safety bounds. */
  clamp(tip: number): number {
    return Math.max(this.cfg.tipMinLamports, Math.min(this.cfg.tipMaxLamports, Math.round(tip)));
  }
}
