import { definePebble, detached, job, publicRoute, type DetachedRouteDefinition } from "bedrock";
import agentGuide from "./docs/agents.md" with { type: "text" };
// @ts-expect-error Bun loads the TypeScript file as text rather than evaluating its exports.
import clientSource from "bedrock/comms-client" with { type: "text" };
import { openapi } from "./client/openapi";
import { apiRoutes, detachedRoutes } from "./src/api";
import { discordAdminRoutes } from "./src/discord-admin";
import { discordOAuthRoutes } from "./src/discord-oauth";
import { discordInteractions } from "./src/interactions";
import { publicUrl } from "./src/env";
import { functions } from "./src/functions";
import { health } from "./src/health";
import { MAX_INBOUND_BODY_BYTES } from "./src/inbound";
import { CLIENT_PERMISSIONS } from "./src/permissions";
import { runRetention } from "./src/retention";
import { schema } from "./src/schema";
import { commsServices, resolveDeps, type CommsDeps } from "./src/services";
import { attachments, inboundRaw } from "./src/storage";

/**
 * comms: other pebbles register as clients, get a token, and send messages through
 * /api/v1. comms picks the channel (email, Poke, …) and owns delivery: queueing,
 * retries, rate limits and logs. Provider calls happen only in the dispatcher service.
 */
export function createCommsPebble(options: CommsDeps = {}) {
  const deps = resolveDeps(options);
  const { queries, mutations } = functions(deps);
  return definePebble({
    name: "comms", access: "creators", tokens: { profiles: { caller: CLIENT_PERMISSIONS } }, sync: true,
    schema, storage: [attachments, inboundRaw],
    services: commsServices(deps),
    queries, mutations,
    maxRequestBodySize: MAX_INBOUND_BODY_BYTES,
    routes: {
      ...detachedRoutes(apiRoutes(deps)),
      ...detachedRoutes(discordAdminRoutes(deps)),
      ...Object.fromEntries(Object.entries(discordOAuthRoutes(deps)).map(([key, handler]) => [key, publicRoute(detached(handler as DetachedRouteDefinition["run"]))])),
      "POST /discord/interactions": publicRoute(detached(discordInteractions(deps) as DetachedRouteDefinition["run"])),
      // Agents read the guide before they hold a token; it contains no secrets.
      "GET /agents.md": publicRoute(() => new Response(agentGuide.replaceAll("https://comms.example.com", publicUrl(deps.env())), { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=300" } })),
      "GET /client.ts": publicRoute(() => new Response(clientSource, { headers: { "content-type": "application/typescript; charset=utf-8", "cache-control": "public, max-age=300" } })),
      "GET /openapi.json": publicRoute(() => Response.json(openapi, { headers: { "cache-control": "public, max-age=300" } })),
      // Public, so it reports states only: no counts, no addresses.
      "GET /health": publicRoute(detached(async (_request, _server, ctx) =>
        Response.json(await ctx.read(({ db }) => health(db, deps.env()))))),
    },
    jobs: {
      retention: job("30 3 * * *", ctx => runRetention(ctx)),
    },
    web: "./web/index.html",
  });
}

export default createCommsPebble();
