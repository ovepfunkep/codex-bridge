import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { runBrowserPreview } from "../checks/browser-preview.mjs";
import { buildSnapshot } from "../checks/snapshot-build.mjs";

const dependencies = process.env.BRIDGE_TEST_PLAYWRIGHT_DEPS;
const executablePath = process.env.BRIDGE_TEST_CHROMIUM;

test("full browser timeout does not change filtered browser runs", async () => {
  const { outputFiles } = await buildSnapshot(["src/browser-check.ts"], {
    write: false,
    define: { __filename: JSON.stringify(import.meta.filename), __dirname: JSON.stringify(import.meta.dirname) },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(" + JSON.stringify(import.meta.url) + ");" },
  });
  const { browserCheckTimeout } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  for (const selection of [undefined, {}, {workers: 2, repeat: 2}]) {
    assert.equal(browserCheckTimeout(600, 1200, selection), 1200);
  }
  for (const selection of [{file: "web/e2e/example.spec.ts"}, {name: "Example"}, {failedFromCheckRunId: "previous"}]) {
    assert.equal(browserCheckTimeout(600, 1200, selection), 600);
  }
  assert.equal(browserCheckTimeout(600, undefined), 600);
  assert.equal(browserCheckTimeout(600, null), null);
});

test("Vite and Playwright exercise a synthetic mobile page and return bounded PNG and DOM output",
  { skip: (!dependencies || !executablePath) && "Optional capability: Playwright and Chromium", timeout: 60_000 }, async () => {
    const project = await mkdtemp(join(tmpdir(), "bridge-preview-test-"));
    const web = join(project, "web"), output = join(project, "output");
    await mkdir(join(web, "src"), { recursive: true });
    await mkdir(output);
    await cp(dependencies, join(web, "node_modules"), { recursive: true });
    await writeFile(join(web, "package.json"), '{"name":"bridge-browser-fixture","type":"module"}');
    await writeFile(join(web, "src", "preferences.ts"), "export const DEFAULT_PREFERENCES = {};");
    await writeFile(join(web, "src", "practice.ts"), [
      "export const emptyPractice = () => [];",
      "export const advanceSeries = (v) => v;",
      "export const appendShot = (v, shot) => [...v, shot.points];",
      "export const completePractice = (v, date) => ({ shots: v.length, date });",
    ].join("\n"));
    await writeFile(join(web, "index.html"), [
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
      '<style>body{min-height:240vh}@media(prefers-color-scheme:dark){body{background:#252525;color:white}}</style>',
      '<main><h1>Synthetic preview</h1><label>Sample<input></label><button>Save</button><output></output><div id="status"></div></main>',
      '<script>',
      'document.querySelector("button").onclick = () => { document.querySelector("output").textContent = document.querySelector("input").value; };',
      'const diary=JSON.parse(localStorage.getItem("app.fableshot.practice-diary.v1") || "{}");',
      'document.querySelector("#status").textContent = "Fixtures: " + (diary.entries?.length || 0);',
      'console.warn("Synthetic warning");fetch("/missing.png").catch(() => {});',
      '</script>',
    ].join("\n"));
    const result = await runBrowserPreview({ project, output, executablePath, spec: {
      device: "mobile", theme: "light", fixture: "synthetic-trainings",
      actions: [
        { kind: "fill", target: { label: "Sample" }, value: "Example value" },
        { kind: "click", target: { role: "button", name: "Save" } },
        { kind: "inspect" }, { kind: "screenshot" }, { kind: "scroll", deltaY: 100 },
        { kind: "viewport", width: 390, height: 844 }, { kind: "theme", color: "dark" },
        { kind: "inspect" }, { kind: "screenshot" },
      ],
    } });
    assert.equal(result.failure, undefined, JSON.stringify(result.failure));
    const inspection = result.results[2];
    assert.match(inspection.dom, /Fixtures: 2/);
    assert.match(inspection.accessibility, /button "Save"/);
    assert.match(inspection.accessibility, /Example value/);
    assert.ok(result.events.some(({ kind, message }) => kind === "warning" && message.includes("Synthetic warning")));
    assert.deepEqual(result.results[7].viewport, { width: 390, height: 844 });
    const first = await readFile(join(output, "preview-1.png"));
    const second = await readFile(join(output, "preview-2.png"));
    assert.equal(second.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(second.readUInt32BE(16), 390);
    assert.equal(second.readUInt32BE(20), 844);
    assert.notDeepEqual(first, second);
  });
