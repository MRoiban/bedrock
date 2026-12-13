import type { ToolInput, ToolSource } from "./types";

/**
 * What a caller may learn about a tool call: a short account of what it was given and what came back, never the
 * output itself (page text, MCP results, a visual's HTML) or anything that looks like a credential.
 */

const MAX_TEXT = 240;
const MAX_URL = 2048;
const MAX_SOURCES = 20;
const MAX_ARGS = 6;
const MAX_ARG_TEXT = 120;
const SECRET_KEY = /token|secret|password|passwd|auth|api_?key|cookie|credential|bearer|header|session|signature|sig$/i;
const BULK_KEY = /^(html|body|content|data|image|base64|file|bytes|source|code|script|text)$/i;
const SECRET_QUERY = /^(token|access_token|id_token|refresh_token|key|api_?key|secret|password|auth|code|sig|signature|session)$/i;

export const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Bearer tokens, Bedrock and vendor keys, and `key=value` secrets, wherever they appear in free text. */
export function redact(text: string) {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 …")
    .replace(/\b(brk|sk|pk|rk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9._-]{8,}/g, "…")
    .replace(/\b(token|access_token|api_?key|secret|password)=([^\s&]+)/gi, "$1=…");
}

/** An http(s) address without credentials or secret query values; anything else is dropped. */
export function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.username = "";
  url.password = "";
  for (const key of [...url.searchParams.keys()]) if (SECRET_QUERY.test(key)) url.searchParams.set(key, "…");
  const text = url.toString();
  return text.length > MAX_URL ? undefined : text;
}

const text = (value: unknown, max = MAX_TEXT) => typeof value === "string" && value.trim() ? clip(redact(oneLine(value)), max) : undefined;

/** Search hits as `{ title, url }`, deduplicated by address. Snippets and page text stay behind. */
export function cleanSources(items: unknown): ToolSource[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const seen = new Set<string>();
  const sources: ToolSource[] = [];
  for (const item of items) {
    const url = cleanUrl((item as { url?: unknown } | null)?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    sources.push({ title: text((item as { title?: unknown }).title, 200) ?? new URL(url).host, url });
    if (sources.length >= MAX_SOURCES) break;
  }
  return sources.length ? sources : undefined;
}

/** A tool's arguments as a few short scalars: a visual's title and height, never its HTML or a secret. */
export function summarizeArgs(args: unknown): Record<string, string | number | boolean> | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(args)) {
    if (Object.keys(out).length >= MAX_ARGS) break;
    if (SECRET_KEY.test(key) || BULK_KEY.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && value.length <= 1024) {
      const kept = /^https?:/i.test(value.trim()) ? cleanUrl(value) : text(value, MAX_ARG_TEXT);
      if (kept) out[key] = kept;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function mcpInput(server: string, tool: string, args: unknown): ToolInput {
  const summary = summarizeArgs(args);
  return { kind: "mcp", server, tool, ...(summary ? { args: summary } : {}) };
}

/** A short line on a failure, for people: the first line of the error, without secrets. */
export const failureSummary = (message: unknown) => text(typeof message === "string" ? message.split("\n")[0] : undefined, 160);

/** Codex `webSearch` items carry what they did only when they complete: a search, an opened page, a find in it. */
export function codexWebInput(item: { query?: unknown; action?: { type?: string; query?: unknown; queries?: unknown; url?: unknown; pattern?: unknown } | null }): ToolInput | undefined {
  const action = item.action;
  if (action?.type === "openPage") { const url = cleanUrl(action.url); return url ? { kind: "fetch", url } : undefined; }
  if (action?.type === "findInPage") {
    const pattern = text(action.pattern);
    const url = cleanUrl(action.url);
    return pattern ? { kind: "find", pattern, ...(url ? { url } : {}) } : url ? { kind: "fetch", url } : undefined;
  }
  const queries = Array.isArray(action?.queries) ? action.queries.map(query => text(query)).filter((query): query is string => !!query).slice(0, 6) : [];
  const query = text(action?.query) ?? queries[0] ?? text(item.query);
  return query ? { kind: "search", query, ...(queries.length > 1 ? { queries } : {}) } : undefined;
}

/** A shell command as the agent wrote it, on one line and without secrets. */
export function commandInput(command: unknown): ToolInput | undefined {
  const line = text(Array.isArray(command) ? command.join(" ") : command, 400);
  return line ? { kind: "command", command: line } : undefined;
}

export function fileInput(path: unknown, action: "read" | "write" | "edit" | "search"): ToolInput | undefined {
  const value = text(path, 400);
  return value ? { kind: "file", path: value, action } : undefined;
}

/** Claude's built-in tools and their API (server tool) names; MCP tools are `mcp__<server>__<tool>`. */
export function claudeInput(name: string, input: unknown, mcpServers: string[]): ToolInput | undefined {
  const fields = (input ?? {}) as { query?: unknown; url?: unknown; command?: unknown; file_path?: unknown; notebook_path?: unknown; pattern?: unknown; path?: unknown; description?: unknown };
  if (name === "Bash") return commandInput(fields.command);
  if (name === "Read") return fileInput(fields.file_path, "read");
  if (name === "Write") return fileInput(fields.file_path, "write");
  if (name === "Edit" || name === "MultiEdit") return fileInput(fields.file_path, "edit");
  if (name === "NotebookEdit") return fileInput(fields.notebook_path, "edit");
  if (name === "Glob" || name === "Grep") return fileInput(fields.pattern ?? fields.path, "search");
  if (name === "Task" || name === "Agent") { const description = text(fields.description); return description ? { kind: "agent", description } : undefined; }
  if (name === "WebSearch" || name === "web_search") { const query = text(fields.query); return query ? { kind: "search", query } : undefined; }
  if (name === "WebFetch" || name === "web_fetch") { const url = cleanUrl(fields.url); return url ? { kind: "fetch", url } : undefined; }
  const server = mcpServers.find(candidate => name.startsWith(`mcp__${candidate}__`));
  return server ? mcpInput(server, name.slice(`mcp__${server}__`.length), input) : undefined;
}
