import type { FunctionArgs, MutationNames, PebbleConfig, QueryNames } from "../config/types";
import type { ClientResult } from "../client/types";
import { remoteError, wireArgs } from "../client/wire";
import { BedrockError } from "../error";
import { connectionSecrets } from "./names";

type Queries<P extends PebbleConfig> = NonNullable<P["queries"]>;
type Mutations<P extends PebbleConfig> = NonNullable<P["mutations"]>;

/** Another pebble on this server, called with the token `bedrock connect <this pebble> <name>` created. */
export interface PebbleConnection<P extends PebbleConfig = PebbleConfig> {
  query<N extends QueryNames<P>>(name: N, args?: FunctionArgs<Queries<P>[N]>, options?: { signal?: AbortSignal }): Promise<ClientResult<Queries<P>[N]>>;
  /** Network failures retry with the same idempotency key, so a mutation never runs twice for one call. */
  mutate<N extends MutationNames<P>>(name: N, args?: FunctionArgs<Mutations<P>[N]>, options?: { idempotencyKey?: string; signal?: AbortSignal }): Promise<ClientResult<Mutations<P>[N]>>;
  /** A plain request to one of its routes. `path` must stay on that pebble. No timeout is applied. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

export const isConnected = (name: string) => {
  const secrets = connectionSecrets(name);
  return !!process.env[secrets.url] && !!process.env[secrets.token];
};

function target(name: string, path: string) {
  const secrets = connectionSecrets(name);
  const url = process.env[secrets.url], token = process.env[secrets.token];
  if (!url || !token) throw new BedrockError("PEBBLE_NOT_CONNECTED", `This pebble has no access to ${name}.`,
    `Run \`bedrock connect <this pebble> ${name}\`; it creates the token and sets ${secrets.url} and ${secrets.token}. Under \`bedrock dev\`, set both in your shell.`);
  let provider: URL;
  try { provider = new URL(path, url); }
  catch { throw new BedrockError("PEBBLE_NOT_CONNECTED", `Invalid ${secrets.url}.`, `Run \`bedrock connect <this pebble> ${name}\` again.`); }
  // An absolute path would otherwise carry the token to another host.
  if (provider.origin !== new URL(url).origin) throw new BedrockError("INVALID_ARGS", "The path leaves the connected pebble.", "Pass a path such as /api/items.");
  // On the host itself, go straight to the daemon instead of out through the tunnel and back.
  const local = process.env.BEDROCK_API_URL;
  return { url: local ? new URL(provider.pathname + provider.search, local) : provider, token, ...(local ? { host: provider.host } : {}) };
}

export function connect<P extends PebbleConfig = PebbleConfig>(name: string): PebbleConnection<P> {
  async function request(path: string, init: RequestInit = {}) {
    const { url, token, host } = target(name, path);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (host) headers.set("host", host);
    try { return await fetch(url, { ...init, headers, redirect: "error" }); }
    catch (error) {
      if (error instanceof BedrockError || init.signal?.aborted) throw error;
      throw new BedrockError("PEBBLE_UNAVAILABLE", `Could not reach ${name}.`, `Check \`bedrock status\` and \`bedrock logs ${name}\`.`);
    }
  }
  async function call(kind: "q" | "m", fn: string, args: unknown, options: { idempotencyKey?: string; signal?: AbortSignal } = {}) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (kind === "m") headers["idempotency-key"] = options.idempotencyKey ?? crypto.randomUUID();
    const body = JSON.stringify(wireArgs(args));
    for (let attempt = 1; ; attempt++) {
      let response: Response, result: any;
      try {
        response = await request(`/_bedrock/${kind}/${encodeURIComponent(fn)}`, { method: "POST", headers, body, signal: options.signal ?? AbortSignal.timeout(30_000) });
        // A truncated success may have committed; the retry replays it under the same key.
        result = response.ok ? await response.json() : await response.json().catch(() => null);
      } catch (error) {
        const retry = attempt < 3 && !options.signal?.aborted && (!(error instanceof BedrockError) || error.code === "PEBBLE_UNAVAILABLE");
        if (!retry) throw error;
        await Bun.sleep(250 * attempt);
        continue;
      }
      if (!response.ok || !result?.ok) throw remoteError(result?.error, response.status);
      return result.value;
    }
  }
  return {
    query: (fn, args, options) => call("q", fn, args, options),
    mutate: (fn, args, options) => call("m", fn, args, options),
    fetch: request,
  };
}
