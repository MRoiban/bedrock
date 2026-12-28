import { validateName } from "../../config";
import { BedrockError } from "../../error";
import type { Alerts } from "../alerts";
import { matchesPebble, type TokenScope } from "../token-scope";
import type { Issue, IssueFilter, NewIssue } from "./store";

const limits = { title: 200, description: 20_000, hypothesis: 10_000 };
const usage = "Send { title, description, hypothesis? } as JSON strings.";
const invalid = (message: string, hint = usage) => new BedrockError("INVALID_ARGS", message, hint);

/** `requirePebble` throws PEBBLE_NOT_FOUND for a pebble this daemon does not host. */
export async function issuesApi(request: Request, alerts: Alerts | undefined, scope: TokenScope | null, requirePebble: (name: string) => void) {
  const url = new URL(request.url);
  const filed = /^\/api\/pebbles\/([^/]+)\/issues$/.exec(url.pathname);
  const known = /^\/api\/issues(?:\/([^/]+)(\/fix)?)?$/.exec(url.pathname);
  if (!filed && !known) return null;
  if (!alerts) throw new BedrockError("ISSUES_UNAVAILABLE", "Issue reports are unavailable.", "Restart an updated daemon and inspect its logs.");
  let value: unknown;
  if (filed && request.method === "POST") {
    const pebble = filed[1]!;
    validateName(pebble);
    const report = await readReport(request);
    requirePebble(pebble);
    value = writeResult(await alerts.issues({ type: "create", issue: { pebble, ...report } }), scope);
  } else if (known && !known[1] && request.method === "GET") value = await list(url, alerts, scope, requirePebble);
  else if (known?.[1] && request.method === (known[2] ? "POST" : "GET")) {
    const issue = await visibleIssue(alerts, known[1], scope);
    value = known[2] ? writeResult(await alerts.issues({ type: "fix", issue: issue.id }), scope) : issue;
  } else throw new BedrockError("NOT_FOUND", "Unknown issue operation.", "Use GET /api/issues, GET /api/issues/:id, POST /api/issues/:id/fix or POST /api/pebbles/:name/issues.");
  return Response.json({ ok: true, value }, { headers: { "cache-control": "no-store" } });
}

// A lifecycle token can fix by ID without permission to read the report.
function writeResult(issue: Issue & { created?: boolean }, scope: TokenScope | null) {
  if (!scope || scope.actions.includes("logs") || scope.actions.includes("monitor")) return issue;
  const { id, pebble, state, created } = issue;
  return { id, pebble, state, created };
}

async function list(url: URL, alerts: Alerts, scope: TokenScope | null, requirePebble: (name: string) => void) {
  const state = url.searchParams.get("state") ?? "open";
  if (state !== "open" && state !== "fixed" && state !== "all") throw invalid("Invalid issue state.", "Use state=open, fixed or all.");
  const cursor = url.searchParams.get("cursor");
  if (cursor !== null && issueId(cursor) === null) throw invalid("Invalid issue cursor.", "Pass the cursor returned by the previous page.");
  const pebble = url.searchParams.get("pebble");
  let pebbles: IssueFilter["pebbles"] = null;
  if (pebble !== null || scope) {
    const reported: string[] = await alerts.issues({ type: "pebbles" });
    if (pebble !== null) {
      validateName(pebble);
      // Reports outlive their pebble; a name with neither is a typo, not an empty list.
      if (!reported.includes(pebble)) requirePebble(pebble);
    }
    pebbles = (pebble !== null ? [pebble] : reported).filter(name => !scope || matchesPebble(scope, name));
  }
  return alerts.issues({ type: "list", filter: { pebbles, state, cursor: cursor === null ? null : issueId(cursor) } });
}

// Hidden and missing issues look the same, so a scoped token cannot probe other pebbles.
async function visibleIssue(alerts: Alerts, value: string, scope: TokenScope | null) {
  const id = issueId(value);
  const issue: Issue | null = id === null ? null : await alerts.issues({ type: "get", issue: id });
  if (!issue || scope && !matchesPebble(scope, issue.pebble)) throw new BedrockError("NOT_FOUND", "Issue not found.", "Run bedrock issues --state all to list the issues this token can see.");
  return issue;
}

function issueId(value: string) { return /^[1-9]\d{0,14}$/.test(value) ? Number(value) : null; }

async function readReport(request: Request) {
  // The daemon accepts large deploy archives. Bound even chunked JSON before parsing it.
  const maxBytes = 256 * 1024;
  const tooLarge = () => invalid("Issue report exceeds 256 KiB.", "Shorten the report and link to longer evidence.");
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge();
  if (!request.body) throw invalid("Missing issue report.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
    return parseReport(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
  } catch (error) {
    if (error instanceof BedrockError) throw error;
    throw invalid("Invalid issue report.");
  }
}

function parseReport(body: unknown): Omit<NewIssue, "pebble"> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Invalid issue report.");
  const input = body as Record<string, unknown>;
  // A misspelled hypothesis would otherwise be lost without anyone noticing.
  const unknown = Object.keys(input).find(key => !Object.hasOwn(limits, key));
  if (unknown !== undefined) throw invalid("Unknown issue field.");
  const title = field(input, "title");
  if (/[\r\n\u0085\u2028\u2029]/.test(title)) throw invalid("The issue title must be one line.", "Put the details in description.");
  return { title, description: field(input, "description"), hypothesis: input.hypothesis === undefined || input.hypothesis === null ? null : field(input, "hypothesis") };
}

function field(input: Record<string, unknown>, name: keyof typeof limits) {
  const value = input[name];
  if (typeof value !== "string" || !value.trim()) throw invalid(`The issue ${name} must be nonempty text.`);
  const text = value.trim();
  if (!text.isWellFormed()) throw invalid(`The issue ${name} contains invalid Unicode.`, "Send well-formed Unicode text.");
  if (text.length > limits[name]) throw invalid(`The issue ${name} is longer than ${limits[name]} characters.`, "Shorten it; link to longer evidence instead of pasting it.");
  if (text.includes("\0")) throw invalid(`The issue ${name} contains a NUL character.`, "Send plain text.");
  return text;
}
