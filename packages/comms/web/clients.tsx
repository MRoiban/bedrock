import { useState } from "react";
import { useQuery } from "bedrock/react";
import {
  Alert, Button, Checkbox, Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  Field, FieldDescription, Input, Label, Panel, PanelBody, PanelHeader, Switch, Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@bedrock/ui";
import { TokenDialog } from "./token-dialog";
import { CHANNELS, formatTime, StatusBadge, useAction, type Pebble } from "./shared";

type Channel = (typeof CHANNELS)[number];

function RegisterDialog({ open, onOpenChange, onToken }: { open: boolean; onOpenChange: (open: boolean) => void; onToken: (name: string, token: string) => void }) {
  const [name, setName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [external, setExternal] = useState(false);
  const [channels, setChannels] = useState<Channel[]>(["email", "poke", "ntfy"]);
  const [perHour, setPerHour] = useState(60);
  const [perDay, setPerDay] = useState(500);
  const register = useAction("registerClient");
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent>
      <DialogHeader><DialogTitle>Register client</DialogTitle><DialogDescription>A client is a pebble that sends through comms. It gets its own token, sender name and rate limits.</DialogDescription></DialogHeader>
      <form className="comms-stack" onSubmit={async event => {
        event.preventDefault();
        const result = await register.run({ name, displayName, allowExternalRecipients: external, allowedChannels: channels, ratePerHour: perHour, ratePerDay: perDay });
        if (result?.token) { onOpenChange(false); onToken(result.client.name, result.token); setName(""); setDisplayName(""); }
      }}>
        <Field required><Label>Name</Label><Input value={name} placeholder="chrono" onChange={event => setName(event.target.value)} />
          <FieldDescription>Lowercase slug. It is also the sender name before the @: {name || "name"}.</FieldDescription></Field>
        <Field required><Label>Display name</Label><Input value={displayName} placeholder="Chrono" onChange={event => setDisplayName(event.target.value)} /></Field>
        <Field><Label>Channels</Label><div className="comms-row">{CHANNELS.filter(c => c !== "log").map(channel =>
          <label key={channel} className="comms-check"><Checkbox checked={channels.includes(channel)} onChange={event =>
            setChannels(event.target.checked ? [...channels, channel] : channels.filter(c => c !== channel))} /> {channel}</label>)}</div></Field>
        <Field><div className="comms-row comms-between"><Label>Allow external email recipients</Label><Switch checked={external} onCheckedChange={setExternal} /></div>
          <FieldDescription>Lets this client email any address, not only your destinations. Needs Cloudflare Workers Paid.</FieldDescription></Field>
        <div className="comms-grid-2">
          <Field><Label>Messages per hour</Label><Input type="number" min={1} value={perHour} onChange={event => setPerHour(Number(event.target.value))} /></Field>
          <Field><Label>Messages per day</Label><Input type="number" min={1} value={perDay} onChange={event => setPerDay(Number(event.target.value))} /></Field>
        </div>
        <DialogFooter>
          <DialogClose asChild><Button variant="secondary">Cancel</Button></DialogClose>
          <Button type="submit" loading={register.isPending} disabled={!name.trim() || !displayName.trim() || !channels.length}>Register</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

function ConfirmDialog({ title, description, action, open, onOpenChange, onConfirm }: { title: string; description: string; action: string; open: boolean; onOpenChange: (open: boolean) => void; onConfirm: () => void }) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <DialogFooter>
        <DialogClose asChild><Button variant="secondary">Cancel</Button></DialogClose>
        <Button variant="destructive" onClick={() => { onOpenChange(false); onConfirm(); }}>{action}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function Clients() {
  const { data, error } = useQuery<Pebble, "clients">("clients", undefined);
  const [registering, setRegistering] = useState(false);
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "rotate" | "revoke"; name: string } | null>(null);
  const rotate = useAction("rotateClientToken");
  const revoke = useAction("revokeClient", "Client revoked");
  return <div className="comms-stack">
    <Panel><PanelHeader><span>Clients</span><Button size="sm" onClick={() => setRegistering(true)}>Register client</Button></PanelHeader><PanelBody>
      {error && <Alert tone="danger" title={error.message} />}
      <Table>
        <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Channels</TableHead><TableHead>External</TableHead><TableHead>Rate</TableHead><TableHead>Created</TableHead><TableHead>Status</TableHead><TableHead /></TableRow></TableHeader>
        <TableBody>{data?.map(client => <TableRow key={client.id}>
          <TableCell><strong>{client.displayName}</strong> <code>{client.name}</code></TableCell>
          <TableCell>{client.allowedChannels.join(", ")}</TableCell>
          <TableCell>{client.allowExternalRecipients ? "yes" : "no"}</TableCell>
          <TableCell>{client.ratePerHour}/h · {client.ratePerDay}/d</TableCell>
          <TableCell>{formatTime(client.createdAt)}</TableCell>
          <TableCell>{client.revokedAt ? <StatusBadge status="failed" /> : <StatusBadge status="ok" />}</TableCell>
          <TableCell className="comms-actions">{client.name !== "comms" && !client.revokedAt && <>
            <Button size="xs" variant="secondary" onClick={() => setConfirm({ kind: "rotate", name: client.name })}>Rotate token</Button>
            <Button size="xs" variant="ghost" onClick={() => setConfirm({ kind: "revoke", name: client.name })}>Revoke</Button>
          </>}{client.name === "comms" && <span className="comms-muted">built-in</span>}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </PanelBody></Panel>
    <RegisterDialog open={registering} onOpenChange={setRegistering} onToken={(name, token) => setIssued({ name, token })} />
    <TokenDialog token={issued?.token ?? null} name={issued?.name ?? ""} onClose={() => setIssued(null)} />
    <ConfirmDialog open={confirm?.kind === "rotate"} onOpenChange={open => { if (!open) setConfirm(null); }} action="Rotate"
      title={`Rotate ${confirm?.name}'s token?`} description="The current token stops working immediately. Put the new one in the client's secrets."
      onConfirm={async () => { const name = confirm!.name; const result = await rotate.run({ name }); if (result?.token) setIssued({ name, token: result.token }); }} />
    <ConfirmDialog open={confirm?.kind === "revoke"} onOpenChange={open => { if (!open) setConfirm(null); }} action="Revoke"
      title={`Revoke ${confirm?.name}?`} description="The client's token stops working and it can no longer send. Its message history stays."
      onConfirm={() => void revoke.run({ name: confirm!.name })} />
  </div>;
}
