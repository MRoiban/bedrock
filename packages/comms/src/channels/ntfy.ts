import { ProviderError, transient, type Channel } from "./types";

const PRIORITY = { high: 5, normal: 3, low: 2 } as const;
export const DEFAULT_NTFY_URL = "https://ntfy.sh";

/**
 * ntfy phone push. Publishes as JSON to the server root ({ topic, title, … }) rather than
 * POST /<topic> with X-Title headers: header values must be ASCII, and subjects are not.
 * The topic is secret (long and random), so deliveries record the target as "ntfy", never the topic.
 */
export const ntfyChannel: Channel = {
  id: "ntfy",
  secrets: ["NTFY_TOPIC"],
  configured: env => !!env.NTFY_TOPIC,
  async send({ env, fetch, client, message }, signal) {
    const base = (env.NTFY_URL || DEFAULT_NTFY_URL).replace(/\/+$/, "");
    const response = await fetch(base, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", ...(env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {}) },
      body: JSON.stringify({ topic: env.NTFY_TOPIC, title: message.subject, message: message.text,
        priority: PRIORITY[message.urgency], tags: [client.name] }),
    });
    if (!response.ok) throw new ProviderError(response.status, "ntfy request failed.");
    const json = await response.json().catch(() => ({})) as { id?: string };
    return json.id ? { providerRef: json.id } : {};
  },
  classify(error) {
    if (!(error instanceof ProviderError)) return transient(error);
    const code = `NTFY_HTTP_${error.status}`;
    if (error.status === 429 || error.status >= 500) return { kind: "retry", code, message: error.message };
    const hint = error.status === 401 || error.status === 403 ?
      "Update NTFY_TOKEN with bedrock secrets set comms NTFY_TOKEN --restart and grant publish access to NTFY_TOPIC." :
      "Check NTFY_URL and NTFY_TOPIC; update them with bedrock secrets set comms NTFY_URL --restart and bedrock secrets set comms NTFY_TOPIC --restart. Check the message fields before retrying.";
    return { kind: "permanent", code, message: error.message, hint };
  },
};
