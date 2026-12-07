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
  /** Ask the vendor to show its reasoning (Codex summaries, Claude summarized thinking) as `reasoning` events. */
  reasoning?: boolean;
  /** Pictures the agent looks at along with the prompt, in order. */
  images?: RunImage[];
  /** Pebble-owned Streamable HTTP MCP servers scoped to this single run. */
  mcpServers?: Record<string, RunMcpServer>;
};

export type RunMcpServer = { url: string; headers?: Record<string, string> };

/** One picture for a run: base64 bytes (no data: prefix) and their type. */
export type RunImage = { mime: ImageMime; data: string };
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMime = (typeof IMAGE_MIMES)[number];

export type RunResult = { text: string; value?: unknown; model: string | null };
export type RunEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string }
  /** What the model shows of its thinking (a summary on most vendors), when it shows any. */
  | { type: "reasoning"; text: string }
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
  run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult>;
  stop(): Promise<void>;
}

export const fail = (code: string, message: string, hint: string) => new BedrockError(code, message, hint);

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
