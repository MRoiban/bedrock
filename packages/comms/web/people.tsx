import { useEffect, useRef, useState } from "react";
import { useQuery } from "bedrock/react";
import {
  Badge, Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  Field, FieldDescription, Input, Label, Panel, PanelBody, PanelHeader,
  Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle, Switch, useToast,
} from "@bedrock/ui";
import { useAction, type Pebble } from "./shared";
import { ownerDisplayName, useInvites, usePeopleAction, type InviteResult, type Person } from "./people-api";
import { DAY_MS, INVITE_CHANNELS, discordStatus, inviteShareText, pendingInvites, relativeExpiry, shareMode,
  type InviteView, type LinkChannel } from "./people-helpers";
import { InviteQr } from "./qr";

async function copyLink(url: string) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(url); return; }
  } catch { /* Some browsers expose clipboard but deny access; use selection instead. */ }
  const previous = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = url;
  field.readOnly = true;
  field.style.cssText = "position:fixed;inset:0;opacity:0;pointer-events:none";
  // Keep the fallback inside the modal's focus scope when a sheet is open.
  (document.querySelector('[data-slot="sheet-content"]') ?? document.body).append(field);
  field.focus(); field.select(); field.setSelectionRange(0, url.length);
  try {
    if (!document.execCommand("copy")) throw new Error("Select the invite link and copy it manually.");
  } finally { field.remove(); previous?.focus(); }
}

function InviteSheet({ person, onClose, ownerName, suppliedResult, preparing }: {
  person: Person | "new"; onClose: () => void; ownerName: string | null; suppliedResult: InviteResult | null; preparing: boolean;
}) {
  const [name, setName] = useState(person === "new" ? "" : person.label);
  const [channels, setChannels] = useState<LinkChannel[]>(["discord"]);
  const [days, setDays] = useState(7);
  const [createdResult, setResult] = useState<InviteResult | null>(null);
  const result = suppliedResult ?? createdResult;
  const [sharing, setSharing] = useState(false);
  const create = usePeopleAction("createInvite");
  const { toast } = useToast();
  const resultTitle = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef(document.activeElement as HTMLElement | null);
  useEffect(() => { if (result) resultTitle.current?.focus(); }, [result]);
  const copy = async () => {
    if (!result) return;
    try { await copyLink(result.url); toast({ title: "Link copied", tone: "success", duration: 2000 }); }
    catch { toast({ title: "Couldn't copy the link", description: "Select the invite link and copy it manually.", tone: "danger" }); }
  };
  const share = async () => {
    if (!result) return;
    setSharing(true);
    try { await navigator.share({ title: "Comms invite", text: inviteShareText(ownerName), url: result.url }); }
    catch (error) {
      if ((error as { name?: string }).name !== "AbortError") toast({ title: "Couldn't share the link", description: "Use Copy to send the link instead.", tone: "danger" });
    } finally { setSharing(false); }
  };
  return <Sheet open onOpenChange={open => { if (!open && !create.isPending && !preparing && !sharing) onClose(); }}>
    <SheetContent side="bottom" className="comms-person-sheet" onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current?.focus(); }} onEscapeKeyDown={event => { if (create.isPending || preparing || sharing) event.preventDefault(); }}
      onPointerDownOutside={event => { if (create.isPending || preparing || sharing) event.preventDefault(); }}>
      <SheetHeader>
        <SheetTitle ref={resultTitle} tabIndex={-1}>{result ? `Invite link for ${name.trim()}` : person === "new" ? "Invite someone" : `New invite link for ${person.label}`}</SheetTitle>
        <SheetDescription>{result ? "Send this link or let them scan the code to connect Discord." : "They choose how to connect. No account details needed here."}</SheetDescription>
      </SheetHeader>
      <SheetBody>
        {preparing ? <p role="status">Creating invite link…</p> : result ? <div className="comms-stack">
          <Field><Label>Invite link</Label><textarea className="comms-invite-link" readOnly rows={3} value={result.url}
            aria-label="Invite link" onFocus={event => event.target.select()} /></Field>
          <div className="comms-invite-buttons">
            {shareMode(navigator) === "share" && <Button loading={sharing} onClick={() => void share()}>Share</Button>}
            <Button variant={shareMode(navigator) === "share" ? "secondary" : "default"} onClick={() => void copy()}>Copy</Button>
          </div>
          <div className="comms-qr-wrap"><InviteQr url={result.url} /></div>
          <p className="comms-muted comms-expiry">{relativeExpiry(result.invite.expiresAt, Date.now()).replace(/^e/, "E")}</p>
          <Button className="comms-full" onClick={onClose} disabled={sharing}>Done</Button>
        </div> : <form className="comms-stack" onSubmit={async event => {
          event.preventDefault();
          if (create.isPending || !name.trim() || !channels.length) return;
          const value = await create.run(person === "new" ? { label: name.trim(), channels, expiresInMs: days * DAY_MS }
            : { destination: person.id, channels, expiresInMs: days * DAY_MS });
          if (value) setResult(value);
        }}>
          {person === "new" && <Field required><Label>Name</Label><Input autoFocus required maxLength={64} autoComplete="name" value={name}
            disabled={create.isPending} placeholder="e.g. Alex" onChange={event => setName(event.target.value)} /></Field>}
          <fieldset className="comms-channel-options" disabled={create.isPending}><legend>Connect with</legend>
            {INVITE_CHANNELS.map(channel => <label className="comms-check" key={channel.id}>
              <Checkbox checked={channels.includes(channel.id)} onChange={event => setChannels(event.target.checked
                ? [...channels, channel.id] : channels.filter(id => id !== channel.id))} />{channel.label}
            </label>)}
          </fieldset>
          <details className="comms-disclosure"><summary>More options</summary>
            <Field><Label htmlFor="invite-expiry">Expiry</Label><select id="invite-expiry" className="comms-select" value={days}
              disabled={create.isPending} onChange={event => setDays(Number(event.target.value))}>
              {[1, 7, 30].map(day => <option key={day} value={day}>{day} {day === 1 ? "day" : "days"}</option>)}
            </select></Field>
          </details>
          <Button type="submit" className="comms-full" loading={create.isPending} disabled={!name.trim() || !channels.length}>Create invite link</Button>
          <Button variant="ghost" onClick={onClose} disabled={create.isPending}>Cancel</Button>
        </form>}
      </SheetBody>
    </SheetContent>
  </Sheet>;
}

