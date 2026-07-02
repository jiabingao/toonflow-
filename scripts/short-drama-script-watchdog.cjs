const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const ROOT = process.cwd();
const OUTPUT_ROOT = process.env.SHORT_DRAMA_OUTPUT_ROOT || "D:\\ToonflowExports\\lianzong-leadership-script-pack";
const LATEST_RUN_PATH = path.join(OUTPUT_ROOT, "latest-short-drama-script-run.json");
const WATCHDOG_LOG = path.join(OUTPUT_ROOT, "short-drama-script-watchdog.jsonl");
const STALE_MS = Number(process.env.SHORT_DRAMA_WATCHDOG_STALE_MS || 10 * 60 * 1000);
const CHECK_MS = Number(process.env.SHORT_DRAMA_WATCHDOG_CHECK_MS || 60 * 1000);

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
  const status = latest?.statusPath && fs.existsSync(latest.statusPath) ? readJson(latest.statusPath) : null;
  const manifestPath = latest?.outputDir ? path.join(latest.outputDir, "manifest.json") : null;
  const manifest = manifestPath && fs.existsSync(manifestPath) ? readJson(manifestPath) : null;
  return { latest, status, manifest };
}

function discoverNovelPath(manifest) {
  if (process.env.NOVEL_TXT && fs.existsSync(process.env.NOVEL_TXT)) return process.env.NOVEL_TXT;
  if (manifest?.novelPath && fs.existsSync(manifest.novelPath)) return manifest.novelPath;
  const downloads = path.join(require("os").homedir(), "Downloads");
  const found = fs
    .readdirSync(downloads)
    .filter((name) => name.endsWith(".txt") && name.includes("1-411"))
    .map((name) => path.join(downloads, name))
    .find((file) => fs.existsSync(file));
  if (!found) throw new Error("novel txt not found; set NOVEL_TXT");
  return found;
}

function listExporterProcesses() {
  const command = [
    "Get-CimInstance Win32_Process",
    "| Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'short-drama-script-exporter' }",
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

function startExporter(latest, status, manifest) {
  const runId =
    process.env.SHORT_DRAMA_RUN_ID ||
    status?.runId ||
    latest?.runId ||
    `short-drama-single-ep-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}`;
  const outputDir = latest?.outputDir || path.join(OUTPUT_ROOT, runId);
  const logsDir = path.join(outputDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const out = fs.openSync(path.join(logsDir, `short-drama-watchdog-resume-${runId}.out.log`), "a");
  const err = fs.openSync(path.join(logsDir, `short-drama-watchdog-resume-${runId}.err.log`), "a");
  const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/short-drama-script-exporter.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      NOVEL_TXT: discoverNovelPath(manifest),
      SHORT_DRAMA_RUN_ID: runId,
      SHORT_DRAMA_OUTPUT_ROOT: OUTPUT_ROOT,
      SHORT_DRAMA_TARGET_EP: String(process.env.SHORT_DRAMA_TARGET_EP || status?.targetEp || manifest?.targetEp || 176),
      SHORT_DRAMA_EPISODES_PER_BLOCK: String(process.env.SHORT_DRAMA_EPISODES_PER_BLOCK || status?.episodesPerBlock || manifest?.episodesPerBlock || 2),
      SHORT_DRAMA_BLOCK_CONCURRENCY: String(process.env.SHORT_DRAMA_BLOCK_CONCURRENCY || status?.blockConcurrency || 1),
      SHORT_DRAMA_TEXT_TIMEOUT_MS: String(process.env.SHORT_DRAMA_TEXT_TIMEOUT_MS || 15 * 60 * 1000),
      SHORT_DRAMA_MAX_ATTEMPTS: String(process.env.SHORT_DRAMA_MAX_ATTEMPTS || 3),
      SHORT_DRAMA_HEARTBEAT_MS: String(process.env.SHORT_DRAMA_HEARTBEAT_MS || 60 * 1000),
      SHORT_DRAMA_MIN_COMPLETED_CHARS: String(process.env.SHORT_DRAMA_MIN_COMPLETED_CHARS || manifest?.minCompletedChars || 2200),
      SHORT_DRAMA_MIN_SCENE_COUNT: String(process.env.SHORT_DRAMA_MIN_SCENE_COUNT || manifest?.minSceneCount || 5),
      SHORT_DRAMA_QUALITY_CHECK_FROM: String(process.env.SHORT_DRAMA_QUALITY_CHECK_FROM || manifest?.qualityCheckFrom || 11),
      SHORT_DRAMA_FORCE_REGENERATE_FROM: String(process.env.SHORT_DRAMA_FORCE_REGENERATE_FROM || manifest?.forceRegenerateFrom || 11),
    },
    detached: true,
    stdio: ["ignore", out, err],
  });
  child.unref();
  appendLog("exporter_started", { pid: child.pid, runId, outputDir });
}

function checkOnce() {
  const { latest, status, manifest } = readLatestRun();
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
    counts: status?.counts || null,
  });
  if (completed) return;
  if (processes.length && !stale) return;
  if (processes.length && stale) killProcesses(processes);
  startExporter(latest, status, manifest);
}

function main() {
  fs.mkdirSync(OUTPUT_ROOT, { recursive: true });
  appendLog("watchdog_start", { outputRoot: OUTPUT_ROOT, staleMs: STALE_MS, checkMs: CHECK_MS });
  checkOnce();
  if (process.argv.includes("--once")) return;
  setInterval(checkOnce, CHECK_MS);
}

main();
