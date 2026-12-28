import { expect, test } from "bun:test";
import { join } from "node:path";
import { startDaemon } from "../src/daemon";
import { setup } from "../src/daemon/config";
import { openDaemonDatabase } from "../src/daemon/db";
import { tempDirectory } from "./helpers";

const report = { title: "Saving fails", description: "Saving an empty note returns HTTP 500.\nExpected a validation error." };

async function fixture(scopes: Record<string, { pebbles: string[]; actions: string[] }> = {}) {
  const temp = tempDirectory();
  await setup(temp.dir, "example.test", "creator@example.test", 0);
  const db = await openDaemonDatabase(temp.dir);
  const tokens: Record<string, string> = { admin: db.createToken() };
  try {
    for (const name of ["bot-one", "private"]) db.save({ name, release: join(temp.dir, "pebbles", name, "releases/r1"), previous_release: null, status: "stopped" });
    for (const [name, scope] of Object.entries(scopes)) tokens[name] = db.createToken(undefined, { scope });
  } finally { db.close(); }
  let daemon = await startDaemon({ home: temp.dir });
  const api = async (token: string, path: string, method = "GET", body?: unknown) => {
    const response = await fetch(new URL(path, daemon.server.url), {
      method, headers: { host: "bedrock.example.test", authorization: `Bearer ${tokens[token] ?? token}` },
      ...(body === undefined ? {} : { body: typeof body === "string" || body instanceof ReadableStream ? body : JSON.stringify(body) }),
    });
    return { status: response.status, ...await response.json() as { value: any; error: any } };
  };
  const cli = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/index.ts"), ...args], {
      env: { ...process.env, BEDROCK_HOME: temp.dir, BEDROCK_URL: `http://bedrock.localhost:${daemon.server.port}`, BEDROCK_TOKEN: tokens.admin, NO_COLOR: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };
  return {
    api, cli,
    restart: async () => { await daemon.stop(); daemon = await startDaemon({ home: temp.dir }); },
    close: async () => { await daemon.stop(); temp.cleanup(); },
  };
}

test("CLI files, lists, shows and fixes issues that survive a daemon restart", async () => {
  const f = await fixture();
  const json = async (...args: string[]) => { const result = await f.cli(...args, "--json"); return { code: result.code, ...JSON.parse(result.stdout) }; };
  try {
    const filing = ["issues", "create", "bot-one", "--title", report.title, "--description", report.description, "--hypothesis", "The check runs after the insert."];
    const filed = await json(...filing);
    expect(filed).toMatchObject({ code: 0, ok: true, command: "issues create", value: { id: 1, pebble: "bot-one", ...report, hypothesis: "The check runs after the insert.", state: "open", fixed_at: null, created: true } });
    expect((await json(...filing)).value).toMatchObject({ id: 1, created: false });
    expect((await json("issues", "create", "private", "--title", "Slow", "--description", "Loads in 9 s")).value).toMatchObject({ id: 2, hypothesis: null });

    await f.restart();
    const all = await json("issues");
    expect(all).toMatchObject({ command: "issues ls", value: { cursor: null } });
    expect(all.value.issues.map((issue: any) => [issue.id, issue.pebble])).toEqual([[2, "private"], [1, "bot-one"]]);
    expect(all.value.issues[0]).not.toHaveProperty("description");
    expect((await json("issues", "bot-one")).value.issues.map((issue: any) => issue.id)).toEqual([1]);
    expect((await json("issues", "show", "1")).value.created_at).toBe(filed.value.created_at);
    const shown = (await f.cli("issues", "show", "1")).stdout;
    expect(shown).toContain(report.description);
    expect(shown).toContain("Hypothesis (unconfirmed):\nThe check runs after the insert.");

    const fixed = await json("issues", "fix", "1");
    expect(fixed.value).toMatchObject({ id: 1, state: "fixed", fixed_at: expect.any(Number) });
    await f.restart();
    expect((await json("issues", "fix", "1")).value).toEqual(fixed.value);
    expect((await json("issues")).value.issues.map((issue: any) => issue.id)).toEqual([2]);
    expect((await json("issues", "--state", "fixed")).value.issues.map((issue: any) => issue.id)).toEqual([1]);

    expect(await json("issues", "create", "bot-one", "--title", "No description")).toMatchObject({ code: 2, error: { code: "INVALID_ARGS" } });
    expect(await json("issues", "show", "99")).toMatchObject({ code: 1, error: { code: "NOT_FOUND" } });
    expect(await json("issues", "privat")).toMatchObject({ code: 1, error: { code: "PEBBLE_NOT_FOUND", data: { suggestions: ["bedrock issues private --json"] } } });
  } finally { await f.close(); }
}, 60000);

