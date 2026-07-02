const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const ROOT = process.cwd();
const OUTPUT_ROOT = process.env.TOONFLOW_LEADERSHIP_OUTPUT_ROOT || "D:\\ToonflowExports\\lianzong-leadership-script-pack";
const LATEST_RUN_PATH = path.join(OUTPUT_ROOT, "latest-run.json");
const WATCHDOG_LOG = path.join(OUTPUT_ROOT, "leadership-script-pack-watchdog.jsonl");
const STALE_MS = Number(process.env.TOONFLOW_LEADERSHIP_WATCHDOG_STALE_MS || 10 * 60 * 1000);
const CHECK_MS = Number(process.env.TOONFLOW_LEADERSHIP_WATCHDOG_CHECK_MS || 60 * 1000);

function nowIso() {
  return new Date().toISOString();
}

function appendLog(event, data = {}) {
  fs.mkdirSync(OUTPUT_ROOT, { recursive: true });
  const line = JSON.stringify({ ts: nowIso(), event, ...data });
  fs.appendFileSync(WATCHDOG_LOG, `${line}\n`, "utf-8");
  console.log(line);
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
}

function readLatestRun() {
  const latest = fs.existsSync(LATEST_RUN_PATH) ? readJson(LATEST_RUN_PATH) : null;
  if (latest?.statusPath && fs.existsSync(latest.statusPath)) return { latest, status: readJson(latest.statusPath) };
  return { latest, status: null };
}

function listExporterProcesses() {
  const command = [
    "Get-CimInstance Win32_Process",
    "| Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'leadership-script-pack-exporter' }",
    "| Select-Object ProcessId,ParentProcessId,CommandLine",
    "| ConvertTo-Json -Compress",
  ].join(" ");
  try {
    const output = execFileSync("powershell", ["-NoProfile", "-Command", command], { cwd: ROOT, encoding: "utf-8" }).trim();
    if (!output) return [];
    const parsed = JSON.parse(output);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (error) {
    appendLog("process_list_failed", { error: String(error.message || error) });
    return [];
  }
}

function killProcesses(processes) {
  for (const proc of processes) {
    const pid = Number(proc.ProcessId);
    if (!Number.isFinite(pid)) continue;
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { cwd: ROOT, encoding: "utf-8" });
      appendLog("exporter_killed", { pid });
    } catch (error) {
      appendLog("exporter_kill_failed", { pid, error: String(error.message || error) });
    }
  }
}

function startExporter(latest, status) {
  const runId =
    process.env.TOONFLOW_LEADERSHIP_RUN_ID ||
    status?.runId ||
    latest?.runId ||
    `leadership-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}`;
  const outDir = latest?.outputDir || path.join(OUTPUT_ROOT, runId);
  const logsDir = path.join(outDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const out = fs.openSync(path.join(logsDir, `leadership-script-pack-${runId}.out.log`), "a");
  const err = fs.openSync(path.join(logsDir, `leadership-script-pack-${runId}.err.log`), "a");
  const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/leadership-script-pack-exporter.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      TOONFLOW_LEADERSHIP_RUN_ID: runId,
      TOONFLOW_LEADERSHIP_OUTPUT_ROOT: OUTPUT_ROOT,
      TOONFLOW_LEADERSHIP_AI_CHAPTERS: process.env.TOONFLOW_LEADERSHIP_AI_CHAPTERS || status?.aiChapterSpec || "1-176",
      TOONFLOW_LEADERSHIP_EXPORT_CHAPTERS: process.env.TOONFLOW_LEADERSHIP_EXPORT_CHAPTERS || status?.exportChapterSpec || "all",
      TOONFLOW_LEADERSHIP_CONCURRENCY: process.env.TOONFLOW_LEADERSHIP_CONCURRENCY || String(status?.concurrency || 3),
    },
    detached: true,
    stdio: ["ignore", out, err],
  });
  child.unref();
  appendLog("exporter_started", { pid: child.pid, runId, outputDir: outDir });
}

function checkOnce() {
  const { latest, status } = readLatestRun();
  const processes = listExporterProcesses();
  const statusPath = latest?.statusPath;
  const statusMtime = statusPath && fs.existsSync(statusPath) ? fs.statSync(statusPath).mtimeMs : 0;
  const ageMs = statusMtime ? Date.now() - statusMtime : null;
  const completed = status?.current?.stage === "completed";
  const stale = !completed && (!statusMtime || ageMs > STALE_MS);
  appendLog("watchdog_check", {
    exporterCount: processes.length,
    statusPath: statusPath || null,
    statusAgeMs: ageMs === null ? null : Math.round(ageMs),
    completed,
    stale,
  });
  if (completed) return;
  if (processes.length && !stale) return;
  if (processes.length && stale) killProcesses(processes);
  startExporter(latest, status);
}

function main() {
  fs.mkdirSync(OUTPUT_ROOT, { recursive: true });
  appendLog("watchdog_start", { outputRoot: OUTPUT_ROOT, staleMs: STALE_MS, checkMs: CHECK_MS });
  checkOnce();
  if (process.argv.includes("--once")) return;
  setInterval(checkOnce, CHECK_MS);
}

main();
