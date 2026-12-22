import type { User } from "../config";
import { validateName } from "../config";
import { connectionSecrets } from "../connect/names";
import { BedrockError } from "../error";
import type { Releases } from "./releases";
import { validateSecretName, type createSecrets } from "./secrets";
import type { Supervisor } from "./supervisor";

/** Gives one pebble a token for another: mint, store as the caller's secrets, restart it, then retire older tokens. */
export function createConnections(releases: Releases, supervisor: Supervisor, secrets: ReturnType<typeof createSecrets>) {
  const connecting = new Set<string>();
  async function connect(to: string, user: User, origin: string, input: unknown) {
    const { from, permissions = ["profile:caller"] } = (input ?? {}) as { from: string; permissions?: string[] };
    validateName(from); validateName(to);
    if (from === to) throw new BedrockError("INVALID_ARGS", "A pebble cannot connect to itself.", "Name the calling pebble first and the pebble it calls second.");
    releases.record(to);
    const names = connectionSecrets(to);
    Object.values(names).forEach(validateSecretName);
    const pair = `${from}\0${to}`;
    // Two runs of the same pair would each revoke the token the other just stored.
    if (connecting.has(pair)) throw new BedrockError("PEBBLE_BUSY", `${from} is already being connected to ${to}.`, "Wait for it to finish, then retry.");
    connecting.add(pair);
    try {
      const minted = await releases.exclusive(to, () => supervisor.serviceTokens(to, user, { name: from, permissions, caller: from })) as { id: string; token: string };
      const stored = await releases.exclusive(from, () => store(from, { [names.url]: origin, [names.token]: minted.token })).catch(async error => {
        await releases.exclusive(to, () => supervisor.serviceTokens(to, user, undefined, minted.id)).catch(() => console.warn(`Could not revoke unused token ${minted.id} on ${to}.`));
        throw error;
      });
      // The old process still holds the old token, so nothing is revoked until its replacement is serving.
      if (stored.error) throw stored.error;
      const { revoked } = await releases.exclusive(to, () => supervisor.serviceTokens(to, user, { caller: from, keep: minted.id })) as { revoked: number };
      return { from, to, token_id: minted.id, permissions, secrets: Object.values(names), deployed: stored.deployed, restarted: stored.restarted, revoked };
    } finally { connecting.delete(pair); }
  }
  async function store(from: string, set: Record<string, string>): Promise<{ deployed: boolean; restarted: boolean; error?: BedrockError }> {
    await secrets.update(from, { set });
    const deployed = !!releases.db.get(from);
    if (deployed) supervisor.logs(from).protect(Object.values(await secrets.env(from)));
    // A sleeping, stopped or crashed pebble reads its secrets at its next start.
    if (!supervisor.child(from)) return { deployed, restarted: false };
    try { await releases.restart(from); return { deployed, restarted: true }; }
    catch (cause) {
      return { deployed, restarted: false, error: new BedrockError("CONNECTION_NOT_LIVE", `The secrets are saved, but ${from} did not restart; it keeps running with its old environment.`,
        `Fix the problem shown by bedrock logs ${from}, then run bedrock connect ${from} again. Older tokens still work until then.`, cause instanceof Error ? cause.message : undefined) };
    }
  }
  return { connect };
}
