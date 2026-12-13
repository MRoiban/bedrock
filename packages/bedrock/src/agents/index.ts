import { BedrockError } from "../error";

/**
 * Client for the `agents` provider pebble. A pebble asks for an agent run here and never starts an agent CLI
 * itself: the provider owns the vendor logins, the lockdown, the limits and the cleanup.
 */

export type AgentProvider = "codex" | "claude" | "antigravity";
/** A search hit or a page the agent read: a link to show, never the page's text. */
export type AgentToolSource = { title: string; url: string };
/** What a tool was given, in short. MCP arguments keep only a few small scalars (never HTML, files or secrets). */
export type AgentToolInput =
  | { kind: "search"; query: string; queries?: string[] }
  | { kind: "fetch"; url: string }
  | { kind: "find"; pattern: string; url?: string }
  | { kind: "mcp"; server: string; tool: string; args?: Record<string, string | number | boolean> }
  | { kind: "command"; command: string }
  | { kind: "file"; path: string; action: "read" | "write" | "edit" | "search" }
  | { kind: "agent"; description: string };
/** A question an agent asks the person mid-run (agent profile). */
export type AgentQuestion = { id: string; question: string; header?: string; options: { label: string; description?: string }[]; multiSelect?: boolean };
export type AgentPlanStep = { step: string; status: "pending" | "inProgress" | "completed" };
export type AgentEvent =
  /** `commentary`: the model is talking on its way to the answer ("I'll check the census"); only Codex says so. */
  | { type: "text"; text: string; commentary?: true }
  /** `id` pairs the call with its `tool_done`; `input` is there when the vendor says up front what the tool was given. */
  | { type: "tool"; name: string; id?: string; input?: AgentToolInput }
  /** The call ended: `input` when known only now (Codex web search), a short `summary`, and `sources` from search results. */
  | { type: "tool_done"; id: string; ok: boolean; durationMs?: number; input?: AgentToolInput; summary?: string; sources?: AgentToolSource[] }
  | { type: "reasoning"; text: string }
  /** Agent profile: the run's session, as soon as it exists; pass it as `session` to continue from this run. */
  | { type: "session"; id: string }
  /** Agent profile: the agent's whole plan or to-do list, each time it changes. */
  | { type: "plan"; steps: AgentPlanStep[]; explanation?: string }
  /** Agent profile: the agent waits for the person. Reply with `agents.answer(id, …)`; after 10 minutes it goes on alone. */
  | { type: "question"; id: string; questions: AgentQuestion[] };
/** A picture for the agent: base64 bytes without a `data:` prefix. */
export type AgentImage = { mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; data: string };
/** A pebble-owned Streamable HTTP MCP server attached for the duration of one run (Codex and Claude). */
export type AgentMcpServer = { url: string; headers?: Record<string, string> };
/** Common effort levels, for completion. Any level a model lists is valid. */
export type AgentEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | (string & {});
export type AgentResult = { text: string; value?: unknown; model: string | null; session?: string };

export type AgentStatus = {
  available: boolean;
  reason?: string;
  account?: string;
  version?: string;
  limits?: unknown;
  load: { running: number; waiting: number; cap: number };
};

