# Replaying the Bedrock audit probes

Run this Bash block from the repository root on Linux after `bun install`. It uses Bun, temporary files, in-memory databases, a loopback HTTP stub, fake supervisor dependencies and a silent Bun child. It needs no provider login, real daemon, remote backup target or existing pebble. Use a disposable checkout of the [audited revision](audit-ledger.md#verification) for comparable results.

The output labels correspond to the [ledger](audit-ledger.md). A printed observation describes the current behavior. A zero exit means the probes completed. After a fix, compare the affected line with the acceptance condition in the ledger. An early rejection of a previously accepted input can also be the correct repair.

```bash
(
  set -eu
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  export BEDROCK_HOME="$scratch/home" TMPDIR="$scratch" TZ=UTC
  mkdir "$BEDROCK_HOME"
  bun - <<'JS'
import { Database } from "bun:sqlite"
import { mkdir, rm } from "node:fs/promises"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { BedrockError } from "./packages/bedrock/src/error"
import { runMigration, applyMigrations, replayMigrations } from "./packages/bedrock/src/db/migrations"
import { dbCommand } from "./packages/bedrock/src/cli/db"
import { openDatabase, TableTracker } from "./packages/bedrock/src/db"
import { setup } from "./packages/bedrock/src/daemon/config"
import { moveData } from "./packages/bedrock/src/daemon/move-data"
import { createBackups, fsTarget, snapshot, restoreData } from "./packages/bedrock/src/backup"
import { Supervisor } from "./packages/bedrock/src/daemon/supervisor"
import { startPebble } from "./packages/bedrock/src/runtime"
import { createExecutor } from "./packages/bedrock/src/runtime/functions"
import { files } from "./packages/bedrock/src/storage/schema"
import { job } from "./packages/bedrock/src/jobs"
import { createSync } from "./packages/bedrock/src/sync"
import { subscriptionStore } from "./packages/bedrock/src/client/subscriptions"
import { pendingMutations } from "./packages/bedrock/src/client/pending"
import { httpClient } from "./packages/bedrock/src/client/http"
import { AlertStore } from "./packages/bedrock/src/daemon/alerts/store"
import { AlertEvaluator } from "./packages/bedrock/src/daemon/alerts/evaluator"
import { nextRun } from "./packages/bedrock/src/daemon/alerts/jobs"
import { parseCron } from "./packages/bedrock/src/jobs/cron"
import { RequestMetrics } from "./packages/bedrock/src/daemon/telemetry/requests"
import { Gate } from "./packages/agents/src/gate"
import { RpcChild } from "./packages/agents/src/rpc"

const home = process.env.BEDROCK_HOME
const at = (...parts) => join(home, ...parts)
const show = (id, value) => console.log(id, JSON.stringify(value))
async function outcome(action) {
  try { await action(); return "ok" }
  catch (error) { return error.code ?? error.name }
}

const sql = new Database(":memory:")
sql.exec(`PRAGMA foreign_keys=ON;
  CREATE TABLE parent(id INTEGER PRIMARY KEY);
  CREATE TABLE child(pid REFERENCES parent(id) ON DELETE CASCADE);
  INSERT INTO parent VALUES(1);
  INSERT INTO child VALUES(1);`)
runMigration(sql, { name: "rebuild", sql: `PRAGMA foreign_keys=0;
  CREATE TABLE copy(id INTEGER PRIMARY KEY);
  INSERT INTO copy SELECT * FROM parent;
  DROP TABLE parent;
  ALTER TABLE copy RENAME TO parent;
  PRAGMA foreign_keys=1;` })
show("DB-01", sql.query("SELECT count(*) AS children FROM child").get())
await Bun.write(at("migrations/1.sql"), "ALTER TABLE parent RENAME COLUMN id TO number")
await Bun.write(at("migrations/2.sql"), "invalid sql")
show("DB-02", [await outcome(() => applyMigrations(sql, at("migrations"))),
  await outcome(() => sql.query("SELECT id FROM parent").all())])
sql.close()

const api = JSON.stringify(join(process.cwd(), "packages/bedrock/src/index.ts"))
await Bun.write(at("demo/pebble.ts"), `import {sqliteTable, integer, text} from ` + api + `
  export default {name:"demo", schema:{items:sqliteTable("items",{
    id:integer("id").primaryKey(), body:text("body")
  })}}`)
await Bun.write(at("demo/migrations/base.sql"), "CREATE TABLE items(id INTEGER PRIMARY KEY)")
show("DB-03", await outcome(async () => {
  await dbCommand({ path: ["db","generate"], flags: {}, positionals: [] }, true, at("demo"))
  const { scratch } = await replayMigrations(at("demo/migrations"))
  scratch.close()
}))

const source = at("source"), destination = at("destination")
await setup(source, "example.test", "creator@example.test", 0)
const row = "pebbles/demo/data/row"
await Bun.write(join(source, row), "first")
await Bun.write(join(source, "pebbles/demo/logs/log"), "log")
const sentinel = join(destination, "pebbles/demo/data.partial/keep")
await Bun.write(sentinel, "unrelated")
const moved = await outcome(() => moveData(source, destination, {
  running: async () => false,
  progress: line => { if (line.endsWith("/logs")) writeFileSync(join(source, row), "second") }
}))
show("MOVE-01", [moved, await Bun.file(join(source, row)).text(), await Bun.file(join(destination, row)).text()])
show("MOVE-02", { preserved: await Bun.file(sentinel).exists() })

await mkdir(at("data"))
const database = new Database(at("data/db.sqlite"))
database.exec("CREATE TABLE example(n)")
database.close()
const target = fsTarget(at("backups"))
let instant = Date.UTC(2026, 0, 1)
const capture = () => snapshot(target, "demo", at("data/db.sqlite"), undefined,
  new Date(instant += 1000), { directories: ["docs"] })
const restore = stamp => restoreData(target, "demo", at("data"), stamp)
await Bun.write(at("data/docs/meeting 11:30"), "hello")
show("BK-01", await outcome(capture))
await rm(at("data/docs/meeting 11:30"))
await Bun.write(at("data/docs/meeting"), "hello")
const good = await capture()
const key = "pebbles/demo/files/" + good.directories.docs[0].sha256
const bytes = text => new TextEncoder().encode(text)
await target.put(key, bytes("damaged"))
const reused = await capture()
show("BK-02", await outcome(() => restore(reused.timestamp)))
await target.put(key, bytes("hello"))
await target.put("pebbles/demo/manifests/extra.json", bytes("{"))
show("BK-03", await outcome(() => restore(good.timestamp)))

const calls = []
const releases = {
  record: name => ({ name, status: "stopped", release: at("app") }),
  async exclusive(name, action) {
    calls.push(name)
    if (name === "a") throw new BedrockError("PEBBLE_BUSY", "Busy", "Retry")
    return action()
  },
  supervisor: { dataRoot: home, stop: () => calls.push("stop"), start: () => calls.push("start") }
}
const empty = fsTarget(at("empty"))
await Bun.write(at("app/.bedrock-backup.json"), "null")
await mkdir(at("pebbles/b/data"), { recursive: true })
for (const path of ["pebbles/b/data/db.sqlite", "bedrock.sqlite"]) {
  const local = new Database(at(path))
  local.exec("CREATE TABLE example(n)")
  local.close()
}
const backups = createBackups(home, { list: () => [{ name: "a" }, { name: "b" }] }, releases, empty)
show("BK-04", [await outcome(() => backups.run()), calls.splice(0), (await empty.list("daemon/manifests/")).length])
show("BK-06", [await outcome(() => backups.restore("b", "missing")), calls])

const starts = []
const options = { port: 0, dir: at("app"), dataDir: at("jobs"), deferExclusive: true,
  pebble: { name: "sample", jobs: { tick: job("* * * * *", () => { starts.push(Math.floor(Date.now()/60000)) }) } } }
if (Date.now() % 60000 > 58000) await Bun.sleep(2100)
const left = await startPebble(options), right = await startPebble(options)
await Bun.sleep(50)
const beforeActivation = starts.length
await left.startExclusive()
await right.startExclusive()
await Bun.sleep(100)
await right.stop()
await left.stop()
show("RUN-01", [beforeActivation, starts.length])

const record = { name: "one", release: "release", status: "running" }
const registry = { get: () => ({ ...record }), list: () => [{ ...record }],
  status: (_, status) => { record.status = status } }
const supervisor = new Supervisor(home, registry, "test", [], true)
const launching = Promise.withResolvers(), ready = Promise.withResolvers()
supervisor.launch = () => { launching.resolve(); return ready.promise }
const boot = supervisor.restore()
await launching.promise
await supervisor.stop("one")
const stopped = record.status
const exited = Promise.withResolvers()
ready.resolve({ process: { exitCode: null, exited: exited.promise, send: () => exited.resolve(0) },
  reading: Promise.resolve(), exclusiveServices: [] })
await boot
show("RUN-02", [stopped, record.status])

await Bun.write(at("torn/uploads", crypto.randomUUID(), "manifest.json"), "{")
show("FS-01", await outcome(async () => {
  const app = await startPebble({ port: 0, dir: at("app"), dataDir: at("torn"), pebble: { name: "simple" } })
  await app.stop()
}))

const values = []
let reply
const subs = subscriptionStore(undefined, 1000, {
  closed: () => false, polling: () => true, suspended: () => false,
  data() {}, query: () => new Promise(resolve => { reply = resolve })
})
const sub = { query: "sample", args: null, onData: v => values.push(v), onError: () => values.push("error") }
subs.entries.set("s", sub)
const old = subs.refresh("s", sub)
subs.socketData("s", "new")
reply("old")
await old
show("SYNC-01", values)
const failure = subs.refresh("s", sub)
reply(Promise.reject(Error("down")))
await failure
const recovery = subs.refresh("s", sub)
reply("new")
await recovery
show("SYNC-03", values)

const db = openDatabase(at("query"), {}, true)
const schema = { "~standard": { validate: value => ({ value: value + 1 }) } }
const query = { schema, run(ctx, value) { ctx.db.select().from(files).all(); return value } }
const execute = createExecutor({ name: "checks", tokens: true, queries: { sample: query } }, db)
const req = new Request("http://localhost")
const user = { id: "example" }
const token = (await execute("mutation", "gen", null, req, { user },
  ctx => ctx.tokens.create({ name: "test", permissions: ["*"] }))).value
const sync = createSync(execute, "demo"), seen = []
const socket = {
  data: { token, user, request: new Request(req, { headers: { authorization: "Bearer " + token.token } }) },
  send(raw) { const frame = JSON.parse(raw); seen.push(frame.result ?? frame.op); return 1 },
  getBufferedAmount: () => 0, close() {}
}
sync.websocket.open(socket)
await sync.websocket.message(socket, JSON.stringify({ op: "sub", query: "sample", id: "s", args: 1 }))
await execute.job(ctx => ctx.invalidate(["_bedrock_files"]))
await Bun.sleep(100)
show("SYNC-02", seen)
sync.close()
await execute.close()
db.close()
const tracker = new TableTracker(["ignore"])
const usage = await tracker.capture(() => tracker.logQuery('insert into "ignore" ("id") values (?)', [1]))
show("SYNC-04", [...usage.writes])

let requests = 0, sends = 0
const web = Bun.serve({ port: 0, hostname: "127.0.0.1",
  fetch() { requests++; return new Response("outage", { status: 503 }) } })
try {
  const http = httpClient(web.url, {}, { closed: () => false, received() {}, offline() {} })
  const pending = pendingMutations({ settled() {}, checkRelease() {} })
  const result = pending.enqueue("id", "sample", {}, "sample-key", () => {})
  for (let i = 0; i < 2; i++) {
    pending.flush(() => sends++)
    pending.rejectSent()
  }
  pending.fallback((name, args, key, remaining) => http.http("m", name, args, key, remaining))
  show("SYNC-05", [await outcome(() => result), { sends, requests }])
} finally { web.stop(true) }

let now = Date.UTC(2026, 1, 1, 12)
const store = new AlertStore(":memory:", "example.test", () => now)
const evaluator = new AlertEvaluator(store, { demo: ["poll"] })
const check = running => evaluator.evaluate({ tunnel: null, pebbles: [{
  name: "demo", release: "first", status: running ? "running" : "stopped",
  readiness: running ? "ready" : "stopped",
  ...(running ? { jobs: [{ name: "poll", cron: "1 * * * *" }] } : {})
}] })
check(true)
now += 30000
check(false)
now += 600000
check(false)
const during = store.open().length
check(true)
show("OBS-01", [during, store.open().map(x => [x.rule, x.page])])
store.close()
const impossible = "0 0 31 2 *"
const due = new Date(nextRun(impossible, now))
show("OBS-03", [due, parseCron(impossible)(due)])

const clock = Date.now
try {
  Date.now = () => now
  const metrics = new RequestMetrics(() => {})
  const request = metrics.begin("demo", "GET", "/demo", "ordinary")
  now += 5000
  request.headers(200, true)
  now += 1000
  request.finish()
  const buckets = metrics.take()
  show("OBS-05", ["ordinary", "stream"].map(traffic => {
    const rows = buckets.filter(b => b.traffic === traffic)
    const sum = key => rows.reduce((total, row) => total + row.value[key], 0)
    return [traffic, sum("starts"), sum("inflight_ms")]
  }))
  const open = metrics.begin("demo", "GET", "/", "ordinary")
  metrics.take()
  now += 3600000
  show("OBS-04", metrics.take().length)
  open.finish()
} finally { Date.now = clock }

const rpc = new RpcChild("test", process.execPath, ["-e", "setTimeout(()=>{},2500)"], {}, true)
try {
  const code = await outcome(() => rpc.call("test", {}, 50))
  show("AG-01", { code, dead: rpc.dead, exit: rpc.child.exitCode })
} finally { await rpc.stop() }
show("AG-03", await outcome(() => new Gate(1.5)))

const bucket = { name: "docs", access: "public", maxSize: "1mb", onStored() { throw Error("hook failed") } }
const storage = openDatabase(at("storage"), {})
const services = {}
const run = createExecutor({ name: "demo", storage: [bucket] }, storage, services)
const caught = await outcome(() => run.job(async ctx => {
  try { await ctx.storage.put(bucket, new Blob(["abc"]), { name: "a.txt" }) }
  catch (error) { return error.message }
}))
show("FS-02", [caught, storage.db.select().from(files).all().length])

// Run last. A circular queue cannot drain, so only this disposable process exits.
const service = await run.detached(req, ctx => ctx, { user: null })
services.demo = { save: () => service.write(() => 1) }
const jobResult = outcome(() => run.job(ctx => ctx.services.demo.save()))
const state = await Promise.race([jobResult, Bun.sleep(250).then(() => "blocked")])
show("RUN-07", [state, run.pending(), storage.sqlite.inTransaction])
process.exit(0)
JS
)
```

## Observations after repairs

The case IDs follow the same order as the script. Warnings about the injected busy pebble and unreadable manifest are expected. RUN-01 counts executions before activation and after two same-minute activations. MOVE-01 still shows the attempted copy on disk, but the mismatch prevents switching the active root. OBS-03 reports no matching date.

```text
DB-01 {"children":1}
DB-02 ["MIGRATION_FAILED","ok"]
DB-03 "MIGRATION_ORDER"
MOVE-01 ["DATA_COPY_MISMATCH","second","first"]
MOVE-02 {"preserved":true}
BK-01 "INVALID_BACKUP_DIRECTORY"
BK-02 "ok"
BK-03 "ok"
BK-04 ["PEBBLE_BUSY",["a","b"],1]
BK-06 ["BACKUP_NOT_FOUND",["b"]]
RUN-01 [0,1]
RUN-02 ["stopped","stopped"]
FS-01 "ok"
SYNC-01 ["new"]
SYNC-03 ["new","error","new"]
SYNC-02 ["hello",2]
SYNC-04 ["ignore"]
SYNC-05 ["REQUEST_FAILED",{"sends":2,"requests":1}]
OBS-01 [0,[]]
OBS-03 [null,false]
OBS-05 [["ordinary",0,0],["stream",1,6000]]
OBS-04 61
AG-01 {"code":"AGENT_UNAVAILABLE","dead":true,"exit":null}
AG-03 "INVALID_AGENT_CAP"
FS-02 ["FUNCTION_FAILED",0]
RUN-07 ["NESTED_SLOT",0,false]
```

## Original output before repairs

These were the baseline observations. The runnable block now handles early rejection and passes the shared retry budget. The two minute numbers for RUN-01 vary with wall time and should be compared with each other.

```text
DB-01 {"children":0}
DB-02 ["MIGRATION_FAILED","SQLITE_ERROR"]
DB-03 [4,"MIGRATION_REPLAY_FAILED"]
MOVE-01 [true,"second","first"]
MOVE-02 {"preserved":false}
BK-01 "INVALID_BACKUP_DIRECTORY"
BK-02 "BACKUP_CHECKSUM"
BK-03 "SyntaxError"
BK-04 ["PEBBLE_BUSY",["a"]]
BK-06 ["BACKUP_NOT_FOUND",["b","stop","start"]]
RUN-01 [29951140,29951140]
RUN-02 ["stopped","running"]
FS-01 "START_FAILED"
SYNC-01 ["new","old"]
SYNC-03 ["new","old","error"]
SYNC-02 ["hello",2,3]
SYNC-04 []
SYNC-05 ["REQUEST_FAILED",{"sends":2,"requests":3}]
OBS-01 [0,[["critical-job",1]]]
OBS-03 ["2031-02-05T12:11:00.000Z",false]
OBS-05 [["ordinary",0,5000],["stream",1,1000]]
OBS-04 3601
AG-01 {"code":"AGENT_UNAVAILABLE","dead":false,"exit":null}
AG-03 {"running":2,"waiting":0,"cap":1.5}
FS-02 ["hook failed",1]
RUN-07 ["blocked",2,true]
```
