import { Database } from "bun:sqlite";
import { BedrockError, isDiskFull } from "../../error";
import { fingerprint, type Incident, type Outbox } from "./model";

const disposableRun = `pending=0
  AND NOT EXISTS(SELECT 1 FROM jobs WHERE jobs.pebble=runs.pebble AND jobs.name=runs.job AND runs.scheduled>=jobs.due)
  AND NOT (state='started' AND NOT EXISTS(SELECT 1 FROM runs terminal WHERE terminal.run=runs.run AND terminal.state IN ('succeeded','failed','interrupted')))`;

export class AlertStore {
  readonly db: Database;
  constructor(path: string, readonly host: string, readonly clock = Date.now) {
    const db = this.db = new Database(path, { create: true });
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=50; PRAGMA journal_size_limit=4194304; PRAGMA wal_autocheckpoint=256; PRAGMA max_page_count=16384;
      CREATE TABLE IF NOT EXISTS incidents(id TEXT PRIMARY KEY, fingerprint TEXT, pebble TEXT, rule TEXT, job TEXT, opened INTEGER, resolved INTEGER, notified INTEGER, reminder INTEGER, page INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS active_incident ON incidents(fingerprint) WHERE resolved IS NULL;
      CREATE TABLE IF NOT EXISTS silences(fingerprint TEXT PRIMARY KEY, until INTEGER);
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, incident TEXT, transition TEXT, payload TEXT, created INTEGER, due INTEGER, attempts INTEGER DEFAULT 0, state TEXT DEFAULT 'pending', error TEXT);
      CREATE TABLE IF NOT EXISTS jobs(pebble TEXT, name TEXT, cron TEXT, release TEXT, due INTEGER, PRIMARY KEY(pebble,name));
      CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY, pebble TEXT, job TEXT, run TEXT, state TEXT, at INTEGER, scheduled INTEGER);
      CREATE INDEX IF NOT EXISTS run_history ON runs(pebble,at);
      CREATE INDEX IF NOT EXISTS run_terminal ON runs(run,state);
      CREATE INDEX IF NOT EXISTS run_occurrence ON runs(pebble,job,scheduled,state);
      CREATE INDEX IF NOT EXISTS incident_delivery ON outbox(incident,state);
      CREATE TABLE IF NOT EXISTS checks(name TEXT PRIMARY KEY, failures INTEGER, successes INTEGER, unhealthy INTEGER, observed INTEGER, open INTEGER);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);`);
    if (!db.query<{ name: string }, []>("PRAGMA table_info(runs)").all().some(column => column.name === "pending")) db.exec("ALTER TABLE runs ADD COLUMN pending INTEGER NOT NULL DEFAULT 0");
    db.exec("CREATE INDEX IF NOT EXISTS run_pending ON runs(id) WHERE pending=1");
    // A legacy store near its page cap must still open and deliver its pending alerts.
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS pending_delivery ON outbox(due) WHERE state='pending';
        CREATE INDEX IF NOT EXISTS run_expiry ON runs(at);`);
    } catch (error) { if (!isDiskFull(error)) throw error; }
  }
  open() { return this.db.query<Incident, []>("SELECT * FROM incidents WHERE resolved IS NULL").all(); }
  condition(pebble: string, rule: string, bad: boolean, job = "", page = true) {
    const fp = fingerprint(this.host, pebble, rule, job);
    this.db.transaction(() => {
      const previous = this.db.query<Incident, [string]>("SELECT * FROM incidents WHERE fingerprint=? AND resolved IS NULL").get(fp);
      if (bad && !previous) {
        const incident: Incident = { id: crypto.randomUUID(), fingerprint: fp, pebble, rule, job, opened: this.clock(), resolved: null, notified: null, reminder: null, page: Number(page) };
        this.db.query("INSERT INTO incidents VALUES(?,?,?,?,?,?,?,?,?,?)").run(...Object.values(incident));
        if (page) this.enqueue(incident, "opened");
      } else if (!bad && previous) {
        this.db.query("UPDATE incidents SET resolved=? WHERE id=?").run(this.clock(), previous.id);
        if (previous.page) this.enqueue(previous, "resolved");
      }
    })();
  }
  enqueue(incident: Incident | null, transition: string, text?: string) {
    const id = `bedrock:${incident?.id ?? crypto.randomUUID()}:${transition}`;
    if (this.db.query("SELECT 1 FROM outbox WHERE id=?").get(id)) return id;
    const pending = this.db.query<{ n: number }, []>("SELECT count(*) n FROM outbox WHERE state='pending'").get()!.n;
    if (pending >= 1000) throw new BedrockError("ALERT_OUTBOX_FULL", "Alert outbox reached 1,000 pending transitions.", "Repair webhook delivery and inspect bedrock alerts; incident state is retained on the next evaluation.");
    const email = transition === "digest";
    const escalated = transition === "escalated" || transition.startsWith("reminder:");
    const payload = { to: ["me"], subject: `Bedrock ${transition}: ${incident?.rule ?? "digest"}`, text: text?.slice(0, 24000) ?? `${incident?.fingerprint}\nObserved since ${new Date(incident!.opened).toISOString()}. Run bedrock alerts --json and bedrock doctor --json.`, urgency: email ? "low" : incident?.page ? "high" : "normal", channels: email ? ["email"] : escalated ? ["ntfy", "email"] : ["ntfy"], idempotency_key: id, metadata: { incident_id: incident?.id ?? null, rule: incident?.rule ?? transition, target: incident?.pebble ?? "", fingerprint: incident?.fingerprint ?? null } };
    this.db.query("INSERT INTO outbox(id,incident,transition,payload,created,due) VALUES(?,?,?,?,?,?)").run(id, incident?.id ?? null, transition, JSON.stringify(payload), this.clock(), this.clock() + (transition === "test" ? 0 : 30000));
    if (incident?.rule === "readiness" && this.open().some(i => i.rule === "tunnel")) this.db.query("UPDATE outbox SET error='INHIBITED' WHERE id=?").run(id);
    return id;
  }
  silence(fp: string, until: number) {
    this.db.query("INSERT INTO silences VALUES(?,?) ON CONFLICT(fingerprint) DO UPDATE SET until=excluded.until").run(fp, until);
    return { fingerprint: fp, until };
  }
  silenced(fp: string) { return !!this.db.query("SELECT 1 FROM silences WHERE fingerprint=? AND until>?").get(fp, this.clock()); }
  history(pebble: string) { return this.db.query("SELECT * FROM runs WHERE pebble=? ORDER BY id DESC LIMIT 1000").all(pebble); }
  view() {
    return { incidents: this.db.query("SELECT * FROM incidents ORDER BY resolved IS NULL DESC, opened DESC LIMIT 1000").all(), silences: this.db.query("SELECT * FROM silences WHERE until>?").all(this.clock()), outbox: this.db.query("SELECT id,incident,transition,created,due,attempts,state,error FROM outbox ORDER BY state='pending' DESC, created DESC LIMIT 1000").all(), checks: this.db.query("SELECT * FROM checks").all(), pending: this.db.query("SELECT count(*) count, min(created) oldest FROM outbox WHERE state='pending'").get() };
  }
  pending() { return this.db.query<Outbox, [number]>("SELECT * FROM outbox WHERE state='pending' AND due<=? ORDER BY rowid LIMIT 1000").all(this.clock()); }
  prune() {
    const before = this.clock() - 365 * 86400000;
    this.db.query("DELETE FROM outbox WHERE state!='pending' AND created<?").run(before);
    this.db.query("DELETE FROM incidents WHERE resolved<? AND id NOT IN (SELECT incident FROM outbox WHERE incident IS NOT NULL)").run(before);
    // A rowid cutoff keeps the newest 100k even across gaps. Avoid building a 100k-entry exclusion set per event.
    const span = this.db.query<{ n: number }, []>("SELECT coalesce((SELECT max(id) FROM runs) - (SELECT min(id) FROM runs),0) AS n").get()!;
    const cutoff = span.n >= 100000 ? this.db.query<{ id: number }, []>("SELECT id FROM runs ORDER BY id DESC LIMIT 1 OFFSET 100000").get() : null;
    this.db.query(`DELETE FROM runs WHERE (at<? OR id<=?) AND ${disposableRun}`).run(this.clock() - 30 * 86400000, cutoff?.id ?? null);
    this.db.query("DELETE FROM silences WHERE until<=?").run(this.clock());
    const pages = (pragma: string) => (this.db.query(`PRAGMA ${pragma}`).get() as Record<string, number>)[pragma]!;
    const limit = pages("max_page_count"), reserve = Math.min(1024, Math.floor(limit / 4));
    const pressure = () => pages("page_count") - pages("freelist_count") > limit - reserve;
    // Evaluation, deadline and unfinished-run consumers must all finish before evidence is disposable.
    for (const sql of [
      "DELETE FROM outbox WHERE rowid IN (SELECT rowid FROM outbox WHERE state!='pending' ORDER BY rowid LIMIT 256)",
      "DELETE FROM incidents WHERE rowid IN (SELECT rowid FROM incidents WHERE resolved IS NOT NULL AND id NOT IN (SELECT incident FROM outbox WHERE incident IS NOT NULL) LIMIT 256)",
      `DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE ${disposableRun} ORDER BY id LIMIT 1000)`,
    ]) {
      while (pressure() && this.db.query(sql).run().changes) {}
      if (!pressure()) break;
    }
  }
  close() { this.db.close(); }
}
