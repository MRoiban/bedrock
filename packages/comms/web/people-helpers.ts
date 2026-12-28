export type LinkChannel = "discord";
export const INVITE_CHANNELS = [{ id: "discord", label: "Discord" }] as const;
export const DAY_MS = 86_400_000;

export interface PersonLink {
  channel: LinkChannel;
  externalId: string;
  externalName: string | null;
  status: "active" | "disconnected";
  linkedAt: number;
  updatedAt: number;
  lastError: { code: string; message: string; hint?: string | null; at?: number } | null;
}
export interface InviteView {
  id: string;
  destinationId: string;
  channels: LinkChannel[];
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  used: { discord?: number | null };
  state: "active" | "used" | "expired" | "revoked";
}

export function relativeExpiry(expiresAt: number, now: number): string {
  const remaining = expiresAt - now;
  if (remaining <= 0) return "expired";
  if (remaining < 60_000) return "expires in less than a minute";
  const [amount, unit] = remaining >= DAY_MS ? [Math.ceil(remaining / DAY_MS), "day"]
    : remaining >= 3_600_000 ? [Math.ceil(remaining / 3_600_000), "hour"]
    : [Math.ceil(remaining / 60_000), "minute"];
  return `expires in ${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

export function pendingInvites(invites: InviteView[], destinationId: string, now: number): InviteView[] {
  return invites.filter(invite => invite.destinationId === destinationId && invite.state === "active"
    && invite.revokedAt === null && invite.expiresAt > now && invite.channels.includes("discord") && invite.used.discord == null)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function discordStatus(destinationId: string, links: PersonLink[], invites: InviteView[], now: number) {
  const link = links.find(link => link.channel === "discord");
  if (link?.status === "active") return { kind: "connected" as const,
    text: `Discord connected ✓${link.externalName ? ` · ${link.externalName}` : ""}` };
  if (link?.status === "disconnected") {
    const removed = !link.lastError || /(?:^|_)(50278|50007|10013)$/.test(link.lastError.code);
    return { kind: "disconnected" as const, text: `Disconnected: ${removed ? "they removed the app" : link.lastError!.message}` };
  }
  const invite = pendingInvites(invites, destinationId, now)[0];
  if (invite) return { kind: "pending" as const, text: `Invite pending · ${relativeExpiry(invite.expiresAt, now)}` };
  return { kind: "none" as const, text: "Not connected" };
}

export function shareMode(navigator: { share?: unknown } | undefined): "share" | "copy" {
  return typeof navigator?.share === "function" ? "share" : "copy";
}
export function inviteShareText(ownerName: string | null | undefined): string {
  return `${ownerName?.trim() ? `${ownerName.trim()} invited you.` : "You're invited."} Tap to get notifications on Discord`;
}
