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
    validateName(pebble); requirePebble(pebble);
    value = await alerts.issues({ type: "create", issue: { pebble, ...parseReport(await request.json().catch(() => null)) } });
  } else if (known && !known[1] && request.method === "GET") value = await list(url, alerts, scope, requirePebble);
  else if (known?.[1] && request.method === (known[2] ? "POST" : "GET")) {
    const issue = await visibleIssue(alerts, known[1], scope);
    value = known[2] ? await alerts.issues({ type: "fix", issue: issue.id }) : issue;
  } else throw new BedrockError("NOT_FOUND", "Unknown issue operation.", "Use GET /api/issues, GET /api/issues/:id, POST /api/issues/:id/fix or POST /api/pebbles/:name/issues.");
  return Response.json({ ok: true, value }, { headers: { "cache-control": "no-store" } });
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

function parseReport(body: unknown): Omit<NewIssue, "pebble"> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Invalid issue report.");
  const input = body as Record<string, unknown>;
  // A misspelled hypothesis would otherwise be lost without anyone noticing.
  const unknown = Object.keys(input).find(key => !Object.hasOwn(limits, key));
  if (unknown !== undefined) throw invalid("Unknown issue field.");
  const title = field(input, "title");
  if (/[\r\n]/.test(title)) throw invalid("The issue title must be one line.", "Put the details in description.");
  return { title, description: field(input, "description"), hypothesis: input.hypothesis === undefined || input.hypothesis === null ? null : field(input, "hypothesis") };
}

function field(input: Record<string, unknown>, name: keyof typeof limits) {
  const value = input[name];
  if (typeof value !== "string" || !value.trim()) throw invalid(`The issue ${name} must be nonempty text.`);
  const text = value.trim();
  if (text.length > limits[name]) throw invalid(`The issue ${name} is longer than ${limits[name]} characters.`, "Shorten it; link to longer evidence instead of pasting it.");
  if (text.includes("\0")) throw invalid(`The issue ${name} contains a NUL character.`, "Send plain text.");
  return text;
}
