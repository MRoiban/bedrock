import { expect, test } from "bun:test";
import { cloudflare, type Capture, type Fetch } from "./cloudflare";
const zone = { COMMS_CF_ZONE_ID: "b".repeat(32), COMMS_MAIL_DOMAIN: "notify.example.test" };
const env = { ...zone, CLOUDFLARE_API_TOKEN: "private-cf-token", COMMS_CF_ACCOUNT_ID: "a".repeat(32) };
const goodRule = (local: string, extra = {}) => ({ id: local, name: `comms client: ${local}`, enabled: true,
  matchers: [{ type: "literal", field: "to", value: `${local}@notify.example.test` }], actions: [{ type: "worker", value: ["comms-inbound"] }], ...extra });
function fake(initial: any[], subaddress = true) {
  let rules = structuredClone(initial), support = subaddress;
  const calls: { url: URL; method: string; body: any; init?: RequestInit }[] = [];
  const fetch: Fetch = async (url, init) => {
    const parsed = new URL(url), method = init?.method || "GET", body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: parsed, method, body, init });
    const path = parsed.pathname;
    let result: unknown;
    if (method === "GET" && path.endsWith("/rules")) result = rules;
    else if (method === "GET" && path.endsWith("/routing")) result = { support_subaddress: support };
    else if (method === "PATCH" && path.endsWith("/routing")) { support = body.support_subaddress; result = { support_subaddress: support }; }
    else if (method === "POST" && path.endsWith("/rules")) { const rule = { ...body, id: String(rules.length) }; rules.push(rule); result = rule; }
    else if (method === "PUT") { rules = rules.map((rule: any) => rule.id === path.split("/").at(-1) ? { ...body, id: rule.id } : rule); result = body; }
    else if (method === "DELETE") { rules = rules.filter((rule: any) => rule.id !== path.split("/").at(-1)); result = {}; }
    else throw new Error("Unexpected mocked Cloudflare request");
    return Response.json({ success: true, result, result_info: { total_pages: 1 } });
  };
  const capture: Capture = async () => { throw new Error("No real Wrangler calls"); };
  return { cf: cloudflare(env, fetch, capture), calls, fetch };
}
test("default check plans active names and sender literals plus comms without Cloudflare writes", async () => {
  const f = fake([goodRule("comms"), goodRule("revoked"), goodRule("unrelated", { name: "other tool" })], false);
  const result = await f.cf.syncRoutes([{ name: "chrono", senderLocalPart: "calendar" }, { name: "revoked", revokedAt: 10 }]);
  expect(result).toMatchObject({ applied: false, inSync: false, support_subaddress: false, missing: ["calendar@notify.example.test", "chrono@notify.example.test"], stale: [{ id: "revoked" }] });
  expect(f.calls.every(call => call.method === "GET")).toBe(true);
  expect(f.calls.every(call => new Headers(call.init?.headers).get("authorization") === "Bearer private-cf-token")).toBe(true);
});
test("apply converges, repairs disabled or wrong owned routes, deletes only owned stale domain literals, then checks again", async () => {
  const otherDomain = goodRule("elsewhere"); otherDomain.matchers[0]!.value = "elsewhere@other.test";
  const f = fake([goodRule("comms"), goodRule("chrono", { enabled: false }), goodRule("revoked"), goodRule("third-party", { name: "another owner" }), otherDomain], false);
  const clients = [{ name: "chrono", senderLocalPart: "calendar" }];
  const result = await f.cf.syncRoutes(clients, true);
  expect(result).toMatchObject({ applied: true, inSync: true, support_subaddress: true, missing: [], repair: [], stale: [] });
  expect(f.calls.filter(call => call.method !== "GET").map(call => call.method)).toEqual(["PATCH", "POST", "PUT", "DELETE"]);
  expect(f.calls.find(call => call.method === "POST")?.body).toMatchObject({ name: "comms client: calendar", matchers: [{ type: "literal", field: "to", value: "calendar@notify.example.test" }], actions: [{ type: "worker", value: ["comms-inbound"] }] });
  const before = f.calls.length; await f.cf.syncRoutes(clients, true);
  expect(f.calls.slice(before).every(call => call.method === "GET")).toBe(true);
});
test("unmanaged conflicting routes prevent all writes and are never adopted", async () => {
  const f = fake([goodRule("comms"), goodRule("chrono", { name: "user rule", actions: [{ type: "drop" }] })], false);
  expect((await f.cf.syncRoutes([{ name: "chrono" }])).conflicts).toEqual(["chrono@notify.example.test"]);
  await expect(f.cf.syncRoutes([{ name: "chrono" }], true)).rejects.toMatchObject({ code: "ROUTING_CONFLICT" });
  expect(f.calls.every(call => call.method === "GET")).toBe(true);
});
test("current Wrangler auth token is captured once, supports OAuth refresh, and never echoes secrets on failure", async () => {
  const f = fake([goodRule("comms")]); const spawns: string[][] = [];
  const cf = cloudflare(zone, f.fetch, async command => { spawns.push(command); return { code: 0, stdout: JSON.stringify({ type: "oauth", token: "private-cf-token" }) }; });
  expect((await cf.syncRoutes([])).inSync).toBe(true);
  expect(spawns).toEqual([["bunx", "wrangler", "auth", "token", "--json"]]);
  const broken = cloudflare(zone, f.fetch, async () => ({ code: 1, stdout: "private-cf-token" }));
  await expect(broken.syncRoutes([])).rejects.toMatchObject({ code: "CLOUDFLARE_AUTH" });
});
test("Cloudflare rules and addresses paginate through every page", async () => {
  const calls: string[] = [];
  const cf = cloudflare(env, async url => {
    calls.push(url); const parsed = new URL(url), page = Number(parsed.searchParams.get("page"));
    const result = parsed.pathname.endsWith("/routing") ? { support_subaddress: true }
      : parsed.pathname.endsWith("/rules") ? [goodRule(page === 1 ? "comms" : "chrono")]
      : [{ email: page === 1 ? "first@example.test" : "owner@example.test", verified: page === 2 ? "2026-01-01" : null }];
    return Response.json({ success: true, result, result_info: { total_pages: 2 } });
  }, async () => { throw new Error(); });
  expect((await cf.syncRoutes([{ name: "chrono" }])).inSync).toBe(true);
  expect(await cf.addresses()).toHaveLength(2);
  expect(calls.filter(url => new URL(url).searchParams.get("page") === "2")).toHaveLength(2);
});
test("failed Cloudflare responses expose no response or exception text", async () => {
  for (const fetch of [async () => { throw new Error("private-cf-token"); }, async () => new Response("private-cf-token", { status: 500 }), async () => Response.json({ success: false, errors: ["private-cf-token"] })]) {
    try { await cloudflare(env, fetch, async () => { throw new Error(); }).syncRoutes([]); throw new Error("Expected failure"); }
    catch (error) { expect((error as Error).message).not.toContain("private-cf-token"); expect(error).toMatchObject({ code: "CLOUDFLARE_FAILED" }); }
  }
});

test("a correct duplicate cannot hide a broken owned route", async () => {
  const f = fake([goodRule("comms"), goodRule("chrono"), goodRule("chrono", { id: "broken", actions: [{ type: "drop" }] })]);
  expect((await f.cf.syncRoutes([{ name: "chrono" }])).repair).toEqual([{ id: "broken", address: "chrono@notify.example.test" }]);
});
