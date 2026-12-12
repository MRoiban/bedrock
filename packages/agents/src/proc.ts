import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { delimiter, dirname, isAbsolute } from "node:path";

export type Child = ChildProcessWithoutNullStreams;

/** Starts a child in its own process group, so its helpers (MCP servers, shells) can be killed with it. */
export function launch(command: string, args: string[], options: { cwd?: string; env: Record<string, string> }): Child {
  return spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
}

/** Kills the child and everything it started. */
export function killTree(child: Child, signal: NodeJS.Signals = "SIGKILL") {
  // A POSIX process group can outlive its leader.
  if (!child.pid || (process.platform === "win32" && child.exitCode !== null)) return;
  try { process.platform === "win32" ? child.kill(signal) : process.kill(-child.pid, signal); } catch { /* already gone */ }
}

export const exited = (child: Child) => new Promise<void>(resolve => child.exitCode !== null || child.signalCode !== null || !child.pid ? resolve() : child.once("exit", () => resolve()));

/** Calls `onLine` for each newline-delimited JSON value on a stream. Lines that are not JSON are skipped. */
export function readJsonLines(stream: NodeJS.ReadableStream, onLine: (value: any) => void) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      try { onLine(JSON.parse(line)); } catch { /* not ours to parse */ }
    }
  });
}

/**
 * The pebble's environment without its own secrets: an agent CLI has no business reading them.
 * `bin`'s directory joins PATH: Codex is a Node script, and the daemon's PATH may not include Node.
 */
export function agentEnv(extra: Record<string, string | undefined> = {}, bin?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...extra })) {
    if (value !== undefined && !key.startsWith("AGENTS_") && !key.startsWith("BEDROCK_")) env[key] = value;
  }
  if (bin && isAbsolute(bin)) env.PATH = `${dirname(bin)}${delimiter}${env.PATH ?? ""}`;
  return env;
}
