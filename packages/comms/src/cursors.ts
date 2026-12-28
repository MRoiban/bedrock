import { CommsError } from "./errors";
import { isUlid } from "./ids";

export const feedCursor = (sequence: number) => `in1_${Buffer.from(String(sequence)).toString("base64url")}`;

/** Versioned opaque cursors; legacy public reply IDs remain accepted. */
export function parseFeedCursor(cursor: string | null): { sequence?: number; legacyId?: string } {
  if (cursor === null) return {};
  if (isUlid(cursor)) return { legacyId: cursor };
  if (/^in1_[A-Za-z0-9_-]{1,24}$/.test(cursor)) {
    const sequence = Number(Buffer.from(cursor.slice(4), "base64url").toString());
    if (Number.isSafeInteger(sequence) && sequence > 0 && feedCursor(sequence) === cursor) return { sequence };
  }
  throw new CommsError("INVALID_ARGS", "Invalid cursor.", "Set cursor to the next_cursor returned by this endpoint, or omit cursor to start again.", 400);
}