type Confirmation = { kind: "remove" } | { kind: "unlink" } | { kind: "revoke"; invite: InviteView };
function PersonCard({ person, invites, now, onInvite }: { person: Person; invites: InviteView[]; now: number; onInvite: () => void }) {
  const [label, setLabel] = useState(person.label);
  const [email, setEmail] = useState(person.email ?? "");
  const [poke, setPoke] = useState(person.poke);
  const [ntfy, setNtfy] = useState(person.ntfy);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  useEffect(() => { setLabel(person.label); setEmail(person.email ?? ""); setPoke(person.poke); setNtfy(person.ntfy); },
    [person.label, person.email, person.poke, person.ntfy]);
  const save = useAction("upsertDestination", "Person saved");
  const verify = useAction("markEmailVerified");
  const remove = useAction("removeDestination", "Person removed");
  const unlink = usePeopleAction("unlinkDestination", "Discord unlinked");
  const revoke = usePeopleAction("revokeInvite", "Invite revoked");
  const test = useAction("sendTest", "Test message queued");
  const busy = save.isPending || verify.isPending || remove.isPending || unlink.isPending || revoke.isPending || test.isPending;
  const dirty = label !== person.label || email !== (person.email ?? "") || poke !== person.poke || ntfy !== person.ntfy;
  const links = person.links ?? [];
  const status = discordStatus(person.id, links, invites, now);
  const activeInvites = pendingInvites(invites, person.id, now);
  const channels = [...(person.email ? ["email" as const] : []), ...(person.poke ? ["poke" as const] : []),
    ...(person.ntfy ? ["ntfy" as const] : []), ...(status.kind === "connected" ? ["discord" as const] : []), "log" as const];
  return <Panel className="comms-person-card">
    <PanelHeader><div className="comms-person-heading"><strong>{person.label}</strong><code className="comms-muted">{person.id}</code></div></PanelHeader>
    <PanelBody><div className="comms-stack">
      <p className={`comms-person-status comms-person-status-${status.kind}`}>{status.text}</p>
      {channels.some(channel => channel !== "log" && channel !== "discord") && <div className="comms-row" aria-label="Other channels">
        {channels.filter(channel => channel !== "log" && channel !== "discord").map(channel => <Badge key={channel}>{channel}</Badge>)}
      </div>}
      <Button variant={status.kind === "none" || status.kind === "disconnected" ? "default" : "secondary"} disabled={busy} onClick={onInvite}>New invite link</Button>
      <details className="comms-disclosure"><summary>More actions<span className="comms-muted" aria-hidden="true"> ···</span></summary>
        <div className="comms-stack">
          <div><p className="comms-muted">Send a test notification{dirty ? " — save your edits first" : ""}.</p>
            <div className="comms-row">{channels.map(channel => <Button key={channel} variant="secondary" disabled={dirty || busy}
              onClick={() => void test.run({ destination: person.id, channel })}>Test {channel}</Button>)}</div>
          </div>
          {links.some(link => link.channel === "discord") && <Button variant="secondary" disabled={busy} onClick={() => setConfirm({ kind: "unlink" })}>Unlink Discord</Button>}
          {activeInvites.map(invite => <div key={invite.id} className="comms-stack comms-pending-invite">
            <p className="comms-muted">Invite {relativeExpiry(invite.expiresAt, now)} · created {new Date(invite.createdAt).toLocaleDateString()}</p>
            <Button variant="secondary" disabled={busy} onClick={() => setConfirm({ kind: "revoke", invite })}>Revoke invite</Button>
          </div>)}
          <details className="comms-disclosure"><summary>Edit details</summary><form className="comms-stack" onSubmit={async event => {
            event.preventDefault();
            if (!busy) await save.run({ id: person.id, label: label.trim(), email: email.trim() || null, poke, ntfy });
          }}>
            <Field required><Label>Label</Label><Input required maxLength={64} value={label} disabled={busy} onChange={event => setLabel(event.target.value)} /></Field>
            <Field><Label>Email</Label><Input type="email" value={email} disabled={busy} placeholder="you@example.com" onChange={event => setEmail(event.target.value)} />
              <FieldDescription>Changing the address clears the verified flag.</FieldDescription></Field>
            <label className="comms-check"><Checkbox checked={person.emailVerifiedInCf} disabled={!person.email || dirty || busy}
              onChange={event => void verify.run({ id: person.id, verified: event.target.checked })} />Verified in Cloudflare (Email Routing → Destination Addresses)</label>
            <div className="comms-row comms-between"><Label>Poke</Label><Switch checked={poke} disabled={busy} onCheckedChange={setPoke} /></div>
            <div className="comms-row comms-between"><Label>ntfy (phone push)</Label><Switch checked={ntfy} disabled={busy} onCheckedChange={setNtfy} /></div>
            <Button type="submit" loading={save.isPending} disabled={!dirty || !label.trim() || busy}>Save details</Button>
          </form></details>
          {person.id !== "me" && <Button variant="ghost" disabled={busy} onClick={() => setConfirm({ kind: "remove" })}>Remove person</Button>}
        </div>
      </details>
    </div></PanelBody>
    <Dialog open={!!confirm} onOpenChange={open => { if (!open && !busy) setConfirm(null); }}>
      <DialogContent className="comms-person-confirm"><DialogHeader>
        <DialogTitle>{confirm?.kind === "remove" ? `Remove ${person.label}?` : confirm?.kind === "unlink" ? `Unlink Discord for ${person.label}?` : `Revoke invite for ${person.label}?`}</DialogTitle>
        <DialogDescription>{confirm?.kind === "remove" ? "Their saved details will be removed and open invites revoked. You can invite them again later."
          : confirm?.kind === "unlink" ? "They will stop receiving Discord notifications. Create a new invite link to reconnect."
          : "This link will stop working. You can create another invite any time."}</DialogDescription>
      </DialogHeader><DialogFooter>
        <Button variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Button>
        <Button variant={confirm?.kind === "remove" ? "destructive" : "default"} disabled={busy} loading={remove.isPending || unlink.isPending || revoke.isPending} onClick={async () => {
          if (!confirm || busy) return;
          const value = confirm.kind === "remove" ? await remove.run({ id: person.id })
            : confirm.kind === "unlink" ? await unlink.run({ id: person.id, channel: "discord" })
            : await revoke.run({ id: confirm.invite.id });
          if (value) setConfirm(null);
        }}>{confirm?.kind === "remove" ? "Remove person" : confirm?.kind === "unlink" ? "Unlink Discord" : "Revoke invite"}</Button>
      </DialogFooter></DialogContent>
    </Dialog>
  </Panel>;
}

