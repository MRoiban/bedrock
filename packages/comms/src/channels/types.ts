import type { Env } from "../env";

export type ChannelId = "email" | "poke" | "ntfy" | "discord" | "log";
export const CHANNEL_IDS = ["email", "poke", "ntfy", "discord", "log"] as const satisfies readonly ChannelId[];

/** Only the call shape we use, so tests can pass a plain function. */
export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DeliveryInput {
  env: Env;
  fetch: FetchFn;
  target: string;
  delivery: { id: string; attempt: number };
  client: { name: string; displayName: string; senderLocalPart: string };
  message: {
    id: string; subject: string; text: string; html: string | null;
    urgency: "low" | "normal" | "high"; untrusted: boolean; replyAllowed: boolean;
  };
  attachments: { filename: string; mime: string; disposition: "attachment" | "inline"; contentId: string | null; content: string /* base64 */ }[];
}

export interface Classification { kind: "retry" | "permanent" | "defer"; until?: number; code: string; message: string; hint?: string; recipientGone?: true }

export interface Channel {
  id: ChannelId;
  /** Secrets this channel needs; named in CHANNEL_UNCONFIGURED hints. */
  secrets: readonly string[];
  configured(env: Env): boolean;
  send(input: DeliveryInput, signal: AbortSignal): Promise<{ providerRef?: string }>;
  classify(error: unknown): Classification;
}

/** A provider's HTTP failure, kept structured so `classify` can map it without string parsing. */
export class ProviderError extends Error {
  readonly dailyQuota: boolean;
  constructor(readonly status: number, message: string, readonly codes: number[] = [], readonly permanent = false) {
    super(`The provider answered HTTP ${status}.`);
    // Keep only the classification signal, never the provider's text.
    this.dailyQuota = /daily|quota/i.test(message);
  }
}

/** Timeouts and network failures are transient; anything else unknown is treated as a bug and retried. */
export function transient(error: unknown): Classification {
  const name = (error as { name?: string })?.name;
  if (name === "TimeoutError" || name === "AbortError") return { kind: "retry", code: "TIMEOUT", message: "The provider did not answer in time." };
  return { kind: "retry", code: "NETWORK_ERROR", message: "Unable to contact the provider; comms will retry." };
}
