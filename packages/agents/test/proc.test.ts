import { expect, test } from "bun:test";
import { RpcChild } from "../src/rpc";

test.skipIf(process.platform !== "linux")("a helper ignoring SIGTERM is killed after its parent exits normally", async () => {
  const child = new RpcChild("test", process.execPath, ["-e", `
    process.on("SIGTERM", () => process.exit(0));
    const helper = Bun.spawn([process.execPath, "-e", 'process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 10000)'],
      { stdout: "pipe" });
    await helper.stdout.getReader().read();
    for await (const line of console) console.log(JSON.stringify({ id: JSON.parse(line).id, result: helper.pid }));
  `], { env: { PATH: process.env.PATH! } }, false);
  const pid = await child.call<number>("ready", {}, 3000);
  const alive = async () => {
    const status = await Bun.file(`/proc/${pid}/status`).text().catch(() => "");
    return !!status && !/State:\s+Z/.test(status);
  };
  try {
    await child.stop();
    for (let i = 0; i < 50 && await alive(); i++) await Bun.sleep(10);
    expect(await alive()).toBe(false);
  } finally {
    if (await alive()) process.kill(pid, "SIGKILL");
  }
});

test("an RPC timeout retires an unresponsive helper", async () => {
  const child = new RpcChild("stalled", process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { env: {} }, false);
  try {
    await expect(child.call("probe", {}, 50)).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
    expect(child.dead).toBe(true);
  } finally { await child.stop(); }
});
