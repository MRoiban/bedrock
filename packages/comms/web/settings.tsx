import { useEffect, useRef, useState } from "react";
import { useQuery } from "bedrock/react";
import { Button, Checkbox, Field, FieldDescription, Input, Label, Panel, PanelBody, PanelFooter, PanelHeader, Switch } from "@bedrock/ui";
import { ownerDisplayName, usePeopleAction } from "./people-api";
import { TokenDialog } from "./token-dialog";
import { CHANNELS, URGENCIES, useAction, type Pebble } from "./shared";

type Channel = (typeof CHANNELS)[number];
type Routing = Record<(typeof URGENCIES)[number], Channel[]>;

export function Settings() {
  const { data, error } = useQuery<Pebble, "settings">("settings", undefined);
  const [routing, setRouting] = useState<Routing | null>(null);
  const [retention, setRetention] = useState<{ bodyDays: number; rowDays: number } | null>(null);
  const [quiet, setQuiet] = useState<{ enabled: boolean; start: string; end: string; tz: string } | null>(null);
  const [ownerName, setOwnerName] = useState("");
  const dirty = useRef({ routing: 0, retention: 0, quiet: 0, ownerName: 0 });
  const saved = useRef({ routing: 0, retention: 0, quiet: 0, ownerName: 0 });
  useEffect(() => {
    if (!data) return;
    if (dirty.current.ownerName === saved.current.ownerName) setOwnerName(ownerDisplayName(data) ?? "");
    if (dirty.current.routing === saved.current.routing) setRouting(data.routing as Routing);
    if (dirty.current.retention === saved.current.retention) setRetention(data.retention);
    if (dirty.current.quiet === saved.current.quiet) setQuiet(data.quiet);
  }, [data]);
  const [inboundToken, setInboundToken] = useState<string | null>(null);
  const createInbound = useAction("createInboundToken");
  const save = useAction("updateSettings", "Settings saved");
  const saveName = usePeopleAction("updateSettings", "Display name saved");
  const editRouting = (value: Routing) => { dirty.current.routing++; setRouting(value); };
  const editQuiet = (value: NonNullable<typeof quiet>) => { dirty.current.quiet++; setQuiet(value); };
  const editRetention = (value: NonNullable<typeof retention>) => { dirty.current.retention++; setRetention(value); };
  const saveSection = async (section: "routing" | "quiet" | "retention") => {
    const revision = dirty.current[section];
    const result = await save.run({ [section]: { routing, retention, quiet }[section] } as Parameters<typeof save.run>[0]);
    // Edits made while a save was pending still belong to the draft.
    if (result && dirty.current[section] === revision) saved.current[section] = revision;
  };
  if (error) return <p role="alert">{error.message}</p>;
  if (!routing || !retention || !quiet) return <p role="status">Loading…</p>;
  const toggle = (urgency: keyof Routing, channel: Channel, on: boolean) =>
    editRouting({ ...routing, [urgency]: on ? [...routing[urgency], channel] : routing[urgency].filter(c => c !== channel) });
  return <div className="comms-stack">
    <Panel className="comms-profile"><PanelHeader>Your display name</PanelHeader>
      <PanelBody><Field><Label>Your display name</Label><Input value={ownerName} maxLength={64} autoComplete="name"
        onChange={event => { dirty.current.ownerName++; setOwnerName(event.target.value); }} />
        <FieldDescription>Invitees see “{ownerName.trim() || "The owner"} invited you”. Leave blank to use “the owner”.</FieldDescription>
      </Field></PanelBody>
      <PanelFooter><Button loading={saveName.isPending} disabled={dirty.current.ownerName === saved.current.ownerName} onClick={async () => {
        const revision = dirty.current.ownerName;
        const result = await saveName.run({ ownerName: ownerName.trim() || null });
        if (result && dirty.current.ownerName === revision) {
          saved.current.ownerName = revision;
          setOwnerName(value => value.trim());
        }
      }}>Save display name</Button></PanelFooter>
    </Panel>
    <Panel><PanelHeader>Inbound email</PanelHeader>
      <PanelBody><p className="comms-muted">Create a token for the email routing Worker. Creating another revokes the previous token immediately; update the Worker secret after rotation.</p></PanelBody>
      <PanelFooter><Button loading={createInbound.isPending} onClick={async () => {
        const result = await createInbound.run(undefined);
        if (result) setInboundToken(result.token);
      }}>Create / rotate inbound token</Button></PanelFooter>
    </Panel>
    <TokenDialog token={inboundToken} name="inbound email" onClose={() => setInboundToken(null)}
      secretHint={<>In <code>worker/</code>, run <code>wrangler secret put COMMS_INBOUND_TOKEN</code> and paste this token.</>} />
    <Panel><PanelHeader>Routing policy</PanelHeader>
      <PanelBody><div className="comms-stack">
        <p className="comms-muted">Channels used when a message sets <code>urgency</code> but no <code>channels</code>. Each is still limited to what the client may use and the destination supports.</p>
        {URGENCIES.map(urgency => <Field key={urgency}><Label>{urgency}</Label><div className="comms-row">
          {CHANNELS.map(channel => <label key={channel} className="comms-check"><Checkbox checked={routing[urgency].includes(channel)} onChange={event => toggle(urgency, channel, event.target.checked)} /> {channel}</label>)}
        </div></Field>)}
      </div></PanelBody>
      <PanelFooter><Button disabled={URGENCIES.some(u => !routing[u].length)} loading={save.isPending} onClick={() => void saveSection("routing")}>Save routing</Button></PanelFooter>
    </Panel>
    <Panel><PanelHeader>Quiet hours</PanelHeader>
      <PanelBody><div className="comms-stack">
        <div className="comms-row comms-between"><Label>Hold non-urgent push notifications overnight</Label><Switch checked={quiet.enabled} onCheckedChange={enabled => editQuiet({ ...quiet, enabled })} /></div>
        <p className="comms-muted">During this window, normal and low urgency Poke and ntfy deliveries wait until it ends. High urgency always goes through; email is never held.</p>
        <div className="comms-grid-3">
          <Field><Label>From</Label><Input type="time" value={quiet.start} onChange={event => editQuiet({ ...quiet, start: event.target.value })} /></Field>
          <Field><Label>Until</Label><Input type="time" value={quiet.end} onChange={event => editQuiet({ ...quiet, end: event.target.value })} /></Field>
          <Field><Label>Time zone</Label><Input value={quiet.tz} onChange={event => editQuiet({ ...quiet, tz: event.target.value })} /></Field>
        </div>
      </div></PanelBody>
      <PanelFooter><Button loading={save.isPending} onClick={() => void saveSection("quiet")}>Save quiet hours</Button></PanelFooter>
    </Panel>
    <Panel><PanelHeader>Retention</PanelHeader>
      <PanelBody><div className="comms-grid-2">
        <Field><Label>Purge bodies after (days)</Label><Input type="number" min={1} value={retention.bodyDays} onChange={event => editRetention({ ...retention, bodyDays: Number(event.target.value) })} />
          <FieldDescription>Text, HTML, attachments and raw replies are removed; the delivery log stays.</FieldDescription></Field>
        <Field><Label>Delete rows after (days)</Label><Input type="number" min={1} value={retention.rowDays} onChange={event => editRetention({ ...retention, rowDays: Number(event.target.value) })} /></Field>
      </div></PanelBody>
      <PanelFooter><Button loading={save.isPending} onClick={() => void saveSection("retention")}>Save retention</Button></PanelFooter>
    </Panel>
  </div>;
}
