import { BedrockError } from "bedrock";

export const PROVIDERS = ["codex", "claude", "antigravity"] as const;
export type Provider = (typeof PROVIDERS)[number];
/** What a run may touch. `text`: nothing but the prompt. `web`: live web search as well. */
export type Profile = "text" | "web";

export type RunRequest = {
  provider: Provider;
  prompt: string;
  profile: Profile;
  model?: string;
  effort?: string;
  /** JSON Schema for the answer. The caller still validates the parsed value. */
  schema?: Record<string, unknown>;
  timeoutMs: number;
};

export type RunResult = { text: string; value?: unknown; model: string | null };
export type RunEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string }
  | ({ type: "done" } & RunResult)
  | { type: "error"; error: { code: string; message: string; hint: string } };

export type ProviderStatus = { available: boolean; reason?: string; version?: string; account?: string; limits?: unknown };

export interface Adapter {
  status(): Promise<ProviderStatus>;
  /** Resolves with the final answer; `emit` receives text and tool events on the way. Must stop work when `signal` aborts. */
  run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult>;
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
