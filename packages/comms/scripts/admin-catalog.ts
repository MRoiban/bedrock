const delivery = ["--secret-to <pebble>", "--secret-name <NAME>", "--print", "--discard"];
type Effect = "read-only" | "mutating" | "mints-token" | "restarts-target";
interface Command { command: string; args: string[]; flags: string[]; grants: string[]; effects: Effect[]; conditions: string[]; idempotency: string }
const entry = (command: string, args: string[], flags: string[], grants: string[], effects: string[], idempotency: string): Command => ({
  command, args, flags: [...flags, "--json"], grants: grants.map(grant => grant.split(" (")[0]!),
  effects: [...new Set(effects.flatMap(effect => {
    const kind = (["read-only", "mutating", "mints-token", "restarts-target"] as const).find(kind => effect.startsWith(kind));
    return kind ? [kind] : [];
  }))],
  conditions: [...effects.filter(effect => !["read-only", "mutating", "mints-token", "restarts-target"].includes(effect)), ...grants.filter(grant => grant.includes(" ("))],
  idempotency,
});
const read = (command: string) => entry(command, [], [], [`query:${command}`], ["read-only", "mints-token"], "Repeat safely; temporary admin token cleaned up.");
export const CATALOG = {
  exitCodes: { "0": "Success (check reports may contain warnings/drift; inspect their statuses).", "1": "Operational failure; doctor or Discord setup completed with failing checks.", "2": "Invalid arguments." },
  notes: ["All flags use --flag value or --flag=value. --help shows help; --json emits one envelope.", "Owner calls mint and revoke a temporary admin credential even for read-only commands. Doctor never sends mail or changes provider/server configuration.", "Minting requires exactly one delivery choice. --secret-to restarts the target; --wrangler updates the Worker secret. --print is the only raw token output.", "Cloudflare environment: CLOUDFLARE_API_TOKEN or Wrangler OAuth; COMMS_CF_ZONE_ID, COMMS_CF_ACCOUNT_ID, COMMS_MAIL_DOMAIN. Doctor Worker probe: COMMS_MAIL_RELAY_URL."],
  commands: [
    entry("help", [], [], [], ["read-only"], "No credentials required."),
    entry("describe", [], [], [], ["read-only"], "No credentials required."),
    entry("login", [], ["--callback-port <1–65535>", "--paste"], [], ["mutating", "mints-token"], "Creates scoped credential, saves 0600 configuration and revokes bootstrap credential."),
    entry("status", [], [], ["query:overview", "query:settings"], ["read-only", "mints-token"], "Repeat safely."),
    entry("doctor", [], [], ["query:settings", "query:clients", "query:destinations", "route:GET /api/v1/admin/discord"], ["read-only", "mints-token"], "Repeat safely; inspect each check, including unknowns."),
    read("overview"), read("clients"), read("destinations"),
    entry("cloudflare sync-routes", [], ["--check", "--apply"], ["query:clients"], ["read-only by default", "mutating with --apply", "mints-token"], "Reconciles literals plus subaddress support; --apply converges. Recheck after uncertain writes."),
    entry("tokens prune", [], ["--apply"], [], ["read-only by default", "mutating with --apply"], "Revokes only stale journaled admin credentials; repeated revocations are safe."),
    entry("client register", ["name"], ["--display <name> (required)", "--sender <local>", "--external", "--channels <email,poke,ntfy,discord,log>", "--rate-hour <N>", "--rate-day <N>", ...delivery], ["mutation:registerClient"], ["mutating", "mints-token", "restarts-target with --secret-to"], "Name is unique; reconcile uncertain linkage before retrying. Returns route sync hint."),
    entry("client rotate", ["name"], delivery, ["mutation:rotateClientToken"], ["mutating", "mints-token", "restarts-target with --secret-to"], "Each call replaces and revokes the predecessor. Reconcile uncertain outcomes."),
    entry("client revoke", ["name"], [], ["mutation:revokeClient"], ["mutating", "mints-token"], "Repeated revocation is safe. Returns route sync hint."),
    entry("client update", ["name"], ["--display <name>", "--external", "--no-external", "--channels <channels>", "--rate-hour <N>", "--rate-day <N>"], ["mutation:updateClient"], ["mutating", "mints-token"], "Repeating the same patch is safe."),
    entry("destination set", ["id"], ["--email <address|none>", "--poke <on|off>", "--ntfy <on|off>", "--label <label>"], ["query:destinations", "mutation:upsertDestination"], ["mutating", "mints-token"], "Preserves unspecified fields; repeating same values is safe."),
    entry("destination verified", ["id", "on|off"], [], ["mutation:markEmailVerified"], ["mutating", "mints-token"], "Manual override. Repeat safely."),
    entry("destination verify", ["id"], ["--check-cloudflare (required)"], ["query:destinations", "mutation:markEmailVerified"], ["mutating", "mints-token"], "Marks verified only after exact Cloudflare address match. Repeat safely."),
    entry("destination invite", ["id"], ["--channels <discord> (required)", "--label <text>", "--expires <N>(m|h|d)"], ["mutation:createInvite"], ["mutating", "mints-token"], "Each call creates a new shareable invite (default 7d, range 10m–30d); may create a destination or update its label."),
    entry("destination invites", ["id"], [], ["query:invites"], ["read-only", "mints-token"], "Repeat safely; lists invite states newest first."),
    entry("destination invite-revoke", ["inviteId"], [], ["mutation:revokeInvite"], ["mutating", "mints-token"], "Repeated revocation is safe; unknown ids return NOT_FOUND."),
    entry("destination unlink", ["id"], ["--channel <discord> (required)"], ["mutation:unlinkDestination"], ["mutating", "mints-token"], "Repeated unlinking is safe; returns whether a link was removed."),
    entry("discord setup", [], ["--check", "--apply"], ["route:GET /api/v1/admin/discord", "route:POST /api/v1/admin/discord/setup (only with --apply)"], ["read-only by default", "mutating with --apply", "mints-token"], "Checks by default; --apply converges the interactions endpoint after deployment. Never exposes Discord credentials."),
    entry("settings", [], ["--owner-name <text|none>", "--quiet <on|off>", "--quiet-start <HH:MM>", "--quiet-end <HH:MM>", "--quiet-tz <zone>", "--body-days <N>", "--row-days <N>", "--high <channels>", "--normal <channels>", "--low <channels>"], ["query:settings", "mutation:updateSettings (only with flags)"], ["read-only without flags", "mutating with flags", "mints-token"], "Repeats patch safely; preserves unspecified fields."),
    entry("test", ["destination", "email|poke|ntfy|discord|log"], [], ["mutation:sendTest"], ["mutating", "mints-token"], "Each call enqueues a new test message and may send through providers."),
    entry("inbound-token", [], [...delivery, "--wrangler"], ["mutation:createInboundToken"], ["mutating", "mints-token", "restarts-target with --secret-to"], "Each call revokes predecessor; --wrangler writes Worker secret. Reconcile uncertain outcomes."),
    entry("ntfy subscription", [], ["--output <file> (required)"], [], ["mutating local file", "reads local secret values only on explicit invocation"], "Creates a new 0600 file; refuses overwrite. Reads BEDROCK_HOME/pebbles/comms/secrets.json."),
    entry("query", ["name", "JSON (optional, default null)"], [], ["query:<name>"], ["read-only", "mints-token"], "Repeat safely."),
    entry("mutation", ["name", "JSON (optional, default null)"], [], ["mutation:<name>"], ["mutating", "mints-token"], "Depends on function; minting functions require dedicated commands."),
  ],
};
export const HELP = `bun run admin <command> [--json]\n${CATALOG.commands.map(command => `  ${command.command} ${command.args.join(" ")} ${command.flags.filter(flag => flag !== "--json").join(" ")}`).join("\n")}\nGlobal flags: --json, --help.\nExit codes: 0 success, 1 operational failure (or failing doctor/Discord setup), 2 invalid arguments.\nToken delivery requires exactly one of --secret-to, --wrangler (inbound only), --print, --discard.\nEnvironment: COMMS_ADMIN_TOKEN, BEDROCK_API_URL, COMMS_URL, XDG_CONFIG_HOME; Cloudflare options: admin describe --json.\n`;
