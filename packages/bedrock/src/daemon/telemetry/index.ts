import { CustomMetrics } from "./custom";
import { ErrorTracking } from "../errors";
import { BedrockError } from "../../error";
import { type Query, type Record as TelemetryRecord, type Traffic } from "./model";
import { RequestMetrics, type RequestObservation } from "./requests";
export type { RequestObservation } from "./requests";
import type { ResourceGroup } from "./resources";

const recordBytes = (record: TelemetryRecord) => record.kind === "logs" ? Buffer.byteLength(record.text) + 1024 : record.kind === "custom" ? Buffer.byteLength(JSON.stringify(record)) + 1024 : 1024;
const QUEUE_BYTES = 4 * 1024 ** 2;
const READS = new Set(["status", "query", "custom.summary", "errors.query", "errors.transitions", "errors.suggestionIds"]);
// Each producer already serializes its batches. Preserve FIFO ordering with purge and redaction.
const PRODUCERS = new Set(["batch", "errors.batch", "resources"]);
const cleanup = (op: string) => op === "forget" || op === "errors.forget";
const lane = (op: string) => READS.has(op) ? "read" : cleanup(op) ? "cleanup" : PRODUCERS.has(op) || op === "close" ? op : "control";
interface Pending {
  lane: string;
  resolve(value: any): void;
  reject(error: unknown): void;
  deadline?: Timer;
  waiting?: object;
}
export class Telemetry {
  private worker: Worker | undefined;
  private pending = new Map<number, Pending>();
  private watchdog: Timer | undefined;
  private sequence = 0;
  private boot = crypto.randomUUID();
  private inflightBytes = 0;
  private queue: TelemetryRecord[] = [];
  private queueBytes = 0;
  private busy = false;
  private batch: Promise<void> | undefined;
  private stopped = false;
  private warned = false;
  private timer: ReturnType<typeof setInterval>;
  private resourceTimer: ReturnType<typeof setInterval>;
  private counterVersion = 0;
  private savedVersion = 0;
  private counters = new Map<string, { [reason: string]: number }>();
  readonly custom = new CustomMetrics((pebble, reason, count) => this.drop(pebble, reason, count));
  private metrics = new RequestMetrics(record => this.add(record), (name, seconds) => this.drop(name, "gauge_seconds", seconds));
  private eventRates = new Map<string, { second: number; count: number }>();
  private protections = new Map<string, string[]>();
  private rates = new Map<string, { second: number; lines: number; bytes: number }>();
  readonly started = Date.now();
  readonly errors = new ErrorTracking((op, body) => this.rpc(op, body));
  constructor(readonly home: string, private readonly groups: () => ResourceGroup[], readonly enabled = true) {
    if (enabled) this.startWorker();
    this.timer = setInterval(() => this.flush(), 1000); this.timer.unref();
    this.resourceTimer = setInterval(() => this.resources(), 15_000); this.resourceTimer.unref();
  }
  /** Internal fault injection; no configuration, environment or API surface. */
  faultForTests(fault: "full" | "crash" | null, retryMs = 60_000) { return this.rpc("fault", { fault, retryMs }); }
  private startWorker() {
    if (this.stopped || !this.enabled) return;
    try {
      const worker = this.worker = new Worker(new URL("./worker.ts", import.meta.url).href);
      worker.onmessage = ({ data }) => {
        if (worker !== this.worker) return;
        const pending = this.pending.get(data.id);
        if (!pending) return;
        clearTimeout(pending.deadline);
        this.pending.delete(data.id);
        if (data.error) pending.reject(new BedrockError(data.error.code, data.error.message, data.error.hint));
        else pending.resolve(data.value);
        clearTimeout(this.watchdog);
        this.watchdog = undefined;
        if (pending.lane === "read" && !this.stopped) {
          const next = [...this.pending.values()].find(item => item.lane === "read" && item.waiting);
          if (next) this.send(next);
        }
        if (this.pending.size) this.arm();
      };
      worker.onerror = event => { event.preventDefault(); if (worker === this.worker) this.crash(); };
      worker.postMessage({ op: "init", home: this.home });
      // Replay queued deletions before a recreated pebble's new protections or batches.
      for (const pending of this.pending.values()) if (pending.waiting) this.send(pending);
      for (const [pebble, secrets] of this.protections) worker.postMessage({ op: "protect", pebble, secrets });
    } catch { this.crash(); }
  }
  private crash() {
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    this.worker?.terminate(); this.worker = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.deadline);
      pending.reject(new BedrockError("TELEMETRY_UNAVAILABLE", "Telemetry Worker stopped.", "Telemetry restarts automatically. Check daemon logs."));
    }
    this.pending.clear();
    if (!this.stopped) { const timer = setTimeout(() => this.startWorker(), 1000); timer.unref(); }
  }

  // Worker operations execute serially. Only a full five seconds without progress signals a hang.
  private arm() {
    if (!this.watchdog) this.watchdog = setTimeout(() => this.crash(), 5000).unref();
  }
  private send(pending: Pending) {
    try {
      this.worker!.postMessage(pending.waiting);
      delete pending.waiting;
      this.arm();
    } catch { this.crash(); }
  }
  private rpc(op: string, body: object = {}) {
    const group = lane(op);
    let used = 0;
    for (const pending of this.pending.values()) if (pending.lane === group) used++;
    const limit = PRODUCERS.has(op) || op === "close" ? 1 : group === "cleanup" ? 64 : 16;
    const unavailable = () => new BedrockError("TELEMETRY_UNAVAILABLE", "Telemetry is unavailable or busy.", "Retry shortly. Serving continues independently.");
    if ((this.stopped && op !== "close") || (!this.worker && !(this.enabled && cleanup(op))) || used >= limit) return Promise.reject(unavailable());
    const id = ++this.sequence;
    return new Promise<any>((resolve, reject) => {
      const item: Pending = { lane: group, resolve, reject, waiting: { op, id, ...body } };
      this.pending.set(id, item);
      if (group === "read") {
        // Keep only one read in the Worker so a burst cannot queue ahead of every write.
        item.deadline = setTimeout(() => {
          if (item.waiting) this.pending.delete(id);
          reject(unavailable());
        }, 5000).unref();
        if (used) return;
      }
      if (this.worker) this.send(item);
    });
  }
  drop(pebble: string, reason: string, count = 1) {
    this.counterVersion++;
    let counters = this.counters.get(pebble);
    if (!counters) { counters = {}; this.counters.set(pebble, counters); }
    counters[reason] = (counters[reason] ?? 0) + count;
  }
  drops(pebble: string) { return { ...(this.counters.get(pebble) ?? {}) }; }
  private add(record: TelemetryRecord, bytes = 1024) {
    if (!this.enabled || this.stopped) return;
    if (record.kind === "events") {
      const second = Math.floor(Date.now() / 1000);
      let rate = this.eventRates.get(record.pebble);
      if (rate?.second !== second) { rate = { second, count: 0 }; this.eventRates.set(record.pebble, rate); }
      if (rate!.count++ >= 10) { this.drop(record.pebble, "event_rate"); return; }
    }
    const reserve = record.kind === "logs" || record.kind === "events" ? 512 * 1024 : 0;
    if (this.queueBytes + this.inflightBytes + bytes > QUEUE_BYTES - reserve || this.queue.length >= (reserve ? 3584 : 4096)) { this.drop(record.pebble, "queue"); return; }
    this.queue.push(record); this.queueBytes += bytes;
    if (this.queue.length >= 256) this.flush();
  }
  flush() {
    if (this.busy || !this.enabled || this.stopped) return;
    for (const record of [...this.metrics.take(), ...this.custom.take()]) {
      const bytes = recordBytes(record);
      if (this.queueBytes + this.inflightBytes + bytes > QUEUE_BYTES || this.queue.length >= 4096) this.drop(record.pebble, "metric_queue", record.kind === "metrics" ? Math.max(1, Math.abs(record.value.starts) + record.value.completions) : record.value.count);
      else { this.queue.push(record); this.queueBytes += bytes; }
    }
    if (!this.queue.length) return;
    const records = this.queue.splice(0, 256);
    this.inflightBytes = records.reduce((n, r) => n + recordBytes(r), 0);
    this.queueBytes -= this.inflightBytes;
    this.busy = true;
    const version = this.counterVersion;
    const drops = version === this.savedVersion ? undefined : Object.fromEntries(this.counters);
    this.batch = this.rpc("batch", { records, boot: this.boot, drops }).then(result => {
      if (result.snapshotSaved) this.savedVersion = version;
      for (const drop of result.dropped) this.drop(drop.pebble, drop.kind);
      this.warned = false;
    }).catch(error => {
      for (const record of records) this.drop(record.pebble, "storage");
      if (!this.warned) console.error(`${error instanceof BedrockError ? error.code : "TELEMETRY_UNAVAILABLE"}: dropping telemetry; fix storage/Worker. Retrying automatically.`);
      this.warned = true;
    }).finally(() => { this.busy = false; this.inflightBytes = 0; if (this.queue.length >= 256) this.flush(); });
  }
  declareCustom(pebble: string, definitions: import("../../metrics/declarations").MetricMap) { return this.rpc("custom.declare", { pebble, definitions }); }
  customSummary(pebble: string) { return this.rpc("custom.summary", { pebble }); }
  now(pebble: string) { return this.metrics.now(pebble); }
  begin(pebble: string, method: string, path: string, traffic: Traffic): RequestObservation {
    if (!this.enabled) return { headers() {}, finish() {}, route() {} };
    return this.metrics.begin(pebble, method, path, traffic);
  }
  protect(pebble: string, secrets: string[]) { this.protections.set(pebble, secrets); this.worker?.postMessage({ op: "protect", pebble, secrets }); }
  private logSequence = 0;
  logWatermark() { return { boot: this.boot, sequence: this.logSequence }; }
  log(pebble: string, text: string, stream: string, run: string, redact?: (line: string) => string) {
    const second = Math.floor(Date.now() / 1000);
    let rate = this.rates.get(pebble); if (rate?.second !== second) { rate = { second, lines: 0, bytes: 0 }; this.rates.set(pebble, rate); }
    if (rate!.lines++ >= 50 || rate!.bytes >= 128 * 1024) { this.drop(pebble, "log_rate"); return false; }
    // Rejected pipe lines never enter the queue or reach a follower.
    if (redact) text = redact(text);
    let length = Buffer.byteLength(text);
    if (length > 16384 || text.charCodeAt(0) === 0xfeff) {
      if (length > 16384) this.drop(pebble, "log_truncated");
      text = new TextDecoder().decode(Buffer.from(text).subarray(0, 16384), { stream: true });
      length = Buffer.byteLength(text);
    }
    rate!.bytes += length;
    this.add({ kind: "logs", pebble, time: Date.now(), text, stream, run, boot: this.boot, sequence: ++this.logSequence }, length + 1024); return text;
  }
  lifecycle(pebble: string, event: string, run: string | null = null, code: number | null = null, signal: string | null = null, retry_at: number | null = null) { this.add({ kind: "lifecycle", pebble, time: Date.now(), event, run, code, signal, retry_at }); }
  private resources() {
    if (this.busy || this.stopped || !this.enabled) return;
    const groups = this.groups();
    void this.rpc("resources", { groups }).then(result => { for (const drop of result.dropped) this.drop(drop.pebble, drop.kind); }).catch(() => { for (const group of groups) this.drop(group.pebble, "resource_storage"); });
  }
  private async drain() {
    if (this.busy) await this.batch;
    this.flush();
    const queued = this.queue.length;
    await this.batch;
    for (let remaining = queued; remaining > 0; remaining -= 256) { this.flush(); await this.batch; }
  }
  statusReader() {
    // All pebbles in a status response share one flush, including gauges for open sockets.
    const to = Date.now(), ready = this.drain();
    return async (pebble: string, measurable: boolean): Promise<ReturnType<typeof import("./status").readStatus> & { historical_drops: Record<string, number> }> => {
      await ready;
      return this.rpc("status", { pebble, measurable, to, boot: this.boot });
    };
  }
  async query(query: Query) {
    await this.drain();
    const result = await this.rpc("query", { query, boot: this.boot });
    return { ...result, drops: this.drops(query.pebble), drop_scope: "daemon_boot", collected_since: this.started, now: this.now(query.pebble) };
  }
  private async purge(pebble: string) {
    let before: number | undefined, failures = 0;
    while (this.enabled && !this.stopped) {
      if (failures && before === undefined && this.protections.has(pebble)) {
        console.warn("Telemetry cleanup stopped after name reuse for", pebble);
        return;
      }
      try {
        const result = await this.rpc("forget", { pebble, before });
        if (!result.remaining) return;
        before = result.before;
        failures = 0;
        await Bun.sleep(1);
      } catch {
        if (this.stopped) return;
        // Never start a new unbounded purge after the name has been reused.
        if (++failures > 8) {
          console.warn("Telemetry cleanup incomplete for", pebble);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(30_000, 250 * 2 ** failures)).unref());
      }
    }
  }
  forget(pebble: string) {
    if (!this.enabled) return;
    this.errors.forget(pebble);
    this.queue = this.queue.filter(record => record.pebble !== pebble);
    this.queueBytes = this.queue.reduce((n, r) => n + recordBytes(r), 0);
    this.counters.delete(pebble);
    void this.purge(pebble);
    this.custom.forget(pebble); this.metrics.forget(pebble); this.eventRates.delete(pebble);
    this.rates.delete(pebble); this.protections.delete(pebble);
  }
  async close() {
    await this.errors.close();
    clearInterval(this.timer); clearInterval(this.resourceTimer);
    this.flush();
    const deadline = Date.now() + 1500;
    while ((this.busy || this.queue.length || this.metrics.hasPending()) && Date.now() < deadline) { this.flush(); await Bun.sleep(10); }
    this.stopped = true;
    try { await this.rpc("close"); } catch {}
    this.crash();
  }
}
