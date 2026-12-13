import { expect, test } from "bun:test";
import { Runs } from "../src/runs";
import type { Adapter, ModelInfo, RunEvent, RunRequest } from "../src/types";

/**
 * Effort is checked against what the vendor lists for the model, so a new level needs no change here and a level
 * one vendor has never reaches another.
 */
const owner = "owner@example.test";
const model = (id: string, efforts: string[], more: Partial<ModelInfo> = {}): ModelInfo => ({ id, name: id, efforts, images: true, ...more });
const CODEX = [model("gpt", ["low", "medium", "high", "xhigh", "max", "ultra"], { default: true }), model("luna", ["low", "medium", "high"]), model("chatgpt-web/sol", ["medium", "high"], { default: false })];
const CLAUDE = [model("default", ["low", "medium", "high", "xhigh", "max"], { default: true }), model("haiku", [])];

/** Records each run it is given and counts how often its models are asked for. */
function vendor(list: () => Promise<ModelInfo[]>) {
  const seen: RunRequest[] = [];
  const asked = { times: 0 };
  const adapter: Adapter = {
    status: async () => ({ available: true }), stop: async () => {},
    models: () => { asked.times++; return list(); },
    run: async request => { seen.push(request); return { text: "ok", model: request.model ?? null }; },
  };
  return { adapter, seen, asked };
}

function provider(lists: { codex?: () => Promise<ModelInfo[]>; claude?: () => Promise<ModelInfo[]>; antigravity?: () => Promise<ModelInfo[]> } = {}, waitMs?: number) {
  const codex = vendor(lists.codex ?? (async () => CODEX));
  const claude = vendor(lists.claude ?? (async () => CLAUDE));
  const antigravity = vendor(lists.antigravity ?? (async () => []));
  const runs = new Runs({ codex: codex.adapter, claude: claude.adapter, antigravity: antigravity.adapter }, { codex: 2, claude: 2, antigravity: 2 }, owner, ...(waitMs === undefined ? [] : [waitMs]));
  const ask = async (body: Record<string, unknown>) => {
    const response = await runs.handle(new Request("http://agents.test/v1/runs", { method: "POST", body: JSON.stringify({ prompt: "x", actor: "job", ...body }) }), { user: { email: owner }, token: { name: "t" }, write: async () => {} } as never);
    if (response.status !== 200) return { status: response.status, ...(await response.json() as { error: { code: string; message: string; hint: string } }).error };
    const last = (await response.text()).trim().split("\n").map(line => JSON.parse(line) as RunEvent).at(-1)!;
    return { status: 200, code: last.type === "error" ? last.error.code : "ok", message: "" };
  };
  return { runs, ask, codex, claude, antigravity };
}

test("an effort the model does not list is refused before the vendor is asked", async () => {
  const { ask, codex, claude } = provider();
  const refused = await ask({ provider: "claude", effort: "ultra" });
  expect(refused).toMatchObject({ status: 400, code: "AGENT_EFFORT_UNSUPPORTED" });
  expect(refused.message).toContain("low, medium, high, xhigh, max");
  expect(await ask({ provider: "codex", model: "luna", effort: "ultra" })).toMatchObject({ status: 400, code: "AGENT_EFFORT_UNSUPPORTED" });
  expect(await ask({ provider: "codex", model: "chatgpt-web/sol", effort: "low" })).toMatchObject({ status: 400, code: "AGENT_EFFORT_UNSUPPORTED" });
  expect(claude.seen).toHaveLength(0);
  expect(codex.seen).toHaveLength(0);
});

test("an effort the model lists reaches the vendor unchanged", async () => {
  const { ask, codex, claude } = provider();
  expect(await ask({ provider: "codex", model: "gpt", effort: "ultra" })).toMatchObject({ code: "ok" });
  expect(await ask({ provider: "claude", model: "default", effort: "max" })).toMatchObject({ code: "ok" });
  expect(codex.seen[0]!.effort).toBe("ultra");
  expect(claude.seen[0]!.effort).toBe("max");
});