export function People() {
  const people = useQuery<Pebble, "destinations">("destinations", undefined);
  const invites = useInvites("invites", {});
  const settings = useQuery<Pebble, "settings">("settings", undefined);
  const [inviteFor, setInviteFor] = useState<Person | "new" | null>(null);
  const [existingResult, setExistingResult] = useState<InviteResult | null>(null);
  const existingInvite = usePeopleAction("createInvite");
  const openNewInvite = () => { setExistingResult(null); setInviteFor("new"); };
  const invitePerson = async (person: Person) => {
    if (existingInvite.isPending) return;
    setExistingResult(null);
    setInviteFor(person);
    const result = await existingInvite.run({ destination: person.id, channels: ["discord"] });
    if (result) setExistingResult(result);
  };
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  return <div className="comms-stack comms-people">
    <div className="comms-people-header"><p className="comms-muted">People who get notifications from your apps.</p>
      <Button onClick={openNewInvite}>Invite someone</Button></div>
    {people.error && <p role="alert">{people.error.message}</p>}
    {invites.error && <p role="alert">{invites.error.message}</p>}
    {!people.data && !people.error && <p role="status">Loading people…</p>}
    {people.data && !people.data.some(person => person.id !== "me") && <Panel><PanelBody><div className="comms-stack">
      <div><strong>Keep your people in the loop</strong><p className="comms-muted">Invite someone to receive notifications on Discord. Just send them a link — they take it from there.</p></div>
      <Button variant="secondary" onClick={openNewInvite}>Invite someone</Button>
    </div></PanelBody></Panel>}
    <div className="comms-people-grid">{people.data?.map(person => <PersonCard key={person.id} person={person} invites={invites.data ?? []} now={now}
      onInvite={() => void invitePerson(person)} />)}</div>
    {inviteFor && <InviteSheet person={inviteFor} suppliedResult={existingResult} preparing={existingInvite.isPending} ownerName={ownerDisplayName(settings.data)} onClose={() => setInviteFor(null)} />}
  </div>;
}
