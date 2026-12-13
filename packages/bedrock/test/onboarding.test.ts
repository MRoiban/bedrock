import { linkDependencies } from "./helpers";
import { expect, test } from "bun:test";
import { BedrockError } from "../src/error";
import { join, resolve } from "node:path";
import { mkdir, stat, symlink } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { tempDirectory } from "./helpers";
import { wizardHarness, fakeCloudflare } from "./onboarding-harness";
import { setupWizard } from "../src/cli/setup";
import { parse } from "../src/cli/args";
import { readConfig } from "../src/daemon/config";
import { tunnelStatus, tunnelTeardown } from "../src/tunnel";
import { newPebble } from "../src/cli/new";
import { daemonCommand } from "../src/cli/daemon";
import { run } from "../src/cli/terminal";
import { login, loginUrl } from "../src/cli/credentials";

const client = "123-test.apps.googleusercontent.com";
const flags = ["--yes", "--domain", "example.com", "--creator", "creator@example.com", "--api-token", "fake-secret", "--skip-google", "--skip-backups"];

test("scripted full wizard uses fake cloudflared, private local config and real resumable state", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir, ["example.com", "", "", "", client, "google-secret", "disk", "/mnt/backup/bedrock"]);
    await setupWizard(parse(["setup"], []), false, fixture.options);
    const config = await readConfig(fixture.home);
    expect(config.cloudflare?.mode).toBe("local");
    // Relative paths keep config.json valid when BEDROCK_HOME moves; cloudflared gets absolute ones.
    expect(config.cloudflare).toMatchObject({ credentialsFile: join("cloudflared", "credentials.json"), configFile: join("cloudflared", "config.yml") });
    const yaml = await Bun.file(join(fixture.home, "cloudflared/config.yml")).text();
    expect(yaml).toContain('hostname: "*.example.com"');
    expect(yaml).toContain("service: http://127.0.0.1:3000");
    expect(yaml).toContain("service: http_status:404");
    expect(yaml).toContain(`credentials-file: ${JSON.stringify(join(fixture.home, "cloudflared/credentials.json"))}`);
    if (process.platform !== "win32") expect((await stat(join(fixture.home, "cloudflared/cert.pem"))).mode & 0o777).toBe(0o600);
    expect(await tunnelStatus(fixture.home)).toMatchObject({ tokenStored: true });
    expect(fixture.prompts.find(p => p.label === "Google client secret")?.secret).toBe(true);
    expect(fixture.output.join("\n")).not.toContain("google-secret");
    expect(fixture.calls.some(args => args.includes("--help"))).toBe(true);
    expect(fixture.urls).toEqual(["https://console.cloud.google.com/auth/clients/create", "https://bedrock.example.com"]);
    const transcript = fixture.output.join("\n").replace(process.execPath, "<bun-path>") + "\n";
    if (process.env.UPDATE_ONBOARDING_TRANSCRIPT) await Bun.write(join(import.meta.dir, "fixtures/wizard-transcript.txt"), transcript);
    expect(transcript).toBe((await Bun.file(join(import.meta.dir, "fixtures/wizard-transcript.txt")).text()).replaceAll("\r\n", "\n"));
    fixture.calls.length = 0;
    await setupWizard(parse(["setup"], []), false, fixture.options);
    expect(fixture.calls).toHaveLength(0);
  } finally { temp.cleanup(); }
});

test("wizard resumes after cloudflare failure and redo rewrites one step, invalidating service verification", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir, ["example.com", "creator@example.com", "", "", "skip", "skip"]);
    const execute = fixture.options.terminal!.run!;
    fixture.options.terminal!.run = async (args, opts) => { if (args.includes("route") && !args.includes("--help")) throw new Error("simulated DNS failure"); return execute(args, opts); };
    await expect(setupWizard(parse(["setup"], []), false, fixture.options)).rejects.toMatchObject({ code: "LOCAL_DNS_FAILED" });
    let status = await setupWizard(parse(["setup"], ["--status"]), true, fixture.options);
    expect(status.steps.filter(s => s.done).map(s => s.step)).toEqual(["prereqs", "identity"]);
    fixture.options.terminal!.run = execute;
    await setupWizard(parse(["setup"], []), false, fixture.options);
    expect(fixture.calls.filter(args => args.includes("create"))).toHaveLength(1);
    fixture.calls.length = 0;
    await setupWizard(parse(["setup"], ["identity", "--domain", "example.com", "--creator", "new@example.com", "--port", "4000", "--yes"]), false, fixture.options);
    expect((await readConfig(fixture.home)).port).toBe(4000);
    status = await setupWizard(parse(["setup"], ["--status"]), true, fixture.options);
    expect(status.steps.find(s => s.step === "service")?.done).toBe(false);
    expect(fixture.calls).toHaveLength(0);
  } finally { temp.cleanup(); }
});

