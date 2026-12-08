import { expect, test } from "bun:test";
import { claudeInput, cleanSources, cleanUrl, codexWebInput, failureSummary, redact, summarizeArgs } from "./tool-events";

test("addresses lose credentials and secret query values; only http(s) passes", () => {
  expect(cleanUrl("https://user:pw@example.com/a?token=abc&page=2")).toBe("https://example.com/a?token=%E2%80%A6&page=2");
  expect(cleanUrl("javascript:alert(1)")).toBeUndefined();
  expect(cleanUrl("file:///etc/passwd")).toBeUndefined();
  expect(cleanUrl(`https://example.com/${"a".repeat(3000)}`)).toBeUndefined();
});

test("MCP arguments keep a few small scalars: never HTML, files or secrets", () => {
  const html = "<div>".repeat(110_000); // ~512 KB, the size Einstein's html_render accepts
  expect(summarizeArgs({ title: "Growth", height: 420, html, apiKey: "sk-123", Authorization: "Bearer x", ok: true, list: [1] })).toEqual({ title: "Growth", height: 420, ok: true });
  expect(summarizeArgs({ note: "x".repeat(2000) })).toBeUndefined();
  expect(summarizeArgs({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 })).toEqual({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 });
  expect(summarizeArgs({ link: "https://x.org/?key=1" })).toEqual({ link: "https://x.org/?key=%E2%80%A6" });
});

test("free text loses bearer tokens and keys", () => {
  expect(redact("Bearer abcdefghijklmnop failed for brk_live_12345678 and sk-proj-abcdefghij, token=xyz")).toBe("Bearer … failed for … and …, token=…");
  expect(failureSummary("Bad HTML\nat line 3")).toBe("Bad HTML");
});

test("sources are deduplicated, capped and titled", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ title: `T${i}`, url: `https://example.org/${i}` }));
  expect(cleanSources(many)).toHaveLength(20);
  expect(cleanSources([{ url: "https://example.org/x" }, { title: "Again", url: "https://example.org/x" }])).toEqual([{ title: "example.org", url: "https://example.org/x" }]);
  expect(cleanSources("nope")).toBeUndefined();
});

test("vendor inputs map to search, fetch, find and MCP", () => {
  expect(codexWebInput({ query: "", action: { type: "search", query: null, queries: ["a", "b"] } })).toEqual({ kind: "search", query: "a", queries: ["a", "b"] });
  expect(codexWebInput({ action: { type: "openPage", url: "https://example.org/p" } })).toEqual({ kind: "fetch", url: "https://example.org/p" });
  expect(codexWebInput({ action: { type: "findInPage", url: null, pattern: "80 072" } })).toEqual({ kind: "find", pattern: "80 072" });
  expect(codexWebInput({ query: "", action: null })).toBeUndefined();
  expect(claudeInput("WebFetch", { url: "https://example.org", prompt: "secret question" }, [])).toEqual({ kind: "fetch", url: "https://example.org/" });
  expect(claudeInput("mcp__my_app__do_thing", { id: 3 }, ["my_app"])).toEqual({ kind: "mcp", server: "my_app", tool: "do_thing", args: { id: 3 } });
  expect(claudeInput("Bash", { command: "ls -la" }, [])).toEqual({ kind: "command", command: "ls -la" });
  expect(claudeInput("Write", { file_path: "out/a.csv", content: "x" }, [])).toEqual({ kind: "file", path: "out/a.csv", action: "write" });
  expect(claudeInput("Skill", { name: "x" }, [])).toBeUndefined();
});
