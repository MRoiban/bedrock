import { index, integer, sqliteTable, text } from "bedrock";

/** One row per run, kept 30 days: who asked, what for, how it ended. Prompts and answers are never stored. */
export const runs = sqliteTable("runs", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  caller: text("caller").notNull(),
  provider: text("provider").notNull(),
  profile: text("profile").notNull(),
  model: text("model"),
  outcome: text("outcome").notNull(),
  waitMs: integer("wait_ms").notNull(),
  runMs: integer("run_ms").notNull(),
  createdAt: integer("created_at").notNull(),
}, table => [index("runs_created_at").on(table.createdAt)]);

/**
 * Agent sessions this provider made (agent profile), so they can be deleted once idle: a day after their caller's
 * own clock (Einstein keeps a chat's folder 24 h), with a margin. A fork names the session it came from; a session
 * is deleted only after every fork of it (Codex refuses otherwise).
 */
export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  caller: text("caller").notNull(),
  workspace: text("workspace").notNull(),
  parent: text("parent"),
  // null predates routing records, "" means the ordinary Codex default.
  codexModel: text("codex_model"),
  cleanupAt: integer("cleanup_at"),
  retryAt: integer("retry_at"),
  lastUsedAt: integer("last_used_at").notNull(),
}, table => [index("sessions_last_used_at").on(table.lastUsedAt), index("sessions_parent").on(table.parent)]);

export const schema = { runs, sessions };