test("setup identity stores --data-dir and refuses to switch it under existing pebble data", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir);
    const disk = join(temp.dir, "disk");
    const identity = (dir: string) => setupWizard(parse(["setup"], ["identity", "--yes", "--domain", "example.com", "--creator", "creator@example.com", "--data-dir", dir]), true, { ...fixture.options, tty: false });
    await expect(identity(join(fixture.home, "pebbles", "notes"))).rejects.toMatchObject({ code: "INVALID_DATA_DIR" });
    if (process.platform !== "win32") {
      await mkdir(fixture.home, { recursive: true });
      await symlink(fixture.home, join(temp.dir, "alias"));
      await expect(identity(join(temp.dir, "alias", "pebbles", "notes"))).rejects.toMatchObject({ code: "INVALID_DATA_DIR" });
    }
    await identity(disk);
    expect((await readConfig(fixture.home)).dataDir).toBe(disk);
    expect((await stat(join(disk, "pebbles"))).isDirectory()).toBe(true);
    await mkdir(join(disk, "pebbles", "notes", "data"), { recursive: true });
    await expect(identity(join(temp.dir, "elsewhere"))).rejects.toMatchObject({ code: "DATA_DIR_IN_USE" });
    await identity(disk);
    expect((await readConfig(fixture.home)).dataDir).toBe(disk);
  } finally { temp.cleanup(); }
});

test("noninteractive missing flags are collected before changes and JSON never prompts", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir);
    try { await setupWizard(parse(["setup"], []), true, fixture.options); throw new Error("expected error"); }
    catch (error) { expect(error).toMatchObject({ code: "SETUP_FLAGS_MISSING" }); const hint = (error as { hint: string }).hint; for (const flag of ["--domain", "--creator", "--api-token", "--google-client-id", "--google-client-secret", "--dir"]) expect(hint).toContain(flag);
      expect(hint).toStartWith("Minimal fresh setup: --domain <domain> --creator <email> --api-token <token> --skip-google --skip-backups.");
      expect(hint).toContain("browser login cannot run unattended");
      expect(hint.indexOf("Optional:")).toBeGreaterThan(hint.indexOf("Tunnel choices:"));
    }
    expect(fixture.prompts).toHaveLength(0);
    expect(await Bun.file(join(fixture.home, "setup.json")).exists()).toBe(false);
    expect(fixture.output).toHaveLength(0);
  } finally { temp.cleanup(); }
});

test("noninteractive complete flags discover zone/account and use remote tunnel without prompting", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir);
    const cf = fakeCloudflare();
    await setupWizard(parse(["setup"], flags), true, { ...fixture.options, tty: false, api: cf.api });
    const config = await readConfig(fixture.home);
    expect(config.cloudflare).toMatchObject({ accountId: cf.account, zoneId: cf.zone, tunnelId: "remote-id" });
    expect(cf.requests[0]?.path).toContain("/zones?name=example.com");
    expect(fixture.prompts).toHaveLength(0);
    expect(fixture.output).toHaveLength(0);
    expect(await Bun.file(join(fixture.home, "config.json")).text()).not.toContain("fake-secret");
    expect((await setupWizard(parse(["setup"], ["--status"]), true, fixture.options)).steps.every(step => step.done)).toBe(true);
  } finally { temp.cleanup(); }
});

test("R2 setup discovers account and saves secret separately; local teardown uses discovered zone", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir, ["example.com", "creator@example.com", "", "", "skip", "skip"]);
    await setupWizard(parse(["setup"], []), false, fixture.options);
    const cf = fakeCloudflare();
    await setupWizard(parse(["setup"], ["backups", "--yes", "--r2-bucket", "bedrock-backups", "--r2-access-key-id", "key", "--r2-secret-access-key", "secret"]), true, { ...fixture.options, api: cf.api });
    expect((await readConfig(fixture.home)).backup).toMatchObject({ type: "r2", account: cf.account });
    expect(await Bun.file(join(fixture.home, "config.json")).text()).not.toContain('"secret"');
    if (process.platform !== "win32") expect((await stat(join(fixture.home, "backup-credentials"))).mode & 0o777).toBe(0o600);
    await tunnelTeardown(fixture.home, cf.api, true);
    expect((await readConfig(fixture.home)).cloudflare).toBeUndefined();
    expect(await Bun.file(join(fixture.home, "cloudflared/config.yml")).exists()).toBe(false);
  } finally { temp.cleanup(); }
});

