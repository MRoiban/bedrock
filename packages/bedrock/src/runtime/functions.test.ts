import { test, expect } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as v from "valibot";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { definePebble, query, mutation } from "../config";
import { openDatabase } from "../db";
import { createExecutor } from "./functions";
import { functionHandler } from "./http";
import { BedrockError } from "../error";
import { tempDirectory } from "../../test/helpers";

test("function endpoints validate, enforce read-only queries, roll back, and keep async calls isolated", async () => {
  const temp = tempDirectory();
  const items = sqliteTable("items", { id: text("id").primaryKey() });
  const database = openDatabase(temp.dir, { items });
  database.sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
  const pebble = definePebble({
    name: "test",
    queries: {
      list: query(({ db }) => db.select().from(items)),
      bad: query(({ db }) => db.insert(items).values({ id: "illegal" }).run()),
    },
    mutations: {
      add: mutation(v.object({ id: v.string() }), async ({ db }, { id }) => {
        db.insert(items).values({ id }).run();
        await Bun.sleep(5);
        return db.select().from(items);
      }),
      fail: mutation(({ db }) => { db.insert(items).values({ id: "rolled-back" }).run(); throw new Error("failure"); }),
      missing: mutation(() => { throw new BedrockError("CUSTOM_NOT_FOUND", "Missing", "Retry.", undefined, { data: { candidates: [1, 2] } }); }),
    },
  });
  const execute = createExecutor(pebble, database);
  const call = async (kind: "query" | "mutation", name: string, body = "null") => {
    const request = Object.assign(new Request("http://localhost/", { method: "POST", body }), { params: { name } });
    const response = await functionHandler(execute, kind)(request);
    return { status: response.status, json: await response.json() };
  };
  try {
    expect((await call("mutation", "add", '{"id":123}')).json.error.code).toBe("INVALID_ARGS");
    expect((await call("query", "list", "bad")).json.error.code).toBe("INVALID_JSON");
    expect((await call("query", "constructor")).status).toBe(404);
    expect((await call("query", "bad")).json.error.code).toBe("FUNCTION_FAILED");
    expect((await call("mutation", "fail")).status).toBe(500);
    const missing = await call("mutation", "missing");
    expect(missing.status).toBe(404);
    expect(missing.json.error.data).toEqual({ candidates: [1, 2] });
    expect((await call("query", "list")).json).toEqual({ ok: true, value: [] });
    const [a, b] = await Promise.all([call("mutation", "add", '{"id":"a"}'), call("mutation", "add", '{"id":"b"}')]);
    expect(a.json.value).toEqual([{ id: "a" }]);
    expect(b.json.value).toEqual([{ id: "a" }, { id: "b" }]);
    const tracked = await execute("query", "list", null, new Request("http://localhost"));
    expect([...tracked.reads]).toEqual(["items"]);
  } finally { database.close(); temp.cleanup(); }
});

test("async Standard Schema transforms arguments and serializable results are checked before commit", async () => {
  const temp = tempDirectory();
  const database = openDatabase(temp.dir);
  database.sqlite.exec("CREATE TABLE numbers (value TEXT)");
  const schema: StandardSchemaV1<unknown, number> = { "~standard": { version: 1 as const, vendor: "test", validate: async (input: unknown) => ({ value: Number(input) }) } };
  const execute = createExecutor(definePebble({
    name: "async",
    queries: { double: query(schema, (_ctx, value) => value * 2) },
    mutations: { big: mutation(({ db }) => { db.run("INSERT INTO numbers VALUES ('x')"); return 1n; }) },
  }), database);
  try {
    expect((await execute("query", "double", "4", new Request("http://localhost"))).value).toBe(8);
    await expect(execute("mutation", "big", null, new Request("http://localhost"))).rejects.toMatchObject({ code: "FUNCTION_FAILED" });
    expect(database.sqlite.query("SELECT * FROM numbers").all()).toEqual([]);
  } finally { database.close(); temp.cleanup(); }
});

for (const useName of [false, true]) {
  test(`explicit invalidation accepts ${useName ? "SQL names" : "Drizzle tables"} and notifies only after commit`, async () => {
    const temp = tempDirectory();
    const items = sqliteTable("sql_items", { id: text("id").primaryKey() });
    const database = openDatabase(temp.dir, { items });
    database.sqlite.exec("CREATE TABLE sql_items (id TEXT PRIMARY KEY)");
    const tables = useName ? ["sql_items"] : [items];
    const execute = createExecutor(definePebble({
      name: "invalidate", schema: { items },
      queries: { bad: query(ctx => ctx.invalidate(tables)) },
      mutations: {
        add: mutation(ctx => {
          ctx.db.$client.exec("INSERT INTO sql_items VALUES ('raw')");
          ctx.invalidate(tables);
        }),
        fail: mutation(ctx => {
          ctx.db.$client.exec("INSERT INTO sql_items VALUES ('rollback')");
          ctx.invalidate(tables);
          throw new Error("rollback");
        }),
      },
    }), database);
    const notifications: Set<string>[] = [];
    execute.onCommit(writes => notifications.push(writes));
    const request = new Request("http://localhost");
    try {
      await expect(execute("query", "bad", null, request)).rejects.toMatchObject({ code: "READ_ONLY" });
      const result = await execute("mutation", "add", null, request);
      expect([...result.writes]).toEqual(["sql_items"]);
      expect(notifications.map(writes => [...writes])).toEqual([["sql_items"]]);
      await expect(execute("mutation", "fail", null, request)).rejects.toThrow("rollback");
      expect(notifications).toHaveLength(1);
      expect(database.sqlite.query("SELECT * FROM sql_items").all()).toEqual([{ id: "raw" }]);
    } finally { await execute.close(); database.close(); temp.cleanup(); }
  });
}

