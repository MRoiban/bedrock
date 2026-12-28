import { bucket } from "bedrock";

// Attachments are read by the dispatcher service and purged by the retention job,
// both of which run with user: null, so "users"/"owner" policies would lock them out.
// HTTP access is still gated by the pebble's `access: "creators"`, and client tokens
// carry no files:* permission, so this only ever admits the owner and server code.
export const attachments = bucket("attachments", { maxSize: "5mb", access: () => true });
// Same policy: inbound writes use a route-only token; retention runs without a user.
export const inboundRaw = bucket("inbound-raw", { maxSize: 5 * 1024 * 1024, access: () => true });