test("bare-domain login runs existing callback flow and stores credentials privately", async () => {
  const temp = tempDirectory();
  try {
    for (const domain of ["example.com", "bedrock.example.com", "https://example.com", "https://bedrock.example.com/"]) expect(loginUrl(domain)).toBe("https://bedrock.example.com");
    await login("example.com", { path: join(temp.dir, "credentials.json"), open: async url => {
      const authorize = new URL(url);
      expect(authorize.origin).toBe("https://bedrock.example.com");
      const callback = new URL(`http://127.0.0.1:${authorize.searchParams.get("port")}/callback`);
      callback.searchParams.set("state", authorize.searchParams.get("state")!);
      callback.searchParams.set("token", `br_${"a".repeat(64)}`);
      expect((await fetch(callback)).status).toBe(200);
    } });
    expect((await Bun.file(join(temp.dir, "credentials.json")).json()).url).toBe("https://bedrock.example.com");
  } finally { temp.cleanup(); }
});

test("new React scaffold installs, migrates, commits, builds and deploy prints URL/access", async () => {
  const temp = tempDirectory();
  const output: string[] = [];
  const root = resolve(import.meta.dir, "../../..");
  let daemon: ReturnType<typeof Bun.serve> | undefined;
  const originalLog = console.log;
  try {
    const created = await newPebble("my-app", "react", { cwd: temp.dir, terminal: {
      write: line => output.push(line),
      run: async (args, options) => {
        if (args[1] === "link") return "";
        if (args[1] === "install") { linkDependencies(join(root, "examples/notes/node_modules"), join(options!.cwd!, "node_modules")); return ""; }
        return run(args, options);
      },
    } });
    expect(readdirSync(join(created.dir, "migrations"))).toEqual([expect.stringMatching(/^\d{14}_schema\.sql$/)]);
    expect(await run(["git", "log", "-1", "--format=%s"], { cwd: created.dir })).toBe("feat: create my-app");
    const build = await Bun.build({ entrypoints: [join(created.dir, "web/index.html")], target: "browser" });
    expect(build.success).toBe(true);
    daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      if (new URL(request.url).pathname === "/api/status") return Response.json({ ok: true, value: { domain: "example.com", pebbles: [] } });
      expect(request.headers.get("content-type")).toBe("application/gzip");
      expect((await request.arrayBuffer()).byteLength).toBeGreaterThan(0);
      return Response.json({ ok: true, value: { name: "my-app" } });
    } });
    console.log = (...args: unknown[]) => output.push(args.join(" "));
    await daemonCommand(parse(["deploy"], [created.dir, "--url", `http://127.0.0.1:${daemon.port}`, "--token", "fake-token", "--no-open"]), false);
    console.log = originalLog;
    const transcript = output.join("\n") + "\n";
    if (process.env.UPDATE_ONBOARDING_TRANSCRIPT) await Bun.write(join(import.meta.dir, "fixtures/creator-transcript.txt"), transcript);
    expect(transcript).toBe((await Bun.file(join(import.meta.dir, "fixtures/creator-transcript.txt")).text()).replaceAll("\r\n", "\n"));
  } finally { console.log = originalLog; await daemon?.stop(true); temp.cleanup(); }
});

test("local wildcard routing falls back to discovered DNS API without changing tunnel mode", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir, ["example.com", "creator@example.com", "", "", "skip", "skip"]);
    const execute = fixture.options.terminal!.run!;
    fixture.options.terminal!.run = async (args, opts) => { if (args.includes("route") && !args.includes("--help")) throw new Error("unsupported wildcard"); return execute(args, opts); };
    await expect(setupWizard(parse(["setup"], []), false, fixture.options)).rejects.toMatchObject({ code: "LOCAL_DNS_FAILED" });
    const cf = fakeCloudflare();
    await setupWizard(parse(["setup"], ["cloudflare", "--yes"]), true, { ...fixture.options, api: cf.api });
    expect((await readConfig(fixture.home)).cloudflare?.mode).toBe("local");
    expect(cf.requests.find(request => request.method === "POST" && request.path.includes("dns_records"))?.body).toMatchObject({ name: "*.example.com", content: "11111111-1111-1111-1111-111111111111.cfargotunnel.com", proxied: true });
    expect(await tunnelStatus(fixture.home, cf.api)).toMatchObject({ matches: true });
  } finally { temp.cleanup(); }
});