/** Forward ctx.user for user actions. Only trusted background jobs may explicitly act for the owner. */
export type AgentRun = ({ user: { email?: string | undefined } | null; job?: never } | { job: true; user?: never }) & {
  prompt: string;
  /** Defaults to "codex". */
  provider?: AgentProvider;
  /**
   * "text" (default): the agent sees only the prompt. "web": it may also search the web. "agent": the vendor's whole
   * harness, unsandboxed, in `workspace` (shell, files, helpers, plan, questions); only for callers the owner lists in
   * the provider's AGENTS_AGENT_CALLERS (`AGENT_PROFILE_FORBIDDEN` otherwise). Codex and Claude only.
   */
  profile?: "text" | "web" | "agent";
  /** Agent profile: an existing directory your pebble owns. The agent works there; it outlives the run. */
  workspace?: string;
  /** Agent profile: live web search as well. */
  web?: boolean;
  /**
   * Agent profile: continue from an earlier run's `session` (the model keeps what it did and saw). The session is
   * forked, so any earlier answer can be continued. Sessions idle for 26 hours are deleted: `AGENT_SESSION_GONE`.
   */
  session?: string;
  model?: string;
  /**
   * One of the efforts `agents.models()` lists for the model. Levels differ per model and vendors add new ones, so
   * any name is allowed here; the provider refuses one the model does not list (`AGENT_EFFORT_UNSUPPORTED`). A
   * model without an effort setting runs without one.
   */
  effort?: AgentEffort;
  /** JSON Schema for the answer; the parsed answer is returned as `value`. Validate it as you would any input. */
  schema?: Record<string, unknown>;
  /** Default 2 minutes, at most 45. */
  timeoutMs?: number;
  /** Aborting cancels the run on the provider. */
  signal?: AbortSignal;
  /**
   * Pictures the agent looks at along with the prompt: at most 16, 20 MB each and 50 MB together. Antigravity
   * refuses them when its CLI does not accept images (`AGENT_IMAGES_UNSUPPORTED`).
   */
  images?: AgentImage[];
  /**
   * Ask for the model's visible reasoning (Codex reasoning summaries, Claude summarized thinking), delivered as
   * `reasoning` events. Off by default: it costs a little time and tokens.
   */
  reasoning?: boolean;
  /**
   * Optional HTTP MCP servers scoped to this single run (e.g. tools owned by the calling pebble).
   * Loopback `http://` or `https://` URLs only; ignored on `chatgpt-web/*` models.
   */
  mcpServers?: Record<string, AgentMcpServer>;
  /**
   * Text chunks, tools the agent used (`tool`, then `tool_done` when the vendor reports the end), and its visible
   * reasoning when `reasoning` is on. Older providers send `tool` with a name only; treat the other fields as optional.
   */
  onEvent?: (event: AgentEvent) => void;
};

/** A model to name in `model`. `efforts` is empty for a model without an effort setting. */
export type AgentModel = { id: string; name: string; description?: string; efforts: string[]; defaultEffort?: string; images: boolean; default?: boolean };

export type AgentBackend = (run: AgentRun) => Promise<AgentResult>;

let override: AgentBackend | undefined;

function target(path: string) {
  const url = process.env.AGENTS_URL;
  const token = process.env.AGENTS_TOKEN;
  if (!url || !token) throw new BedrockError("AGENTS_NOT_CONFIGURED", "This pebble has no access to the agents provider.",
    "Create a token with `bedrock pebble-token create agents --name <this pebble> --permissions profile:caller --as <owner email>`, then set the secrets AGENTS_URL (https://agents.<domain>) and AGENTS_TOKEN.");
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  // On the host itself, go straight to the daemon instead of out through the tunnel and back.
  const local = process.env.BEDROCK_API_URL;
  try {
    const provider = new URL(path, url);
    if (!local) return { url: provider, headers };
    return { url: new URL(path, local), headers: { ...headers, host: provider.host } };
  } catch {
    throw new BedrockError("AGENTS_NOT_CONFIGURED", "Invalid agents provider URL.", "Check AGENTS_URL and BEDROCK_API_URL.");
  }
}

function thrown(error: { code?: string; message?: string; hint?: string } | undefined, status?: number) {
  return new BedrockError(error?.code ?? "AGENT_FAILED", error?.message ?? `The agents provider answered ${status ?? "with an error"}.`, error?.hint ?? "Check `bedrock status agents` and `bedrock logs agents`.");
}

function cancelled() {
  return new BedrockError("AGENT_CANCELLED", "The run was cancelled.", "Start it again if you still need the answer.");
}

