import { BedrockError } from "../error";
import { previewBase } from "../preview";

export const deployActions = ["deploy", "lifecycle", "logs", "secrets", "status", "service-tokens", "monitor"] as const;
export interface TokenScope { pebbles: string[]; actions: string[] }
export function validateTokenScope(input: unknown): TokenScope | null {
  if (input === undefined || input === null) return null;
  const scope = input as TokenScope;
  if (!Array.isArray(scope.pebbles) || !scope.pebbles.length || scope.pebbles.some(glob => typeof glob !== "string" || !/^[a-z0-9*?-]{1,64}$/.test(glob)) ||
      !Array.isArray(scope.actions) || !scope.actions.length || scope.actions.some(action => !deployActions.includes(action as typeof deployActions[number])))
    throw new BedrockError("INVALID_ARGS", "Invalid deploy token scope.", "Supply nonempty pebbles globs and actions: deploy,lifecycle,logs,secrets,status,service-tokens,monitor.");
  return { pebbles: [...new Set(scope.pebbles)], actions: [...new Set(scope.actions)] };
}
export function matchesPebble(scope: TokenScope, name: string) {
  // A token for a pebble also covers its preview.
  return scope.pebbles.some(glob => new RegExp(`^${glob.replaceAll("*", ".*").replaceAll("?", ".")}$`).test(previewBase(name)));
}
export function authorizeScope(scope: TokenScope | null, request: Request) {
  if (!scope) return;
  const url = new URL(request.url);
  let action: string | undefined;
  let name: string | undefined;
  if (request.method === "GET" && ["/api/status", "/api/pebbles"].includes(url.pathname)) action = "status";
  else if (request.method === "POST" && ["/api/deploy", "/api/preview"].includes(url.pathname)) { action = "deploy"; name = url.searchParams.get("name") ?? ""; }
  // An issue's pebble is unknown until it is loaded, so the issues API checks the globs for /api/issues/:id.
  else if (request.method === "GET" && /^\/api\/issues(?:\/[^/]+)?$/.test(url.pathname)) { action = "logs"; name = url.searchParams.get("pebble") ?? undefined; }
  else if (request.method === "POST" && /^\/api\/issues\/[^/]+\/fix$/.test(url.pathname)) action = "lifecycle";
  else {
    const match = /^\/api\/pebbles\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
    if (match) {
      name = match[1]!;
      const endpoint = match[2];
      if (endpoint === "errors" || endpoint?.startsWith("errors/")) action = request.method === "GET" ? "logs" : request.method === "POST" ? "lifecycle" : undefined;
      else if (endpoint === "issues" && request.method === "POST") action = "lifecycle";
      else if (endpoint === "secrets" && ["GET", "PUT"].includes(request.method)) action = "secrets";
      else if (endpoint === "service-tokens" && request.method === "POST" || endpoint?.startsWith("service-tokens/") && request.method === "DELETE") action = "service-tokens";
      else if (endpoint && ["custom-metrics", "metrics", "resources", "lifecycle"].includes(endpoint) && request.method === "GET") action = "status";
      else if (endpoint === "events" && request.method === "GET") action = "logs";
      else if (endpoint === "logs" && request.method === "GET") action = "logs";
      else if (endpoint && ["start", "stop", "restart", "rollback"].includes(endpoint) && request.method === "POST" || !endpoint && request.method === "DELETE") action = "lifecycle";
    }
  }
  const monitorName = /^\/api\/jobs\/([^/]+)\/history$/.exec(url.pathname);
  const monitorPebble = /^\/api\/pebbles\/([^/]+)\/(custom-metrics|metrics|resources|lifecycle|logs|errors(?:\/(?!transitions$)[^/]+)?)$/.exec(url.pathname);
  const monitorChange = /^\/api\/pebbles\/([^/]+)\/errors\/[^/]+\/(resolve|ignore)$/.exec(url.pathname);
  const monitor = request.method === "GET" && (["/api/status", "/api/pebbles", "/api/alerts"].includes(url.pathname) || !!monitorName || !!monitorPebble) ||
    request.method === "POST" && (["/api/alerts/silence", "/api/alerts/test"].includes(url.pathname) || !!monitorChange);
  // Monitors read, file and fix reports; name already holds any pebble the request selected.
  const issue = action !== undefined && /^\/api\/(?:issues(?:\/|$)|pebbles\/[^/]+\/issues$)/.test(url.pathname);
  if (issue && scope.actions.includes("monitor")) action = "monitor";
  if (monitor && scope.actions.includes("monitor")) {
    action = "monitor";
    name = monitorName?.[1] ?? monitorPebble?.[1] ?? monitorChange?.[1];
  }
  if (!action || !scope.actions.includes(action) || name !== undefined && !matchesPebble(scope, name))
    throw new BedrockError("FORBIDDEN", "The deploy token scope does not grant this operation.", `Use a creator token or grant ${action ?? "an unscoped token"}${name !== undefined ? ` for pebble ${name}` : ""}.`);
}
