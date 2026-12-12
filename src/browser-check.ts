import { z } from "zod";
import { relativePath, taskId } from "./projects.js";

export const browserSelection = z.strictObject({
  file: relativePath.optional().describe("Approved project-relative browser test file under web/e2e."),
  name: z.string().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/u).optional().describe("Literal text in the test title."),
  repeat: z.number().int().min(1).max(5).optional(),
  workers: z.number().int().min(1).max(6).optional(),
  failedFromCheckRunId: taskId.optional().describe("Previous browser check from this project, with a retained failed-test receipt."),
}).refine(value => !value.failedFromCheckRunId || (!value.file && !value.name),
  { path: ["failedFromCheckRunId"], message: "Use failedFromCheckRunId without file or name." });

export const lastBrowserRun = z.object({
  status: z.literal("failed"),
  failedTests: z.array(z.string().regex(/^[0-9a-f-]{12,100}$/i)).min(1).max(1000),
});

export function browserCheckTimeout(timeoutSeconds: number | null, fullBrowserTimeoutSeconds: number | null | undefined,
    selection?: z.infer<typeof browserSelection>) {
  const targeted = selection?.file || selection?.name || selection?.failedFromCheckRunId;
  return targeted || fullBrowserTimeoutSeconds === undefined ? timeoutSeconds : fullBrowserTimeoutSeconds;
}

export const browserRecipe = String.raw`
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$project = '/work/project'
$results = '/work/result'
$timer = [Diagnostics.Stopwatch]::StartNew()
function Write-BridgeMetric([string]$name) {
    Write-Output ("BRIDGE_BROWSER_TIMING " + $name + ' ' + $timer.ElapsedMilliseconds)
    $timer.Restart()
}
New-Item -ItemType Directory -Path $project,$results | Out-Null
Get-ChildItem -LiteralPath '/input' -Force | Copy-Item -Destination $project -Recurse
Write-BridgeMetric 'copy_inputs'
$env:CI = 'true'
$env:NPM_CONFIG_OFFLINE = 'true'
$env:NPM_CONFIG_AUDIT = 'false'
$env:NPM_CONFIG_FUND = 'false'
$selection = Get-Content -LiteralPath '/bridge-browser.json' -Raw | ConvertFrom-Json
$lock = "$project/web/package-lock.json"
$expected = (Get-Content -LiteralPath '/opt/bridge/web-package-lock.sha256' -Raw).Trim()
if ((Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash -ine $expected) {
    throw 'The web package lock does not match the provisioned offline dependencies.'
}
$dependencies = '/opt/bridge/node_modules'
if (!(Test-Path -LiteralPath $dependencies)) { $dependencies = '/opt/bridge/web-node_modules' }
& /bin/cp -R -P -- $dependencies "$project/web/node_modules"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-BridgeMetric 'copy_dependencies'
Set-Location -LiteralPath "$project/web"
Write-Output 'Bridge stage: building preview'
& npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-BridgeMetric 'web_build'
$env:PLAYWRIGHT_JUNIT_OUTPUT_FILE = "$results/browser-report.xml"
$env:PLAYWRIGHT_LAST_RUN_OUTPUT_FILE = "$results/browser-last-run.json"
$reporter = '/work/bridge-progress.cjs'
@'
module.exports = class Progress {
  onBegin(config, suite) {
    this.total = suite.allTests().length;
    this.results = new Map();
    this.publish();
  }
  onTestEnd(test, result) {
    const status = ['skipped', 'interrupted'].includes(result.status) ? 'skipped' :
      result.status === test.expectedStatus ? 'pass' : 'fail';
    this.results.set(test.id, status);
    this.publish();
  }
  publish() {
    const counts = { total: this.total, completed: this.results.size, pass: 0, fail: 0, skipped: 0 };
    for (const status of this.results.values()) counts[status]++;
    console.log('BRIDGE_TEST_PROGRESS ' + JSON.stringify(counts));
  }
};
'@ | Set-Content -LiteralPath $reporter
$arguments = @("--reporter=line,junit,$reporter", '--forbid-only', "--workers=$($selection.workers)", "--repeat-each=$($selection.repeat)",
    '--trace=retain-on-failure', "--output=$results/test-results")
if ($selection.name) { $arguments += '--grep=' + [regex]::Escape([string]$selection.name) }
if ($selection.file) { $arguments += '(?:^|/)' + [regex]::Escape([string]$selection.file) + '$' }
if ($selection.lastRun) {
    $selection.lastRun | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$results/browser-last-run.json"
    $arguments += '--last-failed', "--last-failed-file=$results/browser-last-run.json"
}
Write-Output 'Bridge stage: running Playwright'
& npm run test:ui -- @arguments
$testExit = $LASTEXITCODE
Write-BridgeMetric 'playwright'
if (Test-Path -LiteralPath "$results/test-results") {
    $diagnostics = @(Get-ChildItem -LiteralPath "$results/test-results" -Force)
    if ($diagnostics.Count) {
        try { Compress-Archive -LiteralPath "$results/test-results" -DestinationPath "$results/browser-diagnostics.zip" }
        catch { Write-Warning 'Browser diagnostic archive could not be collected.' }
    }
}
exit $testExit
`;
