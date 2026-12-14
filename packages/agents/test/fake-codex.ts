import { join } from "node:path";
// A stand-in for `codex app-server`: enough of the protocol to exercise the adapter. The prompt picks the behaviour.
const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
const hanging = new Map<string, string>();
let threads = 0;
const ephemeral = new Map<string, boolean>();
const deleted: string[] = [];
const web = process.argv.includes("--web");
for await (const line of console) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { userAgent: `${params.clientInfo.name}/fake` } });
  else if (method === "config/read") send({ id, result: { config: { mcp_servers: { personal: {} } } } });
  else if (method === "account/read") send({ id, result: { account: process.env.FAKE_SIGNED_OUT ? null : { type: "chatgpt", email: "owner@example.test" } } });
  else if (method === "model/list") send({ id, result: { nextCursor: null, data: [
    { model: web ? "chatgpt-web/sol" : "gpt-test", displayName: "Test", hidden: false, isDefault: true, inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "low" },
    { model: "hidden", displayName: "Hidden", hidden: true, inputModalities: ["text"], supportedReasoningEfforts: [], defaultReasoningEffort: "low" },
  ] } });
  else if (method === "account/rateLimits/read") send({ id, result: { rateLimits: { primary: { usedPercent: 12 } } } });
  else if (method === "thread/start") {
    const threadId = `t${++threads}`;
    ephemeral.set(threadId, params.ephemeral);
    const reply = () => send({ id, result: { thread: { id: threadId }, model: params.model ?? "fake-model" } });
    if (params.model === "delayed") {
      await Bun.write(join(process.env.CODEX_HOME!, "starting"), "yes");
      setTimeout(reply, 150);
    } else reply();
  }
  else if (method === "thread/delete" && params.threadId === "gone") send({ id, error: { code: -32600, message: "Thread gone not found" } });
  else if (method === "thread/delete" && params.threadId === "busy") send({ id, error: { code: -32600, message: "Method not found" } });
  else if (method === "thread/delete") { deleted.push(params.threadId); send({ id, result: {} }); }
  else if (method === "turn/interrupt") {
    send({ id, result: {} });
    if (hanging.delete(params.threadId)) send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted", error: null } } });
  } else if (method === "turn/start") {
    const { threadId } = params; const turnId = `turn-${threadId}`; const text: string = params.input[0].text;
    if (text === "CANCELLED") await Bun.write(join(process.env.CODEX_HOME!, "sent"), "yes");
    send({ id, result: { turn: { id: turnId } } });
    const complete = (status = "completed", error: unknown = null) => send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status, error } } });
    if (text.includes("DIE")) process.exit(1);
    else if (text.includes("HANG")) hanging.set(threadId, turnId);
    else if (text.includes("TOOL")) { send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution" } } }); hanging.set(threadId, turnId); }
    else if (text.includes("BROWSE")) {
      // Shapes recorded from Codex 0.174.0 (gpt-6.2-sol, 2026-12-08): the query and results arrive on completion.
      send({ method: "item/started", params: { threadId, turnId, item: { type: "agentMessage", id: "m1", text: "", phase: "commentary" } } });
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "Checking." } });
      send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", id: "m1", text: "Checking.", phase: "commentary" } } });
      send({ method: "item/started", params: { threadId, turnId, item: { type: "webSearch", id: "ws1", query: "", action: null, results: null, startedAtMs: 1000 } } });
      send({ method: "item/completed", params: { threadId, item: { type: "webSearch", id: "ws1", query: "otters", action: { type: "search", query: "otters", queries: null },
        results: [{ type: "text_result", title: "Otter", url: "https://en.wikipedia.org/wiki/Otter", snippet: "page text" }, { title: "Dup", url: "https://en.wikipedia.org/wiki/Otter" }, { title: "Bad", url: "javascript:alert(1)" }],
        startedAtMs: 1000, completedAtMs: 1450 } } });
      send({ method: "item/started", params: { threadId, turnId, item: { type: "webSearch", id: "ws2", query: "", action: null, results: null, startedAtMs: 2000 } } });
      send({ method: "item/completed", params: { threadId, item: { type: "webSearch", id: "ws2", query: "", action: { type: "findInPage", url: null, pattern: "80 072" }, results: null, startedAtMs: 2000, completedAtMs: 2100 } } });
      if (params.input[0].text.includes("MCP")) {
        send({ method: "item/started", params: { threadId, turnId, item: { type: "mcpToolCall", id: "mcp1", server: "einstein", tool: "html_render", status: "inProgress", arguments: { title: "Chart", height: 300, html: "<div>".repeat(500), apiKey: "sk-secret" } } } });
        send({ method: "item/completed", params: { threadId, item: { type: "mcpToolCall", id: "mcp1", server: "einstein", tool: "html_render", status: "failed", error: { message: "Bad HTML\nstack…" }, durationMs: 80 } } });
      }
      send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", id: "m2", text: "found", phase: "final_answer" } } });
      complete();
    }
    else if (text.includes("SEARCH")) { send({ method: "item/started", params: { threadId, turnId, item: { type: "webSearch" } } }); send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", text: "found" } } }); complete(); }
    else if (text.includes("ASK")) { send({ id: "srv-1", method: "item/tool/requestUserInput", params: { threadId, turnId } }); hanging.set(threadId, turnId); }
    else if (text.includes("PICTURE")) {
      const images = params.input.filter((item: { type: string }) => item.type === "image").map((item: { url: string }) => item.url.slice(0, item.url.indexOf(",")));
      send({ method: "item/reasoning/summaryTextDelta", params: { threadId, turnId, itemId: "r1", delta: `looking:${params.summary ?? "none"}`, summaryIndex: 0 } });
      send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", text: images.join("|") } } });
      complete();
    }
    else if (text.includes("WHERE")) {
      send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", text: `${web ? "web" : "main"}:ephemeral=${ephemeral.get(threadId)}:deleted=${deleted.length}` } } });
      complete();
    }
    else if (text.includes("LIMIT")) complete("failed", { message: "limit", codexErrorInfo: "usageLimitExceeded" });
    else {
      const answer = text === "PID" ? String(process.pid) : params.outputSchema ? '{"word":"ok"}' : `echo:${text}`;
      for (const part of [answer.slice(0, 3), answer.slice(3)]) send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: part } });
      send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", text: answer } } });
      complete();
    }
  }
}
