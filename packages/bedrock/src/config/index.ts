import { isPreview } from "../preview";
import { validateMetrics } from "../metrics/declarations";
export { metric } from "../metrics/declarations";
export type { Metrics, MetricMap, MetricDefinition } from "../metrics/declarations";
import { isPublicRoute, publicRouteKeys, validatePublicRouteKey } from "./public-route";
import { socketSize } from "./hosting";
import { validateTokenProfiles } from "./token-permissions";
import { validateDirectories } from "../backup/paths";
import { validateBucket, validateBuckets } from "../storage/config";
import { is, Table, getTableName } from "drizzle-orm";
import { BedrockError } from "../error";
import type { Bucket, BucketConfig, PebbleConfig } from "./types";

export { job } from "../jobs";
import { parseCron } from "../jobs/cron";

export * from "./hosting";
export { publicRoute } from "./public-route";
export { detached } from "./detached";
export { query, mutation } from "./functions";
export type * from "./types";

export function validateName(name: string) {
  if (typeof name !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(name) || ["auth", "bedrock", "www"].includes(name)) {
    throw new BedrockError("INVALID_PEBBLE_NAME", `Invalid pebble name: ${name}`, "Use 1–32 lowercase letters, digits, or hyphens, starting and ending with a letter or digit; auth, bedrock, and www are reserved.");
  }
  if (process.platform === "win32" && /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name)) throw new BedrockError("INVALID_PEBBLE_NAME", `${name} is a reserved Windows device name.`, "Choose a different pebble name, such as my-app.");
}

const validated = new WeakSet<object>();

export function definePebble<const P extends PebbleConfig>(config: P): P {
  if (!config || typeof config !== "object") {
    throw new BedrockError("INVALID_CONFIG", "Expected a pebble configuration object.", "Default-export definePebble({ name, queries, mutations, ... }) from pebble.ts.");
  }
  if ("plugins" in config) throw new BedrockError("INVALID_CONFIG", "Plugins are no longer supported.", "Plugins were removed; spread the plugin's schema/routes/jobs/sockets/services objects into definePebble directly.");
  if (validated.has(config)) return config;
  validateName(config.name);
  if (isPreview(config.name)) throw new BedrockError("INVALID_PEBBLE_NAME", "Names ending in --preview are reserved.", "Choose another name; bedrock deploy --preview adds the suffix itself.");
  if (config.maxRequestBodySize !== undefined && (!Number.isSafeInteger(config.maxRequestBodySize) || config.maxRequestBodySize <= 0 || config.maxRequestBodySize > 1024 ** 4)) throw new BedrockError("INVALID_CONFIG", "Invalid maxRequestBodySize.", "Use a positive integer byte limit up to 1 TiB; stream custom request bodies.");
  for (const key of publicRouteKeys(config.routes)) validatePublicRouteKey(key);
  for (const [field, value] of Object.entries(config)) {
    if (field === "routes") continue;
    const entries = value && typeof value === "object" ? Object.values(value) : [value];
    if (isPublicRoute(value) || entries.some(entry => isPublicRoute(entry) || entry && typeof entry === "object" && Object.values(entry).some(isPublicRoute)))
      throw new BedrockError("INVALID_PUBLIC_ROUTE", "Public handlers belong only in routes.", "Keep sockets, functions, storage, jobs and services private; register publicRoute under an HTTP route key.");
  }
  validateMetrics(config.metrics);
  validateBuckets(config.storage);
  for (const [path, definition] of Object.entries(config.sockets ?? {})) {
    if (!/^\/[^?#]*$/.test(path) || path === "/_bedrock" || path.startsWith("/_bedrock/") || !definition || typeof definition.message !== "function" || [definition.open, definition.close, definition.drain].some(fn => fn !== undefined && typeof fn !== "function")) throw new BedrockError("INVALID_SOCKET", `Invalid socket: ${path}`, "Use socket({ message }) at an absolute path outside /_bedrock.");
    if (definition.maxMessageSize !== undefined) socketSize(definition.maxMessageSize);
    if (definition.backpressureLimit !== undefined) socketSize(definition.backpressureLimit);
  }
  for (const [name, definition] of Object.entries(config.services ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || ["constructor", "prototype", "__proto__"].includes(name) || !definition || typeof definition.start !== "function" || definition.stop !== undefined && typeof definition.stop !== "function") throw new BedrockError("INVALID_SERVICE", `Invalid service: ${name}`, "Use a letter-led name and service({ start, stop? }).");
    if (definition.exclusive !== undefined && typeof definition.exclusive !== "boolean") throw new BedrockError("INVALID_SERVICE", `Invalid exclusive option for ${name}.`, "Use service({ exclusive: true, start, stop }) or omit exclusive.");
    if (definition.stopTimeout !== undefined && (!Number.isSafeInteger(definition.stopTimeout) || definition.stopTimeout <= 0)) throw new BedrockError("INVALID_SERVICE", `Invalid stopTimeout for ${name}.`, "Use a positive integer in milliseconds; the shared service deadline is capped at 30000 ms.");
  }
  validateDirectories(config.backup);
  if (config.sleep !== undefined && typeof config.sleep !== "boolean") throw new BedrockError("INVALID_CONFIG", "Invalid sleep option.", "Use sleep: true, sleep: false, or omit it.");
  if (config.sleep && Object.keys(config.services ?? {}).length) throw new BedrockError("INVALID_CONFIG", "A pebble with services cannot sleep.", "Services run for as long as the pebble does. Remove sleep: true, or replace the service with a job.");
  const tableNames = new Set<string>();
  for (const table of Object.values(config.schema ?? {})) if (is(table, Table)) {
    const name = getTableName(table);
    if (tableNames.has(name)) throw new BedrockError("DUPLICATE_TABLE", `Duplicate SQL table: ${name}`, "Give each table in schema a distinct SQL name; register each table only once.");
    tableNames.add(name);
  }
  for (const [name, definition] of Object.entries(config.jobs ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || ["constructor", "prototype", "__proto__"].includes(name) || typeof definition.run !== "function") throw new BedrockError("INVALID_JOB", `Invalid job: ${name}`, "Use a unique letter-led name and job(cron, handler).");
    parseCron(definition.cron);
  }
  for (const [kind, functions] of [["query", config.queries], ["mutation", config.mutations]] as const) {
    for (const [name, definition] of Object.entries(functions ?? {})) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || ["constructor", "prototype", "__proto__"].includes(name)) {
        throw new BedrockError("INVALID_FUNCTION_NAME", `Invalid function name: ${name}`, "Use a letter followed by letters, digits, or underscores; avoid prototype property names.");
      }
      if (!definition || definition.kind !== kind || typeof definition.run !== "function") {
        throw new BedrockError("INVALID_FUNCTION", `Invalid ${kind}: ${name}`, `Define it using ${kind}(handler) or ${kind}(schema, handler).`);
      }
    }
  }
  validateTokenProfiles(config);
  for (const table of Object.values(config.schema ?? {})) {
    if (is(table, Table) && getTableName(table).startsWith("_bedrock_")) {
      throw new BedrockError("RESERVED_TABLE", "Table names starting with _bedrock_ are reserved.", "Rename the table in the schema and migrations.");
    }
  }
  const result = { ...config };
  validated.add(result);
  return result;
}

export function bucket<const N extends string>(name: N, config: BucketConfig): Bucket<N> {
  const value = { ...config, name };
  validateBucket(value);
  return value;
}
