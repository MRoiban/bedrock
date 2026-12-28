# Messages to people

Part of the [author guide](../AGENTS.md).

`bedrock/comms` sends email, Discord, ntfy and Poke messages through the `comms`
provider pebble. Your pebble says what to send. Comms picks the channel, waits for
quiet hours, retries, limits rates and keeps the log. Never call those providers yourself.

[Connect](connections.md#calling-another-pebble) once; there is nothing to register:

```sh
bedrock connect notes comms
```

```ts
import { comms, idempotencyKey } from "bedrock/comms";

const sent = await comms.send({
  to: ["me"],                       // a destination id, never a raw address you guessed
  subject: "Report ready",
  text: "Open it at https://notes.example.com/report",
  urgency: "normal",                // "low" | "normal" | "high"
  idempotency_key: idempotencyKey("notes", "report", report.id),
});
```

Rules:

- Call it from a detached route, a `{ transaction: false }` job or a service, never
  inside a mutation. Save what must be sent in a table first, send it from a job or
  service, then record `sent.id`.
- `idempotency_key` names the message, not the attempt. After any error, send the identical input
  again with the same key; `duplicate: true` means it was already accepted.
- Leave `channels` out to let comms route by urgency. When you name channels, comms uses exactly those.
- `status: "queued"` is success: comms owns delivery from there. `wait_ms` (at most
  15000) waits for the result; `comms.message(id)` reads it later.
- `comms.destinations()` lists who can be reached. `comms.inbound({ cursor })` returns replies and
  acknowledgements to your messages.
- Errors are `BedrockError`s. `COMMS_NOT_CONFIGURED` means not connected. `RATE_LIMITED` carries
  `data.retry_after_ms`.

Tests: `const undo = comms.use({ send: async input => ({ id: "1", status: "queued", deliveries: [], duplicate: false }) })`
answers calls without the provider; call `undo()` afterwards.

The provider is `packages/comms` in the Bedrock repository. Its `README.md` covers setup
and `docs/agents.md` covers the full HTTP API.
