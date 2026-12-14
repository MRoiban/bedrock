import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAdapter } from "../src/acp";
import { ClaudeAdapter } from "../src/claude";
import { CodexAdapter, CodexRoutes, DISABLED_FEATURES, threadConfig } from "../src/codex";
import type { Adapter, Provider, RunEvent, RunRequest } from "../src/types";

const fake = (name: string) => [join(import.meta.dir, name)];
const home = await mkdtemp(join(tmpdir(), "fake-codex-"));
afterAll(() => rm(home, { recursive: true, force: true }));
const fakeCodex = () => new CodexAdapter({ bin: process.execPath, prefixArgs: fake("fake-codex.ts"), version: "test", home });
const acp = (env?: Record<string, string>) => { Object.assign(process.env, env); return new AcpAdapter({ provider: "antigravity", label: "Antigravity", command: process.execPath, args: fake("fake-acp.ts"), version: "test", signIn: "Sign in." }); };

async function run(adapter: Adapter, provider: Provider, request: Partial<RunRequest>, signal = new AbortController().signal) {
  const events: RunEvent[] = [];
  try { return { events, result: await adapter.run({ provider, prompt: "hi", profile: "text", timeoutMs: 5000, ...request }, event => events.push(event), signal) }; }
  catch (error) { return { events, error: error as Error & { code: string } }; }
}

test("codex: streams text, returns schema answers and registers as Bedrock", async () => {
  const adapter = fakeCodex();
  try {
    expect(await adapter.status()).toMatchObject({ available: true, account: "owner@example.test" });
    const plain = await run(adapter, "codex", { prompt: "hello" });
    expect(plain.result).toEqual({ text: "echo:hello", model: "fake-model" });
    expect(plain.events.map(event => event.type === "text" ? event.text : "").join("")).toBe("echo:hello");
    expect((await run(adapter, "codex", { schema: { type: "object" }, model: "m1" })).result).toEqual({ text: '{"word":"ok"}', value: { word: "ok" }, model: "m1" });
  } finally { await adapter.stop(); }
});

test("codex: a text run that reaches for a tool is stopped; web runs may search", async () => {
  const adapter = fakeCodex();
  try {
    expect((await run(adapter, "codex", { prompt: "TOOL" })).error?.code).toBe("AGENT_PROFILE_VIOLATION");
    expect((await run(adapter, "codex", { prompt: "ASK" })).error?.code).toBe("AGENT_PROFILE_VIOLATION");
    expect((await run(adapter, "codex", { prompt: "SEARCH" })).error?.code).toBe("AGENT_PROFILE_VIOLATION");
    const web = await run(adapter, "codex", { prompt: "SEARCH", profile: "web" });
    expect(web.result?.text).toBe("found");
    expect(web.events).toContainEqual({ type: "tool", name: "webSearch" });
    expect((await run(adapter, "codex", { prompt: "LIMIT" })).error?.code).toBe("AGENT_RATE_LIMITED");
  } finally { await adapter.stop(); }
});

test("codex: tool calls carry ids, what they did once done, and commentary is marked", async () => {
  const adapter = fakeCodex();
  try {
    const web = await run(adapter, "codex", { prompt: "BROWSE MCP", profile: "web", mcpServers: { einstein: { url: "http://127.0.0.1:4321/mcp" } } });
    expect(web.result?.text).toBe("found");
    expect(web.events).toEqual([
      { type: "text", text: "Checking.", commentary: true },
      { type: "tool", name: "webSearch", id: "ws1" },
      { type: "tool_done", id: "ws1", ok: true, durationMs: 450, input: { kind: "search", query: "otters" }, sources: [{ title: "Otter", url: "https://en.wikipedia.org/wiki/Otter" }], summary: "1 result" },
      { type: "tool", name: "webSearch", id: "ws2" },
      { type: "tool_done", id: "ws2", ok: true, durationMs: 100, input: { kind: "find", pattern: "80 072" } },
      // Arguments keep small scalars only: no HTML, no key.
      { type: "tool", name: "einstein:html_render", id: "mcp1", input: { kind: "mcp", server: "einstein", tool: "html_render", args: { title: "Chart", height: 300 } } },
      { type: "tool_done", id: "mcp1", ok: false, durationMs: 80, summary: "Bad HTML" },
    ]);
  } finally { await adapter.stop(); }
});

