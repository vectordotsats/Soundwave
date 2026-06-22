/** Rolling network-health stats used to build NetworkSnapshots for the agent. */
export class NetworkStats {
  private confirmLatencies: number[] = [];
  private outcomes: boolean[] = []; // true = landed, false = failed
  private readonly window = 20;

  recordConfirmLatency(ms: number): void {
    this.confirmLatencies.push(ms);
    if (this.confirmLatencies.length > this.window) this.confirmLatencies.shift();
  }
  recordOutcome(landed: boolean): void {
    this.outcomes.push(landed);
    if (this.outcomes.length > this.window) this.outcomes.shift();
  }
  get medianConfirmLatencyMs(): number | undefined {
    if (this.confirmLatencies.length === 0) return undefined;
    const s = [...this.confirmLatencies].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }
  get failureRate(): number | undefined {
    if (this.outcomes.length === 0) return undefined;
    return this.outcomes.filter((o) => !o).length / this.outcomes.length;
  }
}
