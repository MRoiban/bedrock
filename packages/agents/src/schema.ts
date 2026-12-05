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

export const schema = { runs };
