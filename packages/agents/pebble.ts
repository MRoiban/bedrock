import { definePebble, desc, detached, job, query, service } from "bedrock";
import { ClaudeAdapter } from "./src/claude";
import { CodexAdapter, CodexRoutes } from "./src/codex";
import { Runs, type Caps } from "./src/runs";
import { runs, schema } from "./src/schema";
import { fail, type Adapter, type Provider } from "./src/types";

const VERSION = "0.1.0";
const env = process.env;
function count(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const cap = Number(value);
  if (!Number.isInteger(cap) || cap < 1 || cap > 16) throw fail("INVALID_AGENT_CAP", "Invalid provider concurrency.", "Set the AGENTS_*_RUNS secret to an integer from 1 to 16.");
  return cap;
}

/**
 * Bedrock's agent provider. Other pebbles call it through `bedrock/agents`; it alone starts agent CLIs.
 * Only enable vendors that can restrict tools before execution.
 */
export function createPebble(adapters?: Partial<Record<Provider, Adapter>>, caps?: Partial<Caps>) {
  const reason = "Antigravity cannot disable its built-in tools before a run.";
  const all: Record<Provider, Adapter> = {
    codex: new CodexRoutes(
      new CodexAdapter({ version: VERSION, ...(env.AGENTS_CODEX_BIN ? { bin: env.AGENTS_CODEX_BIN } : {}), ...(env.AGENTS_CODEX_HOME ? { home: env.AGENTS_CODEX_HOME } : {}) }),
      // ChatGPT Web models (codex-chatgpt-web) live in their own Codex home, which must keep its threads.
      env.AGENTS_CODEX_WEB_HOME ? new CodexAdapter({ version: VERSION, home: env.AGENTS_CODEX_WEB_HOME, keepThreads: true, ...(env.AGENTS_CODEX_BIN ? { bin: env.AGENTS_CODEX_BIN } : {}) }) : undefined,
    ),
    claude: new ClaudeAdapter(env.AGENTS_CLAUDE_BIN ? { bin: env.AGENTS_CLAUDE_BIN } : {}),
    antigravity: {
      async models() { return []; },
      async status() { return { available: false, reason }; },
      async run() { throw fail("AGENT_PROFILE_UNSUPPORTED", reason, "Choose Codex or Claude."); },
      async stop() {},
    },
    ...adapters,
  };
  // Claude runs one CLI process (about 300 MB) per run; Codex shares one process between runs.
  const engine = new Runs(all, { codex: count(env.AGENTS_CODEX_RUNS, 4), claude: count(env.AGENTS_CLAUDE_RUNS, 2), antigravity: count(env.AGENTS_ANTIGRAVITY_RUNS, 2), ...caps }, env.AGENTS_OWNER, undefined, env.AGENTS_AGENT_CALLERS ?? "");
  return definePebble({
    name: "agents",
    access: "creators",
    schema,
    tokens: { profiles: { caller: ["route:POST /v1/runs", "route:POST /v1/runs/answer", "route:GET /v1/status", "route:GET /v1/models"] } },
    // Owns the agent processes' lifetime: a stop or deploy ends runs cleanly and leaves no CLI behind.
    services: { runtime: service({ stopTimeout: 10_000, start: () => engine, stop: () => engine.stop() }) },
    // Agent sessions idle past their keep time are deleted every hour.
    jobs: { sweep: job("17 * * * *", async ctx => { await engine.sweep(ctx); }, { transaction: false }) },
    queries: {
      recent: query(({ db }) => db.select().from(runs).orderBy(desc(runs.createdAt)).limit(100).all()),
    },
    routes: {
      "POST /v1/runs": detached((request, _server, ctx) => engine.handle(request, ctx)),
      "POST /v1/runs/answer": detached((request, _server, ctx) => engine.answer(request, ctx)),
      "GET /v1/models": detached(async (_request, _server, ctx) => Response.json({ ok: true, value: await engine.models(ctx) }, { headers: { "cache-control": "no-store" } })),
      "GET /v1/status": detached(async (_request, _server, ctx) => Response.json({ ok: true, value: await engine.status(ctx) }, { headers: { "cache-control": "no-store" } })),
    },
  });
}

export default createPebble();
