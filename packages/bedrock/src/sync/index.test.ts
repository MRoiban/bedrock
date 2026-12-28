import { expect, test } from "bun:test";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { tempDirectory } from "../../test/helpers";
import { definePebble, mutation, query } from "../config";
import { openDatabase } from "../db";
import { createExecutor } from "../runtime/functions";
import { createSync } from "./index";

test("pipelined saves publish newly selected dependencies before acknowledgement and replays do no work", async () => {
  const temp = tempDirectory();
  const choice = sqliteTable("choice", { side: integer("side").notNull() });
  const contents = sqliteTable("contents", { value: integer("value").notNull() });
  const database = openDatabase(temp.dir, { choice, contents });
  database.sqlite.exec("CREATE TABLE choice(side INTEGER); INSERT INTO choice VALUES(0); CREATE TABLE contents(value INTEGER); INSERT INTO contents VALUES(0)");
  let reads = 0, failures = 0;
  const execute = createExecutor(definePebble({
    name: "live", access: "public", sync: true, schema: { choice, contents },
    queries: {
      view: query(({ db }) => {
        reads++;
        return db.select().from(choice).get()!.side ? db.select().from(contents).get()!.value : -1;
      }),
      broken: query(() => { failures++; throw new Error("expected"); }),
    },
    mutations: {
      show: mutation(({ db }) => { db.update(choice).set({ side: 1 }).run(); }),
      save: mutation(({ db }) => { db.update(contents).set({ value: 42 }).run(); }),
    },
  }), database);
  const sync = createSync(execute, "test");
  const frames: any[] = [];
  const socket = {
    data: { user: null, request: new Request("http://localhost/") },
    send(message: string) { frames.push(JSON.parse(message)); return message.length; },
    getBufferedAmount: () => 0, close() {},
  } as unknown as Parameters<typeof sync.websocket.open>[0];
  const send = (frame: object) => sync.websocket.message(socket, JSON.stringify(frame));
  const save = { op: "mut", id: "save", mutation: "save", idempotencyKey: "once" };
  try {
    sync.websocket.open(socket);
    await send({ op: "sub", id: 'v"1', query: "view" });
    await Promise.all([send({ op: "mut", id: "show", mutation: "show" }), send(save), send({ ...save, id: "retry" })]);
    const update = frames.findIndex(frame => frame.op === "data" && frame.result === 42);
    expect(update).toBeGreaterThan(0);
    expect(frames.findIndex(frame => frame.id === "save" && frame.ok)).toBeGreaterThan(update);
    expect(frames.findIndex(frame => frame.id === "retry" && frame.ok)).toBeGreaterThan(update);
    await send({ op: "sub", id: "fail", query: "broken" });
    const before = reads;
    await send(save);
    await Bun.sleep(35);
    expect(failures).toBe(1);
    expect(reads).toBe(before);
    expect(frames.at(-1)).toMatchObject({ op: "result", id: "save", ok: true });
  } finally { sync.close(); await execute.close(); database.close(); temp.cleanup(); }
});

test("a save that lands during a refresh on a newly selected table is shown before its acknowledgement", async () => {
  const temp = tempDirectory();
  const choice = sqliteTable("choice", { side: integer("side").notNull() });
  const contents = sqliteTable("contents", { value: integer("value").notNull() });
  const database = openDatabase(temp.dir, { choice, contents });
  database.sqlite.exec("CREATE TABLE choice(side INTEGER); INSERT INTO choice VALUES(0); CREATE TABLE contents(value INTEGER); INSERT INTO contents VALUES(0)");
  const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const execute = createExecutor(definePebble({
    name: "landing", access: "public", sync: true, schema: { choice, contents },
    queries: {
      view: query(async ({ db }) => {
        if (!db.select().from(choice).get()!.side) return -1;
        const { value } = db.select().from(contents).get()!;
        // Holds the first refresh on its old snapshot while the save commits.
        if (!value) { reading.resolve(); await release.promise; }
        return value;
      }),
    },
    mutations: {
      show: mutation(({ db }) => { db.update(choice).set({ side: 1 }).run(); }),
      save: mutation(({ db }) => { db.update(contents).set({ value: 42 }).run(); }),
    },
  }), database);
  const sync = createSync(execute, "test");
  const frames: any[] = [];
  const socket = {
    data: { user: null, request: new Request("http://localhost/") },
    send(message: string) { frames.push(JSON.parse(message)); return message.length; },
    getBufferedAmount: () => 0, close() {},
  } as unknown as Parameters<typeof sync.websocket.open>[0];
  const send = (frame: object) => sync.websocket.message(socket, JSON.stringify(frame));
  try {
    sync.websocket.open(socket);
    await send({ op: "sub", id: "v", query: "view" });
    const show = send({ op: "mut", id: "show", mutation: "show" });
    await reading.promise;
    const committed = new Promise<void>(resolve => { const off = execute.onCommit(() => { off(); resolve(); }); });
    const save = send({ op: "mut", id: "save", mutation: "save" });
    await committed;
    release.resolve();
    await Promise.all([show, save]);
    const update = frames.findIndex(frame => frame.op === "data" && frame.result === 42);
    expect(update).toBeGreaterThan(0);
    expect(frames.findIndex(frame => frame.id === "save" && frame.ok)).toBeGreaterThan(update);
  } finally { release.resolve(); sync.close(); await execute.close(); database.close(); temp.cleanup(); }
});
