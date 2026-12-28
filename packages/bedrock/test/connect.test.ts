import { expect, test } from "bun:test";
import { join } from "node:path";
import { createSessions } from "../src/auth/sessions";
import { startDaemon } from "../src/daemon";
import { createArchive } from "../src/daemon/archive";
import { setup } from "../src/daemon/config";
import { openDaemonDatabase } from "../src/daemon/db";
import { tempDirectory } from "./helpers";

const email = "owner@example.test";
const target = `import { definePebble, mutation, query } from "bedrock";
let count = 0;
export default definePebble({ name: "notes-app", access: "users", tokens: { profiles: { caller: ["query:whoami", "mutation:add"] } },
  queries: { whoami: query(ctx => ({ user: ctx.user?.email, caller: ctx.token?.caller })), hidden: query(() => 1) },
  mutations: { add: mutation((_ctx, by: number) => (count += by)) } });`;
const caller = `import { definePebble, detached, publicRoute } from "bedrock";
import { connect } from "bedrock/connect";
const notes = connect("notes-app");
export default definePebble({ name: "chrono", access: "public", routes: {
  "POST /call": publicRoute(detached(async request => {
    const { kind, name, args, path } = await request.json();
    try { return Response.json({ value: path ? (await notes.fetch(path)).status : await notes[kind](name, args) }); }
    catch (error) { return Response.json({ code: error.code, hint: error.hint }); }
  })),
} });`;

test("bedrock connect gives a pebble a rotating token that names it", async () => {
  const temp = tempDirectory();
  const home = join(temp.dir, "home");
  await setup(home, "example.test", email, 0);
  const db = await openDaemonDatabase(home);
  createSessions(db.db).user(email, "Owner");
  const daemon = await startDaemon({ home });
  try {
    const admin = (await Bun.file(join(home, "admin-token")).text()).trim();
    const api = (path: string, init: RequestInit = {}, token = admin) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: "bedrock.example.test", authorization: `Bearer ${token}`, "content-type": "application/json" } });
    const deploy = async (name: string, source: string) => {
      await Bun.write(join(temp.dir, name, "pebble.ts"), source);
      await createArchive(join(temp.dir, name), join(temp.dir, `${name}.tar.gz`));
      expect((await api(`/api/deploy?name=${name}`, { method: "POST", body: Bun.file(join(temp.dir, `${name}.tar.gz`)) })).status).toBe(200);
    };
    const connect = async (body: object, to = "notes-app", token = admin) => (await api(`/api/pebbles/${to}/connections${token === admin ? `?as=${email}` : ""}`, { method: "POST", body: JSON.stringify(body) }, token)).json();
    const call = async (body: object) => (await fetch(new URL("/call", daemon.server.url), { method: "POST", headers: { host: "chrono.example.test" }, body: JSON.stringify(body) })).json();
    const whoami = { kind: "query", name: "whoami" };
    await deploy("notes-app", target);

    // The caller may be connected before its first deploy.
    const first = await connect({ from: "chrono" });
    expect(first.value).toMatchObject({ from: "chrono", to: "notes-app", permissions: ["profile:caller"], secrets: ["NOTES_APP_URL", "NOTES_APP_TOKEN"], deployed: false, restarted: false, revoked: 0 });
    expect(JSON.stringify(first)).not.toContain("brk_");
    await deploy("chrono", caller);
    expect(await call(whoami)).toEqual({ value: { user: email, caller: "chrono" } });
    expect(await call({ kind: "mutate", name: "add", args: 2 })).toEqual({ value: 2 });
    expect(await call({ kind: "query", name: "hidden" })).toMatchObject({ code: "FORBIDDEN" });
    expect(await call({ path: "https://elsewhere.example/steal" })).toMatchObject({ code: "INVALID_ARGS" });

    const old = await Bun.file(join(home, "pebbles/chrono/secrets.json")).json();
    expect((await connect({ from: "chrono", permissions: ["query:hidden"] })).value).toMatchObject({ deployed: true, restarted: true, revoked: 1 });
    expect(await call({ kind: "query", name: "hidden" })).toEqual({ value: 1 });
    const stale = await fetch(new URL("/_bedrock/q/whoami", daemon.server.url), { method: "POST", body: "null", headers: { host: "notes-app.example.test", authorization: `Bearer ${old.NOTES_APP_TOKEN.value}` } });
    expect(stale.status).toBe(401);

    // Refusals leave the working connection alone.
    expect((await connect({ from: "chrono", permissions: ["query:missing"] })).error.code).toBe("INVALID_TOKEN_PERMISSION");
    expect((await connect({ from: "chrono" }, "chrono")).error.code).toBe("INVALID_ARGS");
    expect((await connect({ from: "chrono" }, "nowhere")).error.code).toBe("PEBBLE_NOT_FOUND");
    const scoped = db.createToken(undefined, { scope: { pebbles: ["*"], actions: ["secrets", "service-tokens"] } });
    expect((await connect({ from: "chrono" }, "notes-app", scoped)).error.code).toBe("FORBIDDEN");
    expect(await call({ kind: "query", name: "hidden" })).toEqual({ value: 1 });
  } finally { await daemon.stop(); db.close(); temp.cleanup(); }
}, 60_000);
