import { expect, test } from "bun:test";
import { join } from "node:path";
import { createSessions } from "../src/auth/sessions";
import { startDaemon } from "../src/daemon";
import { createArchive } from "../src/daemon/archive";
import { setup } from "../src/daemon/config";
import { openDaemonDatabase } from "../src/daemon/db";
import { tempDirectory } from "./helpers";

const email = "owner@example.test";
const source = () => `import { definePebble, mutation, query, publicRoute, bucket, sqliteTable, integer } from "bedrock";
const items = sqliteTable("items", { id: integer("id").primaryKey() });
const docs = bucket("docs", { access: "public", maxSize: "1MB" });
export default definePebble({ name: "notes", access: "public", tokens: true, schema: { items }, storage: [docs],
  queries: { list: query(({ db }) => db.select().from(items).all().map(row => row.id)), env: query(() => ({ preview: process.env.BEDROCK_PREVIEW, secret: process.env.API_KEY, cron: process.env.BEDROCK_CRON, url: process.env.BEDROCK_PUBLIC_URL })) },
  mutations: { add: mutation(({ db }, id: number) => { db.insert(items).values({ id }).run(); }) },
  routes: { "POST /file": publicRoute(async (request, _server, ctx) => Response.json(await ctx.storage.put(docs, await request.blob(), { name: "a.txt", mime: "text/plain" }))) } });`;

test("deploy --preview runs new code on a private copy of live data", async () => {
  const temp = tempDirectory();
  const home = join(temp.dir, "home");
  await setup(home, "example.test", email, 0);
  const db = await openDaemonDatabase(home);
  const sessions = createSessions(db.db);
  const { id } = sessions.user(email, "Owner");
  const cookie = `bedrock_session=${sessions.create(id)}`;
  const daemon = await startDaemon({ home });
  try {
    const admin = (await Bun.file(join(home, "admin-token")).text()).trim();
    const api = (path: string, init: RequestInit = {}, token = admin) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: "bedrock.example.test", authorization: `Bearer ${token}` } });
    const deploy = async (code: string, endpoint = "deploy", migration?: string, name = "notes") => {
      const dir = join(temp.dir, crypto.randomUUID());
      await Bun.write(join(dir, "pebble.ts"), code);
      await Bun.write(join(dir, "migrations/0000_items.sql"), "CREATE TABLE items (id INTEGER PRIMARY KEY);");
      if (migration) await Bun.write(join(dir, "migrations/0001_next.sql"), migration);
      await createArchive(dir, `${dir}.tar.gz`);
      return (await api(`/api/${endpoint}?name=${name}`, { method: "POST", body: Bun.file(`${dir}.tar.gz`) })).json();
    };
    const page = (name: string, path: string, init: RequestInit = {}, headers: Record<string, string> = { cookie }) => fetch(new URL(path, daemon.server.url), { ...init, headers: { host: `${name}.example.test`, origin: `https://${name}.example.test`, ...headers } });
    const call = async (name: string, fn: string, args: unknown = null, headers?: Record<string, string>) => (await page(name, `/_bedrock/${fn === "add" ? "m" : "q"}/${fn}`, { method: "POST", body: JSON.stringify(args) }, headers)).json();

    expect((await deploy(source(), "preview")).error.code).toBe("PEBBLE_NOT_FOUND");
    expect(await deploy(source())).toMatchObject({ ok: true });
    await api("/api/pebbles/notes/secrets", { method: "PUT", body: JSON.stringify({ set: { API_KEY: "live-key" }, restart: true }) });
    await call("notes", "add", 1);
    const file = await (await page("notes", "/file", { method: "POST", body: "hello" })).json();
    const minted = (await (await api(`/api/pebbles/notes/service-tokens?as=${email}`, { method: "POST", body: JSON.stringify({ name: "t", permissions: ["*"] }) })).json()).value.token;

    const first = await deploy(source(), "preview", "INSERT INTO items VALUES (100);");
    expect(first.value).toMatchObject({ name: "notes--preview", base: "notes", url: "https://notes--preview.example.test", services: [], public_routes: [] });
    expect((await call("notes--preview", "list")).value).toEqual([1, 100]);
    expect((await call("notes--preview", "env")).value).toEqual({ preview: "1", cron: "0", url: "https://notes--preview.example.test" });
    expect(await (await page("notes--preview", `/_bedrock/files/docs/${file.id}`)).text()).toBe("hello");
    await call("notes--preview", "add", 2);
    expect((await call("notes", "list")).value).toEqual([1]);

    // Only a creator's browser session opens it: no visitors, public routes or copied tokens.
    expect((await call("notes--preview", "list", null, {})).error.code).toBe("UNAUTHENTICATED");
    expect((await page("notes--preview", "/file", { method: "POST", body: "x" }, {})).status).toBe(401);
    expect((await call("notes", "list", null, { authorization: `Bearer ${minted}` })).value).toEqual([1]);
    expect((await call("notes--preview", "list", null, { authorization: `Bearer ${minted}` })).error.code).toBe("UNAUTHENTICATED");

    // Deploying again starts from current live data, under the live-migration rules.
    await call("notes", "add", 3);
    expect((await deploy(source(), "preview")).ok).toBe(true);
    expect((await call("notes--preview", "list")).value).toEqual([1, 3]);
    expect((await deploy(source(), "preview", "DROP TABLE items;")).ok).toBe(false);
    expect(await Bun.file(join(home, "pebbles/notes--preview/data/db.sqlite")).exists()).toBe(false);
    expect((await call("notes", "list")).value).toEqual([1, 3]);

    expect((await deploy(source(), "deploy", undefined, "notes--preview")).error.code).toBe("INVALID_PEBBLE_NAME");
    const scoped = db.createToken(undefined, { scope: { pebbles: ["other"], actions: ["deploy"] } });
    expect((await api("/api/preview?name=notes", { method: "POST" }, scoped)).status).toBe(403);

    expect((await deploy(source(), "preview")).ok).toBe(true);
    expect((await api("/api/pebbles/notes?confirm=true", { method: "DELETE" })).status).toBe(200);
    expect((await (await api("/api/pebbles")).json()).value).toEqual([]);
    expect(await Bun.file(join(home, "pebbles/notes--preview/data/db.sqlite")).exists()).toBe(false);
  } finally { await daemon.stop(); db.close(); temp.cleanup(); }
}, 60_000);