test("claude: tool calls carry ids and inputs; results end them with sources, status or a failure line", async () => {
  const messages = (list: object[]) => (() => (async function* () { yield* list; })()) as any;
  const adapter = new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "assistant", message: { content: [
      { type: "tool_use", id: "s1", name: "WebSearch", input: { query: "otters", mode: "standard" } },
      { type: "tool_use", id: "f1", name: "WebFetch", input: { url: "https://user:pw@example.com/a?token=abc&x=1", prompt: "What is it?" } },
    ] } },
    // Shapes recorded from the Agent SDK 0.3.337 (2026-12-08): one user message per result, with tool_use_result.
    { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "s1", content: "Links: …" }] },
      tool_use_result: { query: "otters", results: [{ tool_use_id: "srv", content: [{ title: "Otter", url: "https://en.wikipedia.org/wiki/Otter" }] }, "a summary"], durationSeconds: 1.5 } },
    { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "f1", is_error: true, content: [{ type: "text", text: "Fetch failed: 403 Bearer abcdefghijkl" }] }] } },
    // The API's own web tools: allowed with the web profile, results in the assistant message.
    { type: "assistant", message: { content: [
      { type: "server_tool_use", id: "srv1", name: "web_search", input: { query: "sea otters" } },
      { type: "web_search_tool_result", tool_use_id: "srv1", content: [{ type: "web_search_result", title: "Sea otter", url: "https://example.org/sea", encrypted_content: "x" }] },
    ] } },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ]) });
  const res = await run(adapter, "claude", { profile: "web" });
  expect(res.result?.text).toBe("done");
  const events = res.events.map(event => event.type === "tool_done" && event.id === "f1" ? { ...event, durationMs: 0 } : event);
  expect(events).toEqual([
    { type: "tool", name: "WebSearch", id: "s1", input: { kind: "search", query: "otters" } },
    { type: "tool", name: "WebFetch", id: "f1", input: { kind: "fetch", url: "https://example.com/a?token=%E2%80%A6&x=1" } },
    { type: "tool_done", id: "s1", ok: true, durationMs: 1500, sources: [{ title: "Otter", url: "https://en.wikipedia.org/wiki/Otter" }], summary: "1 result" },
    { type: "tool_done", id: "f1", ok: false, durationMs: 0, summary: "Fetch failed: 403 Bearer …" },
    { type: "tool", name: "web_search", id: "srv1", input: { kind: "search", query: "sea otters" } },
    expect.objectContaining({ type: "tool_done", id: "srv1", ok: true, sources: [{ title: "Sea otter", url: "https://example.org/sea" }], summary: "1 result" }),
  ]);
  // The text profile still refuses the API's web tools.
  expect((await run(new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "assistant", message: { content: [{ type: "server_tool_use", id: "srv1", name: "web_search", input: { query: "x" } }] } },
    { type: "result", subtype: "success", is_error: false, result: "nope" },
  ]) }), "claude", {})).error?.code).toBe("AGENT_PROFILE_VIOLATION");
});

test("codex: cancel interrupts the turn, and a dead runtime is replaced", async () => {
  const adapter = fakeCodex();
  try {
    const stop = new AbortController();
    const pending = run(adapter, "codex", { prompt: "HANG" }, stop.signal);
    await Bun.sleep(300);
    stop.abort();
    expect((await pending).error?.code).toBe("AGENT_CANCELLED");
    expect((await run(adapter, "codex", { prompt: "DIE" })).error?.code).toBe("AGENT_INTERRUPTED");
    expect((await run(adapter, "codex", { prompt: "again" })).result?.text).toBe("echo:again");
  } finally { await adapter.stop(); }
});

