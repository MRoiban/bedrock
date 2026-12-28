import { eq } from "bedrock";
import type { FunctionContext } from "bedrock";
import type { ChannelId } from "./channels/types";
import { DEFAULT_QUIET, type QuietHours } from "./quiet";
import { settings, type Urgency } from "./schema";

export type RoutingPolicy = Record<Urgency, ChannelId[]>;
export const DEFAULT_ROUTING: RoutingPolicy = { high: ["ntfy", "poke"], normal: ["poke"], low: ["email"] };
export const DEFAULT_RETENTION = { bodyDays: 90, rowDays: 365 };
export type Retention = typeof DEFAULT_RETENTION;

type Db = FunctionContext["db"];
export function readSetting<T>(db: Db, key: string, fallback: T): T {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  return row ? row.value as T : fallback;
}
export function writeSetting(db: Db, key: string, value: unknown) {
  db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run();
}
export const readRouting = (db: Db) => readSetting(db, "routing", DEFAULT_ROUTING);
export const readRetention = (db: Db) => readSetting(db, "retention", DEFAULT_RETENTION);
export const readQuiet = (db: Db) => readSetting<QuietHours>(db, "quiet", DEFAULT_QUIET);

export const readOwnerName = (db: Db) => readSetting<string | null>(db, "ownerName", null);
