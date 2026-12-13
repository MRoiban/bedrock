import { test, expect } from "bun:test";
import { join } from "node:path";
import { openDatabase, applyMigrations, migrationPlan } from "./index";
import { tempDirectory } from "../../test/helpers";

test("opens SQLite with required pragmas and ordered, idempotent migrations", async () => {
  const temp = tempDirectory();
  const database = openDatabase(temp.dir);
  try {
    const { sqlite } = database;
    expect(sqlite.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(sqlite.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    await Bun.write(join(temp.dir, "migrations/0002_insert.sql"), "INSERT INTO items VALUES ('second');");
    await Bun.write(join(temp.dir, "migrations/0001_create.sql"), "CREATE TABLE items (id TEXT PRIMARY KEY);");
    expect((await migrationPlan(sqlite, join(temp.dir, "migrations"))).map(m => m.name)).toEqual(["0001_create.sql", "0002_insert.sql"]);
    expect(await applyMigrations(sqlite, join(temp.dir, "migrations"))).toHaveLength(2);
    expect(await applyMigrations(sqlite, join(temp.dir, "migrations"))).toEqual([]);
    expect(sqlite.query("SELECT * FROM items").all()).toEqual([{ id: "second" }]);
    await Bun.write(join(temp.dir, "migrations/0001_create.sql"), "CREATE TABLE changed (id TEXT);");
    await expect(migrationPlan(sqlite, join(temp.dir, "migrations"))).rejects.toMatchObject({ code: "MIGRATION_CHANGED" });
  } finally { database.close(); temp.cleanup(); }
});

test("a failed migration rolls back both SQL and history, including earlier files in the pending batch", async () => {
  const temp = tempDirectory();
  const database = openDatabase(temp.dir);
  try {
    const dir = join(temp.dir, "migrations");
    await Bun.write(join(dir, "0001.sql"), "CREATE TABLE items (id TEXT);");
    await Bun.write(join(dir, "0002.sql"), "INSERT INTO items VALUES ('oops'); CREATE TABLE partial (id TEXT); INSERT INTO missing VALUES (1);");
    await expect(applyMigrations(database.sqlite, dir)).rejects.toMatchObject({ code: "MIGRATION_FAILED" });
    expect(database.sqlite.query("SELECT name FROM sqlite_master WHERE name='items'").get()).toBeNull();
    expect(database.sqlite.query("SELECT name FROM _bedrock_migrations").all()).toEqual([]);
    expect(database.sqlite.query("SELECT name FROM sqlite_master WHERE name='partial'").get()).toBeNull();
    await Bun.write(join(dir, "0002.sql"), "INSERT INTO items VALUES ('fixed');");
    expect(await applyMigrations(database.sqlite, dir)).toEqual(["0001.sql", "0002.sql"]);
  } finally { database.close(); temp.cleanup(); }
});

test("migration-owned transactions are rejected, CASE and triggers are accepted", async () => {
  const temp = tempDirectory();
  const database = openDatabase(temp.dir);
  try {
    const dir = join(temp.dir, "migrations");
    await Bun.write(join(dir, "0001.sql"), "BEGIN; CREATE TABLE items (id TEXT); COMMIT;");
    await expect(applyMigrations(database.sqlite, dir)).rejects.toMatchObject({ code: "INVALID_MIGRATION" });
    await Bun.write(join(dir, "0001.sql"), "CREATE TABLE items (id TEXT); CREATE TABLE log (id TEXT); CREATE TRIGGER audit AFTER INSERT ON items BEGIN INSERT INTO log VALUES (CASE WHEN NEW.id = 'a' THEN 'b' ELSE NEW.id END); END; INSERT INTO items VALUES ('a');");
    expect(await applyMigrations(database.sqlite, dir)).toEqual(["0001.sql"]);
    expect(database.sqlite.query("SELECT * FROM log").all()).toEqual([{ id: "b" }]);
  } finally { database.close(); temp.cleanup(); }
});

test("hidden files such as macOS AppleDouble ._*.sql are not migrations", async () => {
  const temp = tempDirectory();
  const database = openDatabase(temp.dir);
  try {
    const dir = join(temp.dir, "migrations");
    await Bun.write(join(dir, "0001_create.sql"), "CREATE TABLE items (id TEXT);");
    await Bun.write(join(dir, "._0001_create.sql"), "\0\u0005\u0016\u0007 binary resource fork");
    expect((await migrationPlan(database.sqlite, dir)).map(m => m.name)).toEqual(["0001_create.sql"]);
  } finally { database.close(); temp.cleanup(); }
});

test("a migration that turns foreign keys off runs outside them and must pass foreign_key_check", async () => {
  const temp = tempDirectory();
  const database = openDatabase(temp.dir);
  try {
    const { sqlite } = database;
    const dir = join(temp.dir, "migrations");
    await Bun.write(join(dir, "0001.sql"), "CREATE TABLE parents (id TEXT PRIMARY KEY); CREATE TABLE kids (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parents(id) ON DELETE CASCADE); INSERT INTO parents VALUES ('p'); INSERT INTO kids VALUES ('k', 'p');");
    await Bun.write(join(dir, "0002.sql"), "PRAGMA foreign_keys=OFF;\nCREATE TABLE __new_parents (id TEXT PRIMARY KEY, name TEXT);\nINSERT INTO __new_parents (id) SELECT id FROM parents;\nDROP TABLE parents;\nALTER TABLE __new_parents RENAME TO parents;\nPRAGMA foreign_keys=ON;");
    expect(await applyMigrations(sqlite, dir)).toEqual(["0001.sql", "0002.sql"]);
    expect(sqlite.query("SELECT id FROM kids").all()).toEqual([{ id: "k" }]);
    await Bun.write(join(dir, "0003.sql"), "PRAGMA foreign_keys=OFF;\nDELETE FROM parents;\nPRAGMA foreign_keys=ON;");
    await expect(applyMigrations(sqlite, dir)).rejects.toMatchObject({ code: "MIGRATION_FOREIGN_KEY" });
    expect(sqlite.query("SELECT id FROM parents").all()).toEqual([{ id: "p" }]);
    expect(sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  } finally { database.close(); temp.cleanup(); }
});

for (const form of ["foreign_keys=0", "foreign_keys='off'", "main.foreign_keys=OFF", "foreign_keys(0)", "foreign_keys=false"]) {
  test(`rebuilding a referenced table preserves rows with ${form}`, async () => {
    const temp = tempDirectory(), database = openDatabase(temp.dir);
    try {
      const dir = join(temp.dir, "migrations");
      database.sqlite.exec("CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(pid REFERENCES p(id) ON DELETE CASCADE); INSERT INTO p VALUES(1); INSERT INTO c VALUES(1)");
      await Bun.write(join(dir, "1.sql"), `PRAGMA ${form}; CREATE TABLE replacement(id INTEGER PRIMARY KEY); INSERT INTO replacement SELECT * FROM p; DROP TABLE p; ALTER TABLE replacement RENAME TO p; PRAGMA foreign_keys=ON;`);
      await applyMigrations(database.sqlite, dir);
      expect(database.sqlite.query("SELECT pid FROM c").all()).toEqual([{ pid: 1 }]);
      expect(database.sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    } finally { database.close(); temp.cleanup(); }
  });
}

test("a live migration cannot strand an older release without a required column", async () => {
  const temp = tempDirectory(), database = openDatabase(temp.dir);
  try {
    const dir = join(temp.dir, "migrations");
    database.sqlite.exec("CREATE TABLE posts(id INTEGER); INSERT INTO posts VALUES(42)");
    await Bun.write(join(dir, "1.sql"), "ALTER TABLE posts RENAME COLUMN id TO number");
    await expect(applyMigrations(database.sqlite, dir, true)).rejects.toMatchObject({ code: "MIGRATION_INCOMPATIBLE" });
    expect(database.sqlite.query("SELECT id FROM posts").get()).toEqual({ id: 42 });
    expect(await applyMigrations(database.sqlite, dir)).toEqual(["1.sql"]);
    await Bun.write(join(dir, "0.sql"), "SELECT * FROM missing");
    await expect(migrationPlan(database.sqlite, dir)).rejects.toMatchObject({ code: "MIGRATION_REPLAY_FAILED" });
  } finally { database.close(); temp.cleanup(); }
});

test("strict shutdown releases completed Drizzle statements and immediately reopens the committed data", async () => {
  const temp = tempDirectory(), database = openDatabase(temp.dir);
  try {
    database.sqlite.exec("CREATE TABLE sample (n INTEGER)");
    database.db.run("INSERT INTO sample VALUES (42)");
    expect(database.db.get<[number]>("SELECT n FROM sample")).toEqual([42]);
    const statement = database.sqlite.prepare("SELECT n FROM sample");
    expect(statement.get()).toEqual({ n: 42 });
    database.sqlite.transaction(() => database.sqlite.exec("UPDATE sample SET n=n"))();
    await database.closeAsync();
    expect(() => statement.get()).toThrow();
    const reopened = openDatabase(temp.dir);
    try {
      expect(reopened.db.get<[number]>("SELECT n FROM sample")).toEqual([42]);
      expect(reopened.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally { reopened.close(); }
  } finally { temp.cleanup(); }
});

test("a deferred constraint failure at migration commit rolls back schema and migration history", async () => {
  const temp = tempDirectory(), database = openDatabase(temp.dir);
  const dir = join(temp.dir, "migrations");
  try {
    await Bun.write(join(dir, "0001.sql"), `CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      INSERT INTO child VALUES (42);`);
    await expect(applyMigrations(database.sqlite, dir)).rejects.toMatchObject({ code: "MIGRATION_FAILED" });
    expect(database.sqlite.inTransaction).toBe(false);
    expect(database.sqlite.query("SELECT name FROM sqlite_master WHERE name IN ('parent','child')").all()).toEqual([]);
    expect(database.sqlite.query("SELECT name FROM _bedrock_migrations").all()).toEqual([]);
  } finally { database.close(); temp.cleanup(); }
});

test("a migration inside a transaction only commits or rolls back its own savepoint", async () => {
  const temp = tempDirectory(), database = openDatabase(temp.dir), { sqlite } = database;
  const dir = join(temp.dir, "migrations");
  try {
    sqlite.exec("CREATE TABLE sample (n INTEGER); BEGIN; INSERT INTO sample VALUES (1)");
    await Bun.write(join(dir, "0001.sql"), "INSERT INTO sample VALUES (2); INSERT INTO missing VALUES (42);");
    await expect(applyMigrations(sqlite, dir)).rejects.toMatchObject({ code: "MIGRATION_FAILED" });
    expect(sqlite.inTransaction).toBe(true);
    expect(sqlite.query("SELECT * FROM sample").all()).toEqual([{ n: 1 }]);
    await Bun.write(join(dir, "0001.sql"), "INSERT INTO sample VALUES (2);");
    expect(await applyMigrations(sqlite, dir)).toEqual(["0001.sql"]);
    expect(sqlite.inTransaction).toBe(true);
    sqlite.exec("ROLLBACK");
    expect(sqlite.query("SELECT * FROM sample").all()).toEqual([]);
  } finally { database.close(); temp.cleanup(); }
});
