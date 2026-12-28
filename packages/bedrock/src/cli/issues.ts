import type { Parsed } from "./spec";
import { usageError } from "./args";
import { call } from "./daemon";

export async function issuesCommand(parsed: Parsed, _json: boolean) {
  const { flags, positionals: [target] } = parsed;
  const action = parsed.path[1]!;
  return { command: `issues ${action}`, ...await (await send(parsed, action, flags, target)).json() };
}

function send(parsed: Parsed, action: string, flags: Parsed["flags"], target?: string) {
  if (action === "create") {
    const { "--title": title, "--description": description, "--hypothesis": hypothesis } = flags;
    if (!title || !description) throw usageError(parsed.path, "issues create requires --title <text> and --description <text>.");
    return call(flags, `/api/pebbles/${encodeURIComponent(target!)}/issues`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title, description, hypothesis }),
    });
  }
  if (action === "ls") {
    const query = new URLSearchParams();
    if (target) query.set("pebble", target);
    for (const name of ["state", "cursor"]) if (flags[`--${name}`]) query.set(name, flags[`--${name}`] as string);
    return call(flags, `/api/issues${query.size ? `?${query}` : ""}`);
  }
  const path = `/api/issues/${encodeURIComponent(target!)}`;
  return action === "fix" ? call(flags, `${path}/fix`, { method: "POST" }) : call(flags, path);
}
