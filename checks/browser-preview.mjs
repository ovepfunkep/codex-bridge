import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function runBrowserPreview({ project, output, spec, executablePath }) {
  const web = join(project, "web");
  const { chromium, devices } = createRequire(join(web, "package.json"))("playwright");
  // In production the only network is the container's private loopback.
  const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", "4183", "--strictPort"],
    { cwd: web, stdio: ["ignore", "pipe", "pipe"] });
  const origin = "http://127.0.0.1:4183";
  let browser;
  let viteEnded = false;
  let serverErrors = "";
  vite.on("error", () => { viteEnded = true; });
  vite.on("exit", () => { viteEnded = true; });
  vite.stdout.resume();
  vite.stderr.setEncoding("utf8").on("data", text => { serverErrors = (serverErrors + text).slice(-1800); });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 55 && !viteEnded; attempt++) {
      ready = await fetch(origin, { signal: AbortSignal.timeout(400) }).then(response => response.ok, () => false);
      if (ready) break;
      await delay(120);
    }
    if (!ready) throw new Error("Vite did not become ready. " + serverErrors);
    browser = await chromium.launch({ executablePath, chromiumSandbox: Boolean(executablePath), timeout: 15_000 });
    const device = spec.device === "mobile" ? devices["Pixel 7"] : { viewport: { width: 1152, height: 800 } };
    const context = await browser.newContext({ ...device, colorScheme: spec.theme, acceptDownloads: false, serviceWorkers: "block" });
    const isLocal = (url) => { try { return new URL(url).origin === origin; } catch { return false; } };
    await context.route("**/*", route => isLocal(route.request().url()) ? route.continue() : route.abort());
    await context.routeWebSocket("**/*", socket => {
      // Vite HMR is unnecessary for an immutable snapshot.
      return socket.close({ code: 1008, reason: "WebSockets disabled by preview policy" });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const events = [];
    const clean = (text) => String(text).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 300);
    const record = (kind, message) => { if (events.length < 30) events.push({ kind, message: clean(message) }); };
    const publicUrl = (value) => {
      const url = new URL(value);
      return isLocal(value) ? url.pathname : url.origin;
    };
    page.on("console", message => {
      if (["error", "warning"].includes(message.type())) record(message.type(), message.text());
    });
    page.on("pageerror", error => record("pageerror", error.message));
    page.on("requestfailed", request => record("requestfailed", publicUrl(request.url()) + " " + request.failure()?.errorText));
    page.on("response", response => { if (response.status() >= 400) record("http", response.status() + " " + publicUrl(response.url())); });
    page.on("popup", popup => { void popup.close().catch(() => {}); });
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    if (spec.fixture === "synthetic-trainings") {
      await page.evaluate(async () => {
        const { emptyPractice, advanceSeries, appendShot, completePractice } = await import("/src/practice.ts");
        const { DEFAULT_PREFERENCES } = await import("/src/preferences.ts");
        const shot = (practice, points) => appendShot(practice, { code: String(points), points, point: null, imported: true });
        let practice = [10, 9, 9].reduce(shot, emptyPractice());
        const first = completePractice(practice, "2026-11-10T10:15:00Z");
        for (let index = 0; index < 4; index++) practice = [9, 8, 9].reduce(shot, advanceSeries(practice));
        const second = completePractice(practice, "2026-11-12T10:15:00Z");
        localStorage.setItem("app.fableshot.training-preferences.v1", JSON.stringify({ version: 1, preferences: { ...DEFAULT_PREFERENCES, onboardingSeen: true } }));
        localStorage.setItem("app.fableshot.practice-diary.v1", JSON.stringify({ version: 1, entries: [
          { id: "synthetic-first", startedAt: "2026-11-10T10:00:00Z", title: "Тестовая тренировка 1", practice: first },
          { id: "synthetic-second", startedAt: "2026-11-12T10:00:00Z", title: "Тестовая тренировка 2", practice: second },
        ] }));
      });
      await page.reload({ waitUntil: "domcontentloaded" });
    }
    const locate = (target) => {
      if (target.testId) return page.getByTestId(target.testId);
      if (target.label) return page.getByLabel(target.label, { exact: true });
      return page.getByRole(target.role, { name: target.name, exact: true });
    };
    const results = [];
    let screenshots = 0;
    for (const [index, action] of spec.actions.entries()) {
      if (!isLocal(page.url())) throw new Error("Page left the preview origin.");
      try {
        switch (action.kind) {
          case "click": await locate(action.target).click(); break;
          case "fill": await locate(action.target).fill(action.value); break;
          case "scroll":
            if (action.target) await locate(action.target).hover();
            await page.mouse.wheel(0, action.deltaY);
            break;
          case "viewport": await page.setViewportSize({ width: action.width, height: action.height }); break;
          case "theme": await page.emulateMedia({ colorScheme: action.color }); break;
          case "inspect": {
            const body = page.locator("body");
            await body.waitFor();
            const root = page.locator("#root");
            if (await root.count()) await root.locator("> *").first().waitFor({ state: "attached" });
            const dom = await body.evaluate(el => el.outerHTML.slice(0, 4000));
            const accessibility = (await body.ariaSnapshot()).slice(0, 6000);
            results.push({ index, kind: action.kind, viewport: page.viewportSize(), dom, accessibility });
            continue;
          }
          case "screenshot": {
            const body = page.locator("body");
            await body.waitFor();
            const root = page.locator("#root");
            if (await root.count()) await root.locator("> *").first().waitFor({ state: "attached" });
            const png = await page.screenshot({ animations: "disabled", scale: "css", timeout: 9000 });
            if (png.length > 2 * 1024 * 1024) throw new Error("Screenshot exceeds 2 MiB.");
            const artifact = "preview-" + (++screenshots) + ".png";
            await writeFile(join(output, artifact), png, { flag: "wx" });
            results.push({ index, kind: action.kind, artifact });
            continue;
          }
          default: throw new Error("Unsupported preview action.");
        }
        results.push({ index, kind: action.kind });
      } catch (error) {
        return { results, events, failure: { index, kind: action.kind, message: clean(error.message) } };
      }
    }
    return { results, events };
  } finally {
    try { await browser?.close(); }
    finally { if (!viteEnded) vite.kill(); }
  }
}
