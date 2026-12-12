import { join } from "node:path";
// A stand-in for `codex app-server`: enough of the protocol to exercise the adapter. The prompt picks the behaviour.
const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
const hanging = new Map<string, string>();
let threads = 0;
for await (const line of console) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { userAgent: `${params.clientInfo.name}/fake` } });
  else if (method === "config/read") send({ id, result: { config: { mcp_servers: { personal: {} } } } });
  else if (method === "account/read") send({ id, result: { account: process.env.FAKE_SIGNED_OUT ? null : { type: "chatgpt", email: "owner@example.test" } } });
  else if (method === "account/rateLimits/read") send({ id, result: { rateLimits: { primary: { usedPercent: 12 } } } });
  else if (method === "thread/start") {
    const threadId = `t${++threads}`;
    const reply = () => send({ id, result: { thread: { id: threadId }, model: params.model ?? "fake-model" } });
    if (params.model === "delayed") {
      await Bun.write(join(process.env.CODEX_HOME!, "starting"), "yes");
      setTimeout(reply, 150);
    } else reply();
  }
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
    else if (text.includes("SEARCH")) { send({ method: "item/started", params: { threadId, turnId, item: { type: "webSearch" } } }); send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", text: "found" } } }); complete(); }
    else if (text.includes("ASK")) { send({ id: "srv-1", method: "item/tool/requestUserInput", params: { threadId, turnId } }); hanging.set(threadId, turnId); }
    else if (text.includes("LIMIT")) complete("failed", { message: "limit", codexErrorInfo: "usageLimitExceeded" });
    else {
      const answer = text === "PID" ? String(process.pid) : params.outputSchema ? '{"word":"ok"}' : `echo:${text}`;
      for (const part of [answer.slice(0, 3), answer.slice(3)]) send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: part } });
      send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", text: answer } } });
      complete();
    }
  }
}
