import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAdapter } from "../src/acp";
import { ClaudeAdapter } from "../src/claude";
import { CodexAdapter, DISABLED_FEATURES, threadConfig } from "../src/codex";
import type { Adapter, Provider, RunEvent, RunRequest } from "../src/types";

const fake = (name: string) => [join(import.meta.dir, name)];
// The adapter runs `<bin> app-server`; a wrapper script lets Bun stand in for the binary.
const home = await mkdtemp(join(tmpdir(), "fake-codex-"));
afterAll(() => rm(home, { recursive: true, force: true }));
const codexBin = join(home, "fake-codex.sh");
await Bun.write(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fake-codex.ts")}"\n`);
await Bun.spawn(["chmod", "+x", codexBin]).exited;
const fakeCodex = () => new CodexAdapter({ bin: codexBin, version: "test", home });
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
  const ok = new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "system", subtype: "init", model: "claude-test" },
    { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "he" } } },
    { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } },
    { type: "result", subtype: "success", is_error: false, result: "hello", structured_output: { word: "ok" } },
  ]) });
  const answered = await run(ok, "claude", { schema: { type: "object" } });
  expect(answered.result).toEqual({ text: "hello", model: "claude-test", value: { word: "ok" } });
  expect(answered.events).toEqual([{ type: "text", text: "he" }]);
  expect(seen).toMatchObject({ tools: [], allowedTools: [], permissionMode: "dontAsk", settingSources: [], mcpServers: {}, strictMcpConfig: true, persistSession: false, pathToClaudeCodeExecutable: "/bin/true", systemPrompt: { type: "preset", preset: "claude_code" } });
  expect(await seen.canUseTool("Bash")).toMatchObject({ behavior: "deny" });
  expect(Object.keys(seen.env).some(key => key.startsWith("AGENTS_") || key.startsWith("BEDROCK_"))).toBe(false);

  const malformed = new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "result", subtype: "success", is_error: false, result: "not structured" },
  ]) });
  expect((await run(malformed, "claude", { schema: { type: "object" } })).error?.code).toBe("AGENT_BAD_OUTPUT");

  const tool = new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ]) });
  expect((await run(tool, "claude", {})).error?.code).toBe("AGENT_PROFILE_VIOLATION");
  const web = await run(new ClaudeAdapter({ bin: "/bin/true", query: messages([
    { type: "assistant", message: { content: [{ type: "tool_use", name: "WebSearch" }] } },
    { type: "result", subtype: "success", is_error: false, result: "found" },
  ]) }), "claude", { profile: "web" });
  expect(web.result?.text).toBe("found");
  expect(seen.tools).toEqual(["WebSearch", "WebFetch"]);
  const failed = new ClaudeAdapter({ bin: "/bin/true", query: messages([{ type: "result", subtype: "error_during_execution", is_error: true }]) });
  expect((await run(failed, "claude", {})).error?.code).toBe("AGENT_FAILED");
});

test("codex: cancelling during thread/start never sends the prompt", async () => {
  const adapter = fakeCodex();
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
  } finally { await adapter.stop(); }
});

test("codex: recycle waits for starters and blocks new admission even under continuous load", async () => {
  const adapter = new CodexAdapter({ bin: codexBin, version: "test", home, recycleAfter: 2 });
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
});