test("dashboard redirects to Google, authorizes creators, and status reports real creator sessions and token email", async () => {
  const { startDaemon } = await import("../src/daemon");
  const { setup } = await import("../src/daemon/config");
  const { openDaemonDatabase } = await import("../src/daemon/db");
  const { createSessions } = await import("../src/auth/sessions");
  const temp = tempDirectory();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let database: Awaited<ReturnType<typeof openDaemonDatabase>> | undefined;
  try {
    await setup(temp.dir, "example.com", "creator@example.com", 0, { clientId: client, clientSecret: "fake" });
    daemon = await startDaemon({ home: temp.dir });
    const url = `http://127.0.0.1:${daemon.server.port}`;
    const headers = { host: "bedrock.example.com" };
    const response = await fetch(url + "/", { headers, redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toStartWith("https://auth.example.com/login?return=");
    database = await openDaemonDatabase(temp.dir);
    const sessions = createSessions(database.db);
    const user = sessions.user("creator@example.com", "Creator");
    const cookie = `bedrock_session=${sessions.create(user.id)}`;
    expect(await (await fetch(url + "/", { headers: { ...headers, cookie } })).text()).toContain("Sign out");
    const token = database.createToken(user.email);
    const status = (await (await fetch(url + "/api/status", { headers: { ...headers, authorization: `Bearer ${token}` } })).json()).value;
    expect(status).toMatchObject({ domain: "example.com", user: "creator@example.com", creatorSignedIn: true });
    const outsider = sessions.user("outsider@example.com", "Other");
    const refused = await fetch(url + "/", { headers: { ...headers, cookie: `bedrock_session=${sessions.create(outsider.id)}` } });
    expect(refused.status).toBe(403);
    const refusedHtml = await refused.text();
    expect(refusedHtml).toContain("outsider@example.com");
    expect(refusedHtml).toContain(`action="/sign-out"`);
    const missing = await fetch(url + "/", { headers: { host: "nothing.example.com", accept: "text/html" } });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("<h1>Pebble not found</h1>");
    expect(await (await fetch(url + "/", { headers: { host: "nothing.example.com" } })).text()).toStartWith("Pebble not found.");
    const signedOut = await fetch(url + "/sign-out", { method: "POST", headers: { ...headers, cookie, origin: "https://bedrock.example.com" }, redirect: "manual" });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe("/");
    expect(signedOut.headers.get("set-cookie")).toContain("bedrock_session=;");
    expect((await fetch(url + "/", { headers: { ...headers, cookie }, redirect: "manual" })).status).toBe(302);
  } finally { database?.close(); await daemon?.stop(); temp.cleanup(); }
});

test("local tunnel supervisor uses config argv, clears run token and serves despite fake connector exit", async () => {
  const { TunnelSupervisor } = await import("../src/tunnel/supervisor");
  const temp = tempDirectory();
  let supervisor: InstanceType<typeof TunnelSupervisor> | undefined;
  try {
    const { chmod } = await import("node:fs/promises");
    const output = join(temp.dir, "argv.json");
    const { testExecutable, testCommand } = await import("./helpers");
    const binary = await testExecutable(join(temp.dir, "connector"), `await Bun.write(${JSON.stringify(output)}, JSON.stringify({ args: process.argv.slice(2), token: process.env.TUNNEL_TOKEN ?? null })); await Bun.sleep(10000);`);
    supervisor = new TunnelSupervisor(temp.dir, "", () => testCommand(binary), join(temp.dir, "config.yml"));
    supervisor.start();
    for (let i = 0; i < 50 && !await Bun.file(output).exists(); i++) await Bun.sleep(10);
    expect(await Bun.file(output).json()).toEqual({ args: ["tunnel", "--no-autoupdate", "--config", join(temp.dir, "config.yml"), "run"], token: null });
  } finally { await supervisor?.stop(); temp.cleanup(); }
});

test("Linux linger requires an explicit flag in unattended mode, and daemon startup failures stay resumable", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir);
    const cf = fakeCloudflare();
    await setupWizard(parse(["setup"], [...flags, "--enable-linger"]), true, { ...fixture.options, platform: "linux", api: cf.api });
    expect(fixture.calls.some(args => args[0] === "loginctl" && args.includes("enable-linger"))).toBe(true);
    await expect(setupWizard(parse(["setup"], ["service", "--yes"]), true, { ...fixture.options, status: async () => { throw new Error("not ready"); } })).rejects.toMatchObject({ code: "DAEMON_UNREACHABLE" });
    expect((await setupWizard(parse(["setup"], ["--status"]), true, fixture.options)).steps.find(s => s.step === "service")?.done).toBe(false);
  } finally { temp.cleanup(); }
});

