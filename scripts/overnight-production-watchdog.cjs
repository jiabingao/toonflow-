const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const ROOT = process.cwd();
const LOG_DIR = path.join(ROOT, "logs");
const STALE_MS = Number(process.env.TOONFLOW_WATCHDOG_STALE_MS || 8 * 60 * 1000);
const CHECK_MS = Number(process.env.TOONFLOW_WATCHDOG_CHECK_MS || 60 * 1000);

function nowIso() {
  return new Date().toISOString();
}

function appendWatchdogLog(event, data = {}) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const line = JSON.stringify({ ts: nowIso(), event, ...data });
  fs.appendFileSync(path.join(LOG_DIR, "overnight-production-watchdog.jsonl"), line + "\n", "utf-8");
  console.log(line);
}

function latestFile(pattern) {
  if (!fs.existsSync(LOG_DIR)) return null;
  const regex = new RegExp(pattern);
  const files = fs
    .readdirSync(LOG_DIR)
    .filter((name) => regex.test(name) && name !== "overnight-production-watchdog.jsonl")
    .map((name) => {
      const filePath = path.join(LOG_DIR, name);
      return { name, filePath, stat: fs.statSync(filePath) };
    })
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return files[0] || null;
}

function readLatestStatus() {
  const file = latestFile("^overnight-production-.+\\.status\\.json$");
  if (!file) return null;
  try {
    return { file, data: JSON.parse(fs.readFileSync(file.filePath, "utf-8")) };
  } catch (error) {
    appendWatchdogLog("status_read_failed", { file: file.filePath, error: String(error.message || error) });
    return null;
  }
}

function listRunnerProcesses() {
  const command = [
    "Get-CimInstance Win32_Process",
    "| Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'overnight-production-runner' }",
    "| Select-Object ProcessId,ParentProcessId,CommandLine",
    "| ConvertTo-Json -Compress",
  ].join(" ");
  try {
    const output = execFileSync("powershell", ["-NoProfile", "-Command", command], { cwd: ROOT, encoding: "utf-8" }).trim();
    if (!output) return [];
    const parsed = JSON.parse(output);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (error) {
    appendWatchdogLog("process_list_failed", { error: String(error.message || error) });
    return [];
  }
}

function killRunnerProcesses(processes) {
  for (const proc of processes) {
    const pid = Number(proc.ProcessId);
    if (!Number.isFinite(pid)) continue;
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { cwd: ROOT, encoding: "utf-8" });
      appendWatchdogLog("runner_killed", { pid });
    } catch (error) {
      appendWatchdogLog("runner_kill_failed", { pid, error: String(error.message || error) });
    }
  }
}

function startRunner(status) {
  const runId = process.env.TOONFLOW_RUN_ID || status?.data?.runId || new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const episodes =
    process.env.TOONFLOW_EPISODES ||
    (Array.isArray(status?.data?.episodes) && status.data.episodes.length ? status.data.episodes.join(",") : "2-10");
  const projectId = process.env.TOONFLOW_PROJECT_ID || status?.data?.projectId || "1782784147643";
  const out = fs.openSync(path.join(LOG_DIR, `overnight-production-${runId}.out.log`), "a");
  const err = fs.openSync(path.join(LOG_DIR, `overnight-production-${runId}.err.log`), "a");
  const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/overnight-production-runner.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      TOONFLOW_RUN_ID: runId,
      TOONFLOW_EPISODES: episodes,
      TOONFLOW_PROJECT_ID: String(projectId),
    },
    detached: true,
    stdio: ["ignore", out, err],
  });
  child.unref();
  appendWatchdogLog("runner_started", { pid: child.pid, runId, episodes, projectId });
}

function checkOnce() {
  const latestLog = latestFile("^overnight-production-.+\\.jsonl$");
  const status = readLatestStatus();
  const processes = listRunnerProcesses();
  const ageMs = latestLog ? Date.now() - latestLog.stat.mtimeMs : Infinity;
  const stale = ageMs > STALE_MS;

  appendWatchdogLog("watchdog_check", {
    runnerCount: processes.length,
    latestLog: latestLog?.name || null,
    latestLogAgeMs: Number.isFinite(ageMs) ? Math.round(ageMs) : null,
    stale,
  });

  if (processes.length && !stale) return;
  if (processes.length && stale) killRunnerProcesses(processes);
  startRunner(status);
}

function main() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  appendWatchdogLog("watchdog_start", { staleMs: STALE_MS, checkMs: CHECK_MS });
  checkOnce();
  if (process.argv.includes("--once")) return;
  setInterval(checkOnce, CHECK_MS);
}

main();
