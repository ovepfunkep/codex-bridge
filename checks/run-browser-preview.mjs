import { readFile, writeFile } from "node:fs/promises";
import { runBrowserPreview } from "./browser-preview.mjs";

const spec = JSON.parse(await readFile("/bridge-preview.json", "utf8"));
const result = await runBrowserPreview({ project: "/work/project", output: "/work/result", spec });
await writeFile("/work/result/preview-report.json", JSON.stringify(result), { flag: "wx" });
if (result.failure) process.exitCode = 1;
