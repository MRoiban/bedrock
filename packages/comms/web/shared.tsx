import { useMutation } from "bedrock/react";
import { Badge, useToast, type DisplayTone } from "@bedrock/ui";
import type pebble from "../pebble";

export type Pebble = typeof pebble;
export type MutationName = keyof Pebble["mutations"] & string;

export const CHANNELS = ["email", "poke", "ntfy", "discord", "log"] as const;
export const URGENCIES = ["high", "normal", "low"] as const;

const TONES: Record<string, DisplayTone> = {
  ok: "success", sent: "success", unconfigured: "neutral", failing: "danger", degraded: "warning",
  failed: "danger", partial: "warning", queued: "info", sending: "info", deferred: "warning", suppressed: "neutral",
};
export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={TONES[status] ?? "neutral"}>{status}</Badge>;
}

export function formatTime(ms: number | null | undefined) {
  if (!ms) return "—";
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/**
 * A mutation that reports failures as a toast with Bedrock's hint, so every button
 * explains what went wrong and how to fix it. Resolves to undefined on failure.
 */
export function useAction<N extends MutationName>(name: N, success?: string) {
  const { mutate, isPending } = useMutation<Pebble, N>(name);
  const { toast } = useToast();
  const run = async (...args: Parameters<typeof mutate>) => {
    try {
      const value = await mutate(...args);
      if (success) toast({ title: success, tone: "success", duration: 3000 });
      return value;
    } catch (error) {
      const typed = error as { message?: string; hint?: string };
      toast({ title: typed.message ?? "Something went wrong.", ...(typed.hint ? { description: typed.hint } : {}), tone: "danger", duration: 8000 });
      return undefined;
    }
  };
  return { run, isPending };
}

export function Json({ value }: { value: unknown }) {
  return <pre className="comms-pre">{JSON.stringify(value, null, 2)}</pre>;
}
