import { expect, test } from "bun:test";
import { IssueStore } from "./store";

const report = { pebble: "notes", title: "Saving fails", description: "HTTP 500 on save", hypothesis: null };

test("identical open reports are filed once, and a fixed one can be reported again", () => {
  let now = 1000;
  const store = new IssueStore(":memory:", () => now);
  const first = store.create(report);
  expect(first).toEqual({ ...report, id: 1, state: "open", created_at: 1000, fixed_at: null, created: true });
  now = 2000;
  expect(store.create(report)).toEqual({ ...first, created: false });
  // Another pebble, or a new suspected cause, is a different report.
  expect(store.create({ ...report, pebble: "chat" }).id).toBe(2);
  expect(store.create({ ...report, hypothesis: "Full disk" }).id).toBe(3);
  expect(store.fix(1)).toMatchObject({ state: "fixed", fixed_at: 2000 });
  now = 3000;
  expect(store.fix(1).fixed_at).toBe(2000);
  expect(store.create(report)).toMatchObject({ id: 4, created: true });
  expect(() => store.fix(99)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  store.close();
});

test("lists page newest first and filter by pebble and state without details", () => {
  const store = new IssueStore(":memory:");
  for (let i = 1; i <= 205; i++) store.create({ ...report, pebble: i % 2 ? "notes" : "chat", title: `Issue ${i}` });
  store.fix(205);
  const seen: number[] = [];
  let cursor: number | null = null;
  do {
    const page = store.list({ pebbles: null, state: "open", cursor });
    seen.push(...page.issues.map(issue => issue.id));
    cursor = page.cursor;
  } while (cursor !== null);
  expect(seen).toEqual(Array.from({ length: 204 }, (_, i) => 204 - i));
  expect(store.list({ pebbles: ["notes"], state: "fixed", cursor: null }).issues).toEqual([
    { id: 205, pebble: "notes", title: "Issue 205", state: "fixed", created_at: expect.any(Number), fixed_at: expect.any(Number) },
  ]);
  expect(store.list({ pebbles: ["chat"], state: "all", cursor: 5 }).issues.map(issue => issue.id)).toEqual([4, 2]);
  expect(store.list({ pebbles: [], state: "all", cursor: null })).toEqual({ issues: [], cursor: null });
  expect(store.pebbles().sort()).toEqual(["chat", "notes"]);
  store.close();
});