test("scoped tokens see, file and fix issues only for their own pebbles", async () => {
  const f = await fixture({
    monitor: { pebbles: ["bot-*"], actions: ["monitor"] },
    reader: { pebbles: ["bot-*"], actions: ["logs"] },
    operator: { pebbles: ["bot-*"], actions: ["lifecycle"] },
    maintainer: { pebbles: ["bot-*"], actions: ["lifecycle", "logs"] },
    deployer: { pebbles: ["*"], actions: ["deploy", "status", "secrets", "service-tokens"] },
  });
  try {
    expect((await f.api("monitor", "/api/pebbles/bot-one/issues", "POST", report)).value.id).toBe(1);
    expect((await f.api("admin", "/api/pebbles/private/issues", "POST", { ...report, title: "private title" })).value.id).toBe(2);
    for (const token of ["monitor", "reader"]) {
      for (const path of ["/api/issues", "/api/issues?state=all", "/api/issues?pebble=bot-one"])
        expect((await f.api(token, path)).value.issues.map((issue: any) => issue.pebble), `${token} ${path}`).toEqual(["bot-one"]);
      expect((await f.api(token, "/api/issues/1")).value.id).toBe(1);
      expect(await f.api(token, "/api/issues?pebble=private")).toMatchObject({ status: 403, error: { code: "FORBIDDEN" } });
      const missing = await f.api(token, "/api/issues/99");
      expect(missing.status).toBe(404);
      expect(await f.api(token, "/api/issues/2")).toEqual(missing);
      // The query string selects a list; it must not vouch for an issue's pebble.
      expect((await f.api(token, "/api/issues/2?pebble=bot-one")).status).toBe(404);
    }
    for (const token of ["monitor", "operator"]) {
      expect((await f.api(token, "/api/pebbles/private/issues", "POST", report)).status).toBe(403);
      expect((await f.api(token, "/api/issues/2/fix", "POST")).status).toBe(404);
    }
    const denied: [string, string, string][] = [
      ["reader", "/api/issues/1/fix", "POST"], ["reader", "/api/pebbles/bot-one/issues", "POST"], ["operator", "/api/issues", "GET"],
      ["deployer", "/api/issues", "GET"], ["deployer", "/api/issues/1", "GET"], ["deployer", "/api/issues/1/fix", "POST"], ["deployer", "/api/pebbles/bot-one/issues", "POST"],
      ["monitor", "/api/issues/1", "DELETE"], ["monitor", "/api/issues/1/other", "POST"],
    ];
    for (const [token, path, method] of denied) expect((await f.api(token, path, method, method === "POST" ? report : undefined)).status, `${token} ${method} ${path}`).toBe(403);
    expect((await f.api("invalid", "/api/issues")).status).toBe(401);
    expect((await f.api("admin", "/api/issues/2")).value.state).toBe("open");
    const receipt = { id: 1, pebble: "bot-one", state: "open" };
    expect((await f.api("operator", "/api/pebbles/bot-one/issues", "POST", report)).value).toEqual({ ...receipt, created: false });
    expect((await f.api("operator", "/api/issues/1/fix", "POST")).value).toEqual({ ...receipt, state: "fixed" });
    expect((await f.api("maintainer", "/api/issues/1/fix", "POST")).value).toMatchObject({ ...report, state: "fixed" });
    expect((await f.api("operator", "/api/pebbles/bot-one/issues", "POST", report)).value).toEqual({ ...receipt, id: 3, created: true });
  } finally { await f.close(); }
}, 30000);

test("invalid reports are refused, and reports stay out of errors and alerts and outlive their pebble", async () => {
  const f = await fixture();
  const file = (body: unknown, pebble = "bot-one") => f.api("admin", `/api/pebbles/${pebble}/issues`, "POST", body);
  try {
    for (const body of ["not json", [], {}, { title: "x" }, { ...report, title: " " }, { ...report, title: "two\nlines" }, { ...report, title: "x".repeat(201) }, { ...report, description: 5 },
      { ...report, description: "x".repeat(20_001) }, { ...report, description: "a\0b" }, { ...report, hypothesis: "" }, { ...report, hypothesis: "x".repeat(10_001) }, { ...report, hypotesis: "typo" },
      { ...report, title: "a\u2028b" }, { ...report, description: "\ud800" }, " ".repeat(256 * 1024) + JSON.stringify(report)])
      expect(await file(body), JSON.stringify(body).slice(0, 60)).toMatchObject({ status: 400, error: { code: "INVALID_ARGS" } });
    const oversized = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(256 * 1024, " "));
        controller.enqueue(Buffer.from(JSON.stringify(report)));
        controller.close();
      },
    });
    expect(await file(oversized)).toMatchObject({ status: 400, error: { code: "INVALID_ARGS", message: expect.stringContaining("256 KiB") } });
    for (const query of ["state=closed", "cursor=x", "cursor=-1"]) expect((await f.api("admin", `/api/issues?${query}`)).status, query).toBe(400);
    expect(await file(report, "bot-on")).toMatchObject({ status: 404, error: { code: "PEBBLE_NOT_FOUND", data: { suggestions: ["bot-one"] } } });
    expect(await f.api("admin", "/api/issues?pebble=bot-on")).toMatchObject({ status: 404, error: { data: { suggestions: ["bot-one"] } } });
    expect((await f.api("admin", "/api/issues?pebble=bot-one")).value).toEqual({ issues: [], cursor: null });

    expect((await file(report)).status).toBe(200);
    expect((await f.api("admin", "/api/pebbles/bot-one/errors")).value.issues).toEqual([]);
    expect(JSON.stringify((await f.api("admin", "/api/alerts")).value)).not.toContain(report.title);

    expect((await f.api("admin", "/api/pebbles/bot-one?confirm=true", "DELETE")).status).toBe(200);
    expect((await f.api("admin", "/api/issues?pebble=bot-one")).value.issues).toHaveLength(1);
    expect((await file({ ...report, title: "After deletion" })).status).toBe(404);
    expect((await f.api("admin", "/api/issues/1/fix", "POST")).value.state).toBe("fixed");
  } finally { await f.close(); }
}, 30000);
