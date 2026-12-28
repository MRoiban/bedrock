import { validateName } from "../config";
import { BedrockError } from "../error";
import { call } from "./daemon";
import type { Parsed } from "./spec";
import { plain } from "./terminal";

export async function connectCommand(parsed: Parsed, json: boolean, options: { request?: typeof call } = {}) {
  const { flags, positionals: [from, to] } = parsed;
  validateName(from!); validateName(to!);
  const permissions = (flags["--permissions"] as string | undefined)?.split(",").map(value => value.trim());
  const query = flags["--as"] === undefined ? "" : `?${new URLSearchParams({ as: flags["--as"] as string })}`;
  const response = await (options.request ?? call)(flags, `/api/pebbles/${to}/connections${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from, permissions }) })
    .catch(error => {
      if (error instanceof BedrockError && error.code === "NOT_FOUND") throw new BedrockError("DAEMON_UPDATE_REQUIRED", "This daemon cannot connect pebbles yet.", "Run bedrock self-update --remote, then retry.");
      throw error;
    });
  const { value } = await response.json();
  if (json) return { command: "connect", value };
  console.log(plain(`✓ ${value.from} can call ${value.to} (${value.permissions.join(", ")})`));
  console.log(plain(`Secrets: ${value.secrets.join(", ")}`));
  if (value.restarted) console.log(plain(`Restarted ${value.from}.`));
  else console.log(plain(value.deployed ? `${value.from} is not running; it uses them at its next start.` : `No pebble named ${value.from} is deployed yet; it will use them once it is.`));
  if (value.revoked) console.log(`Revoked ${value.revoked} older token(s).`);
  return undefined;
}
