import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../src/codex";

/**
 * Runs the installed Codex against a mock model and reads the tool list it sends. Codex gains tools with new
 * releases; when this fails after an upgrade, add the new feature to DISABLED_FEATURES. No real model or login is used.
 */
const codex = Bun.which("codex");

test.skipIf(!codex)("the installed Codex sends no tools for a text run and only web search for a web run", async () => {
  const seen: string[][] = [];
  const mock = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/responses")) return Response.json({ object: "list", data: [], models: [] });
    const body = await request.json() as { tools?: { name?: string; type: string }[] };
    seen.push((body.tools ?? []).map(tool => tool.name ?? tool.type));
    const events = [
      { type: "response.created", response: { id: "r" } },
      { type: "response.output_item.done", item: { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: "ok" }] } },
      { type: "response.completed", response: { id: "r", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  const home = await mkdtemp(join(tmpdir(), "agents-codex-home-"));
  // A personal MCP server in the login's config must not reach a pebble's run.
  await Bun.write(join(home, "config.toml"), '[mcp_servers.personal]\ncommand = "/bin/cat"\n');
  const adapter = new CodexAdapter({ bin: codex!, home, version: "test", extraArgs: ["-c", 'model="mock-model"', "-c", 'model_provider="mock"', "-c",
    `model_providers.mock={name="mock",base_url="http://127.0.0.1:${mock.port}/v1",wire_api="responses",supports_websockets=false}`] });
  try {
    for (const profile of ["text", "web"] as const) {
      const result = await adapter.run({ provider: "codex", prompt: "say ok", profile, timeoutMs: 30_000 }, () => {}, new AbortController().signal);
      expect(result.text).toBe("ok");
    }
    // Codex offers no switch for request_user_input; a run that calls it is stopped by the adapter.
    expect(seen[0]).toEqual(["request_user_input"]);
    expect(seen[1]!.toSorted()).toEqual(["request_user_input", "web_search"]);
  } finally { await adapter.stop(); mock.stop(true); await rm(home, { recursive: true, force: true }); }
}, 60_000);
