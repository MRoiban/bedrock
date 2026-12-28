import type { ServerWebSocket } from "bun";
import type { User } from "../config";
import type { createExecutor } from "../runtime/functions";
import { BedrockError, asBedrockError, errorStatus } from "../error";
import { checkIdempotencyKey } from "../runtime/idempotency";

/* JSON protocol:
 * client: {op:"sub",id,query,args} | {op:"unsub",id} | {op:"mut",id,mutation,args,idempotencyKey?}
 * server: {op:"hello",release} | {op:"data",id,result} | {op:"result",id,ok,value|status,error} | {op:"error",id,status,error}
 * Errors contain BedrockError's {code,message,hint,detail?,data?}; status is the HTTP status the same error would get. IDs are nonempty strings.
 */
export interface SocketData { token?: import("../config").TokenIdentity | null; user: User | null; request: Request }
type Socket = ServerWebSocket<SocketData>;
interface Subscription {
  socket: Socket;
  user: User | null;
  id: string;
  query: string;
  args: unknown;
  reads: Set<string>;
  validated?: boolean;
  hash?: string;
  timer?: ReturnType<typeof setTimeout>;
  active: boolean;
  dirty: boolean;
  immediate: number;
  reading?: Promise<void>;
  /** Tables committed while a refresh runs: its snapshot may predate them. */
  landed: Set<string>;
}
const fail = (code: string, message: string) => new BedrockError(code, message, "Use the documented Bedrock WebSocket protocol.");
const failure = (error: unknown, code?: string, hint?: string) => {
  const typed = asBedrockError(error, code, hint);
  return { status: errorStatus(typed), error: typed.toJSON() };
};


