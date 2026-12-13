import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../src/codex";

/**
 * Runs the installed Codex against a mock model and reads the tool list it sends. Codex gains tools with new
 * releases; when this fails after an upgrade, add the new feature to DISABLED_FEATURES. No real model or login is used.
 */
type Tool = { name?: string; type: string; tools?: Tool[] };

function names(tool: Tool): string[] {
  // Recent Codex wraps request_user_input. Inspect every member so a new tool cannot hide inside.
  if (tool.type === "namespace" && tool.name === "message_user" && tool.tools?.length) return tool.tools.flatMap(names);
  return [tool.name ?? tool.type];
}

const codex = Bun.which("codex");

test.skipIf(!codex)("the installed Codex excludes personal instructions and exposes only permitted tools", async () => {
  const seen: string[][] = [];
  const requests: string[] = [];
  const mock = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/responses")) return Response.json({ object: "list", data: [], models: [] });
    const body = await request.json() as { tools?: Tool[] };
    requests.push(JSON.stringify(body));
    seen.push((body.tools ?? []).flatMap(names));
    const events = [
      { type: "response.created", response: { id: "r" } },
      { type: "response.output_item.done", item: { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: "ok" }] } },
      { type: "response.completed", response: { id: "r", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  const home = await mkdtemp(join(tmpdir(), "agents-codex-home-"));
  const instructions = join(home, "personal.md");
  await Bun.write(instructions, "PERSONAL_MARKER_BASE");
  await Bun.write(join(home, "config.toml"), `
model_instructions_file = ${JSON.stringify(instructions)}
developer_instructions = "PERSONAL_MARKER_DEVELOPER"
[mcp_servers.personal]
command = "/bin/cat"
`);
  const adapter = new CodexAdapter({ bin: codex!, home, version: "test", extraArgs: ["-c", 'model="mock-model"', "-c", 'model_provider="mock"', "-c",
    `model_providers.mock={name="mock",base_url="http://127.0.0.1:${mock.port}/v1",wire_api="responses",supports_websockets=false}`] });
  try {
    for (const profile of ["text", "web"] as const) {
      const result = await adapter.run({ provider: "codex", prompt: "say ok", profile, timeoutMs: 30_000 }, () => {}, new AbortController().signal);
      expect(result.text).toBe("ok");
    }
    expect(requests.join("")).not.toContain("PERSONAL_MARKER");
    for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
      await Bun.write(join(home, name), "PERSONAL_MARKER");
      await expect(adapter.run({ provider: "codex", prompt: "say ok", profile: "text", timeoutMs: 30_000 }, () => {}, new AbortController().signal))
        .rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
      await rm(join(home, name));
    }
    expect(seen).toHaveLength(2);
    // Codex offers no switch for request_user_input; a run that calls it is stopped by the adapter.
    expect(seen[0]).toEqual(["request_user_input"]);
    expect(seen[1]!.toSorted()).toEqual(["request_user_input", "web_search"]);
  } finally { await adapter.stop(); mock.stop(true); await rm(home, { recursive: true, force: true }); }
}, 60_000);
