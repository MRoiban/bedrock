import { BedrockError } from "bedrock";

export const PROVIDERS = ["codex", "claude", "antigravity"] as const;
export type Provider = (typeof PROVIDERS)[number];
/**
 * What a run may touch. `text`: nothing but the prompt. `web`: live web search as well. `agent`: the vendor's whole
 * harness, unsandboxed (shell, files, helpers, plan, questions) in the caller's `workspace`, for callers the owner
 * listed in AGENTS_AGENT_CALLERS; web search only with `web: true`.
 */
export type Profile = "text" | "web" | "agent";

export type RunRequest = {
  provider: Provider;
  prompt: string;
  profile: Profile;
  model?: string;
  effort?: string;
  /** JSON Schema for the answer. The caller still validates the parsed value. */
  schema?: Record<string, unknown>;
  timeoutMs: number;
  /** Ask the vendor to show its reasoning (Codex summaries, Claude summarized thinking) as `reasoning` events. */
  reasoning?: boolean;
  /** Pictures the agent looks at along with the prompt, in order. */
  images?: RunImage[];
  /** Pebble-owned Streamable HTTP MCP servers scoped to this single run. */
  mcpServers?: Record<string, RunMcpServer>;
  /** `agent` profile: an existing directory the caller owns; the agent works there and it outlives the run. */
  workspace?: string;
  /** `agent` profile: live web search as well. */
  web?: boolean;
  /** `agent` profile: a session from an earlier run to continue. It is forked, never changed, so any answer can be continued. */
  session?: string;
};

/** A question the agent asks the person mid-run, with the options it offers. */
export type RunQuestion = { id: string; question: string; header?: string; options: { label: string; description?: string }[]; multiSelect?: boolean };
/** Answers by question id: the labels picked, or free text. */
export type RunAnswers = Record<string, string[]>;
/** What an adapter may ask of the caller while it runs. `ask` resolves null when nobody answers in time. */
export type RunHooks = { ask?: (questions: RunQuestion[]) => Promise<RunAnswers | null> };
export type PlanStep = { step: string; status: "pending" | "inProgress" | "completed" };

export type RunMcpServer = { url: string; headers?: Record<string, string> };

/** One picture for a run: base64 bytes (no data: prefix) and their type. */
export type RunImage = { mime: ImageMime; data: string };
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMime = (typeof IMAGE_MIMES)[number];

/** `session`: the run's own session (agent profile), to pass as `session` to continue from this answer. */
export type RunResult = { text: string; value?: unknown; model: string | null; session?: string };
/** A search hit or a page the agent read: a link to show, never the page's text. */
export type ToolSource = { title: string; url: string };
/** What a tool was given, in short. MCP arguments keep only a few small scalars (never HTML, files or secrets). */
export type ToolInput =
  | { kind: "search"; query: string; queries?: string[] }
  | { kind: "fetch"; url: string }
  | { kind: "find"; pattern: string; url?: string }
  | { kind: "mcp"; server: string; tool: string; args?: Record<string, string | number | boolean> }
  | { kind: "command"; command: string }
  | { kind: "file"; path: string; action: "read" | "write" | "edit" | "search" }
  | { kind: "agent"; description: string };

export type RunEvent =
  /** `commentary`: the model is talking on its way to the answer ("I'll check the census"), not answering (Codex says which). */
  | { type: "text"; text: string; commentary?: true }
  /** `id` pairs it with its `tool_done`; `input` is present when the vendor says what the tool was given up front. */
  | { type: "tool"; name: string; id?: string; input?: ToolInput }
  /**
   * A tool call ended. `input` comes here when the vendor only says at the end (Codex web search); `summary` is a
   * short line such as "17 results" or a failure's first line; `sources` are links from search results.
   */
  | { type: "tool_done"; id: string; ok: boolean; durationMs?: number; input?: ToolInput; summary?: string; sources?: ToolSource[] }
  /** What the model shows of its thinking (a summary on most vendors), when it shows any. */
  | { type: "reasoning"; text: string }
  /** Agent profile: the run's session, sent as soon as it exists so a stopped run can still be continued. */
  | { type: "session"; id: string }
  /** Agent profile: the agent's plan or to-do list, whole, each time it changes. */
  | { type: "plan"; steps: PlanStep[]; explanation?: string }
  /** Agent profile: the agent waits for the person. Answer with POST /v1/runs/answer; unanswered, it goes on alone. */
  | { type: "question"; id: string; questions: RunQuestion[] }
  | ({ type: "done" } & RunResult)
  | { type: "error"; error: { code: string; message: string; hint: string } };

export type ProviderStatus = { available: boolean; reason?: string; version?: string; account?: string; limits?: unknown };

/** A model a caller may name in `model`. `efforts` lists the efforts it accepts; empty when it has no effort setting. */
export type ModelInfo = { id: string; name: string; description?: string; efforts: string[]; defaultEffort?: string; images: boolean; default?: boolean };

export interface Adapter {
  status(): Promise<ProviderStatus>;
  /** The models this vendor's login offers right now. */
  models(): Promise<ModelInfo[]>;
  /** Resolves with the final answer; `emit` receives text and tool events on the way. Must stop work when `signal` aborts. */
  run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal, hooks?: RunHooks): Promise<RunResult>;
  /** Deletes a session an agent run left behind (agent profile). */
  forget?(session: string, workspace: string, codexModel: string | null): Promise<void>;
  stop(): Promise<void>;
}

export const fail = (code: string, message: string, hint: string) => new BedrockError(code, message, hint, undefined, {
  status: code === "AGENT_ACTOR_NOT_OWNER" ? 403
    : code === "AGENTS_NOT_CONFIGURED" || code === "AGENT_INTERRUPTED" ? 503 : undefined,
});

/** A run in a profile used something the profile forbids. The run is stopped: an answer made with extra reach is not returned. */
export const violation = (provider: Provider, what: string) =>
  fail("AGENT_PROFILE_VIOLATION", `The ${provider} agent tried to use ${what}, which this run's profile forbids.`, "Use a profile that allows it, or rephrase the prompt so no tool is needed.");

/** Parses a schema answer. Agents sometimes wrap JSON in a code fence. */
export function parseAnswer(text: string): unknown {
  const fenced = /```[a-z]*[ \t]*\n([\s\S]*?)\n?```/i.exec(text)?.[1];
  try { return JSON.parse((fenced ?? text).trim()); } catch {
    throw fail("AGENT_BAD_OUTPUT", "The agent did not return JSON for the requested schema.", "Retry, or simplify the schema.");
  }
}
