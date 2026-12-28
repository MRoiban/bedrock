import { isDev } from "../env";
import type { Channel } from "./types";

/**
 * Always configured: the dev fallback and the channel tests use. It prints the body
 * only under `bedrock dev`; deployed, it logs ids and sizes so bodies stay out of logs.
 */
export const logChannel: Channel = {
  id: "log",
  secrets: [],
  configured: () => true,
  async send({ env, target, client, message, attachments }) {
    const head = `[comms:log] ${message.id} → ${target} from ${client.name} (${message.urgency})`;
    if (!isDev(env)) console.log(`${head}: ${message.text.length} chars, ${attachments.length} attachments`);
    else {
      const files = attachments.length ? `\n[attachments: ${attachments.map(file => file.filename).join(", ")}]` : "";
      console.log(`${head}\n${message.subject}\n\n${message.text}${files}`);
    }
    return { providerRef: `log:${message.id}` };
  },
  classify: error => ({ kind: "permanent", code: "LOG_FAILED", message: String(error) }),
};
