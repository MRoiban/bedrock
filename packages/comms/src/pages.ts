/** These pages are deliberately self-contained: invite URLs must never reach a third-party asset. */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
export const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://discord.com; frame-ancestors 'none'; base-uri 'none'",
};
const removal = "You can remove it any time in Discord → User Settings → Authorized Apps.";
function page(title: string, content: string, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Comms</title><style>
:root{color-scheme:light dark;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#242633;background:#f4f5fa}*{box-sizing:border-box}body{margin:0;padding:32px 16px;min-height:100svh;display:grid;place-items:center;font-size:18px;line-height:1.6;overflow-wrap:anywhere}.card{width:100%;max-width:420px;padding:32px 24px;background:#fff;border:1px solid #e1e3ed;border-radius:24px;box-shadow:0 12px 40px #20243808}.brand{color:#626779;font-size:14px;font-weight:700;letter-spacing:.1em;text-transform:uppercase}h1{font-size:30px;line-height:1.2;letter-spacing:-.025em;margin:18px 0 24px}p{margin:16px 0}button{display:block;width:100%;min-height:52px;padding:14px 18px;margin:24px 0 20px;border:0;border-radius:12px;background:#5865F2;color:white;font:inherit;font-weight:650;cursor:pointer}button:focus-visible{outline:3px solid #2739bd;outline-offset:4px}.note{font-size:17px;color:#626779}.next{margin-top:24px;font-size:17px}.next strong{display:block}@media(prefers-color-scheme:dark){:root{color:#eff0f8;background:#15161e}.card{background:#20222e;border-color:#363949;box-shadow:none}.note,.brand{color:#b8bdd0}}
</style></head><body><main class="card"><div class="brand">Comms</div><h1>${escapeHtml(title)}</h1>${content}</main></body></html>`, { status, headers: PAGE_HEADERS });
}
export function joinPage(owner: string, label: string, code: string) {
  return page(`${owner} invited you to Comms`, `<p>Hi ${escapeHtml(label)}</p><p>You'll get notifications from ${escapeHtml(owner)}'s apps as direct messages on Discord.</p><form method="post" action="/discord/start"><input type="hidden" name="invite" value="${escapeHtml(code)}"><button type="submit">Connect Discord</button></form><p class="next"><strong>What happens next</strong>Discord will ask you to add the Comms app to your account. No server to join.</p><p class="note">${escapeHtml(removal)}</p>`);
}
// Used links share the same response as all other invalid links to avoid disclosing invite state.
export const invalidPage = (owner: string) => page("This invite link doesn't work anymore.", `<p>Ask ${escapeHtml(owner)} for a new link.</p>`, 404);
export const successPage = () => page("You're connected ✓", `<p>Check your Discord DMs — Comms just sent you a welcome message.</p><p class="note">${escapeHtml(removal)}</p>`);
export const cancelledPage = (canRetry: boolean) => page("No problem — nothing was connected.", canRetry ? "<p>Open the invite link again when you're ready.</p>" : "<p>Ask for a new invite link when you're ready.</p>");
export const failurePage = (status = 400) => page("We couldn't connect Discord.", "<p>Please open the invite link again and try connecting once more.</p>", status);
export const unconfiguredPage = (owner: string) => page("Discord isn't set up yet.", `<p>Tell ${escapeHtml(owner)}, then open the invite link again.</p>`, 503);
export const alreadyLinkedPage = (owner: string) => page("This Discord account is already connected for someone else.", `<p>Ask ${escapeHtml(owner)} to unlink it first.</p>`, 409);

/** Stream with a hard limit; Content-Length alone cannot bound a chunked body. */
export async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > limit) { await request.body?.cancel(); return null; }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
