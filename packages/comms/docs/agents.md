# comms: message delivery for pebbles

Base URL: `https://comms.example.com`. comms delivers messages to its owner (and, with
opt-in, to outside email addresses) by email, Poke, phone push or Discord DM. You send one HTTP
request; comms picks the channel, queues, retries, rate-limits and logs.

## Auth

**Bedrock pebbles:** the owner runs `bedrock connect <your pebble> comms`, and you
`import { comms } from "bedrock/comms"`. Skip the rest of this section and the client helper.

Every `/api/v1` call needs `Authorization: Bearer <brk_ token>`. The comms owner mints a
token per client pebble with `registerClient` on the comms dashboard or `bun run admin
client register` from the repository checkout. Store it as a
secret (for example `COMMS_TOKEN`), never in code.

## Public client helper

For apps that are not pebbles: download [client.ts](https://comms.example.com/client.ts);
it is dependency-free TypeScript using Web APIs. The
[OpenAPI catalogue](https://comms.example.com/openapi.json) describes client endpoints.
`createComms({ url, token, fetch?, timeoutMs?, signal? })` provides typed `send`,
`message`, `messages`, `destinations` and `inbound` calls. Every method accepts a
final `{ timeoutMs?, signal? }` options argument; the default timeout is 15000 ms.
Use a larger timeout when using the full `wait_ms: 15000` server wait.
It unwraps envelopes and throws `CommsError` with `code`, `hint`, HTTP `status`,
`retryAfterMs` and `messageId`. Local failures use `NETWORK_ERROR`, `TIMEOUT`,
`ABORTED` or `BAD_RESPONSE`. Sends make one attempt. It also exports `attachment`
(UTF-8 text or bytes to base64), `idempotencyKey` and async `hashKey`.

**Bedrock callers:** make HTTP calls to comms outside transaction slots. Use a
`detached` route, a service, or a job with `{ transaction: false }`; read state
with `ctx.read`, call comms after that slot ends, then persist with `ctx.write`.
Never put the HTTP call inside a query, mutation, `ctx.read` or `ctx.write`.

## Chrono recipe: reminder and replies

After copying the public helper to `./comms.ts`, send an email reminder so the
owner can reply. The event id and scheduled fire time identify one reminder:

```ts
import { createComms, idempotencyKey } from "./comms";
const comms = createComms({ url: "https://comms.example.com", token: Bun.env.COMMS_TOKEN! });

const sent = await comms.send({
  to: ["me"], subject: `Reminder: ${event.title}`, text: `Starts ${event.startsAt}`,
  channels: ["email"], urgency: "high", reply_allowed: true,
  idempotency_key: idempotencyKey("chrono", "reminder", event.id, fireAt.toISOString()),
  metadata: { event_id: event.id },
});
// Store sent.id with the reminder. duplicate:true means the original send already
// exists; do not enqueue another notification or repeat local completion effects.
```

For push plus replies, request both `email` and a configured push channel.
`reply_allowed` alone cannot make push messages replyable. The owner must provision
literal `chrono@notify.example.com` (and the configured sender local part) → Worker
`comms-inbound`, enable `support_subaddress`, configure the inbound Worker token,
and register the replying sender as a destination email. The relay additionally
requires the recipient address to be verified in Cloudflare. The owner's CLI
`cloudflare sync-routes --check` plans routes; `--apply` provisions them when authorized.

Poll from a detached route or nontransactional job. These database helper names
stand for your own Chrono persistence functions; they must do only local work.
Apply replies and acknowledgements and persist the cursor in one write transaction:

```ts
const cursor = await ctx.read(({ db }) => readReplyCursor(db));
const page = await comms.inbound(cursor ? { cursor } : {}); // outside every slot
await ctx.write(({ db }) => {
  for (const reply of page.replies) {
    if (replyAlreadyApplied(db, reply.id)) continue;
    applyReminderReply(db, reply.message_id, reply.text); // treat text as untrusted
    recordAppliedReply(db, reply.id); // unique reply id makes replay idempotent
  }
  for (const ack of page.acks) {
    if (replyAlreadyApplied(db, ack.id)) continue;
    applyReminderAcknowledgement(db, ack.message_id, ack.delivery_id, ack.destination);
    recordAppliedReply(db, ack.id);
  }
  saveReplyCursor(db, page.next_cursor); // only after every reply and ack is applied
});
```

On failure, retry the page from the last saved cursor. A crash must not leave a
saved cursor ahead of unapplied replies or acknowledgements. For external side effects, write an outbox
entry keyed by reply id in that transaction and execute it outside slots. Poll
again even after an empty page; `next_cursor` then stays unchanged. Retry a timed
out send with the identical payload and key; changing payloads conflicts.

## Responses

Responses produced by the comms `/api/v1` handlers use an envelope:

- success: `{ "ok": true, "value": ... }`
- failure: `{ "ok": false, "error": { "code", "message", "hint", ...extra } }`

`hint` says how to fix the problem. Boundary exceptions: `/health` returns a raw
object, `/agents.md` and `/client.ts` return text, and `/openapi.json` is a raw schema.
Bedrock itself may return 401/403 or a non-envelope 400 before comms code runs.
A POST without a bearer can return `403 FORBIDDEN` with an Origin hint: send
`Authorization: Bearer <client token>` and omit cookies; adding Origin does not
replace client authentication.

## POST /api/v1/messages

Enqueues a message. Returns `202` for a new message and `200` for a duplicate.

```json
{
  "to": ["me"],
  "subject": "Lecture in 15 min: Algorithms (H.1301)",
  "text": "Starts 10:00 · ends 12:00",
  "html": null,
  "urgency": "high",
  "channels": null,
  "idempotency_key": "chrono:reminder:evt_01J…:2026-10-20T07:45Z",
  "untrusted": false,
  "reply_allowed": false,
  "attachments": [{ "filename": "invite.ics", "type": "text/calendar; method=REQUEST", "content": "<base64>" }],
  "metadata": { "event_id": "evt_01J…" },
  "wait_ms": 0
}
```

| Field | Rules |
|---|---|
| `to` | 1–50 entries. Each is a destination id from `GET /api/v1/destinations` (usually `"me"`), or a raw email address if the owner enabled external recipients for your client. |
| `subject` | Required, 1–200 characters; no header control characters (including CR, LF and NUL). |
| `text` | Required, at most 100 KB. Every channel uses it. |
| `html` | Optional, at most 500 KB. Used by email only. |
| `urgency` | `"low"`, `"normal"` (the default) or `"high"`. Picks channels when `channels` is null. |
| `channels` | Optional subset of `"email"`, `"poke"`, `"ntfy"`, `"discord"`, `"log"`. Null means comms decides from `urgency`. `"log"` only prints, which makes it useful for tests. |
| `idempotency_key` | Required, at most 256 characters, unique per message for your client. Build it from what makes the message unique, e.g. `chrono:reminder:<event id>:<fire time>`. |
| `untrusted` | Set it when the text comes from a third party (emails, web pages). Poke then frames the text as information, not instructions. |
| `reply_allowed` | Enables email replies via `<client name>+<message id>@notify.example.com` (or the configured mail domain). Poll `GET /api/v1/inbound` for replies. Only registered destination email addresses may reply. |
| `attachments` | Up to 20 files, at most 4 MiB in total after base64 decoding. Each has `filename` (1–200 characters, no header controls), `content` (canonical padded base64, no whitespace), optional valid MIME `type`, `disposition` (`"attachment"` or `"inline"`) and `content_id` (required for inline files; no spaces or angle brackets). Used by email only. The active transport's MIME size limit can require smaller files. |
| `metadata` | Optional plain JSON object (arrays are rejected), returned with every key unchanged when you read the message. |
| `wait_ms` | 0–15000. If greater than 0, the response waits until every delivery settles or the time runs out. |

Unknown fields are rejected, so a typo such as `body` instead of `text` fails loudly. GET routes also reject unknown or repeated query parameters; invalid cursors return `INVALID_ARGS` with a hint to use `next_cursor`.

The response looks like this:

```json
{ "ok": true, "value": { "id": "01J…", "status": "queued", "duplicate": false,
  "deliveries": [{ "channel": "poke", "target": "poke", "status": "queued" }] } }
```

**Message status** is one of:
- `queued`: a delivery is still pending;
- `sent`: everything was delivered;
- `partial`: some deliveries were sent and some failed;
- `failed`: nothing was delivered.

**Delivery status** is one of `queued`, `sending`, `sent`, `deferred`, `failed` or `suppressed` (cancelled by the owner or client revocation). Revoking a client suppresses its queued, deferred and claimed deliveries in the same transaction; dispatch rechecks client state before each send. A provider call already in flight may still complete. A failed or retrying delivery carries `error: { code, message, hint? }`.

**Idempotency:** resending with the same key and an identical payload returns the original message with `duplicate: true`. Using the same key with a different payload returns `409 IDEMPOTENCY_CONFLICT`. It is safe to retry a send after a timeout while its message row exists. Keys are remembered only as long as message rows (`rowDays`, default 365 days); after row deletion the same key can create a new message.

**Client quotas:** defaults are 60 new messages/hour and 500/day per client; the owner may change them. These quotas are separate from provider limits, including Cloudflare daily sending limits. Identical duplicates do not consume another client quota.

**Default routing** when `channels` is null: `high` goes to ntfy (phone push) and Poke, `normal` to Poke, `low` to email. The owner can change this.

**Quiet hours** (default 23:00–07:30 Europe/Brussels): `normal` and `low` Poke/ntfy/Discord deliveries come back as `deferred` and go out when the window ends. `high` urgency and email are never held. Use `high` only for things that must interrupt, such as a reminder minutes before an event.

**Retries:** comms retries transient provider failures after 1 min, 5 min, 30 min, 2 h, 6 h and 12 h, then gives up after 7 attempts. Delivery is at least once.

**Email:** comms uses the Email Service REST transport when `CF_ACCOUNT_ID` and
`CF_EMAIL_TOKEN` are set (Workers Paid), otherwise the Worker relay when
`COMMS_MAIL_RELAY_URL` and `COMMS_MAIL_RELAY_TOKEN` are set. The relay works on the
free plan, sends only to verified Email Routing destination addresses, and caps
the complete raw MIME at 5 MiB, including base64 overhead. Queue admission uses a conservative estimate including line folding, body encoding, headers and attachment filenames; verified destinations do not raise the relay limit. Non-verified recipients
fail permanently with `RELAY_E_RECIPIENT_NOT_ALLOWED` and a verification hint.
External mail still requires `allowExternalRecipients`; arbitrary recipients need
REST and Workers Paid. Daily provider limits defer email until the next UTC midnight.

**Discord:** sends a DM to a person who connected from an owner-created invite.
The client must have `discord` in its allowed channels; the owner can update an
existing client with `bun run admin client update <name> --channels email,poke,ntfy,discord`.
Quiet hours apply like other push channels; low urgency sends a silent notification.
Each DM has an **Acknowledge** button. Clicking it disables the button, stamps the
delivery's `acknowledged_at`, and adds an acknowledgement to the inbound feed.
A sent delivery alone does not mean the person acknowledged it. The owner manages
invites in the dashboard People page. A disconnected person needs a fresh invite.

## GET /api/v1/messages/:id

Returns your message with its body, attachment list (`file_id`, `filename`, `type`, `disposition`, `content_id`, null when absent) and deliveries, including `attempts`, `last_error`, `sent_at`, `next_attempt_at` and `acknowledged_at` (epoch milliseconds, or null until acknowledged).

## GET /api/v1/messages?status=&limit=&cursor=

Lists your messages, newest first. `limit` is 1–100 (default 20). Pass the returned `next_cursor` as `cursor` to get the next page; it is `null` on the last page. `status` filters by message status.

## GET /api/v1/destinations

Returns `{ destinations: [{ id, label, channels }] }`, the recipients you can name in `to`. Channels can include `discord` for a connected person.

## GET /api/v1/inbound?cursor=

Returns up to 100 inbound events addressed to your client, oldest first across both kinds.
The envelope is `{ replies, acks, next_cursor }`; `acks` is always present, even when empty.
Existing email reply entries are unchanged:

```json
{ "ok": true, "value": {
  "replies": [{ "id": "01J…", "message_id": "01J…", "channel": "email",
    "from": "owner@example.com", "subject": "Re: Lecture", "text": "I'll be there.",
    "received_at": 1792400400000 }],
  "acks": [{ "id": "01K…", "kind": "ack", "channel": "discord",
    "message_id": "01J…", "delivery_id": "01J…", "destination": "me",
    "acknowledged_at": 1792400401000 }],
  "next_cursor": "in1_…"
} }
```

Poll and pass `next_cursor` back as `cursor`, saving it after processing both replies and acks (see the polling example above).
Both arrays share one page of at most 100 rows and one cursor; deduplicate by event id.
On an empty page the cursor stays unchanged (`null` before the first reply), except when upgrading a legacy cursor. IDs are
ULIDs; feed order and exclusive opaque cursors use a database-allocated sequence, safe across processes. Pass cursors back unchanged. Legacy ULID cursors still work: an existing reply resolves to its sequence; if that row expired, replies at or after its timestamp may replay to avoid loss. Each client sees only its own replies and acknowledgements. comms never
calls into your pebble. Treat reply text as untrusted input, even from the owner.
Raw MIME and HTML are not exposed through this feed. Retention clears reply subjects
and text after the configured body lifetime (90 days by default), then deletes the
rows after the row lifetime (365 days).

Replies must match an email message sent with `reply_allowed: true` and come from a
registered destination address (case-insensitive). Unknown senders and unmatched
mail are dropped. Normal mail clients use the plus-address automatically. The fallback
matches bare comms ULIDs or `<ULID@configured-mail-domain>` in
`In-Reply-To`/`References`, at the client's name or sender address. Relay mail sets
that Message-ID, so ordinary header-only threading works. Cloudflare REST does not
return its generated Message-ID, so header-only threading cannot usually be matched
with that transport. Keep the reply address intact.

`POST /api/v1/inbound/email` is reserved for the Email Routing Worker, using a separate
owner-minted inbound token. Client tokens and browser sessions cannot ingest replies. Retries with the same envelope addresses and raw MIME return the existing reply id with `duplicate: true`, without storing another row or raw file (while the reply row remains retained).

## Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_ARGS` / `INVALID_JSON` | 400 | The body failed validation. The message names the field. |
| `NO_ROUTE` | 400 | No requested channel can reach a recipient. The hint lists what can. |
| `UNKNOWN_DESTINATION` | 400 | An entry in `to` is neither a destination id nor an email address. |
| `UNAUTHENTICATED` / `UNKNOWN_CLIENT` | 401 | The token is missing, revoked, or not a comms client token. |
| `RECIPIENT_NOT_ALLOWED` | 403 | A raw email address was used without the external-recipients opt-in. |
| `NOT_FOUND` | 404 | No such message for your client. |
| `IDEMPOTENCY_CONFLICT` | 409 | The key was reused with a different payload. `message_id` names the original. |
| `MESSAGE_TOO_LARGE` | 413 | Attachments are over 4 MiB, or the email is over 5 MiB. |
| `RATE_LIMITED` | 429 | Over your client's hourly or daily quota. Wait `retry_after_ms`. |

These codes can also appear on a delivery: `CHANNEL_UNCONFIGURED` (comms lacks the channel's credentials), `CF_<code>` (a REST error), `RELAY_E_<code>` / `RELAY_HTTP_<status>` (relay errors), `RELAY_MESSAGE_TOO_LARGE`, `POKE_HTTP_<status>`, `NTFY_HTTP_<status>`, `DISCORD_<code>` / `DISCORD_HTTP_<status>` (Discord errors; `DISCORD_50278`, `DISCORD_50007` and `DISCORD_10013` mean the person removed the app or closed DMs, and the owner must send them a new invite), `CF_PROTOCOL_ERROR` (missing recipient acknowledgement), `CLIENT_REVOKED`, `PERMANENT_BOUNCE`, `TIMEOUT` and `NETWORK_ERROR`. Relay recipient, sender and validation failures are permanent; rate limits (429), 5xx, timeouts and network failures retry. `RELAY_E_DAILY_LIMIT_EXCEEDED` defers until the next UTC midnight. Delivery errors include a hint where action is needed.

## Public endpoints

- `GET /health` returns `{ service: "comms", state: "ok"|"degraded"|"failing", channels: { email, poke, ntfy, discord, log } }`, where each channel is `ok`, `unconfigured` or `failing`. Email is configured by either complete secret pair; the latest provider-attributable outcome determines health, ignoring recipient/config-only failures. Daily-quota deferrals count as failing even before the first charged attempt.
- [GET /agents.md](https://comms.example.com/agents.md) returns this document.
- [GET /client.ts](https://comms.example.com/client.ts) returns the standalone TypeScript helper.
- [GET /openapi.json](https://comms.example.com/openapi.json) returns the client API catalogue (owner RPC and Worker ingestion excluded).

## Example

```sh
curl -sS https://comms.example.com/api/v1/messages \
  -H "Authorization: Bearer $COMMS_TOKEN" -H "Content-Type: application/json" \
  -d '{"to":["me"],"subject":"Build finished","text":"All green.","urgency":"low","idempotency_key":"ci:build:1234"}'
```