test("codex: thread config turns off every tool feature and the login's own MCP servers", () => {
  const text = threadConfig("text", ["personal"]);
  expect(text.web_search).toBe("disabled");
  expect(Object.keys(text.features)).toEqual(DISABLED_FEATURES);
  expect(Object.values(text.features).every(value => value === false)).toBe(true);
  expect(text.mcp_servers).toEqual({ personal: { enabled: false } });
  expect(threadConfig("web", []).web_search).toBe("live");
  const withMcp = threadConfig("text", ["personal"], { einstein: { url: "http://127.0.0.1:4321/mcp", headers: { Authorization: "Bearer tok" } } });
  expect(withMcp.mcp_servers).toEqual({
    personal: { enabled: false },
    einstein: { url: "http://127.0.0.1:4321/mcp", http_headers: { Authorization: "Bearer tok" }, enabled: true },
  });
});

test("claude: forwards per-run HTTP mcpServers and only allows tools from those servers", async () => {
  let seen: any;
  const messages = (list: object[]) => ((input: any) => { seen = input.options; return (async function* () { yield* list; })(); }) as any;
  const adapter = new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__einstein__html_render" }] } },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ]) });
  const res = await run(adapter, "claude", {
    mcpServers: { einstein: { url: "http://127.0.0.1:4321/mcp", headers: { Authorization: "Bearer tok" } } },
  });
  expect(res.result?.text).toBe("done");
  expect(res.events).toEqual([{ type: "tool", name: "mcp__einstein__html_render", input: { kind: "mcp", server: "einstein", tool: "html_render" } }]);
  expect(seen.mcpServers).toEqual({ einstein: { type: "http", url: "http://127.0.0.1:4321/mcp", headers: { Authorization: "Bearer tok" } } });
  expect(seen.allowedTools).toEqual(["mcp__einstein__*"]);
  expect(await seen.canUseTool("mcp__einstein__html_preview")).toMatchObject({ behavior: "allow" });
  expect(await seen.canUseTool("mcp__other__tool")).toMatchObject({ behavior: "deny" });
  expect(await seen.canUseTool("Bash")).toMatchObject({ behavior: "deny" });

  const foreign = new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__other__tool" }] } },
    { type: "result", subtype: "success", is_error: false, result: "nope" },
  ]) });
  expect((await run(foreign, "claude", { mcpServers: { einstein: { url: "http://127.0.0.1:4321/mcp" } } })).error?.code).toBe("AGENT_PROFILE_VIOLATION");
});

test("acp: answers, schema answers, sign-in and the limits of the text profile", async () => {
  expect(await acp().status()).toEqual({ available: true, version: "9.9.9" });
  expect((await run(acp(), "antigravity", { prompt: "hello" })).result).toEqual({ text: "echo:hello", model: null });
  expect((await run(acp(), "antigravity", { schema: { type: "object" } })).result?.value).toEqual({ word: "ok" });
  expect((await run(acp(), "antigravity", { prompt: "PERMISSION" })).result?.text).toBe("echo:PERMISSION");
  expect((await run(acp(), "antigravity", { prompt: "TOOL" })).error?.code).toBe("AGENT_PROFILE_VIOLATION");
  expect((await run(acp(), "antigravity", { profile: "web" })).error?.code).toBe("AGENT_PROFILE_UNSUPPORTED");
  const stop = new AbortController();
  const pending = run(acp(), "antigravity", { prompt: "HANG" }, stop.signal);
  await Bun.sleep(300);
  stop.abort();
  expect((await pending).error?.code).toBe("AGENT_CANCELLED");
  try {
    expect((await run(acp({ FAKE_SIGNED_OUT: "1" }), "antigravity", {})).error?.code).toBe("AGENT_SIGNED_OUT");
    expect((await acp().status()).available).toBe(false);
  } finally { delete process.env.FAKE_SIGNED_OUT; }
  const missing = new AcpAdapter({ provider: "antigravity", label: "Antigravity", command: undefined, args: [], version: "test", signIn: "" });
  expect((await run(missing, "antigravity", {})).error?.code).toBe("AGENT_UNAVAILABLE");
}, 30_000);

