import { connect, isConnected } from "../connect";
import { BedrockError } from "../error";
import { CommsError, createComms, type CallOptions, type CommsClient } from "./client";

/**
 * Client for the `comms` provider pebble: email, Discord, ntfy and Poke messages to people. Comms owns delivery,
 * retries, quiet hours and routing; a pebble only says what to send. Connect once with `bedrock connect <pebble> comms`.
 */
export { attachment, hashKey, idempotencyKey } from "./client";
export type { Attachment, CallOptions, Channel, CommsClient, Destination, Delivery, DeliveryStatus, InboundAck, InboundReply, InboundResult, Message, MessagesResult, MessageStatus, MessageSummary, SendInput, SendResult, Urgency } from "./client";

const provider = connect("comms");
let override: Partial<CommsClient> | undefined;

async function call<K extends keyof CommsClient>(method: K, args: Parameters<CommsClient[K]>): Promise<Awaited<ReturnType<CommsClient[K]>>> {
  if (override) {
    const stub = override[method] as ((...args: unknown[]) => unknown) | undefined;
    if (!stub) throw new BedrockError("COMMS_NOT_STUBBED", `comms.use() has no ${method}.`, `Pass a ${method} function to comms.use().`);
    return await stub(...args) as Awaited<ReturnType<CommsClient[K]>>;
  }
  if (!isConnected("comms")) throw new BedrockError("COMMS_NOT_CONFIGURED", "This pebble has no access to comms.",
    "Run `bedrock connect <this pebble> comms`. Under `bedrock dev`, set COMMS_URL and COMMS_TOKEN, or use comms.use().");
  let local: BedrockError | undefined;
  // The connection adds the real origin and token; the standalone client only builds paths and reads envelopes.
  const client = createComms({ url: "http://comms.localhost", token: "", fetch: async (input, init) => {
    const { pathname, search } = new URL(String(input));
    try { return await provider.fetch(pathname + search, init); }
    catch (error) {
      if (error instanceof BedrockError && error.code !== "PEBBLE_UNAVAILABLE") local = error;
      throw error;
    }
  } });
  try { return await (client[method] as (...args: unknown[]) => Promise<unknown>)(...args) as Awaited<ReturnType<CommsClient[K]>>; }
  catch (error) {
    if (local) throw local;
    if (!(error instanceof CommsError)) throw error;
    throw new BedrockError(error.code, error.message, error.hint, undefined, { data: { ...error.extra, status: error.status } });
  }
}

export const comms = {
  /**
   * Queues one message; comms delivers and retries it. After any failure, send the identical input again with the same
   * `idempotency_key`. Call it from a detached route, a `{ transaction: false }` job or a service, never inside a database slot.
   */
  send: (...args: Parameters<CommsClient["send"]>) => call("send", args),
  message: (...args: Parameters<CommsClient["message"]>) => call("message", args),
  messages: (...args: Parameters<CommsClient["messages"]>) => call("messages", args),
  destinations: (options?: CallOptions) => call("destinations", [options]),
  inbound: (...args: Parameters<CommsClient["inbound"]>) => call("inbound", args),
  /** For tests: answer calls with `stub` instead of the provider. Returns a function that undoes it. */
  use(stub: Partial<CommsClient>): () => void {
    const previous = override;
    override = stub;
    return () => { override = previous; };
  },
};
