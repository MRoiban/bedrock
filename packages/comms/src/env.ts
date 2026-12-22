// Secrets arrive as environment variables (`bedrock secrets set comms NAME`).
// Read them at call time so `bedrock secrets set --restart` and tests see fresh values.
export type Env = Record<string, string | undefined>;
/** Mail needs its own MX/TXT records, which a pebble's own hostname (a tunnel CNAME) cannot hold. */
export const mailDomain = (env: Env) => env.COMMS_MAIL_DOMAIN || new URL(publicUrl(env)).hostname.replace(/^[^.]+\./, "notify.");
/** `bedrock dev` children run with BEDROCK_DEV=1; there unconfigured channels fall back to `log`. */
export const isDev = (env: Env) => env.BEDROCK_DEV === "1";
/** Absolute public origin for links shown to people (invites, OAuth redirect). No trailing slash. */
export const publicUrl = (env: Env) => (env.COMMS_PUBLIC_URL || env.BEDROCK_PUBLIC_URL || "http://comms.localhost").replace(/\/+$/, "");
