import { expect, test } from "bun:test";
import { subscriptionStore } from "./subscriptions";

test("late refreshes cannot replace live data and an unchanged success recovers from error", async () => {
  const values: string[] = [];
  let reply = Promise.withResolvers<string>();
  const store = subscriptionStore(undefined, 0, {
    closed: () => false, suspended: () => false, polling: () => true, data() {}, query: () => reply.promise,
  });
  const sub = { query: "list", args: null, onData: (value: string) => values.push(value), onError: () => values.push("error") };
  store.entries.set("one", sub);
  const old = store.refreshAll();
  store.socketData("one", "new");
  reply.resolve("old");
  await old;
  reply = Promise.withResolvers();
  const failed = store.refreshAll();
  reply.reject(new Error("offline"));
  await failed;
  reply = Promise.withResolvers();
  reply.resolve("new");
  await store.refreshAll();
  await store.refreshAll();
  expect(values).toEqual(["new", "error", "new"]);
});
