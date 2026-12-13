import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

test.skipIf(!existsSync(chromium.executablePath()))("Notes uses one account check and the shared shell adapts to narrow, wide and custom layouts", async () => {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../../examples/notes/web/app.tsx")],
    target: "browser", minify: true, define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const js = await build.outputs.find(output => output.path.endsWith(".js"))!.text();
  const css = await build.outputs.find(output => output.path.endsWith(".css"))!.text();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    let checks = 0, signedIn = true;
    await page.routeWebSocket("**/*", () => {});
    await page.route("**/*", route => {
      switch (new URL(route.request().url()).pathname) {
        case "/": return route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="en"><head>
          <style>.notebook { --bedrock-content-width: 720px } .notebook .bedrock-header { min-height: 100px }</style>
          <link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>` });
        case "/app.js": return route.fulfill({ contentType: "application/javascript", body: js });
        case "/app.css": return route.fulfill({ contentType: "text/css", body: css });
        case "/_bedrock/me":
          checks++;
          return route.fulfill({ json: { user: signedIn ? { id: "owner", name: "Long".repeat(32), email: "me@example.test" } : null } });
        default: return route.fulfill({ status: 404 });
      }
    });
    await page.goto("http://notes.localhost/");
    await page.getByLabel("New note").waitFor();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
    expect(checks).toBe(1);
    const main = page.getByRole("main");
    const brand = page.getByRole("link", { name: "notes home" });
    for (const width of [320, 540, 760, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      expect((await brand.boundingBox())!.x).toBeCloseTo((await main.boundingBox())!.x, 0);
    }
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Skip to content");
    await page.keyboard.press("Enter");
    await page.locator("main:focus").waitFor();
    const before = await main.evaluate(node => getComputedStyle(node).color);
    await page.getByRole("button", { name: "Switch to light theme" }).click();
    expect(await main.evaluate(node => getComputedStyle(node).color)).not.toBe(before);
    await page.locator(".bedrock-app").evaluate(node => node.classList.add("notebook"));
    expect((await main.boundingBox())!.width).toBe(720);
    expect((await brand.boundingBox())!.x).toBe(360);
    expect(await page.locator("header.bedrock-header").evaluate(node => getComputedStyle(node).minHeight)).toBe("100px");

    await page.setViewportSize({ width: 320, height: 800 });
    await page.locator(".bedrock-app").evaluate(node => {
      node.setAttribute("data-density", "comfortable");
      (node as HTMLElement).style.setProperty("--onyx-scale-type", "1.35");
    });
    await brand.locator("span").last().evaluate(node => { node.textContent = "TitleWithoutSpaces".repeat(10); });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    signedIn = false;
    await page.reload();
    await page.getByRole("link", { name: "Sign in" }).waitFor();
    expect(checks).toBe(2);
    expect(await page.getByLabel("New note").count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  } finally { await browser.close(); }
}, 30000);
