import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { comms } from "bedrock/comms";
import { handleServiceToken } from "../../bedrock/src/runtime/service-tokens";
import { cleanup, owner, startComms } from "./helpers";

let server: Awaited<ReturnType<typeof startComms>>;
beforeAll(async () => {
  server = await startComms("connection");
  process.env.COMMS_URL = server.url("/").origin;
});
afterEach(() => { delete process.env.COMMS_TOKEN; });
afterAll(async () => { delete process.env.COMMS_URL; await server.stop(); cleanup(); });

/** What the daemon does for `bedrock connect <caller> comms`. */
async function connect(caller: string) {
  const reply = await handleServiceToken(server.runtime.execute, { requestId: "1", user: owner, input: { name: caller, permissions: ["profile:caller"], caller } });
  process.env.COMMS_TOKEN = (reply as { value: { token: string } }).value.token;
}
const message = (key: string) => ({ to: ["me"], subject: "Hello", text: "Body", channels: ["log" as const], idempotency_key: key, wait_ms: 3000 });
const clients = async () => await server.execute("query", "clients") as { id: string; name: string; displayName: string; ratePerHour: number }[];

test("a connected pebble sends without being registered first", async () => {
  await connect("news-reader");
  // A read may be its first call.
  expect((await comms.destinations()).destinations.map(row => row.id)).toEqual(["me"]);
  const sent = await comms.send(message("one"));
  expect(sent).toMatchObject({ status: "sent", duplicate: false });
  expect(await comms.message(sent.id)).toMatchObject({ client: "news-reader", text: "Body" });
  expect((await clients()).find(row => row.name === "news-reader")).toMatchObject({ displayName: "News Reader", ratePerHour: 60 });
});

test("connecting an already registered client keeps its history and retires its old token", async () => {
  const { client, token } = await server.execute("mutation", "registerClient", { name: "chrono", displayName: "Chrono · Agenda", ratePerHour: 7 });
  process.env.COMMS_TOKEN = token;
  await comms.send(message("before"));
  await connect("chrono");
  expect(await comms.send(message("before"))).toMatchObject({ duplicate: true });
  expect((await comms.messages()).messages).toHaveLength(1);
  expect((await clients()).find(row => row.name === "chrono")).toMatchObject({ id: client.id, displayName: "Chrono · Agenda", ratePerHour: 7 });
  process.env.COMMS_TOKEN = token;
  await expect(comms.destinations()).rejects.toMatchObject({ code: "UNKNOWN_CLIENT" });
});

test("a revoked pebble stays revoked, even with a new connection", async () => {
  await connect("noisy");
  await comms.send(message("noisy"));
  await server.execute("mutation", "revokeClient", { name: "noisy" });
  await expect(comms.send(message("again"))).rejects.toMatchObject({ name: "BedrockError" });
  await connect("noisy");
  await expect(comms.send(message("again"))).rejects.toMatchObject({ code: "UNKNOWN_CLIENT", data: { status: 401 } });
});

test("errors say how to fix them and tests can stub the provider", async () => {
  await expect(comms.send(message("x"))).rejects.toMatchObject({ code: "COMMS_NOT_CONFIGURED" });
  const undo = comms.use({ send: async input => ({ id: input.idempotency_key, status: "queued", deliveries: [], duplicate: false }) });
  try {
    expect(await comms.send(message("stub"))).toMatchObject({ id: "stub" });
    await expect(comms.destinations()).rejects.toMatchObject({ code: "COMMS_NOT_STUBBED" });
  } finally { undo(); }
});