test("setup entrypoint emits one JSON error/status object and never prompts with redirected stdin", async () => {
  const temp = tempDirectory();
  try {
    const cli = resolve(import.meta.dir, "../src/cli/index.ts");
    for (const status of [false, true]) {
      const child = Bun.spawn([process.execPath, cli, "setup", ...(status ? ["--status"] : []), "--json"], {
        env: { ...process.env, BEDROCK_HOME: join(temp.dir, "home"), CLOUDFLARE_API_TOKEN: undefined }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(stderr).toBe("");
      expect(stdout.trim().split("\n")).toHaveLength(1);
      const result = JSON.parse(stdout);
      expect(code).toBe(status ? 0 : 1);
      if (status) expect(result.steps).toHaveLength(7);
      else expect(result.error).toMatchObject({ code: "SETUP_FLAGS_MISSING", hint: expect.stringContaining("--creator") });
    }
    expect(await Bun.file(join(temp.dir, "home/setup.json")).exists()).toBe(false);
  } finally { temp.cleanup(); }
});

test("unexpected setup command and parse errors name the step/command and retain cause as detail", async () => {

  for (const kind of ["execute", "parse", "typed"]) {
    const temp = tempDirectory();
    try {
      const fixture = await wizardHarness(temp.dir);
      const { setup } = await import("../src/daemon/config");
      await setup(fixture.home, "example.com", "creator@example.com", 3000);
      await Bun.write(join(fixture.home, "cloudflared/cert.pem"), "fake cert");
      const typed = new BedrockError("CUSTOM_FAILURE", "Original message", "Original hint");
      fixture.options.terminal!.run = async () => {
        if (kind === "typed") throw typed;
        if (kind === "execute") throw new Error("raw failure");
        return "invalid json";
      };
      try { await setupWizard(parse(["setup"], ["cloudflare", "--yes"]), true, fixture.options); throw new Error("expected failure"); }
      catch (error) {
        if (kind === "typed") expect(error).toBe(typed);
        else {
          expect(error).toMatchObject({ code: "SETUP_FAILED", message: "Setup step cloudflare failed while running or processing cloudflared tunnel list.", hint: "Rerun bedrock setup cloudflare.", detail: expect.any(String), cause: expect.any(Error) });
          expect((error as BedrockError).message).not.toContain("raw failure");
          expect((error as BedrockError).toJSON()).toHaveProperty("detail");
        }
      }
      expect((await setupWizard(parse(["setup"], ["--status"]), true, fixture.options)).steps.find(step => step.step === "cloudflare")?.done).toBe(false);
    } finally { temp.cleanup(); }
  }
});

test("prerequisites reports the running Bun path and rejects Bun older than 1.2", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir);
    await setupWizard(parse(["setup"], ["prereqs", "--yes"]), false, { ...fixture.options, version: "1.2.19" });
    expect(fixture.output).toContain(`✓ Bun 1.2.19 (${process.execPath})`);
    await setupWizard(parse(["setup"], ["prereqs", "--yes"]), false, { ...fixture.options, version: "1.2.2" });
    expect(fixture.output.join("\n")).toContain("Bun 1.2.2 lacks the HTTP router");
    await expect(setupWizard(parse(["setup"], ["prereqs", "--yes"]), true, { ...fixture.options, version: "1.1.9" })).rejects.toMatchObject({ code: "BUN_TOO_OLD" });
  } finally { temp.cleanup(); }
});

test("Windows prerequisites installs cloudflared through WinGet with explicit unattended consent", async () => {
  const temp = tempDirectory();
  try {
    const fixture = await wizardHarness(temp.dir);
    let installed = false;
    const commands: string[][] = [];
    await setupWizard(parse(["setup"], ["prereqs", "--yes", "--install-cloudflared"]), true, { ...fixture.options, platform: "win32",
      binary: () => { if (!installed) throw new BedrockError("CLOUDFLARED_MISSING", "missing", "install"); return "cloudflared.exe"; },
      terminal: { ...fixture.options.terminal, run: async args => { commands.push(args); installed = true; return ""; } },
    });
    expect(commands).toEqual([["winget", "install", "--id", "Cloudflare.cloudflared", "--exact", "--accept-package-agreements", "--accept-source-agreements", "--silent", "--disable-interactivity"]]);
    expect(fixture.prompts).toHaveLength(0);
  } finally { temp.cleanup(); }
});
