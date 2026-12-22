import { useMutation, useQuery } from "bedrock/react";
import { useAction, type Pebble } from "./shared";

type Destination = NonNullable<ReturnType<typeof useQuery<Pebble, "destinations">>["data"]>[number];
export type Person = Destination;
export type InviteResult = Awaited<ReturnType<ReturnType<typeof useMutation<Pebble, "createInvite">>["mutate"]>>;

export const usePeopleAction = useAction;
export const useInvites = (name: "invites", args: { destination?: string }) => useQuery<Pebble, "invites">(name, args);
export const ownerDisplayName = (settings: { ownerName?: string | null } | undefined): string | null => settings?.ownerName ?? null;
