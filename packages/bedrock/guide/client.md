# Browser client, React and assets

Part of the [author guide](../AGENTS.md).

## Browser client and React

Keep server definitions out of browser bundles by importing the pebble **as a type**:

```ts
import { createClient } from "bedrock/client";
import type pebble from "../pebble";
const client = createClient<typeof pebble>();
const notes = await client.query("mine", undefined);
const result = await client.mutate("add", { body: "Hello" });
const unsubscribe = client.subscribe("mine", undefined, rows => console.log(rows), error => console.error(error.hint));
const file = await client.upload("attachments", new File(["hello"], "hello.txt", { type: "text/plain" }));
const url = client.fileUrl("attachments", file.id);
await client.deleteFile("attachments", file.id);
unsubscribe();
client.close();
```

The client accepts `{ url?, sync?, pollInterval?, headers?, token?, autoReload?, beforeReload?, errors? }`; url defaults to browser origin.
Pass an absolute URL outside the browser. `sync: false` uses HTTP; without server
sync, subscriptions poll every 5 seconds (`pollInterval: 0` disables polling). Connections reconnect and resubscribe
with backoff. A mutation whose result is lost (`CONNECTION_LOST`, `MUTATION_TIMEOUT`, or no HTTP
response) is retried with the same [idempotency key](functions.md#idempotency), up to 3 attempts in total. Upload options
include `onProgress` (0–1), `signal`, `meta`, `uploadId`, and `onUploadId`.
Browsers report byte progress via XHR; Bun uses fetch boundary progress. Chunked
uploads hash incrementally and resume missing chunks with a saved upload id.
`client.cancelUpload(bucket, uploadId)` explicitly removes an unfinished upload,
accepting `UPLOAD_NOT_FOUND` as already gone for safe retries. An explicit signal
abort with a known upload id sends cancellation using a separate, non-aborted
signal (10-second timeout); cleanup failures preserve the original transfer error.
If offline, retry cancelUpload with the saved id later. Transient request failures
preserve manifests/chunks for resume and never automatically cancel. A completion
that won the cancellation race remains a completed file. Client methods take bucket **names**, not
server objects. `user()` returns User|null, `loginUrl(returnTo?)` gives a login URL,
`logout()` signs out. Use ordinary browser cookies, not signed identity headers.

`connection()` returns `{ state, since, attempt }`; state is idle, connecting, live,
reconnecting, polling, or offline. `onConnection(fn)` observes only state changes
and returns unsubscribe (no immediate call). Only the runtime's NOT_FOUND 404
permanently disables sockets; transient failures poll while retrying sockets.
`mutate()` delivers changed same-client subscription data before resolving over
WS or HTTP. `fetch(path, init?)` calls same-origin custom routes with client auth,
observes release headers and blocks stale reload while in flight. HTTP errors
return the Response; network failures throw REQUEST_FAILED. Successful writes
refresh subscriptions before returning while polling. `user()` network failures
throw OFFLINE; a null user is a definitive server answer.

`release()` returns `{ page, server, stale }` (unknown ids are `null`);
`onRelease(fn)` observes changes and returns an unsubscribe function. `useRelease()`
returns the same state. Non-token browser clients silently reload stale pages by
default when mutations/custom requests/uploads have settled and focus is not editable (or the tab
is hidden). Set `autoReload: false` to disable this, or return `false` from
`beforeReload` to postpone until the next safety check. Reloads preserve form fields
and scroll for 30 seconds on the same URL; password/file/hidden inputs are excluded.
For dirty editor state, keep the veto true for as long as needed, including
hidden tabs. There is no forced timeout:

```ts
const client = createClient({ beforeReload: () => !editor.hasUnsavedChanges() });
// Or autoReload: false; observe client.onRelease and let the app reload manually.
```

The callback is synchronous and rechecked on the next safety event/request
settlement. Saving can issue a client mutation/fetch to trigger that recheck;
applications that need complete control should use autoReload: false.

Add `id` and `data-bedrock-keep-scroll` to preserve an element's vertical scroll.
Reloads are limited to once per 10 seconds per tab. Returning from pagehide, going
online, or making the tab visible reconnects immediately; service restarts retry
within 100–1000 ms. Call `close()` to remove listeners and stop reconnecting.

```tsx
import { createRoot } from "react-dom/client";
import { createClient } from "bedrock/client";
import { BedrockProvider, useQuery, useMutation, useUser, useUpload, useRelease } from "bedrock/react";
import { AppShell, UserMenu, SignInGate, Button } from "@bedrock/ui";
import "@bedrock/ui/styles.css";
import type pebble from "../pebble";
const client = createClient<typeof pebble>();
function Notes() {
  const { data, isLoading, error } = useQuery<typeof pebble>("mine", undefined);
  const { mutate, isPending } = useMutation<typeof pebble>("add");
  return <><Button disabled={isPending} onClick={() => { void mutate({ body: "Hello" }); }}>Add</Button>
    {isLoading ? "Loading…" : error ? error.message : data?.map(note => <p key={note.id}>{note.body}</p>)}</>;
}
createRoot(document.getElementById("root")!).render(
  <BedrockProvider client={client}><AppShell name="Notes" userMenu={<UserMenu client={client} />}>
    <SignInGate client={client}><Notes /></SignInGate>
  </AppShell></BedrockProvider>,
);
```

All hooks need BedrockProvider. `useQuery` returns `{ data, error, isLoading, connection }`;
`useMutation` returns `{ mutate, error, isPending }`; `useUser` returns
`{ user, isLoading, error, retry }`. Errors preserve the last user and retry with backoff.
A menu and sign-in gate mounting together share one account check for the same
client. Later mounts check again. Changing the provider client hides the previous
user and query results immediately.
`useConnection()` returns the client connection state. `useUpload<typeof pebble>("attachments")` returns
`{ upload, progress, error, isUploading }` and passes all upload options through. Args without a schema are `undefined`.
HTML references `./app.tsx` with a module script; Bun bundles it. Keep `react` and
`react-dom` in the pebble's dependencies: Bedrock's `bedrock/bundler` plugin makes
`bedrock/react`, `@bedrock/ui` and Onyx use that one copy in dev and in releases.
No setup is needed unless the pebble has its own `bunfig.toml`; then list
`"bedrock/bundler"` in its `[serve.static] plugins` (`bedrock doctor` checks this).

`@bedrock/ui` exports every Onyx primitive (forms such as Field, Input, Select,
Combobox and DatePicker; overlays such as Dialog, Sheet, Menu, Popover, Tooltip
and Command; collections such as Listbox, Tree, VirtualList and Table; layout
such as Stack, Panel, Toolbar and SplitView) and AppShell, UserMenu, SignInGate,
UploadButton. Import its stylesheet once. No Tailwind setup is needed.

`AppShell` is optional. It aligns the header and content and includes a keyboard
skip link. Pass a `className`, `style`, `dir` or other div attributes. A class
such as `.notebook { --bedrock-content-width: 46rem; --bedrock-gutter: 1rem; }`
adjusts the shared column and side spacing. Keep your layout in app CSS, as in
the React starter's `web/styles.css`. Ordinary unlayered rules override Bedrock's
layer. Compose Onyx controls directly if you need your own header or navigation.

`UploadButton<typeof pebble>` takes `bucket="attachments"` and
`onUpload={metadata => ...}`, with optional `accept`, `disabled`, `label`,
`onError`, `onUploadingChange`. It uploads immediately; link the returned id in
a mutation and clean up abandoned files. Pass the provider's client to auth UI.
Set `document.documentElement.dataset.theme` to `"light"` or `"dark"`; use normal
CSS for app layouts. `OnyxThemeRoot` also accepts a scoped `theme`, `density`,
and semantic `variables`; an omitted theme inherits its surroundings. The bundled
CSS includes utilities used by components only, all Onyx component layers, and
the embedded codicon font. Upstream palettes and defaults come from Onyx.
Select options follow the trigger’s computed font size, family, weight, line
height, and letter spacing across the portal; explicit SelectContent styles
can override that typography. Native-size Buttons preserve their children’s
layout inside host workbench controls, and `Panel variant="docked"` omits card
borders, rounding, and shadows for docked regions. Docked panels clip and isolate
positioned content. Floating menus and popovers use the host font and scale
geometry with `--onyx-scale-ui`.
Switch, Checkbox, RadioGroupItem, Toggle, ToggleGroup, Button, Spinner, Progress, Meter,
TabsList, SectionSelect, Slider, PasswordField, CollapsibleTrigger, AccordionTrigger, Alert and
the toast provider/viewport are Golem's (`@mroiban/golem`): the same Onyx controls and props, with
an Anima motion part the pebble serves itself at `/_bedrock/anima/<version>/`. Nothing to set up.
Motion follows `prefers-reduced-motion`; `<GolemProvider motion="css">` turns it off, and without
the runtime every control is plain Onyx.
Onyx and Golem come from published releases (`@mroiban/onyx`, `@mroiban/golem`); maintainers upgrade one by
changing its release URL in `packages/ui/package.json`, then running `bun install`
and `bun run build:css` in `packages/ui`.

## Production browser assets

Keep `web: "./web/index.html"` for Bun HTML entries or point it at an already-built
static directory. Deploy installs production dependencies, then builds HTML once
on the daemon host with production React, minification, split/content-hashed
assets and external maps, before starting/migrating/health-checking the candidate.
Build failure gives `WEB_BUILD_FAILED` with a repair hint; the previous release
keeps serving. Browser imports and build plugins belong in production dependencies.
`bunfig.toml`'s `[serve.static] plugins` list is shared with the build; without
that config Bedrock supplies its single-React plugin. If you have your own config,
include `"bedrock/bundler"` so `bedrock/react` and `@bedrock/ui` share your React.
Keep module-scope configuration imports free of side effects: build discovery
imports `pebble.ts` in a separate process with the pebble's secrets.

Only `.bedrock-web/public/` is served. Maps stay in private
`.bedrock-web/maps/` beside an internal manifest, per release. JS has no public
map comment; map paths and the internal directory return 404. Do not create
custom routes exposing these files. Three retained releases keep matching maps;
restart and rollback reuse the build. HTML uses `no-cache`; hashed assets are
immutable and weak ETags support 304s. Previous-release hashed assets remain
available for stale tabs; release headers and safe reload behavior still apply.

Static directories keep their existing URLs and already-built content. Supplied
external/inline JS and CSS maps move to private storage and map comments are
removed. Ship maps with your static build if later symbolication needs original
source: Bedrock cannot reconstruct mappings from a map-less bundle.
`bedrock dev` and `bedrock test` continue using the live bundler/HMR and ignore
production artifacts. Old deployed releases retain their old serving behavior
until redeployed. No extra author configuration or runtime dependency is needed.
