import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { asBedrockError } from "../error";

type Handle = WeakRef<Pick<Statement, "finalize">>;

// Older Bun releases leave uncached and internal transaction statements open on strict close.
// Weak references let short-lived Drizzle statements disappear between requests.
class LegacyWriter extends Database {
  #statements = new Set<Handle>();
  #collected = new FinalizationRegistry<Handle>(handle => this.#statements.delete(handle));

  override prepare<T, P extends SQLQueryBindings | SQLQueryBindings[]>(...args: [sql: string, params?: P]) {
    const statement = super.prepare<T, P>(...args);
    const handle = new WeakRef(statement);
    this.#statements.add(handle);
    this.#collected.register(statement, handle);
    return statement;
  }

  override close(strict = false) {
    if (!strict) return super.close();
    for (const handle of this.#statements) handle.deref()?.finalize();
    this.#statements.clear();
    try { super.close(true); }
    catch (error) {
      // A cleared weak reference can precede its native finalizer. Retry once at shutdown.
      if (!(error instanceof Error) || error.message !== "database is locked") throw error;
      Bun.gc(true);
      try { super.close(true); }
      catch (cause) {
        throw asBedrockError(cause, "DATABASE_CLOSE_FAILED", "Close active cursors and upgrade Bun before restarting.", this.filename);
      }
    }
  }
}

function writerClass() {
  const db = new Database(":memory:");
  const statement = db.prepare("SELECT 1");
  try {
    db.close(true);
    return Database;
  } catch {
    statement.finalize();
    db.close(true);
    return LegacyWriter;
  }
}

// Probe once, before the first real writer opens. Modern Bun keeps its native prepare and close paths.
let Writer: typeof Database | undefined;
export function openWriter(path: string): Database {
  Writer ??= writerClass();
  return new Writer(path, { create: true, strict: true });
}
