/** Hand-maintained client API description; keep in sync with the public guide. */
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: "string" }, nullableString = { type: ["string", "null"] };
const channel = { type: "string", enum: ["email", "poke", "ntfy", "discord", "log"] };
const status = { type: "string", enum: ["queued", "partial", "sent", "failed"] };
const deliveryStatus = { type: "string", enum: ["queued", "sending", "sent", "deferred", "failed", "suppressed"] };
const array = (items: unknown) => ({ type: "array", items });
const envelope = (value: unknown) => ({ type: "object", required: ["ok", "value"], properties: { ok: { const: true }, value } });
const response = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } });
const error = response("comms error envelope. Bedrock can reject authentication or malformed input before comms; those responses may have a different shape.", ref("ErrorEnvelope"));
const query = (name: string, schema: unknown = string) => ({ name, in: "query", required: false, schema });
const summary = {
  id: string, client: string, status, to: array(string), subject: string, urgency: { type: "string", enum: ["low", "normal", "high"] },
  channels_requested: { anyOf: [array(channel), { type: "null" }] }, untrusted: { type: "boolean" }, reply_allowed: { type: "boolean" },
  idempotency_key: string, metadata: { type: ["object", "null"] }, created_at: { type: "integer", description: "Epoch milliseconds" },
  body_purged_at: { type: ["integer", "null"] }, deliveries: array(ref("Delivery")),
};
export const openapi = {
  openapi: "3.1.0", info: { title: "comms client API", version: "1", description: "Client integration endpoints. Owner RPC and Worker-only inbound ingestion are outside this catalogue. HTTP calls from Bedrock must run outside transaction slots. See /agents.md for routing, quotas and reply setup." },
  servers: [{ url: "/" }], security: [{ bearer: [] }],
  paths: {
    "/api/v1/messages": {
      post: { operationId: "send", summary: "Enqueue once using a stable client idempotency key", requestBody: { required: true, content: { "application/json": { schema: ref("SendInput") } } },
        responses: { "202": response("New message queued", envelope(ref("SendResult"))), "200": response("Identical duplicate; original message returned", envelope(ref("SendResult"))), default: error } },
      get: { operationId: "messages", summary: "List your messages, newest first", parameters: [query("status", status), query("limit", { type: "integer", minimum: 1, maximum: 100, default: 20 }), query("cursor")],
        responses: { "200": response("Exclusive cursor pagination", envelope({ type: "object", required: ["messages", "next_cursor"], properties: { messages: array(ref("MessageSummary")), next_cursor: nullableString } })), default: error } },
    },
    "/api/v1/messages/{id}": { get: { operationId: "message", summary: "Read your message with body, deliveries and attachments", parameters: [{ name: "id", in: "path", required: true, schema: string }],
      responses: { "200": response("Message; retention can purge bodies", envelope(ref("Message"))), default: error } } },
    "/api/v1/destinations": { get: { operationId: "destinations", summary: "List available destination ids", responses: { "200": response("Destinations", envelope({ type: "object", required: ["destinations"], properties: { destinations: array({ type: "object", required: ["id", "label", "channels"], properties: { id: string, label: string, channels: array(channel) } }) } })), default: error } } },
    "/api/v1/inbound": { get: { operationId: "inbound", summary: "Poll up to 100 replies and acknowledgements combined, oldest first; apply both before persisting next_cursor", parameters: [query("cursor")],
      responses: { "200": response("Exclusive cursor; unchanged on an empty page", envelope({ type: "object", required: ["replies", "acks", "next_cursor"], properties: { replies: array(ref("InboundReply")), acks: array(ref("InboundAck")), next_cursor: nullableString } })), default: error } } },
  },
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Per-client Bedrock brk_ token. Omit session cookies and send Authorization on every request." } },
    schemas: {
      ErrorEnvelope: { type: "object", required: ["ok", "error"], properties: { ok: { const: false }, error: { type: "object", required: ["code", "message", "hint"], properties: { code: string, message: string, hint: string, retry_after_ms: { type: "integer" }, message_id: string } } } },
      SendInput: { type: "object", additionalProperties: false, required: ["to", "subject", "text", "idempotency_key"], properties: {
        to: { ...array(string), minItems: 1, maxItems: 50 }, subject: { ...string, minLength: 1, maxLength: 200 },
        text: { ...string, minLength: 1, description: "At most 100 KiB UTF-8" }, html: { ...nullableString, description: "At most 500 KiB UTF-8" },
        urgency: { type: "string", enum: ["low", "normal", "high"], default: "normal" },
        channels: { anyOf: [{ ...array(channel), minItems: 1 }, { type: "null" }] },
        idempotency_key: { ...string, minLength: 1, maxLength: 256, description: "Remembered only while the message row exists (rowDays retention)." },
        untrusted: { type: "boolean", default: false }, reply_allowed: { type: "boolean", default: false, description: "Replies also require an email delivery, a literal route plus subaddress support, and a registered destination sender." },
        metadata: { type: ["object", "null"] }, wait_ms: { type: "integer", minimum: 0, maximum: 15000, default: 0 },
        attachments: { ...array({ type: "object", additionalProperties: false, required: ["filename", "content"], properties: { filename: string, content: { ...string, contentEncoding: "base64" }, type: string, disposition: { type: "string", enum: ["attachment", "inline"] }, content_id: string } }), maxItems: 20, description: "At most 4 MiB total decoded; relay raw MIME has a separate 5 MiB cap." },
      } },
      SendResult: { type: "object", required: ["id", "status", "deliveries", "duplicate"], properties: { id: string, status, duplicate: { type: "boolean" }, deliveries: array({ type: "object", required: ["channel", "target", "status"], properties: { channel, target: string, status: deliveryStatus, error: ref("DeliveryError") } }) } },
      DeliveryError: { type: "object", required: ["code", "message"], properties: { code: string, message: string, hint: string } },
      Delivery: { type: "object", properties: { id: string, channel, target: string, status: deliveryStatus, attempts: { type: "integer" }, next_attempt_at: { type: "integer" }, sent_at: { type: ["integer", "null"] }, acknowledged_at: { type: ["integer", "null"] }, provider_ref: nullableString, last_error: { anyOf: [{ allOf: [ref("DeliveryError"), { type: "object", properties: { at: { type: "integer" } } }] }, { type: "null" }] } } },
      MessageSummary: { type: "object", properties: summary },
      Message: { type: "object", properties: { ...summary, text: nullableString, html: nullableString, attachments: array({ type: "object", properties: { file_id: string, filename: string, type: string, disposition: { type: "string", enum: ["attachment", "inline"] }, content_id: nullableString } }) } },
      InboundAck: { type: "object", required: ["id", "kind", "channel", "message_id", "delivery_id", "destination", "acknowledged_at"], properties: { id: string, kind: { const: "ack" }, channel: { const: "discord" }, message_id: string, delivery_id: string, destination: string, acknowledged_at: { type: "integer" } } },
      InboundReply: { type: "object", required: ["id", "message_id", "channel", "from", "subject", "text", "received_at"], properties: { id: string, message_id: nullableString, channel: { const: "email" }, from: string, subject: string, text: string, received_at: { type: "integer" } } },
    },
  },
};