test("unknown invalidation names and unregistered tables throw repair hints and roll back writes", async () => {
  const temp = tempDirectory();
  const items = sqliteTable("sql_items", { id: text("id").primaryKey() });
  const unknown = sqliteTable("unknown", { id: text("id").primaryKey() });
  const database = openDatabase(temp.dir, { items });
  database.sqlite.exec("CREATE TABLE sql_items (id TEXT PRIMARY KEY)");
  const execute = createExecutor(definePebble({ name: "invalidate", schema: { items } }), database);
  const notifications: Set<string>[] = [];
  execute.onCommit(writes => notifications.push(writes));
  try {
    for (const table of ["unknown", "items", unknown]) {
      await expect(execute.job(ctx => {
        ctx.db.insert(items).values({ id: "rollback" }).run();
        ctx.invalidate([items, table]);
      })).rejects.toMatchObject({ code: "UNKNOWN_TABLE", hint: expect.stringContaining("registered Drizzle table") });
    }
    expect(database.sqlite.query("SELECT * FROM sql_items").all()).toEqual([]);
    expect(notifications).toEqual([]);
  } finally { await execute.close(); database.close(); temp.cleanup(); }
});

test("SQLITE_FULL rolls back safely, serves reads and recovers without restarting", async () => {
  const temp = tempDirectory();
  const database = openDatabase(temp.dir);
  database.sqlite.exec("CREATE TABLE payloads (body BLOB)");
  const execute = createExecutor(definePebble({
    name: "full",
    queries: { count: query(() => database.sqlite.query("SELECT count(*) AS n FROM payloads").get()) },
    mutations: { add: mutation(() => database.db.run("INSERT INTO payloads VALUES (zeroblob(1048576))")) },
  }), database);
  const request = new Request("http://localhost");
  try {
    const pages = (database.sqlite.query("PRAGMA page_count").get() as { page_count: number }).page_count;
    database.sqlite.exec(`PRAGMA max_page_count=${pages}`);
    await expect(execute("mutation", "add", null, request)).rejects.toMatchObject({ code: "DISK_FULL", message: expect.stringContaining(temp.dir) });
    expect(database.sqlite.inTransaction).toBe(false);
    expect((await execute("query", "count", null, request)).value).toEqual({ n: 0 });
    database.sqlite.exec("PRAGMA max_page_count=1000000");
    await execute("mutation", "add", null, request);
    expect((await execute("query", "count", null, request)).value).toEqual({ n: 1 });
  } finally { await execute.close(); database.close(); temp.cleanup(); }
});

test("HTTP functions serialize once before commit, roll back failures and replay recorded responses", async () => {
  const temp = tempDirectory(), database = openDatabase(temp.dir);
  database.sqlite.exec("CREATE TABLE writes (n INTEGER)");
  let serializations = 0;
  const execute = createExecutor(definePebble({
    name: "test",
    mutations: {
      once: mutation(({ db }) => {
        db.run("INSERT INTO writes VALUES (1)");
        return { toJSON() { return { calls: ++serializations, inTransaction: database.sqlite.inTransaction }; } };
      }),
      bad: mutation(({ db }) => { db.run("INSERT INTO writes VALUES (2)"); return 1n; }),
      safe: mutation(({ db }) => { db.run("INSERT INTO writes VALUES (3)"); return ["saved"]; }),
    },
  }), database);
  const call = (name: string, key?: string) => functionHandler(execute, "mutation")(Object.assign(new Request("http://localhost/", {
    method: "POST", body: "null", headers: key ? { "idempotency-key": key } : {},
  }), { params: { name } }));
  try {
    expect(await (await call("once")).json()).toEqual({ ok: true, value: { calls: 1, inTransaction: true } });
    expect(serializations).toBe(1);
    expect((await call("bad")).status).toBe(500);
    for (let attempt = 0; attempt < 2; attempt++)
      expect(await (await call("safe", "retry")).json()).toEqual({ ok: true, value: ["saved"] });
    expect(database.sqlite.query("SELECT n FROM writes ORDER BY n").all()).toEqual([{ n: 1 }, { n: 3 }]);
  } finally { await execute.close(); database.close(); temp.cleanup(); }
});

test("reads run beside a held write and see only committed rows", async () => {
  const temp = tempDirectory();
  const items = sqliteTable("items", { id: text("id").primaryKey() });
  const database = openDatabase(temp.dir, { items });
  database.sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
  const written = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const execute = createExecutor(definePebble({
    name: "reader",
    queries: {
      list: query(({ db }) => db.select().from(items).all()),
      raw: query(({ db }) => { db.$client.exec("INSERT INTO items VALUES ('illegal')"); }),
    },
  }), database);
  const request = new Request("http://localhost/");
  try {
    const held = execute.job(async ({ db }) => { db.insert(items).values({ id: "a" }).run(); written.resolve(); await release.promise; });
    await written.promise;
    const list = async () => (await execute("query", "list", null, request)).value;
    expect(await list()).toEqual([]);
    expect(await execute.detached(request, ctx => ctx.read(({ db }) => db.select().from(items).all()))).toEqual([]);
    await expect(execute("query", "raw", null, request)).rejects.toMatchObject({ code: "FUNCTION_FAILED" });
    release.resolve();
    await held;
    expect(await list()).toEqual([{ id: "a" }]);
  } finally { release.resolve(); await execute.close(); database.close(); temp.cleanup(); }
});