test("a level a vendor adds later works without a change to the provider", async () => {
  const { ask, codex } = provider({ codex: async () => [model("next", ["low", "hyper"], { default: true })] });
  expect(await ask({ provider: "codex", effort: "hyper" })).toMatchObject({ code: "ok" });
  expect(codex.seen[0]!.effort).toBe("hyper");
});

test("a run that names no model is checked against the vendor's default model", async () => {
  const { ask, codex } = provider({ codex: async () => [model("small", ["low"]), model("big", ["high", "ultra"], { default: true })] });
  expect(await ask({ provider: "codex", effort: "ultra" })).toMatchObject({ code: "ok" });
  expect(await ask({ provider: "codex", effort: "low" })).toMatchObject({ status: 400, code: "AGENT_EFFORT_UNSUPPORTED" });
  expect(codex.seen.map(run => run.effort)).toEqual(["ultra"]);
});

test("a model without an effort setting runs without one (Einstein names chats with Haiku at low)", async () => {
  const { ask, claude } = provider();
  expect(await ask({ provider: "claude", model: "haiku", effort: "low" })).toMatchObject({ code: "ok" });
  expect(claude.seen).toHaveLength(1);
  expect("effort" in claude.seen[0]!).toBe(false);
});

test("a model the list does not name is held to the efforts that vendor has at all", async () => {
  const { ask, codex, claude } = provider();
  expect(await ask({ provider: "claude", model: "claude-some-full-id", effort: "ultra" })).toMatchObject({ status: 400, code: "AGENT_EFFORT_UNSUPPORTED" });
  expect(await ask({ provider: "claude", model: "claude-some-full-id", effort: "high" })).toMatchObject({ code: "ok" });
  expect(await ask({ provider: "codex", model: "gpt-hidden", effort: "low" })).toMatchObject({ code: "ok" });
  expect(claude.seen.map(run => run.effort)).toEqual(["high"]);
  expect(codex.seen.map(run => run.effort)).toEqual(["low"]);
});

test("when a vendor cannot list its models the run goes ahead, and the list is not asked for again on every run", async () => {
  const { ask, codex } = provider({ codex: async () => { throw new Error("model/list failed"); } });
  expect(await ask({ provider: "codex", effort: "ultra" })).toMatchObject({ code: "ok" });
  expect(await ask({ provider: "codex", effort: "ultra" })).toMatchObject({ code: "ok" });
  expect(codex.seen.map(run => run.effort)).toEqual(["ultra", "ultra"]);
  expect(codex.asked.times).toBe(1);
});

test("a slow model list delays a run only briefly, and never a run for another vendor", async () => {
  const { ask, codex, claude } = provider({ claude: () => new Promise<ModelInfo[]>(() => {}) }, 50);
  const started = Date.now();
  expect(await ask({ provider: "codex", effort: "ultra" })).toMatchObject({ code: "ok" });
  expect(claude.asked.times).toBe(0);
  expect(await ask({ provider: "claude", effort: "ultra" })).toMatchObject({ code: "ok" });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(codex.seen).toHaveLength(1);
  expect(claude.seen.map(run => run.effort)).toEqual(["ultra"]);
});

test("the check and the model list share one request to the vendor, and runs without an effort make none", async () => {
  const { runs, ask, codex, claude } = provider();
  expect(await ask({ provider: "claude" })).toMatchObject({ code: "ok" });
  expect(claude.asked.times).toBe(0);
  await Promise.all([ask({ provider: "codex", effort: "low" }), ask({ provider: "codex", effort: "high" }), runs.models({ user: { email: owner } } as never)]);
  expect((await runs.models({ user: { email: owner } } as never)).codex).toEqual(CODEX);
  expect(codex.asked.times).toBe(1);
});

test("an effort that is not a plain word is refused as malformed", async () => {
  const { ask, codex } = provider();
  for (const effort of ["", "High", "very high", "x".repeat(40), 3]) expect(await ask({ provider: "codex", effort })).toMatchObject({ status: 400, code: "INVALID_AGENT_RUN" });
  expect(codex.asked.times).toBe(0);
});
