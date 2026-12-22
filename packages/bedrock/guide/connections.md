# Calling another pebble

Part of the [author guide](../AGENTS.md).

One command lets the pebble `chrono` call the pebble `notes`:

```sh
bedrock connect chrono notes --permissions query:list,mutation:add
```

It creates a token on `notes`, saves it as the secrets `NOTES_URL` and
`NOTES_TOKEN` of `chrono`, and restarts `chrono` if it is running. You never see
or copy the token. Then, in `chrono`:

```ts
import { connect } from "bedrock/connect";
import type notesPebble from "../notes/pebble"; // optional, for types

const notes = connect<typeof notesPebble>("notes");

const items = await notes.query("list");
await notes.mutate("add", { text: "Buy milk" });
const response = await notes.fetch("/api/export"); // any route, as a Response
```

Rules:

- Call it from a detached route, a `{ transaction: false }` job, a socket or a
  service. Inside a database slot it throws `NETWORK_IN_SLOT` in development.
- `notes` must be running and declare [tokens](auth.md#pebble-tokens-for-native-clients).
- Calls act as the creator who ran `bedrock connect`, limited to the granted permissions.
  Pass your own user along as an argument when `notes` needs to know who asked.
- Errors keep the code, message, hint and data that `notes` threw. `PEBBLE_NOT_CONNECTED` means the
  secrets are missing; `PEBBLE_UNAVAILABLE` means it could not be reached.
- `mutate` retries network failures with one idempotency key. Pass `{ idempotencyKey }`
  when your own caller may retry too. `fetch` never retries and has no timeout.

Run the command again to rotate the token or change its permissions. The older
connection token is revoked once the restarted pebble is serving. To disconnect,
run `bedrock secrets unset chrono NOTES_URL NOTES_TOKEN --yes --restart`.
On the server, add `--as <creator email>`.

## Being called

A pebble meant to be called by others declares what a caller may do:

```ts
tokens: { profiles: { caller: ["route:POST /v1/runs", "query:status"] } },
```

`bedrock connect <pebble> <provider>` grants `profile:caller` when you leave out
`--permissions`. In a handler, `ctx.token?.caller` is the name of the calling
pebble. Only `bedrock connect` can set it, so you may trust it.

## Under bedrock dev

Set `NOTES_URL` and `NOTES_TOKEN` in your shell.
