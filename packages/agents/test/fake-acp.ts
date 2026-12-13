export {};
// A stand-in for an ACP agent such as `agy acp`.
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
for await (const line of console) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "9.9.9" }, agentCapabilities: { promptCapabilities: { image: !process.env.FAKE_NO_IMAGES } }, seen: params.clientInfo.name } });
  else if (method === "session/new") process.env.FAKE_SIGNED_OUT ? send({ id, error: { code: -32000, message: "Authentication required" } }) : send({ id, result: { sessionId: "s1" } });
  else if (method === "session/set_model") send({ id, result: {} });
  else if (method === "session/prompt") {
    const text: string = params.prompt.at(-1).text;
    if (text.includes("PICTURE")) {
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: params.prompt.slice(0, -1).map((block: { type: string; mimeType: string }) => `${block.type}:${block.mimeType}`).join("|") } } } });
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    const update = (value: object) => send({ method: "session/update", params: { sessionId: "s1", update: value } });
    if (text.includes("HANG")) continue;
    if (text.includes("TOOL")) { update({ sessionUpdate: "tool_call", title: "Run ls", kind: "execute" }); continue; }
    if (text.includes("PERMISSION")) send({ id: "p1", method: "session/request_permission", params: { sessionId: "s1", options: [] } });
    const answer = text.includes("JSON Schema") ? '```json\n{"word":"ok"}\n```' : `echo:${text}`;
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