test("claude: runs through the Agent SDK with no tools, settings or MCP servers", async () => {
  let seen: any;
  const messages = (list: object[]) => ((input: any) => { seen = input.options; return (async function* () { yield* list; })(); }) as any;
  const ok = new ClaudeAdapter({ bin: process.execPath, query: messages([
    { type: "system", subtype: "init", model: "claude-test" },
    { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "he" } } },
    { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } },
    { type: "result", subtype: "success", is_error: false, result: "hello", structured_output: { word: "ok" } },
  ]) });
  const answered = await run(ok, "claude", { schema: { type: "object" } });
  expect(answered.result).toEqual({ text: "hello", model: "claude-test", value: { word: "ok" } });
  expect(answered.events).toEqual([{ type: "text", text: "he" }]);
  expect(seen).toMatchObject({ tools: [], allowedTools: [], permissionMode: "dontAsk", settingSources: [], mcpServers: {}, strictMcpConfig: true, persistSession: false, pathToClaudeCodeExecutable: process.execPath, systemPrompt: { type: "preset", preset: "claude_code" } });
  expect(await seen.canUseTool("Bash")).toMatchObject({ behavior: "deny" });
  expect(Object.keys(seen.env).some(key => key.startsWith("AGENTS_") || key.startsWith("BEDROCK_"))).toBe(false);

  const malformed = new ClaudeAdapter({ bin: process.execPath, query: messages([
    { type: "result", subtype: "success", is_error: false, result: "not structured" },
  ]) });
  expect((await run(malformed, "claude", { schema: { type: "object" } })).error?.code).toBe("AGENT_BAD_OUTPUT");

  const tool = new ClaudeAdapter({ bin: process.execPath, query: messages([
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ]) });
  expect((await run(tool, "claude", {})).error?.code).toBe("AGENT_PROFILE_VIOLATION");
  const web = await run(new ClaudeAdapter({ bin: process.execPath, query: messages([
    { type: "assistant", message: { content: [{ type: "tool_use", name: "WebSearch" }] } },
    { type: "result", subtype: "success", is_error: false, result: "found" },
  ]) }), "claude", { profile: "web" });
  expect(web.result?.text).toBe("found");
  expect(seen.tools).toEqual(["WebSearch", "WebFetch"]);
  const failed = new ClaudeAdapter({ bin: process.execPath, query: messages([{ type: "result", subtype: "error_during_execution", is_error: true }]) });
  expect((await run(failed, "claude", {})).error?.code).toBe("AGENT_FAILED");
});

test("codex: cancelling during thread/start never sends the prompt", async () => {
  const adapter = new CodexAdapter({ bin: process.execPath, prefixArgs: fake("fake-codex.ts"), version: "test", home, keepThreads: true });
  const controller = new AbortController();
  try {
    const pending = run(adapter, "codex", { model: "delayed", prompt: "CANCELLED" }, controller.signal);
    const starting = Bun.file(join(home, "starting"));
    for (let i = 0; i < 100 && !await starting.exists(); i++) await Bun.sleep(10);
    expect(await starting.exists()).toBe(true);
    controller.abort();
    expect((await pending).error?.code).toBe("AGENT_CANCELLED");
    await Bun.sleep(250);
    expect(await Bun.file(join(home, "sent")).exists()).toBe(false);
    expect((await run(adapter, "codex", { prompt: "WHERE" })).result?.text).toContain("deleted=1");
  } finally { await adapter.stop(); }
});

