import { expect, test } from "bun:test";
import type { DetachedContext } from "bedrock";
import { detachedRoutes } from "./api";
import { checkDiscord, discordAdminRoutes, setupDiscord } from "./discord-admin";
import { DISCORD_API, DISCORD_SECRETS } from "./discord-api";
import type { DispatcherDeps } from "./dispatcher";
import type { CommsServices } from "./services";

const env = { DISCORD_BOT_TOKEN: "private-bot", DISCORD_CLIENT_ID: "123", DISCORD_CLIENT_SECRET: "private-secret", DISCORD_PUBLIC_KEY: "aabb", COMMS_PUBLIC_URL: "https://comms.example.test/" };
const endpoint = "https://comms.example.test/discord/interactions";
const application = () => ({ id: "123", name: "Comms", verify_key: "AABB", redirect_uris: ["https://comms.example.test/discord/callback"],
  integration_types_config: { "1": { oauth2_install_params: { scopes: ["applications.commands"] } } }, interactions_endpoint_url: endpoint });
function fixture(app: any = application(), responses?: (init?: RequestInit) => Response | Promise<Response>) {
  const calls: { input: string; init?: RequestInit }[] = [];
  let inSlot = false;
  const deps: DispatcherDeps = { env: () => env, fetch: async (input, init) => {
    expect(inSlot).toBe(false);
    expect(String(input)).toBe(`${DISCORD_API}/applications/@me`);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bot private-bot");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    calls.push({ input: String(input), init });
    return responses ? responses(init) : Response.json(app);
  } };
  const ctx = (options: { user?: boolean; token?: string; linked?: boolean; inbound?: string } = {}) => ({
    read: async (fn: (ctx: any) => unknown) => {
      inSlot = true;
      try { return fn({ user: options.user === false ? null : { id: "owner" }, token: options.token ? { id: options.token } : null,
        db: { select: () => ({ from: (table: any) => ({ where: () => ({ get: () => table[Symbol.for("drizzle:Name")] === "clients"
          ? options.linked ? { id: "client" } : undefined : options.inbound ? { value: options.inbound } : undefined }) }) }) } }); }
      finally { inSlot = false; }
    },
  } as unknown as DetachedContext<CommsServices>);
  return { deps, calls, ctx };
}
const checkNamed = (result: Awaited<ReturnType<typeof checkDiscord>>, name: string) => result.checks.find(check => check.name === name)!;

