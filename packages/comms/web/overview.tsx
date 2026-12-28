import { useQuery } from "bedrock/react";
import { Button, EmptyState, EmptyStateDescription, EmptyStateTitle, Panel, PanelBody, PanelHeader, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@bedrock/ui";
import { formatTime, StatusBadge, useAction, type Pebble } from "./shared";

function Counts({ label, counts }: { label: string; counts: Record<string, number> }) {
  return <Panel><PanelHeader>{label}</PanelHeader><PanelBody>
    <div className="comms-counts">
      {(["sent", "failed", "partial", "queued"] as const).map(status =>
        <div key={status}><div className="comms-count">{counts[status] ?? 0}</div><StatusBadge status={status} /></div>)}
    </div>
  </PanelBody></Panel>;
}

export function Overview({ onOpenMessage }: { onOpenMessage: (id: string) => void }) {
  const { data, error } = useQuery<Pebble, "overview">("overview", undefined);
  const retry = useAction("retryDelivery", "Retry queued");
  if (error) return <p role="alert">{error.message}</p>;
  if (!data) return <p role="status">Loading…</p>;
  return <div className="comms-stack">
    <Panel><PanelHeader>Health <StatusBadge status={data.health.state} /></PanelHeader><PanelBody>
      <div className="comms-row">
        {Object.entries(data.health.channels).map(([id, state]) => <span key={id} className="comms-chip"><strong>{id}</strong> <StatusBadge status={String(state)} /></span>)}
      </div>
    </PanelBody></Panel>
    <div className="comms-grid-2">
      <Counts label="Today" counts={data.today} />
      <Counts label="Last 7 days" counts={data.week} />
    </div>
    <Panel><PanelHeader>Latest failures</PanelHeader><PanelBody>
      {data.failures.length === 0 ? <EmptyState size="sm"><EmptyStateTitle>No failed deliveries</EmptyStateTitle><EmptyStateDescription>Failures show up here with a retry button.</EmptyStateDescription></EmptyState> :
        <Table>
          <TableHeader><TableRow><TableHead>When</TableHead><TableHead>Message</TableHead><TableHead>Channel</TableHead><TableHead>Error</TableHead><TableHead /></TableRow></TableHeader>
          <TableBody>{data.failures.map(failure => <TableRow key={failure.id}>
            <TableCell>{formatTime(failure.updatedAt)}</TableCell>
            <TableCell><Button variant="link" onClick={() => onOpenMessage(failure.messageId)}>{failure.subject}</Button></TableCell>
            <TableCell>{failure.channel} → {failure.target}</TableCell>
            <TableCell title={failure.lastError?.message}>{failure.lastError?.code}</TableCell>
            <TableCell><Button size="sm" variant="secondary" loading={retry.isPending} onClick={() => void retry.run({ id: failure.id })}>Retry</Button></TableCell>
          </TableRow>)}</TableBody>
        </Table>}
    </PanelBody></Panel>
  </div>;
}