test("codex: recycle waits for starters and blocks new admission even under continuous load", async () => {
  const adapter = new CodexAdapter({ bin: process.execPath, prefixArgs: fake("fake-codex.ts"), version: "test", home, recycleAfter: 2 });
  const held = new AbortController();
  const pid = async (model?: string) => (await run(adapter, "codex", { prompt: "PID", ...(model ? { model } : {}) })).result?.text;
  try {
    const [first, delayed, next] = await Promise.all([pid(), pid("delayed"), pid()]);
    expect(first).toBeDefined();
    expect(delayed).toBe(first);
    expect(next).toBeDefined();
    expect(next).not.toBe(first);

    const ongoing = run(adapter, "codex", { prompt: "HANG" }, held.signal);
    const waiting = pid();
    const cancelled = await run(adapter, "codex", {}, AbortSignal.timeout(100));
    expect(cancelled.error?.code).toBe("AGENT_CANCELLED");
    held.abort();
    expect((await ongoing).error?.code).toBe("AGENT_CANCELLED");
    const fresh = await waiting;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(next);
  } finally { held.abort(); await adapter.stop(); }
}, 30_000);

const PNG = { mime: "image/png" as const, data: "iVBORw0KGgo=" };
const JPEG = { mime: "image/jpeg" as const, data: "/9j/4AAQ" };

test("images reach every vendor in its own shape, and reasoning streams as its own event", async () => {
  const codex = fakeCodex();
  try {
    const seen = await run(codex, "codex", { prompt: "PICTURE", images: [PNG, JPEG], reasoning: true });
    expect(seen.result?.text).toBe("data:image/png;base64|data:image/jpeg;base64");
    expect(seen.events).toContainEqual({ type: "reasoning", text: "looking:auto" });
    expect((await run(codex, "codex", { prompt: "PICTURE" })).events).toContainEqual({ type: "reasoning", text: "looking:none" });
  } finally { await codex.stop(); }

  expect((await run(acp(), "antigravity", { prompt: "PICTURE", images: [PNG, JPEG] })).result?.text).toBe("image:image/png|image:image/jpeg");
  try {
    expect((await run(acp({ FAKE_NO_IMAGES: "1" }), "antigravity", { prompt: "PICTURE", images: [PNG] })).error?.code).toBe("AGENT_IMAGES_UNSUPPORTED");
  } finally { delete process.env.FAKE_NO_IMAGES; }

  let prompt: any;
  let options: any;
  const claude = new ClaudeAdapter({ bin: "/bin/true", query: ((input: any) => { prompt = input.prompt; options = input.options; return (async function* () {
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } } };
    yield { type: "result", subtype: "success", is_error: false, result: "a cat" };
  })(); }) as any });
  const described = await run(claude, "claude", { prompt: "what is this?", images: [PNG] });
  expect(described.result?.text).toBe("a cat");
  expect(described.events).toEqual([{ type: "reasoning", text: "hmm" }]);
  const sent: any[] = [];
  for await (const message of prompt) sent.push(message);
  expect(sent).toHaveLength(1);
  expect(sent[0].message.content).toEqual([
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.data } },
    { type: "text", text: "what is this?" },
  ]);
  expect(options.thinking).toBeUndefined();
  await run(claude, "claude", { prompt: "plain", reasoning: true });
  expect(prompt).toBe("plain");
  expect(options.thinking).toEqual({ type: "adaptive", display: "summarized" });
}, 30_000);

