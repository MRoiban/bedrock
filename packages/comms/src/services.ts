import { service } from "bedrock";
import { startDispatcher, type DispatcherDeps } from "./dispatcher";
import type { FetchFn } from "./channels/types";
import type { Env } from "./env";
import { seed } from "./seed";

export interface CommsDeps { fetch?: FetchFn; env?: () => Env; now?: () => number; random?: () => number }

/** Factory seam for tests (mock fetch, fixed env); deployed code uses the real globals. */
export function resolveDeps(options: CommsDeps = {}): DispatcherDeps {
  return { fetch: options.fetch ?? ((...args) => fetch(...args)), env: options.env ?? (() => process.env),
    ...(options.now ? { now: options.now } : {}), ...(options.random ? { random: options.random } : {}) };
}

export function commsServices(deps: DispatcherDeps) {
  return {
    dispatcher: service({
      stopTimeout: 10_000,
      async start(ctx) { await seed(ctx, deps.env()); return startDispatcher(ctx, deps); },
      stop: value => value.stop(),
    }),
  };
}
export type CommsServices = { dispatcher: ReturnType<typeof startDispatcher> };
