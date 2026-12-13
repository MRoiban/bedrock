import { fail } from "./types";

/**
 * Admission for one provider: at most `cap` runs at once, a bounded line behind them, and one slot that long
 * runs may not take, so a 45-minute research run cannot keep a two-second rewrite waiting.
 */
export class Gate {
  private running = 0;
  private long = 0;
  private waiting: { long: boolean; grant(): void }[] = [];

  constructor(private cap: number, private queueMax = 16) {
    if (!Number.isSafeInteger(cap) || cap < 1) throw fail("INVALID_AGENT_CAP", "Invalid provider concurrency.", "Use a positive integer.");
  }

  get load() { return { running: this.running, waiting: this.waiting.length, cap: this.cap }; }

  async enter(long: boolean, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if needed.");
    if (!this.fits(long)) {
      if (this.waiting.length >= this.queueMax) throw fail("AGENT_BUSY", "Too many agent runs are already waiting.", "Retry in a moment.");
      await new Promise<void>((resolve, reject) => {
        const entry = { long, grant: resolve };
        const abandon = () => { this.waiting = this.waiting.filter(other => other !== entry); reject(fail("AGENT_CANCELLED", "The run was cancelled while waiting.", "Start it again if you still need the answer.")); };
        signal.addEventListener("abort", abandon, { once: true });
        entry.grant = () => { signal.removeEventListener("abort", abandon); resolve(); };
        this.waiting.push(entry);
      });
    } else this.take(long);
    let left = false;
    return () => { if (left) return; left = true; this.running--; if (long) this.long--; this.admit(); };
  }

  private fits(long: boolean) {
    return this.running < this.cap && (!long || this.cap === 1 || this.long < this.cap - 1);
  }

  private take(long: boolean) { this.running++; if (long) this.long++; }

  private admit() {
    for (let i = 0; i < this.waiting.length;) {
      const entry = this.waiting[i]!;
      if (!this.fits(entry.long)) { i++; continue; }
      this.waiting.splice(i, 1);
      this.take(entry.long);
      entry.grant();
    }
  }
}