async function connect(path: string, init?: RequestInit) {
  const { url, headers } = target(path);
  try {
    return await fetch(url, { ...init, headers, redirect: "error" });
  } catch {
    if (init?.signal?.aborted) throw cancelled();
    throw new BedrockError("AGENT_UNAVAILABLE", "Could not reach the agents provider.", "Check AGENTS_URL and `bedrock status agents`.");
  }
}

async function remote(run: AgentRun): Promise<AgentResult> {
  const { signal, onEvent, user, job, ...body } = run;
  const actor = job === true ? "job" : { email: user?.email };
  // No client-side timeout: runs last up to the timeoutMs the provider enforces, and the provider keeps the stream alive.
  const response = await connect("/v1/runs", { method: "POST", body: JSON.stringify({ ...body, actor }), ...(signal ? { signal } : {}), timeout: false } as RequestInit);
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("ndjson")) {
    const answer = await response.json().catch(() => null) as { error?: { code?: string; message?: string; hint?: string } } | null;
    throw thrown(answer?.error, response.status);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      const event = JSON.parse(line) as AgentEvent | ({ type: "done" } & AgentResult) | { type: "error"; error: { code: string; message: string; hint: string } };
      if (event.type === "done") { const { type: _type, ...result } = event; return result; }
      if (event.type === "error") throw thrown(event.error);
      onEvent?.(event);
    }
  }
  throw new BedrockError("AGENT_INTERRUPTED", "The agents provider stopped before the run finished.", "Retry the run; the provider may have been restarted.");
}

export const agents = {
  /** Runs one prompt and resolves with the agent's answer. Call it from a detached route, a non-transactional job or a service, never inside a database slot. */
  async run(run: AgentRun): Promise<AgentResult> {
    if (run.job === true ? "user" in run : !run.user?.email) {
      throw new BedrockError("AGENT_ACTOR_NOT_OWNER", "Agent runs require the owner's identity.", "Pass the signed-in user, or job: true only for an owner job.");
    }
    if (run.signal?.aborted) throw cancelled();
    if (override) return override(run);
    try { return await remote(run); }
    catch (error) {
      if (run.signal?.aborted) throw cancelled();
      if (error instanceof BedrockError) throw error;
      throw new BedrockError("AGENT_INTERRUPTED", "The agents response stream failed.", "Retry the run and check `bedrock logs agents`.");
    }
  },

  /** Which providers can run right now, and why not. */
  async status(): Promise<Record<AgentProvider, AgentStatus>> {
    const response = await connect("/v1/status");
    const answer = await response.json().catch(() => null) as { ok?: boolean; value?: Record<AgentProvider, AgentStatus>; error?: { code?: string } } | null;
    if (!response.ok || !answer?.value) throw thrown(answer?.error, response.status);
    return answer.value;
  },

  /**
   * The models each provider's login offers, for a model picker. Codex lists ChatGPT Web models (`chatgpt-web/...`)
   * too when the provider has them set up. Answers are cached for ten minutes on the provider.
   */
  async models(): Promise<Record<AgentProvider, AgentModel[]>> {
    const response = await connect("/v1/models");
    const answer = await response.json().catch(() => null) as { ok?: boolean; value?: Record<AgentProvider, AgentModel[]>; error?: { code?: string } } | null;
    if (!response.ok || !answer?.value) throw thrown(answer?.error, response.status);
    return answer.value;
  },

  /** Answers an agent's `question` event: labels or free text per question id. False when the run no longer waits. */
  async answer(question: string, answers: Record<string, string[]>): Promise<boolean> {
    const response = await connect("/v1/runs/answer", { method: "POST", body: JSON.stringify({ question, answers }) });
    if (response.status === 404) return false;
    const answer = await response.json().catch(() => null) as { ok?: boolean; error?: { code?: string; message?: string; hint?: string } } | null;
    if (!response.ok || !answer?.ok) throw thrown(answer?.error, response.status);
    return true;
  },

  /** For tests: answer runs with `backend` instead of calling the provider. Returns a function that undoes it. */
  use(backend: AgentBackend): () => void {
    const previous = override;
    override = backend;
    return () => { override = previous; };
  },
};
