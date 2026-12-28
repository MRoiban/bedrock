import { expect, test } from "bun:test";
import { alreadyLinkedPage, cancelledPage, escapeHtml, failurePage, invalidPage, joinPage, PAGE_HEADERS, readBody, successPage, unconfiguredPage } from "./pages";

test("every page escapes dynamic text and join hidden attributes, with private restrictive headers", async () => {
  const attack = `\"><img src=x onerror='alert(1)'>&`;
  expect(escapeHtml(attack)).toBe("&quot;&gt;&lt;img src=x onerror=&#39;alert(1)&#39;&gt;&amp;");
  const pages = [joinPage(attack, attack, attack), invalidPage(attack), alreadyLinkedPage(attack), unconfiguredPage(attack),
    successPage(), failurePage(), cancelledPage(true), cancelledPage(false)];
  for (const response of pages) {
    for (const [name, value] of Object.entries(PAGE_HEADERS)) expect(response.headers.get(name)).toBe(value);
    const html = await response.text();
    expect(html).not.toContain("<img");
    expect(html).toContain('name="viewport"');
    expect(html).toContain("overflow-wrap:anywhere");
    expect(html).not.toContain("<script");
  }
});
test("raw body limits enforce streamed bytes and declared lengths", async () => {
  expect(await readBody(new Request("https://local.test", { method: "POST", body: "abc" }), 3)).toEqual(new TextEncoder().encode("abc"));
  expect(await readBody(new Request("https://local.test", { method: "POST", body: "abcd" }), 3)).toBeNull();
  expect(await readBody(new Request("https://local.test", { method: "POST", body: "a", headers: { "content-length": "10" } }), 3)).toBeNull();
});
