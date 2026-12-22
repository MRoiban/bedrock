import { EmailMessage } from "cloudflare:email";
import { forwardEmail, type Env as InboundEnv } from "./forward";
import { relayFetch, type RelayEnv } from "./relay";

type Env = InboundEnv & RelayEnv;

export default {
  async fetch(request, env) { return relayFetch(request, env, (from, to, raw) => new EmailMessage(from, to, raw)); },
  async email(message, env) { await forwardEmail(message, env); },
} satisfies ExportedHandler<Env>;
