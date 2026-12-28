import { expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { tempDirectory } from "../../../test/helpers";
import { Alerts } from "../alerts";
import { setup } from "../config";

test("a broken issue database and a burst of issue requests leave room for alerts", async () => {
  const temp = tempDirectory();
  const { config } = await setup(temp.dir, "example.test", undefined, 0);
  const file = join(temp.dir, "issues.sqlite");
  await Bun.write(file, "broken database");
  const alerts = new Alerts(temp.dir, () => Date.parse("2026-12-01T12:00:00Z"), config);
  try {
    await expect(alerts.issues({ type: "pebbles" })).rejects.toMatchObject({ code: "ISSUES_UNAVAILABLE" });
    await alerts.snapshotForTests({ pebbles: [], tunnel: false });
    expect((await alerts.view()).outbox).toContainEqual(expect.objectContaining({ transition: "opened" }));

    await unlink(file);
    expect(await alerts.issues({ type: "pebbles" })).toEqual([]);
    const burst = Promise.allSettled(Array.from({ length: 128 }, () => alerts.issues({ type: "pebbles" })));
    await alerts.snapshotForTests({ pebbles: [], tunnel: true });
    await burst;
    expect((await alerts.view()).outbox).toContainEqual(expect.objectContaining({ transition: "resolved" }));
  } finally { await alerts.close(); temp.cleanup(); }
});
