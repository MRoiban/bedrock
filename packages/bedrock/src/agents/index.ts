import { BedrockError } from "../error";

/**
 * Client for the `agents` provider pebble. A pebble asks for an agent run here and never starts an agent CLI
 * itself: the provider owns the vendor logins, the lockdown, the limits and the cleanup.
 */

export type AgentProvider = "codex" | "claude" | "antigravity";
export type AgentEvent = { type: "text"; text: string } | { type: "tool"; name: string };
export type AgentResult = { text: string; value?: unknown; model: string | null };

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
  /** "text" (default): the agent sees only the prompt. "web": it may also search the web. */
  profile?: "text" | "web";
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  /** JSON Schema for the answer; the parsed answer is returned as `value`. Validate it as you would any input. */
  schema?: Record<string, unknown>;
  /** Default 2 minutes, at most 45. */
  timeoutMs?: number;
  /** Aborting cancels the run on the provider. */
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
};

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
  const response = await connect("/v1/runs", { method: "POST", body: JSON.stringify({ ...body, actor }), ...(signal ? { signal } : {}) });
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

  /** For tests: answer runs with `backend` instead of calling the provider. Returns a function that undoes it. */
  use(backend: AgentBackend): () => void {
    const previous = override;
    override = backend;
    return () => { override = previous; };
  },
};
