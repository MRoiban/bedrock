import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHmac } from "node:crypto";
import { startPebble } from "bedrock/server";
import { createCommsPebble } from "../pebble";
import type { FetchFn } from "../src/channels/types";
import type { Env } from "../src/env";

// Never touch ~/.bedrock: every runtime gets a temporary home and data directory.
export const home = mkdtempSync(join(tmpdir(), "comms-test-"));
process.env.BEDROCK_HOME = home;
process.env.BEDROCK_IDENTITY_SECRET = "test-secret";
process.env.BEDROCK_CREATORS = JSON.stringify(["owner@example.test"]);
export const owner = { id: "owner", email: "owner@example.test", name: "Owner" };

export interface Call { url: string; body: any }
export type Provider = (call: Call) => Response | Promise<Response>;

/** A comms runtime whose providers are in-process fakes: no real Cloudflare or Poke calls. */
export async function startComms(name: string, envOverrides: Env = {}, options: { quietHours?: boolean } = {}) {
  const calls: Call[] = [];
  const providers: { email: Provider; poke: Provider; ntfy: Provider; discord: Provider } = {
    email: ({ body }) => Response.json({ success: true, errors: [], result: { delivered: [body.to], queued: [], permanent_bounces: [] } }),
    poke: () => Response.json({ success: true }),
    ntfy: () => Response.json({ id: "ntfy-msg-1" }),
    discord: ({ url }) => Response.json({ id: url.endsWith("/users/@me/channels") ? "discord-dm-1" : "discord-msg-1" }),
  };
  const env: Env = { BEDROCK_PUBLIC_URL: "https://comms.example.test", BEDROCK_CREATORS: process.env.BEDROCK_CREATORS, CF_ACCOUNT_ID: "acct", CF_EMAIL_TOKEN: "cf-token", POKE_API_KEY: "poke-key", NTFY_TOPIC: "secret-topic-123",
    DISCORD_BOT_TOKEN: "discord-bot-token", DISCORD_CLIENT_ID: "100000000000000001", DISCORD_CLIENT_SECRET: "discord-client-secret", DISCORD_PUBLIC_KEY: "00".repeat(32), ...envOverrides };
  const fetch: FetchFn = async (input, init) => {
    const body = init?.body instanceof FormData ? init.body.get("payload_json") : init?.body;
    const call = { url: String(input), body: body ? JSON.parse(String(body)) : null };
    calls.push(call);
    if (env.COMMS_MAIL_RELAY_URL && call.url === `${env.COMMS_MAIL_RELAY_URL.replace(/\/+$/, "")}/send`) return providers.email(call);
    if (call.url.startsWith("https://api.cloudflare.com/")) return providers.email(call);
    if (call.url.startsWith("https://poke.com/")) return providers.poke(call);
    if (call.url.startsWith("https://ntfy.sh")) return providers.ntfy(call);
    if (call.url.startsWith("https://discord.com/")) return providers.discord(call);
    throw new Error(`Unexpected network call to ${call.url}`);
  };
  const pebble = createCommsPebble({ fetch, env: () => env });
  const runtime = await startPebble({ dir: resolve(import.meta.dir, ".."), dataDir: join(home, name), port: 0, pebble: { ...pebble, web: undefined } });
  const url = (path: string) => new URL(path, runtime.server.url);
  const execute = async (kind: "query" | "mutation", fn: string, args: unknown = null) =>
    (await runtime.execute(kind, fn, args, new Request(runtime.server.url), { user: owner })).value;
  const identity = () => {
    const json = JSON.stringify(owner); const ts = String(Date.now());
    return { "x-bedrock-user": json, "x-bedrock-user-ts": ts, "x-bedrock-signature": createHmac("sha256", "test-secret").update(`${json}\n${ts}`).digest("hex") };
  };
  /** Calls the HTTP API with a client token, or as the signed-in owner when token is "session". */
  const api = async (method: string, path: string, token: string | null, body?: unknown) => {
    const auth: Record<string, string> = token === "session" ? { ...identity(), origin: new URL(runtime.server.url).origin } : token ? { authorization: `Bearer ${token}` } : {};
    const response = await globalThis.fetch(url(path), { method, headers: { ...auth, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, json: await response.json() as any };
  };
  // Tests run on the real clock; without this, runs inside 23:00–07:30 Brussels would defer push deliveries.
  if (!options.quietHours) await execute("mutation", "updateSettings", { quiet: { enabled: false, start: "23:00", end: "07:30", tz: "Europe/Brussels" } });
  return { runtime, calls, providers, env, url, execute, api, stop: () => runtime.stop() };
}

export async function eventually<T>(check: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error("Condition timed out");
    await Bun.sleep(20);
  }
}

export const cleanup = () => rmSync(home, { recursive: true, force: true });
