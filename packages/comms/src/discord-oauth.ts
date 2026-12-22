import { and, eq } from "bedrock";
import type { DetachedContext } from "bedrock";
import { CommsError } from "./errors";
import { DISCORD_API, DISCORD_AUTHORIZE, DISCORD_TIMEOUT_MS, USER_AGENT, discordConfigured, discordRedirectUri } from "./discord-api";
import type { DispatcherDeps } from "./dispatcher";
import { claimState, findInvite, startState, validInvite } from "./invites";
import { COMMS_CLIENT, enqueue, parse, prepare, sendSchema } from "./messages";
import { alreadyLinkedPage, cancelledPage, failurePage, invalidPage, joinPage, readBody, successPage, unconfiguredPage } from "./pages";
import { clients, destinationLinks, destinations, invites } from "./schema";
import { readOwnerName } from "./settings";
import type { CommsServices } from "./services";

type Ctx = DetachedContext<CommsServices>;
const ownerName = (ctx: Ctx) => ctx.read(({ db }) => readOwnerName(db) ?? "the owner");
// Never log thrown fetch/JSON errors: upstream data and URLs can contain credentials.
async function discordUser(deps: DispatcherDeps, code: string) {
  const env = deps.env();
  const tokenResponse = await deps.fetch(`${DISCORD_API}/oauth2/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: discordRedirectUri(env),
      client_id: env.DISCORD_CLIENT_ID!, client_secret: env.DISCORD_CLIENT_SECRET! }), signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
  });
  if (!tokenResponse.ok) return null;
  const token: unknown = await tokenResponse.json();
  if (!token || typeof token !== "object" || !("access_token" in token) || typeof token.access_token !== "string" || !token.access_token) return null;
  const userResponse = await deps.fetch(`${DISCORD_API}/users/@me`, {
    headers: { Authorization: `Bearer ${token.access_token}`, "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(DISCORD_TIMEOUT_MS),
  });
  if (!userResponse.ok) return null;
  const user: unknown = await userResponse.json();
  if (!user || typeof user !== "object" || !("id" in user) || typeof user.id !== "string" || !user.id || user.id.length > 32 || /[^0-9]/.test(user.id)) return null;
  const name = "global_name" in user && typeof user.global_name === "string" ? user.global_name
    : "username" in user && typeof user.username === "string" ? user.username : null;
  return { id: user.id, name };
}
export function discordOAuthRoutes(deps: DispatcherDeps) {
  return {
    "GET /join/:code": async (request: Request, _server: unknown, ctx: Ctx) => {
      try {
        const code = decodeURIComponent(new URL(request.url).pathname.split("/").pop()!);
        return await ctx.read(({ db }) => {
          const owner = readOwnerName(db) ?? "the owner", invite = findInvite(db, code);
          const destination = invite ? db.select().from(destinations).where(eq(destinations.id, invite.destinationId)).get() : undefined;
          return validInvite(invite, "discord") && destination ? joinPage(owner, destination.label, code) : invalidPage(owner);
        });
      } catch { return invalidPage(await ownerName(ctx)); }
    },
    "POST /discord/start": async (request: Request, _server: unknown, ctx: Ctx) => {
      try {
        const owner = await ownerName(ctx);
        if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return failurePage(400);
        const body = await readBody(request, 4096);
        if (body === null) return failurePage(413);
        const form = new URLSearchParams(new TextDecoder().decode(body));
        if (form.getAll("invite").length !== 1) return invalidPage(owner);
        if (!discordConfigured(deps.env())) {
          const valid = await ctx.read(({ db }) => validInvite(findInvite(db, form.get("invite")!), "discord"));
          return valid ? unconfiguredPage(owner) : invalidPage(owner);
        }
        const state = await ctx.write(({ db }) => startState(db, form.get("invite")!));
        if (!state) return invalidPage(owner);
        const env = deps.env(), location = new URL(DISCORD_AUTHORIZE);
        location.search = new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID!, response_type: "code", redirect_uri: discordRedirectUri(env),
          scope: "identify applications.commands", integration_type: "1", state, prompt: "consent" }).toString();
        return new Response(null, { status: 303, headers: { Location: location.toString(), "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" } });
      } catch { return failurePage(500); }
    },
    "GET /discord/callback": async (request: Request, _server: unknown, ctx: Ctx) => {
      try {
        const params = new URL(request.url).searchParams;
        if (params.getAll("state").length !== 1) return failurePage();
        const state = await ctx.write(({ db }) => claimState(db, params.get("state")!));
        if (!state || state.channel !== "discord") return failurePage();
        if (params.has("error")) {
          if (params.get("error") !== "access_denied") return failurePage();
          const canRetry = await ctx.read(({ db }) => validInvite(db.select().from(invites).where(eq(invites.id, state.inviteId)).get(), "discord"));
          return cancelledPage(canRetry);
        }
        if (params.getAll("code").length !== 1 || !params.get("code") || params.get("code")!.length > 4096) return failurePage();
        if (!discordConfigured(deps.env())) return unconfiguredPage(await ownerName(ctx));
        let user;
        try { user = await discordUser(deps, params.get("code")!); } catch { return failurePage(502); }
        if (!user) return failurePage(502);
        // An enqueue failure rolls back the link and invite use in this same slot.
        const result = await ctx.write(async fctx => {
          const { db } = fctx, now = Date.now(), owner = readOwnerName(db) ?? "the owner";
          const invite = db.select().from(invites).where(eq(invites.id, state.inviteId)).get();
          if (!validInvite(invite, "discord", now) || !db.select({ id: destinations.id }).from(destinations).where(eq(destinations.id, invite.destinationId)).get()) return "invalid" as const;
          const existing = db.select().from(destinationLinks).where(and(eq(destinationLinks.channel, "discord"), eq(destinationLinks.externalId, user.id))).get();
          if (existing && existing.destinationId !== invite.destinationId) return "elsewhere" as const;
          const link = { externalId: user.id, externalName: user.name, status: "active" as const, linkedAt: now, updatedAt: now, lastError: null };
          db.insert(destinationLinks).values({ destinationId: invite.destinationId, channel: "discord", ...link })
            .onConflictDoUpdate({ target: [destinationLinks.destinationId, destinationLinks.channel], set: link }).run();
          db.update(invites).set({ used: { ...invite.used, discord: now } }).where(eq(invites.id, invite.id)).run();
          const client = db.select().from(clients).where(eq(clients.name, COMMS_CLIENT)).get();
          if (!client) throw new Error("Missing built-in client");
          // A rate-limited welcome must not undo the link: checkRate throws before enqueue inserts anything.
          await enqueue(fctx, client, prepare(parse(sendSchema, { to: [invite.destinationId], channels: ["discord"], urgency: "high",
            idempotency_key: `welcome:${invite.destinationId}:${now}`, subject: "Welcome to Comms",
            text: `${owner}'s apps will send you notifications here. Press Acknowledge on a message to let the sender know you've seen it. You can remove Comms any time in Discord → User Settings → Authorized Apps.` })), deps.env())
            .catch(error => { if (!(error instanceof CommsError && error.code === "RATE_LIMITED")) throw error; });
          return "connected" as const;
        });
        if (result === "invalid") return failurePage();
        if (result === "elsewhere") return alreadyLinkedPage(await ownerName(ctx));
        ctx.services.dispatcher.wake();
        return successPage();
      } catch { return failurePage(500); }
    },
  };
}
