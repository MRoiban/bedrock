import { useState } from "react";
import { useQuery } from "bedrock/react";
import {
  Button, EmptyState, EmptyStateTitle, Field, Label, Panel, PanelBody, Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
  Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@bedrock/ui";
import { CHANNELS, formatTime, Json, StatusBadge, useAction, type Pebble } from "./shared";

const ALL = "all";
type Status = "queued" | "partial" | "sent" | "failed";
type Channel = (typeof CHANNELS)[number];

function Filter({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: readonly string[] }) {
  return <Field><Label>{label}</Label>
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger><SelectValue /></SelectTrigger>
      <SelectContent>{[ALL, ...options].map(option => <SelectItem key={option} value={option}>{option}</SelectItem>)}</SelectContent>
    </Select>
  </Field>;
}

export function Messages({ onOpenMessage }: { onOpenMessage: (id: string) => void }) {
  const [client, setClient] = useState(ALL);
  const [status, setStatus] = useState(ALL);
  const [channel, setChannel] = useState(ALL);
  const clients = useQuery<Pebble, "clients">("clients", undefined);
  return <div className="comms-stack">
    <div className="comms-filters">
      <Filter label="Client" value={client} onChange={setClient} options={clients.data?.map(c => c.name) ?? []} />
      <Filter label="Status" value={status} onChange={setStatus} options={["queued", "partial", "sent", "failed"]} />
      <Filter label="Channel" value={channel} onChange={setChannel} options={CHANNELS} />
    </div>
    <MessageList key={`${client}:${status}:${channel}`} client={client} status={status} channel={channel} onOpenMessage={onOpenMessage} />
  </div>;
}

interface MessageFilters { client: string; status: string; channel: string; onOpenMessage: (id: string) => void }
function MessageList(props: MessageFilters) {
  const [pages, setPages] = useState(1);
  return <MessagePages {...props} pages={pages} onMore={() => setPages(count => count + 1)} />;
}
function MessagePages({ client, status, channel, onOpenMessage, cursor, seen = [], pages, onMore }: MessageFilters & {
  cursor?: string; seen?: string[]; pages: number; onMore: () => void;
}) {
  const { data, error } = useQuery<Pebble, "messages">("messages", {
    limit: 50, ...(cursor ? { cursor } : {}), ...(client !== ALL ? { client } : {}),
    ...(status !== ALL ? { status: status as Status } : {}), ...(channel !== ALL ? { channel: channel as Channel } : {}),
  });
  const rows = data?.messages.filter(message => !seen.includes(message.id));
  return <>
    {error && <p role="alert">{error.message}</p>}
    <Panel><PanelBody>
      {!data && !error && <p role="status">Loading…</p>}
      {data && !cursor && !rows?.length ? <EmptyState size="sm"><EmptyStateTitle>No messages match</EmptyStateTitle></EmptyState> :
        <Table>
          <TableHeader><TableRow><TableHead>Created</TableHead><TableHead>Client</TableHead><TableHead>Subject</TableHead><TableHead>Urgency</TableHead><TableHead>Deliveries</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
          <TableBody>{rows?.map(message => <TableRow key={message.id}>
            <TableCell>{formatTime(message.created_at)}</TableCell><TableCell>{message.client}</TableCell>
            <TableCell><Button variant="link" onClick={() => onOpenMessage(message.id)}>{message.subject}</Button></TableCell>
            <TableCell>{message.urgency}</TableCell><TableCell>{message.deliveries.map(d => d.channel).join(", ")}</TableCell>
            <TableCell><StatusBadge status={message.status} /></TableCell>
          </TableRow>)}</TableBody>
        </Table>}
      {pages === 1 && data?.next_cursor && <Button variant="secondary" onClick={onMore}>Show more</Button>}
    </PanelBody></Panel>
    {pages > 1 && data?.next_cursor && <MessagePages key={data.next_cursor} client={client} status={status} channel={channel} cursor={data.next_cursor}
      pages={pages - 1} onMore={onMore} seen={[...seen, ...(data?.messages.map(message => message.id) ?? [])]} onOpenMessage={onOpenMessage} />}
  </>;
}

export function MessageSheet({ id, onClose }: { id: string | null; onClose: () => void }) {
  return <Sheet open={!!id} onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent side="right" className="comms-sheet">{id && <MessageDetail id={id} />}</SheetContent>
  </Sheet>;
}

function MessageDetail({ id }: { id: string }) {
  const { data, error } = useQuery<Pebble, "message">("message", { id });
  const retry = useAction("retryDelivery", "Retry queued");
  const cancel = useAction("cancelDelivery", "Delivery cancelled");
  return <>
    <SheetHeader>
      <SheetTitle>{data?.subject ?? "Message"}</SheetTitle>
      <SheetDescription>{data ? <>{data.client} · {data.urgency} · {formatTime(data.created_at)} · <StatusBadge status={data.status} /></> : id}</SheetDescription>
    </SheetHeader>
    <SheetBody>
      {error && <p role="alert">{error.message}</p>}
      {data && <div className="comms-stack">
        <section><h3>To</h3><p>{data.to.join(", ")}{data.untrusted ? " · untrusted content" : ""}</p></section>
        <section><h3>Deliveries</h3>
          <Table>
            <TableHeader><TableRow><TableHead>Channel</TableHead><TableHead>Status</TableHead><TableHead>Attempts</TableHead><TableHead>Next / sent</TableHead><TableHead /></TableRow></TableHeader>
            <TableBody>{data.deliveries.map(d => <TableRow key={d.id}>
              <TableCell>{d.channel} → {d.target}</TableCell>
              <TableCell><StatusBadge status={d.status} /></TableCell>
              <TableCell>{d.attempts}</TableCell>
              <TableCell>{d.status === "sent" ? formatTime(d.sent_at) : d.status === "queued" || d.status === "deferred" ? formatTime(d.next_attempt_at) : "—"}</TableCell>
              <TableCell className="comms-actions">
                {["failed", "queued", "deferred", "suppressed"].includes(d.status) && <Button size="xs" variant="secondary" onClick={() => void retry.run({ id: d.id })}>Retry</Button>}
                {["queued", "deferred"].includes(d.status) && <Button size="xs" variant="ghost" onClick={() => void cancel.run({ id: d.id })}>Cancel</Button>}
              </TableCell>
            </TableRow>)}</TableBody>
          </Table>
          {data.deliveries.filter(d => d.last_error).map(d => <p key={d.id} className="comms-error"><strong>{d.channel}: {d.last_error!.code}</strong> {d.last_error!.message}{d.last_error!.hint ? ` (${d.last_error!.hint})` : ""}</p>)}
        </section>
        <section><h3>Body</h3>{data.body_purged_at ? <p>Purged by retention on {formatTime(data.body_purged_at)}.</p> : <pre className="comms-pre">{data.text}</pre>}</section>
        {data.attachments?.length ? <section><h3>Attachments</h3><ul>{data.attachments.map(file => <li key={file.file_id}>{file.filename} ({file.type})</li>)}</ul></section> : null}
        <section><h3>Metadata</h3><Json value={{ idempotency_key: data.idempotency_key, channels_requested: data.channels_requested, metadata: data.metadata }} /></section>
      </div>}
    </SheetBody>
  </>;
}
