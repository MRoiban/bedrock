import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("inbound migration preserves existing replies and allocates durable unique sequences", () => {
  const dir = mkdtempSync(join(tmpdir(), "comms-migration-"));
  const db = new Database(join(dir, "fixture.sqlite"));
  try {
    db.exec(readFileSync(new URL("../migrations/0000_stiff_hydra.sql", import.meta.url), "utf8"));
    const insert = db.query("INSERT INTO inbound (id, channel, from_addr, subject, text, received_at) VALUES (?, 'email', 'owner@example.test', 'Fixture', 'Body', 1)");
    insert.run("01K7YYFEP3ZZZZZZZZZZZZZZZZ");
    insert.run("01K7YYFEP30000000000000000");
    db.exec(readFileSync(new URL("../migrations/0001_glorious_peter_parker.sql", import.meta.url), "utf8"));
    const rows = db.query("SELECT id, sequence, fingerprint, text FROM inbound ORDER BY sequence").all();
    expect(rows).toEqual([
      { id: "01K7YYFEP30000000000000000", sequence: 1, fingerprint: null, text: "Body" },
      { id: "01K7YYFEP3ZZZZZZZZZZZZZZZZ", sequence: 2, fingerprint: null, text: "Body" },
    ]);
    db.exec("DELETE FROM inbound");
    db.query("INSERT INTO inbound (id, fingerprint, channel, from_addr, subject, text, received_at) VALUES ('new', 'fingerprint', 'email', 'owner@example.test', 'Fixture', 'Body', 2)").run();
    expect(db.query("SELECT sequence FROM inbound").get()).toEqual({ sequence: 3 });
    expect(() => db.query("INSERT INTO inbound (id, fingerprint, channel, from_addr, subject, text, received_at) VALUES ('other', 'fingerprint', 'email', 'owner@example.test', 'Fixture', 'Body', 2)").run()).toThrow();
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
