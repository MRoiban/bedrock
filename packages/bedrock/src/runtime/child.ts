import { reportServerError } from "./errors";
import { handleControl } from "./control";
import { loadPebble } from "./load";
import { serviceStopTimeout } from "../config/hosting";
import { startPebble } from "./index";
import { strictSlotsFromEnv } from "./slots";
import { CONTROL_VERSION } from "./protocol";
import { BedrockError, asBedrockError } from "../error";

try {
  if (process.env.BEDROCK_CONTROL_VERSION !== CONTROL_VERSION) {
    throw new BedrockError("CONTROL_VERSION_MISMATCH", "Daemon and child control protocols differ.", "Restart the daemon from the installed checkout.");
  }
  const pebble = await loadPebble(process.env.BEDROCK_RELEASE!);
  // Startup failures may unwind services before readiness; publish the budget first.
  process.send?.({ op: "stop-budget", stopTimeout: serviceStopTimeout(pebble.services ?? {}) });
  const running = await startPebble({ pebble, dir: process.env.BEDROCK_RELEASE!, dataDir: process.env.BEDROCK_DATA!, port: 0, cron: process.env.BEDROCK_CRON !== "0", deferExclusive: true, onJob: event => process.send?.({ op: "job-event", event }), dev: process.env.BEDROCK_DEV === "1", strictSlots: strictSlotsFromEnv() });
  process.send?.({ protocol: CONTROL_VERSION, name: running.pebble.name, port: running.server.port, stopTimeout: running.stopTimeout });
  let stopping = false;
  let exitCode = 0;
  const stop = async (code = 0) => {
    exitCode = Math.max(exitCode, code);
    if (stopping) return;
    stopping = true;
    await running.stop();
    process.exit(exitCode);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  process.on("message", message => {
    if ((message as { op?: string })?.op === "stop") void stop();
    else void handleControl(running, message).then(async value => {
      try { process.send?.(value); }
      finally {
        if ((message as { op?: string })?.op === "services.exclusive.start" && "error" in value) await stop(1);
      }
    });
  });
  process.on("disconnect", () => void stop());
} catch (error) {
  reportServerError(error, "startup");
  const typed = asBedrockError(error).toJSON();
  console.error(JSON.stringify(typed));
  process.send?.({ error: typed });
  process.exitCode = 1;
}