test("codex lists visible models, and chatgpt-web models run in the Web home, which keeps its threads", async () => {
  const web = new CodexAdapter({ bin: process.execPath, prefixArgs: [...fake("fake-codex.ts"), "--web"], home, version: "test", keepThreads: true });
  const routes = new CodexRoutes(fakeCodex(), web);
  try {
    expect(await routes.models()).toEqual([
      { id: "gpt-test", name: "Test", efforts: ["low", "high"], defaultEffort: "low", images: true, default: true },
      { id: "chatgpt-web/sol", name: "Test", efforts: ["low", "high"], defaultEffort: "low", images: true, default: false },
    ]);
    expect((await run(routes, "codex", { prompt: "WHERE" })).result?.text).toBe("main:ephemeral=true:deleted=0");
    expect((await run(routes, "codex", { prompt: "WHERE", model: "chatgpt-web/sol" })).result?.text).toBe("web:ephemeral=false:deleted=0");
    // The kept thread is deleted after its run: the next run sees one deletion.
    expect((await run(routes, "codex", { prompt: "WHERE", model: "chatgpt-web/sol" })).result?.text).toBe("web:ephemeral=false:deleted=1");
    expect((await run(new CodexRoutes(fakeCodex()), "codex", { prompt: "WHERE", model: "chatgpt-web/sol" })).error?.code).toBe("AGENT_MODEL_UNAVAILABLE");
  } finally { await routes.stop(); }
}, 30_000);

test("claude lists models from a session that is never prompted", async () => {
  let prompted = false;
  const adapter = new ClaudeAdapter({ bin: "/bin/true", query: ((input: any) => {
    void (async () => { for await (const _ of input.prompt) prompted = true; })();
    return { supportedModels: async () => [
      { value: "default", displayName: "Default", description: "Recommended", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
      { value: "haiku", displayName: "Haiku", description: "Fast" },
    ] };
  }) as any });
  expect(await adapter.models()).toEqual([
    { id: "default", name: "Default", description: "Recommended", efforts: ["low", "high"], images: true, default: true },
    { id: "haiku", name: "Haiku", description: "Fast", efforts: [], images: true },
  ]);
  expect(prompted).toBe(false);
});

test("stopping during Claude discovery aborts and closes a pending SDK query", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  let closes = 0;
  const adapter = new ClaudeAdapter({ bin: "/bin/true", query: ((input: any) => {
    started.resolve(input.options.abortController.signal);
    return { supportedModels: () => new Promise(() => {}), close: () => closes++ };
  }) as any });
  const result = adapter.models().then(() => "listed", () => "aborted");
  const signal = await started.promise;
  await adapter.stop();
  expect(await result).toBe("aborted");
  expect(signal.aborted).toBe(true);
  expect(closes).toBe(1);
});

test("Claude cleanup preserves project notes, rejects unsafe records and handles trailing slashes", async () => {
  const { forgetClaudeSession } = await import("../src/claude");
  const { mkdtemp, mkdir, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "fake-projects-"));
  const dir = join(root, resolve("/work").replace(/[^a-zA-Z0-9]/g, "-"));
  try {
    await mkdir(join(dir, "owned"), { recursive: true });
    await Bun.write(join(dir, "owned.jsonl"), "log");
    await Bun.write(join(dir, "notes"), "keep");
    for (const [path, id] of [["", "owned"], ["/work", "../other"], ["relative", "owned"]] as const) {
      await expect(forgetClaudeSession(root, path, id)).rejects.toMatchObject({ code: "INVALID_AGENT_RUN" });
    }
    await symlink(dir, join(root, resolve("/link").replace(/[^a-zA-Z0-9]/g, "-")), "junction");
    await expect(forgetClaudeSession(root, "/link", "owned")).rejects.toMatchObject({ code: "INVALID_AGENT_RUN" });
    expect(await Bun.file(join(dir, "owned.jsonl")).exists()).toBe(true);
    await forgetClaudeSession(root, "/work/", "owned");
    await forgetClaudeSession(root, "/work", "owned");
    expect(await Bun.file(join(dir, "owned.jsonl")).exists()).toBe(false);
    expect(await Bun.file(join(dir, "notes")).text()).toBe("keep");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex only accepts a missing-thread confirmation for the requested id", async () => {
  const routes = new CodexRoutes(fakeCodex());
  try {
    await routes.forget("gone", "/example", "");
    await expect(routes.forget("busy", "/example", "")).rejects.toMatchObject({ code: "AGENT_FAILED" });
  } finally { await routes.stop(); }
});
