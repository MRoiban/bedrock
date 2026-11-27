import { BedrockError } from "../../error";
import type { MetricMap } from "../../metrics/declarations";
import type { Telemetry } from "./index";
let bodies = 0;
const invalid = (status: number, message: string) => Response.json({ ok: false, error: new BedrockError("INVALID_METRIC", message, "Send v:1 and at most 50 declared client metric samples in a body up to 16 KiB.").toJSON() }, { status });
export async function ingestMetrics(request: Request, pebble: string, definitions: MetricMap, telemetry: Telemetry) {
  if (request.method !== "POST") return invalid(405, "Metric reports require POST.");
  if (request.headers.has("content-encoding") || !/^(?:application\/json|text\/plain)(?:;|$)/i.test(request.headers.get("content-type") ?? "")) return invalid(415, "Use uncompressed JSON or text/plain.");
  if (Number(request.headers.get("content-length")) > 16384) return invalid(413, "Report exceeds 16 KiB.");
  if (bodies >= 16) return new Response(null, { status: 429, headers: { "retry-after": "5" } });
  const reader = request.body?.getReader(); if (!reader) return invalid(400, "Missing report body.");
  bodies++;
  const parts: Uint8Array[] = []; let size = 0, expired = false;
  const deadline = setTimeout(() => { expired = true; void reader.cancel().catch(() => {}); }, 5000);
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 16384) { void reader.cancel().catch(() => {}); return invalid(413, "Report exceeds 16 KiB."); }
      parts.push(value);
    }
    if (expired) return invalid(408, "Report body deadline exceeded.");
    const input = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (input?.v !== 1 || !Array.isArray(input.samples) || !input.samples.length || input.samples.length > 50) return invalid(400, "Invalid report shape.");
    const accepted = telemetry.custom.browser(pebble, definitions, input.samples);
    if (accepted === null) return Response.json({ ok: false, error: new BedrockError("RATE_LIMITED", "Metric report capacity reached.", "Honor Retry-After.").toJSON() }, { status: 429, headers: { "retry-after": String(60 - Math.floor(Date.now() / 1000) % 60) } });
    return Response.json({ ok: true, value: { accepted } }, { status: 202, headers: { "cache-control": "no-store" } });
  } catch { return invalid(400, "Malformed metric report."); }
  finally { clearTimeout(deadline); reader.releaseLock(); bodies--; }
}