test("Discord check uses only safe metadata, public URL override and case-insensitive verify key", async () => {
  const f = fixture(), result = await checkDiscord(f.deps);
  expect(result).toMatchObject({ configured: true, healthy: true, app: { id: "123", name: "Comms" }, interactionsEndpoint: { current: endpoint, expected: endpoint } });
  expect(result.checks).toHaveLength(6);
  expect(result.checks.every(check => check.status === "ok" && check.hint)).toBe(true);
  for (const secret of [env.DISCORD_BOT_TOKEN, env.DISCORD_CLIENT_SECRET, env.DISCORD_PUBLIC_KEY]) expect(JSON.stringify(result)).not.toContain(secret);
});
test("each missing Discord secret fails with a name-only setup hint and no network", async () => {
  for (const name of DISCORD_SECRETS) {
    const f = fixture(); f.deps.env = () => ({ ...env, [name]: "" });
    const result = await checkDiscord(f.deps);
    expect(result).toMatchObject({ configured: false, missingSecrets: [name], app: null, healthy: false });
    expect(result.checks).toEqual([{ name, status: "fail", hint: `bedrock secrets set comms ${name} --restart` }]);
    expect(f.calls).toHaveLength(0);
  }
});
test("401 fails bot token and leaves dependent checks unknown without reflecting Discord body", async () => {
  const f = fixture(null, () => Response.json({ token: "private-bot" }, { status: 401 }));
  const result = await checkDiscord(f.deps);
  expect(checkNamed(result, "bot_token")).toMatchObject({ status: "fail", hint: expect.stringContaining("DISCORD_BOT_TOKEN") });
  expect(checkNamed(result, "client_id").status).toBe("unknown");
  expect(result).toMatchObject({ app: null, healthy: false });
  expect(JSON.stringify(result)).not.toContain("private-bot");
});
test("check diagnoses wrong id/key/redirect and absent User Install independently", async () => {
  const f = fixture({ ...application(), id: "wrong", verify_key: null, redirect_uris: [], integration_types_config: {} });
  const result = await checkDiscord(f.deps);
  for (const name of ["client_id", "verify_key", "redirect_uri", "user_install"]) expect(checkNamed(result, name).status).toBe("fail");
  expect(checkNamed(result, "client_id").hint).toContain("DISCORD_CLIENT_ID");
  expect(checkNamed(result, "verify_key").hint).toContain("DISCORD_PUBLIC_KEY");
  expect(checkNamed(result, "redirect_uri").hint).toContain("https://comms.example.test/discord/callback");
  expect(checkNamed(result, "user_install").hint).toContain("enable User Install");
  expect(result.healthy).toBe(false);
});
test("missing install scope and a stale interactions endpoint warn; absent optional scopes are allowed", async () => {
  for (const scopes of [[], undefined]) {
    const app = { ...application(), interactions_endpoint_url: null, integration_types_config: { "1": { oauth2_install_params: { scopes } } } };
    const result = await checkDiscord(fixture(app).deps);
    expect(result.healthy).toBe(true);
    expect(checkNamed(result, "user_install").status).toBe("ok");
    expect(checkNamed(result, "interactions_endpoint")).toMatchObject({ status: "warn", hint: "Run bun run admin discord setup --apply after deploying." });
    expect(result.checks.some(check => check.name === "user_install_scopes")).toBe(scopes !== undefined);
  }
});
test("network, HTTP and malformed check errors are sanitized", async () => {
  for (const respond of [() => { throw new Error("private-bot"); }, () => Response.json({ secret: "private-bot" }, { status: 503 }),
    () => new Response("private-bot"), () => Response.json({})]) {
    try { await checkDiscord(fixture(null, respond).deps); throw new Error("expected failure"); }
    catch (error: any) { expect(error.status).toBe(502); expect(JSON.stringify(error)).not.toContain("private-bot"); }
  }
});
test("setup checks, patches the endpoint and returns a fresh check", async () => {
  let current: string | null = null;
  const f = fixture(null, init => {
    if (init?.method === "PATCH") {
      expect(JSON.parse(String(init.body))).toEqual({ interactions_endpoint_url: endpoint });
      expect(new Headers(init.headers).get("content-type")).toBe("application/json");
      current = endpoint; return new Response(null, { status: 204 });
    }
    return Response.json({ ...application(), interactions_endpoint_url: current });
  });
  expect(await setupDiscord(f.deps)).toMatchObject({ applied: true, changed: true, healthy: true, interactionsEndpoint: { current: endpoint } });
  expect(f.calls.map(call => call.init?.method || "GET")).toEqual(["GET", "PATCH", "GET"]);
});
test("setup is a no-op when already configured and refuses other failures before PATCH", async () => {
  const f = fixture();
  expect(await setupDiscord(f.deps)).toMatchObject({ applied: false, changed: false });
  expect(f.calls).toHaveLength(1);
  for (const app of [{ ...application(), id: "wrong" }, { ...application(), integration_types_config: {} }]) {
    const bad = fixture(app);
    await expect(setupDiscord(bad.deps)).rejects.toMatchObject({ code: "DISCORD_NOT_READY", status: 409, hint: expect.stringContaining("Fix these checks") });
    expect(bad.calls).toHaveLength(1);
  }
  const missing = fixture(); missing.deps.env = () => ({});
  await expect(setupDiscord(missing.deps)).rejects.toMatchObject({ code: "DISCORD_NOT_READY", status: 409 });
  expect(missing.calls).toHaveLength(0);
});
test("setup classifies rejected endpoint and sanitizes all other PATCH errors", async () => {
  for (const [status, body, code] of [[400, {}, "DISCORD_ENDPOINT_REJECTED"], [403, { code: 50035 }, "DISCORD_ENDPOINT_REJECTED"], [503, {}, "DISCORD_API_ERROR"]] as const) {
    const f = fixture(null, init => init?.method === "PATCH" ? Response.json({ ...body, message: "private-bot" }, { status }) : Response.json({ ...application(), interactions_endpoint_url: null }));
    await expect(setupDiscord(f.deps)).rejects.toMatchObject({ code, status: 502 });
  }
});
test("guarded routes reject anonymous, client-linked and inbound tokens before any Discord call", async () => {
  for (const options of [{ user: false }, { token: "client-token", linked: true }, { token: "inbound", inbound: "inbound" }]) {
    const f = fixture(), routes = discordAdminRoutes(f.deps);
    // Exercise the same guarded wrapper used by the registered detached routes.
    const { guarded } = await import("./errors");
    for (const handler of Object.values(routes)) {
      const response = await guarded(handler)(new Request("https://comms.example.test"), null, f.ctx(options));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: "FORBIDDEN", hint: "Use bun run admin discord setup with the owner's admin login." } });
    }
    expect(f.calls).toHaveLength(0);
  }
});
test("session and unlinked admin token use a read slot then call Discord outside slots; routes are detached", async () => {
  for (const options of [{}, { token: "admin" }]) {
    const f = fixture(), routes = discordAdminRoutes(f.deps);
    expect((await routes["GET /api/v1/admin/discord"](new Request("https://comms.example.test"), null, f.ctx(options))).status).toBe(200);
    expect((await routes["POST /api/v1/admin/discord/setup"](new Request("https://comms.example.test"), null, f.ctx(options))).status).toBe(200);
    expect(Object.values(detachedRoutes(routes)).every(route => typeof route !== "function")).toBe(true);
  }
});