export function createSync(execute: ReturnType<typeof createExecutor>, release: string) {
  const sockets = new Map<Socket, Map<string, Subscription>>();
  function send(socket: Socket, message: object | string) {
    const sent = socket.send(typeof message === "string" ? message : JSON.stringify(message));
    // A slow consumer must reconnect rather than accumulate unbounded data.
    if (sent === -1 || socket.getBufferedAmount() > 1024 * 1024) socket.close(1013, "Slow consumer");
  }
  function remove(sub: Subscription) {
    sub.active = false;
    clearTimeout(sub.timer);
    sockets.get(sub.socket)?.delete(sub.id);
  }
  async function refresh(sub: Subscription, validated: boolean) {
    try {
      const result = await execute("query", sub.query, sub.args, sub.socket.data.request, sub.socket.data.token ? undefined : { user: sub.user, validated });
      if (!sub.active) return;
      if (!sub.socket.data.token) { sub.args = result.args; sub.validated = true; }
      sub.reads = result.reads;
      const next = new Bun.CryptoHasher("sha256").update(result.json!).digest("hex");
      if (next !== sub.hash) {
        sub.hash = next;
        send(sub.socket, `{"op":"data","id":${JSON.stringify(sub.id)},"result":${result.json}}`);
      }
    } catch (error) {
      if (sub.active) send(sub.socket, { op: "error", id: sub.id, ...failure(error) });
      delete sub.hash;
      // Failed queries may not have a complete read-set; retry on any write.
      sub.reads = new Set(["*"]);
    }
  }
  function intersects(reads: Set<string>, writes: Set<string>) {
    if (!writes.size) return false;
    for (const table of reads) if (table === "*" || writes.has(table)) return true;
    return false;
  }
  // Reads do not wait for writes, so a commit can land mid-refresh on a table only the new read set
  // names. One more read covers it; anything later goes through the usual timer, so writes cannot starve this.
  async function read(sub: Subscription) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!sub.active) return;
      sub.landed = new Set();
      await refresh(sub, !!sub.validated);
      if (sub.dirty || !intersects(sub.reads, sub.landed)) return;
    }
    schedule(sub);
  }
  function schedule(sub: Subscription) {
    sub.dirty = true;
    if (sub.timer || sub.immediate) return;
    sub.timer = setTimeout(() => {
      delete sub.timer;
      void ensureFresh(sub);
    }, 16);
  }
  // Join a queued read. A commit received while it was queued can change its dependencies.
  // Wait only for this save's revision, so continuous writes cannot starve the acknowledgement.
  function ensureFresh(sub: Subscription): Promise<void> | undefined {
    if (!sub.active || !sub.dirty) return sub.reading;
    sub.dirty = false;
    const previous = sub.reading;
    const reading = (previous ? previous.then(() => read(sub)) : read(sub)).finally(() => {
      if (sub.reading === reading) delete sub.reading;
    });
    sub.reading = reading;
    return reading;
  }
  const detach = execute.onCommit(writes => {
    if (!writes.size) return;
    for (const subscriptions of sockets.values()) {
      for (const sub of subscriptions.values()) {
        if (sub.reading) for (const table of writes) sub.landed.add(table);
        if (intersects(sub.reads, writes)) schedule(sub);
      }
    }
  });
  return {
    websocket: {
      maxPayloadLength: 64 * 1024,
      idleTimeout: 60,
      sendPings: true,
      backpressureLimit: 1024 * 1024,
      closeOnBackpressureLimit: true,
      open(socket: Socket) { sockets.set(socket, new Map()); send(socket, { op: "hello", release }); },
      close(socket: Socket) {
        for (const sub of sockets.get(socket)?.values() ?? []) remove(sub);
        sockets.delete(socket);
      },
      async message(socket: Socket, raw: string | Buffer) {
        let id = "";
        try {
          const message = JSON.parse(typeof raw === "string" ? raw : raw.toString());
          if (!message || typeof message !== "object" || typeof message.id !== "string" || !message.id || message.id.length > 128) throw fail("INVALID_MESSAGE", "A message needs a string id of at most 128 characters.");
          id = message.id;
          const subscriptions = sockets.get(socket);
          if (!subscriptions) return;
          if (message.op === "unsub") {
            const sub = subscriptions.get(id);
            if (sub) remove(sub);
          } else if (message.op === "sub") {
            if (typeof message.query !== "string") throw fail("INVALID_MESSAGE", "A subscription needs a query name.");
            if (subscriptions.has(id)) throw fail("DUPLICATE_SUBSCRIPTION", "This subscription id is already in use.");
            if (subscriptions.size >= 100) throw fail("SUBSCRIPTION_LIMIT", "A socket supports at most 100 subscriptions.");
            const sub: Subscription = { socket, user: socket.data.user, id, query: message.query, args: message.args, reads: new Set(["*"]), active: true, dirty: true, immediate: 0, landed: new Set() };
            subscriptions.set(id, sub);
            await ensureFresh(sub);
          } else if (message.op === "mut") {
            if (typeof message.mutation !== "string") throw fail("INVALID_MESSAGE", "A mutation needs a mutation name.");
            try {
              const options = message.idempotencyKey === undefined ? undefined : { idempotencyKey: checkIdempotencyKey(message.idempotencyKey) };
              const result = await execute("mutation", message.mutation, message.args, socket.data.request, socket.data.token ? undefined : { user: socket.data.user }, undefined, undefined, options);
              const refreshNow: Subscription[] = [];
              for (const sub of subscriptions.values()) {
                // Even a replay must join updates still pending from the original save.
                if (!sub.reading && !sub.dirty && !intersects(sub.reads, result.writes)) continue;
                clearTimeout(sub.timer);
                delete sub.timer;
                sub.immediate++;
                refreshNow.push(sub);
              }
              let done = 0;
              try {
                for (const sub of refreshNow) {
                  done++;
                  sub.immediate--;
                  if (sub.active) await ensureFresh(sub);
                }
              } finally {
                for (const sub of refreshNow.slice(done)) {
                  sub.immediate--;
                  if (!sub.immediate && sub.dirty && sub.active) void ensureFresh(sub);
                }
              }
              send(socket, `{"op":"result","id":${JSON.stringify(id)},"ok":true,"value":${result.json}}`);
            } catch (error) { send(socket, { op: "result", id, ok: false, ...failure(error) }); }
          } else throw fail("INVALID_MESSAGE", "Unknown operation.");
        } catch (error) { send(socket, { op: "error", id, ...failure(error, "INVALID_MESSAGE", "Send a JSON protocol message.") }); }
      },
    },
    close() {
      detach();
      for (const [socket, subscriptions] of sockets) {
        for (const sub of subscriptions.values()) remove(sub);
        socket.close(1012, "Service restart");
      }
      sockets.clear();
    },
  };
}
