import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { z } from "zod";
import { tool } from "ai";
import mod from "../src/utils";
import { buildStoryboardImagePrompt } from "../src/utils/productionStoryboardPrompt";

const u = (mod as any).default ?? (mod as any);

const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const EPISODE_SPEC = process.env.TOONFLOW_EPISODES === undefined ? "2-10" : process.env.TOONFLOW_EPISODES;
const EPISODES = EPISODE_SPEC.split(",").flatMap((part) => {
  const trimmed = part.trim();
  const range = trimmed.match(/^(\d+)-(\d+)$/);
  if (!range) return [Number(trimmed)].filter(Boolean);
  const start = Number(range[1]);
  const end = Number(range[2]);
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
});
const BASE_URL = process.env.TOONFLOW_BASE_URL || "http://127.0.0.1:10588";
const IMAGE_CONCURRENCY = Number(process.env.TOONFLOW_IMAGE_CONCURRENCY || 4);
const PROMPT_CONCURRENCY = Number(process.env.TOONFLOW_PROMPT_CONCURRENCY || 4);
const VIDEO_CONCURRENCY = Number(process.env.TOONFLOW_VIDEO_CONCURRENCY || 2);
const VIDEO_RESOLUTION = process.env.TOONFLOW_VIDEO_RESOLUTION || "720p";
const VIDEO_AUDIO = (process.env.TOONFLOW_VIDEO_AUDIO || "true") !== "false";
const RUN_ID = process.env.TOONFLOW_RUN_ID || new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
const TEXT_MODEL_TIMEOUT_MS = Number(process.env.TOONFLOW_TEXT_MODEL_TIMEOUT_MS || 18 * 60 * 1000);
const TEXT_MODEL_HEARTBEAT_MS = Number(process.env.TOONFLOW_TEXT_MODEL_HEARTBEAT_MS || 60 * 1000);
const API_TIMEOUT_MS = Number(process.env.TOONFLOW_API_TIMEOUT_MS || 90 * 1000);
const LOGIN_TIMEOUT_MS = Number(process.env.TOONFLOW_LOGIN_TIMEOUT_MS || 30 * 1000);
const HEARTBEAT_MS = Number(process.env.TOONFLOW_HEARTBEAT_MS || TEXT_MODEL_HEARTBEAT_MS);
const ROOT = process.cwd();
const LOG_DIR = path.join(ROOT, "logs");
const EXPORT_DIR = path.join(ROOT, "data", "oss", String(PROJECT_ID), "export");
const REPORT_PATH = path.join(ROOT, "docs", "operations", `2026-06-30-overnight-production-${RUN_ID}.md`);
const STATUS_PATH = path.join(LOG_DIR, `overnight-production-${RUN_ID}.status.json`);
const LOG_PATH = path.join(LOG_DIR, `overnight-production-${RUN_ID}.jsonl`);
let apiToken = "";
let latestSummaries: EpisodeSummary[] = [];
let latestCurrent: Record<string, unknown> | undefined;

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
});
process.stderr.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
});

type ScriptRow = {
  id: number;
  name: string;
  content: string;
};

type AssetRow = {
  id: number;
  name: string;
  type: string;
  prompt?: string;
  describe?: string;
  desc?: string;
  imageId?: number;
  src?: string;
  flowId?: number;
  derive?: unknown[];
};

type StoryboardItem = {
  id?: number;
  trackId?: number;
  prompt: string;
  duration: number;
  track: string;
  state: string;
  src: string;
  videoDesc: string;
  shouldGenerateImage: number;
  associateAssetsIds: number[];
};

type RefItem = {
  id: number;
  sources: "assets" | "storyboard";
};

type TrackRef = {
  storyboard: any;
  trackId: number;
  info: RefItem[];
  uploadData: RefItem[];
};

type EpisodeSummary = {
  scriptId: number;
  name: string;
  status: string;
  scriptPlanLength?: number;
  storyboardTableLength?: number;
  storyboardCount?: number;
  imageDone?: number;
  promptDone?: number;
  videoDone?: number;
  exportPath?: string;
  error?: string;
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso() {
  return new Date().toISOString();
}

function msToSeconds(ms: number) {
  return Math.round(ms / 1000);
}

async function appendLog(event: string, data: Record<string, unknown> = {}) {
  const line = JSON.stringify({ ts: nowIso(), event, ...data });
  await fs.appendFile(LOG_PATH, line + "\n", "utf-8");
  console.log(line);
}

async function writeStatus(summaries: EpisodeSummary[], current?: Record<string, unknown>) {
  latestSummaries = summaries;
  latestCurrent = current;
  await fs.writeFile(
    STATUS_PATH,
    JSON.stringify(
      {
        runId: RUN_ID,
        projectId: PROJECT_ID,
        episodes: EPISODES,
        updatedAt: nowIso(),
        current,
        summaries,
      },
      null,
      2,
    ),
    "utf-8",
  );
}

async function touchStatus(currentPatch: Record<string, unknown> = {}) {
  if (!latestSummaries.length && !latestCurrent) return;
  await writeStatus(latestSummaries, {
    ...(latestCurrent || {}),
    ...currentPatch,
    heartbeatAt: nowIso(),
  });
}

async function retry<T>(label: string, fn: () => Promise<T>, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await appendLog(attempt > 1 ? "retry" : "attempt_start", { label, attempt, attempts });
      return await fn();
    } catch (error) {
      lastError = error;
      await appendLog("retry_failed", { label, attempt, error: getErrorMessage(error) });
      if (attempt < attempts) await sleep(3000 * attempt);
    }
  }
  throw lastError;
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function withAbortTimeout<T>(
  label: string,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  heartbeatMs = 0,
): Promise<T> {
  const controller = new AbortController();
  const started = Date.now();
  let timedOut = false;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      timedOut = true;
      const elapsedSeconds = msToSeconds(Date.now() - started);
      const message = `${label} timed out after ${elapsedSeconds}s`;
      controller.abort(new Error(message));
      void appendLog("operation_timeout_abort", {
        label,
        elapsedSeconds,
        timeoutSeconds: msToSeconds(timeoutMs),
      }).catch(() => undefined);
      reject(new Error(message));
    }, timeoutMs);
  });

  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          const elapsedSeconds = msToSeconds(Date.now() - started);
          void appendLog("operation_heartbeat", {
            label,
            elapsedSeconds,
            timeoutSeconds: msToSeconds(timeoutMs),
          }).catch(() => undefined);
          void touchStatus({ stageLabel: label, elapsedSeconds, timeoutSeconds: msToSeconds(timeoutMs) }).catch(() => undefined);
        }, heartbeatMs)
      : null;

  try {
    await appendLog("operation_start", { label, timeoutSeconds: msToSeconds(timeoutMs) });
    const result = await Promise.race([fn(controller.signal), timeoutPromise]);
    await appendLog("operation_done", { label, elapsedSeconds: msToSeconds(Date.now() - started) });
    return result;
  } catch (error) {
    if (timedOut || controller.signal.aborted) {
      throw new Error(`${label} timed out after ${msToSeconds(Date.now() - started)}s`);
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
    if (heartbeat) clearInterval(heartbeat);
    await touchStatus({ stageLabel: label, elapsedSeconds: msToSeconds(Date.now() - started) }).catch(() => undefined);
  }
}

function stripXmlTag(text: string, tag: string) {
  const cleaned = text.replace(/```(?:xml|html|markdown|md)?/gi, "").replace(/```/g, "").trim();
  const match = cleaned.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return (match ? match[1] : cleaned).trim();
}

function parseDuration(value: string) {
  const match = value.match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : 0;
}

function splitMarkdownRow(line: string) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return [];
  const cells = trimmed.split("|").slice(1, -1).map((cell) => cell.trim());
  return cells;
}

function parseAssetIds(line: string) {
  const match = line.match(/\[([^\]]+)\]/);
  if (!match) return [];
  return match[1]
    .split(/[,，、\s]+/)
    .map((item) => Number(item.trim()))
    .filter((id) => Number.isFinite(id));
}

function parseStoryboardTable(storyboardTable: string): Omit<StoryboardItem, "id" | "trackId">[] {
  const lines = storyboardTable.split(/\r?\n/);
  const items: Omit<StoryboardItem, "id" | "trackId">[] = [];
  let currentSegmentLines: string[] = [];
  let currentAssets: number[] = [];
  let currentDurationFromHeader = 0;

  const flush = () => {
    const tableLines = currentSegmentLines.filter((line) => line.trim().startsWith("|"));
    const dataRows = tableLines.filter((line) => /^\|\s*\d+\s*\|/.test(line.trim()));
    if (!dataRows.length) {
      currentSegmentLines = [];
      currentAssets = [];
      currentDurationFromHeader = 0;
      return;
    }
    const rowDuration = dataRows.reduce((sum, line) => {
      const cells = splitMarkdownRow(line);
      return sum + parseDuration(cells[2] || "");
    }, 0);
    const duration = Math.max(1, Math.round(rowDuration || currentDurationFromHeader || 10));
    const videoDesc = tableLines.join("\n").trim();
    const track = String(items.length + 1);
    items.push({
      prompt: "",
      duration,
      track,
      state: "未生成",
      src: "",
      videoDesc,
      shouldGenerateImage: 1,
      associateAssetsIds: [...new Set(currentAssets)],
    });
    currentSegmentLines = [];
    currentAssets = [];
    currentDurationFromHeader = 0;
  };

  for (const line of lines) {
    if (/^###\s+/.test(line.trim())) {
      flush();
      currentSegmentLines = [line];
      currentDurationFromHeader = parseDuration(line);
      continue;
    }
    if (/引用资产ID/.test(line)) {
      currentAssets = parseAssetIds(line);
    }
    if (currentSegmentLines.length) currentSegmentLines.push(line);
  }
  flush();

  return items;
}

async function loginApi() {
  const response = await withAbortTimeout("api:login", LOGIN_TIMEOUT_MS, (signal) =>
    fetch(`${BASE_URL}/api/login/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "admin123" }),
      signal,
    }),
    Math.min(HEARTBEAT_MS, LOGIN_TIMEOUT_MS),
  );
  const text = await response.text();
  const json = text ? JSON.parse(text) : {};
  const token = json?.data?.token;
  if (!response.ok || !token) throw new Error(`login failed: ${response.status} ${text}`);
  apiToken = token;
  await appendLog("api_login", { ok: true });
}

async function postApi(pathname: string, body: unknown, refreshed = false) {
  if (!apiToken) await loginApi();
  const response = await withAbortTimeout(`api:${pathname}`, API_TIMEOUT_MS, (signal) =>
    fetch(`${BASE_URL}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: apiToken },
      body: JSON.stringify(body),
      signal,
    }),
    HEARTBEAT_MS,
  );
  const text = await response.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (response.status === 401 && !refreshed) {
    apiToken = "";
    await loginApi();
    return postApi(pathname, body, true);
  }
  if (!response.ok || json?.code === 400) {
    throw new Error(`${pathname} failed: ${response.status} ${JSON.stringify(json)}`);
  }
  return json;
}

async function ensureDirs() {
  await fs.mkdir(LOG_DIR, { recursive: true });
  await fs.mkdir(EXPORT_DIR, { recursive: true });
  await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
}

async function backupDb() {
  const backupsDir = path.join(ROOT, "backups");
  await fs.mkdir(backupsDir, { recursive: true });
  const dst = path.join(backupsDir, `db2-overnight-runner-${RUN_ID}.sqlite`);
  await fs.copyFile(path.join(ROOT, "data", "db2.sqlite"), dst);
  await appendLog("db_backup", { path: dst });
  const tag = `checkpoint/overnight-runner-${RUN_ID}`;
  const tagResult = spawnSync("git", ["tag", tag], { cwd: ROOT, encoding: "utf-8" });
  if (tagResult.status === 0) await appendLog("git_tag", { tag });
  else await appendLog("git_tag_skipped", { tag, reason: tagResult.stderr || tagResult.stdout });
}

async function getProject() {
  const project = await u.db("o_project").where("id", PROJECT_ID).first();
  if (!project) throw new Error(`project not found: ${PROJECT_ID}`);
  return project;
}

async function getScript(scriptId: number): Promise<ScriptRow> {
  const script = await u.db("o_script").where({ id: scriptId, projectId: PROJECT_ID }).first();
  if (!script) throw new Error(`script not found: ${scriptId}`);
  return script;
}

async function getEpisodeAssets(scriptId: number): Promise<AssetRow[]> {
  const ids = await u.db("o_scriptAssets").where({ scriptId }).pluck("assetId");
  if (!ids.length) return [];
  const rows = await u.db("o_assets").whereIn("id", ids);
  return rows.map((asset: AssetRow) => ({
    ...asset,
    desc: asset.describe || asset.desc || "",
    src: "",
    derive: [],
  }));
}

async function getWorkData(scriptId: number) {
  const row = await u.db("o_agentWorkData").where({ projectId: PROJECT_ID, episodesId: scriptId, key: "productionAgent" }).first();
  if (!row?.data) return { row, data: {} as any };
  try {
    return { row, data: JSON.parse(row.data) };
  } catch {
    return { row, data: {} as any };
  }
}

async function saveWorkData(scriptId: number, data: any) {
  const now = Date.now();
  const row = await u.db("o_agentWorkData").where({ projectId: PROJECT_ID, episodesId: scriptId, key: "productionAgent" }).first();
  if (row) {
    await u.db("o_agentWorkData").where({ id: row.id }).update({ data: JSON.stringify(data), updateTime: now });
  } else {
    await u.db("o_agentWorkData").insert({
      projectId: PROJECT_ID,
      episodesId: scriptId,
      key: "productionAgent",
      data: JSON.stringify(data),
      createTime: now,
      updateTime: now,
    });
  }
}

async function generateScriptPlan(script: ScriptRow, signal: AbortSignal) {
  const system = await fs.readFile(path.join(ROOT, "data", "skills", "production_execution_director_plan.md"), "utf-8");
  const tools = {
    get_flowData: tool({
      description: "获取生产工作区数据",
      inputSchema: z.object({ key: z.enum(["script"]) }),
      execute: async ({ key }: { key: string }) => (key === "script" ? script.content : ""),
    }),
  };
  const result = await u.Ai.Text("productionAgent:directorPlanAgent").invoke({
    system: `${system}\n你必须一次性输出 <scriptPlan>内容</scriptPlan>。`,
    messages: [{ role: "user", content: "请按生产 Agent 导演规划阶段处理当前剧集，只输出 scriptPlan。" }],
    tools,
    abortSignal: signal,
  });
  return stripXmlTag(result.text, "scriptPlan");
}

async function generateStoryboardTable(script: ScriptRow, assets: AssetRow[], scriptPlan: string, signal: AbortSignal) {
  const system = await fs.readFile(path.join(ROOT, "data", "skills", "production_execution_storyboard_table.md"), "utf-8");
  const tools = {
    get_flowData: tool({
      description: "获取生产工作区数据",
      inputSchema: z.object({ key: z.enum(["script", "assets", "scriptPlan"]) }),
      execute: async ({ key }: { key: string }) => {
        if (key === "script") return script.content;
        if (key === "assets") return assets;
        return scriptPlan;
      },
    }),
  };
  const result = await u.Ai.Text("productionAgent:storyboardTableAgent").invoke({
    system: `${system}\n你必须一次性输出 <storyboardTable>内容</storyboardTable>。`,
    messages: [
      {
        role: "user",
        content:
          "请按生产 Agent 分镜表阶段，把当前剧集拆成完整分镜表。每个片段约10-15秒，保持剧情完整、台词不丢、引用已有资产ID；不要新增不存在的资产ID。",
      },
    ],
    tools,
    abortSignal: signal,
  });
  return stripXmlTag(result.text, "storyboardTable");
}

async function insertStoryboards(scriptId: number, items: Omit<StoryboardItem, "id" | "trackId">[]) {
  const existing = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId });
  if (existing.length) return existing;

  const inserted: StoryboardItem[] = [];
  let trackSeed = Date.now();
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const trackId = trackSeed + index;
    await u.db("o_videoTrack").insert({
      id: trackId,
      projectId: PROJECT_ID,
      scriptId,
      duration: item.duration,
      state: "未生成",
    });
    const [storyboardId] = await u.db("o_storyboard").insert({
      projectId: PROJECT_ID,
      scriptId,
      prompt: item.prompt,
      duration: String(item.duration),
      state: item.state,
      filePath: "",
      reason: "",
      track: item.track,
      videoDesc: item.videoDesc,
      shouldGenerateImage: item.shouldGenerateImage,
      trackId,
      index,
      createTime: Date.now(),
    });
    if (item.associateAssetsIds.length) {
      await u.db("o_assets2Storyboard").insert(
        item.associateAssetsIds.map((assetId) => ({
          storyboardId,
          assetId,
        })),
      );
    }
    inserted.push({ ...item, id: storyboardId, trackId });
  }
  return inserted;
}

async function repairPrompts(scriptId: number) {
  const storyboards = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).orderBy("index", "asc");
  const missing = storyboards.filter((item: any) => !String(item.prompt || "").trim() && String(item.videoDesc || "").trim());
  if (!missing.length) return;
  const project = await getProject();
  const binds = await u
    .db("o_assets2Storyboard")
    .whereIn(
      "storyboardId",
      missing.map((item: any) => item.id),
    )
    .orderBy("rowid");
  const assetIds = [...new Set(binds.map((item: any) => item.assetId))];
  const assets = assetIds.length ? await u.db("o_assets").whereIn("id", assetIds) : [];
  const assetMap = new Map<number, AssetRow>();
  assets.forEach((asset: AssetRow) => assetMap.set(Number(asset.id), asset));
  for (const storyboard of missing) {
    const orderedAssets = binds.filter((bind: any) => bind.storyboardId === storyboard.id).map((bind: any) => assetMap.get(bind.assetId)).filter(Boolean);
    const prompt = buildStoryboardImagePrompt({ project, storyboard, assets: orderedAssets as AssetRow[] });
    await u
      .db("o_storyboard")
      .where({ id: storyboard.id, projectId: PROJECT_ID, scriptId })
      .update({ prompt, shouldGenerateImage: 1, state: "未生成", reason: "", filePath: "" });
  }
  await appendLog("prompt_repaired", { scriptId, count: missing.length });
}

async function waitForStoryboards(scriptId: number, ids: number[], timeoutMs: number) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const rows = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).whereIn("id", ids);
    const running = rows.filter((row: any) => row.state === "生成中").length;
    const done = rows.filter((row: any) => row.state === "已完成" && String(row.filePath || "").trim()).length;
    const failed = rows.filter((row: any) => row.state === "生成失败").length;
    const elapsedSeconds = msToSeconds(Date.now() - started);
    await appendLog("image_poll", { scriptId, total: rows.length, done, running, failed, elapsedSeconds });
    await touchStatus({ stage: "generate_images", stageLabel: "image_poll", scriptId, total: rows.length, done, running, failed, elapsedSeconds });
    if (running === 0 && done + failed >= rows.length) return rows;
    await sleep(30000);
  }
  const rows = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).whereIn("id", ids);
  await appendLog("image_poll_timeout", {
    scriptId,
    timeoutSeconds: msToSeconds(timeoutMs),
    rows: rows.map((row: any) => ({ id: row.id, state: row.state, reason: row.reason, hasFile: Boolean(String(row.filePath || "").trim()) })),
  });
  throw new Error(`image generation timeout for script ${scriptId}`);
}

async function generateImages(scriptId: number) {
  let rows = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).orderBy("index", "asc");
  let targets = rows.filter((row: any) => !(row.state === "已完成" && String(row.filePath || "").trim()));
  for (let attempt = 1; attempt <= 2 && targets.length; attempt++) {
    await appendLog("image_start", { scriptId, attempt, count: targets.length });
    await postApi("/api/production/storyboard/batchGenerateImage", {
      projectId: PROJECT_ID,
      scriptId,
      storyboardIds: targets.map((row: any) => row.id),
      concurrentCount: IMAGE_CONCURRENCY,
      compulsory: true,
    });
    await waitForStoryboards(scriptId, targets.map((row: any) => row.id), Math.max(20 * 60 * 1000, targets.length * 3 * 60 * 1000));
    rows = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).orderBy("index", "asc");
    targets = rows.filter((row: any) => !(row.state === "已完成" && String(row.filePath || "").trim()));
  }
  if (targets.length) throw new Error(`image generation incomplete for script ${scriptId}: ${targets.length} remaining`);
  return rows;
}

async function generateImagesResumable(scriptId: number) {
  let rows = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).orderBy("index", "asc");
  let targets = rows.filter((row: any) => !String(row.filePath || "").trim());
  let lastWaitError: unknown;
  for (let attempt = 1; attempt <= 2 && targets.length; attempt++) {
    await appendLog("image_start", { scriptId, attempt, count: targets.length });
    await postApi("/api/production/storyboard/batchGenerateImage", {
      projectId: PROJECT_ID,
      scriptId,
      storyboardIds: targets.map((row: any) => row.id),
      concurrentCount: IMAGE_CONCURRENCY,
      compulsory: true,
    });
    try {
      await waitForStoryboards(scriptId, targets.map((row: any) => row.id), Math.max(20 * 60 * 1000, targets.length * 3 * 60 * 1000));
      lastWaitError = undefined;
    } catch (error) {
      lastWaitError = error;
      await appendLog("image_wait_failed", { scriptId, attempt, error: getErrorMessage(error) });
    }
    rows = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).orderBy("index", "asc");
    targets = rows.filter((row: any) => !String(row.filePath || "").trim());
  }
  if (targets.length) {
    throw new Error(`image generation incomplete for script ${scriptId}: ${targets.length} remaining${lastWaitError ? `; ${getErrorMessage(lastWaitError)}` : ""}`);
  }
  return rows;
}

async function buildTrackRefs(scriptId: number, limit = 5): Promise<TrackRef[]> {
  const storyboards = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).orderBy("index", "asc");
  const binds = await u
    .db("o_assets2Storyboard")
    .whereIn(
      "storyboardId",
      storyboards.map((row: any) => row.id),
    )
    .orderBy("rowid");
  const assetIds = [...new Set(binds.map((bind: any) => bind.assetId))];
  const assets = assetIds.length ? await u.db("o_assets").whereIn("id", assetIds) : [];
  const assetMap = new Map<number, AssetRow>();
  assets.forEach((asset: AssetRow) => assetMap.set(Number(asset.id), asset));

  return storyboards.map((storyboard: any) => {
    const boundAssets = binds
      .filter((bind: any) => bind.storyboardId === storyboard.id)
      .map((bind: any) => assetMap.get(bind.assetId))
      .filter((asset: AssetRow | undefined): asset is AssetRow => Boolean(asset?.imageId));
    const orderedAssets = [
      ...boundAssets.filter((asset: AssetRow) => asset.type === "role"),
      ...boundAssets.filter((asset: AssetRow) => asset.type === "scene"),
      ...boundAssets.filter((asset: AssetRow) => asset.type === "tool"),
      ...boundAssets.filter((asset: AssetRow) => !["role", "scene", "tool"].includes(asset.type)),
    ];
    const assetRefs: RefItem[] = orderedAssets.slice(0, Math.max(0, limit - 1)).map((asset: AssetRow) => ({ id: Number(asset.id), sources: "assets" }));
    const currentStoryboard: RefItem = { id: Number(storyboard.id), sources: "storyboard" };
    return {
      storyboard,
      trackId: Number(storyboard.trackId),
      info: [currentStoryboard, ...assetRefs],
      uploadData: [currentStoryboard, ...assetRefs],
    };
  });
}

async function waitForTracks(trackIds: number[], timeoutMs: number) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const rows = await u.db("o_videoTrack").whereIn("id", trackIds);
    const running = rows.filter((row: any) => row.state === "生成中").length;
    const done = rows.filter((row: any) => row.state === "已完成" && String(row.prompt || "").trim()).length;
    const failed = rows.filter((row: any) => row.state === "生成失败").length;
    const elapsedSeconds = msToSeconds(Date.now() - started);
    await appendLog("video_prompt_poll", { total: rows.length, done, running, failed, elapsedSeconds });
    await touchStatus({ stage: "video_prompts", stageLabel: "video_prompt_poll", total: rows.length, done, running, failed, elapsedSeconds });
    if (running === 0 && done + failed >= rows.length) return rows;
    await sleep(15000);
  }
  const rows = await u.db("o_videoTrack").whereIn("id", trackIds);
  await appendLog("video_prompt_poll_timeout", {
    timeoutSeconds: msToSeconds(timeoutMs),
    rows: rows.map((row: any) => ({ id: row.id, state: row.state, reason: row.reason, hasPrompt: Boolean(String(row.prompt || "").trim()) })),
  });
  throw new Error("video prompt generation timeout");
}

async function generateVideoPrompts(scriptId: number) {
  const project = await getProject();
  const refs = await buildTrackRefs(scriptId);
  let tracks = await u.db("o_videoTrack").where({ projectId: PROJECT_ID, scriptId });
  let targets = refs.filter((ref) => {
    const track = tracks.find((item: any) => item.id === ref.trackId);
    return !String(track?.prompt || "").trim() || track?.state === "生成失败";
  });
  for (let attempt = 1; attempt <= 2 && targets.length; attempt++) {
    await appendLog("video_prompt_start", { scriptId, attempt, count: targets.length });
    await postApi("/api/production/workbench/batchGeneratePrompt", {
      projectId: PROJECT_ID,
      trackData: targets.map((target) => ({ trackId: target.trackId, info: target.info })),
      mode: project.mode,
      model: project.videoModel,
      concurrentCount: PROMPT_CONCURRENCY,
    });
    await waitForTracks(targets.map((target) => target.trackId), Math.max(10 * 60 * 1000, targets.length * 90 * 1000));
    tracks = await u.db("o_videoTrack").where({ projectId: PROJECT_ID, scriptId });
    targets = refs.filter((ref) => {
      const track = tracks.find((item: any) => item.id === ref.trackId);
      return !String(track?.prompt || "").trim() || track?.state === "生成失败";
    });
  }
  if (targets.length) throw new Error(`video prompt generation incomplete for script ${scriptId}: ${targets.length} remaining`);
  return await u.db("o_videoTrack").where({ projectId: PROJECT_ID, scriptId });
}

async function waitForVideos(videoIds: number[], timeoutMs: number) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const rows = await u.db("o_video").whereIn("id", videoIds);
    const running = rows.filter((row: any) => row.state === "生成中").length;
    const done = rows.filter((row: any) => row.state === "生成成功" && String(row.filePath || "").trim()).length;
    const failed = rows.filter((row: any) => row.state === "生成失败").length;
    const elapsedSeconds = msToSeconds(Date.now() - started);
    await appendLog("video_poll", { total: rows.length, done, running, failed, elapsedSeconds });
    await touchStatus({ stage: "videos", stageLabel: "video_poll", total: rows.length, done, running, failed, elapsedSeconds });
    if (running === 0 && done + failed >= rows.length) return rows;
    await sleep(45000);
  }
  const rows = await u.db("o_video").whereIn("id", videoIds);
  await appendLog("video_poll_timeout", {
    timeoutSeconds: msToSeconds(timeoutMs),
    rows: rows.map((row: any) => ({ id: row.id, state: row.state, reason: row.reason, hasFile: Boolean(String(row.filePath || "").trim()) })),
  });
  throw new Error(`video generation timeout: ${videoIds.join(",")}`);
}

async function generateVideos(scriptId: number) {
  const project = await getProject();
  const refs = await buildTrackRefs(scriptId);
  let tracks = await u.db("o_videoTrack").where({ projectId: PROJECT_ID, scriptId }).orderBy("id", "asc");
  let targets = refs.filter((ref) => {
    const track = tracks.find((item: any) => item.id === ref.trackId);
    return track && String(track.prompt || "").trim() && !track.videoId;
  });

  for (let attempt = 1; attempt <= 2 && targets.length; attempt++) {
    await appendLog("video_start_round", { scriptId, attempt, count: targets.length });
    for (let index = 0; index < targets.length; index += VIDEO_CONCURRENCY) {
      const batch = targets.slice(index, index + VIDEO_CONCURRENCY);
      const latestTracks = await u.db("o_videoTrack").whereIn(
        "id",
        batch.map((item) => item.trackId),
      );
      const payload = batch
        .map((target) => {
          const track = latestTracks.find((item: any) => item.id === target.trackId);
          if (!track?.prompt) return null;
          return {
            trackId: target.trackId,
            uploadData: target.uploadData,
            prompt: track.prompt,
            duration: Number(track.duration || target.storyboard.duration || 10),
          };
        })
        .filter(Boolean);
      if (!payload.length) continue;
      await appendLog("video_start_batch", { scriptId, index, count: payload.length });
      const result = await postApi("/api/production/workbench/batchGenerateVideo", {
        projectId: PROJECT_ID,
        scriptId,
        trackData: payload,
        model: project.videoModel,
        mode: project.mode,
        resolution: VIDEO_RESOLUTION,
        audio: VIDEO_AUDIO,
      });
      const created = (result?.data || []) as { videoId: number; trackId: number }[];
      const rows = await waitForVideos(
        created.map((item) => item.videoId),
        Math.max(30 * 60 * 1000, created.length * 15 * 60 * 1000),
      );
      for (const item of created) {
        const video = rows.find((row: any) => row.id === item.videoId);
        if (video?.state === "生成成功" && String(video.filePath || "").trim()) {
          await postApi("/api/production/workbench/selectVideo", { trackId: item.trackId, videoId: item.videoId });
          await appendLog("video_selected", { scriptId, trackId: item.trackId, videoId: item.videoId });
        }
      }
    }
    tracks = await u.db("o_videoTrack").where({ projectId: PROJECT_ID, scriptId }).orderBy("id", "asc");
    targets = refs.filter((ref) => {
      const track = tracks.find((item: any) => item.id === ref.trackId);
      return track && String(track.prompt || "").trim() && !track.videoId;
    });
  }
  if (targets.length) throw new Error(`video generation incomplete for script ${scriptId}: ${targets.length} remaining`);
  return await u.db("o_videoTrack").where({ projectId: PROJECT_ID, scriptId }).orderBy("id", "asc");
}

function ossPathToLocal(filePath: string) {
  const normalized = filePath.replace(/^\/+/, "").replace(/\//g, path.sep);
  return path.join(ROOT, "data", "oss", normalized);
}

async function exportEpisode(scriptId: number) {
  const tracks = await u.db("o_videoTrack").where({ projectId: PROJECT_ID, scriptId }).whereNotNull("videoId");
  if (!tracks.length) throw new Error(`no selected videos for script ${scriptId}`);
  const trackMap = new Map<number, any>();
  tracks.forEach((track: any) => trackMap.set(Number(track.id), track));
  const storyboards = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId }).orderBy("index", "asc");
  const orderedVideoIds = storyboards.map((storyboard: any) => trackMap.get(Number(storyboard.trackId))?.videoId).filter(Boolean);
  const videos = orderedVideoIds.length ? await u.db("o_video").whereIn("id", orderedVideoIds) : [];
  const videoMap = new Map<number, any>();
  videos.forEach((video: any) => videoMap.set(Number(video.id), video));
  const files: string[] = orderedVideoIds
    .map((videoId: number) => videoMap.get(videoId))
    .filter((video: any) => video?.state === "生成成功" && video.filePath)
    .map((video: any) => ossPathToLocal(video.filePath))
    .filter((filePath: string) => fsSync.existsSync(filePath));

  if (!files.length) throw new Error(`no successful video files for script ${scriptId}`);
  const ep = String(scriptId).padStart(2, "0");
  const listPath = path.join(EXPORT_DIR, `lianzong_EP${ep}_${RUN_ID}_concat.txt`);
  const outputPath = path.join(EXPORT_DIR, `lianzong_EP${ep}_complete_${files.length}shots_${RUN_ID}.mp4`);
  const listContent = files.map((filePath) => `file '${filePath.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n");
  await fs.writeFile(listPath, listContent, "utf-8");

  const concat = spawnSync("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", outputPath], {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 20,
  });
  if (concat.status !== 0) {
    await appendLog("ffmpeg_concat_copy_failed", { scriptId, stderr: concat.stderr.slice(-2000) });
    const reencode = spawnSync(
      "ffmpeg",
      ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", outputPath],
      {
        cwd: ROOT,
        encoding: "utf-8",
        maxBuffer: 1024 * 1024 * 20,
      },
    );
    if (reencode.status !== 0) throw new Error(`ffmpeg export failed: ${reencode.stderr.slice(-2000)}`);
  }
  await appendLog("episode_exported", { scriptId, outputPath, clipCount: files.length });
  return outputPath;
}

async function writeReport(summaries: EpisodeSummary[]) {
  const lines = [
    `# 恋综 EP02-EP10 隔夜生产记录`,
    ``,
    `- Run ID: \`${RUN_ID}\``,
    `- Project ID: \`${PROJECT_ID}\``,
    `- Episodes: \`${EPISODES.join(", ")}\``,
    `- Started/updated: \`${nowIso()}\``,
    `- Log: \`${LOG_PATH}\``,
    `- Status: \`${STATUS_PATH}\``,
    ``,
    `## 策略`,
    ``,
    `按生产 Agent 链路执行：导演规划 -> 分镜表 -> 分镜面板/素材绑定 -> 分镜图 prompt 修复 -> 分镜图 -> 视频 prompt -> 视频 -> 选择成功视频 -> 按分镜顺序导出。`,
    ``,
    `并发控制：图片 ${IMAGE_CONCURRENCY}，视频 prompt ${PROMPT_CONCURRENCY}，视频 ${VIDEO_CONCURRENCY}。`,
    ``,
    `## 结果`,
    ``,
    `| 剧集 | 状态 | 分镜 | 图片 | 视频Prompt | 视频 | 导出 | 错误 |`,
    `|---:|---|---:|---:|---:|---:|---|---|`,
    ...summaries.map((item) =>
      [
        item.scriptId,
        item.status,
        item.storyboardCount ?? "",
        item.imageDone ?? "",
        item.promptDone ?? "",
        item.videoDone ?? "",
        item.exportPath ? `\`${item.exportPath}\`` : "",
        item.error ? item.error.replace(/\|/g, "/") : "",
      ].join(" | ").replace(/^/, "| ").replace(/$/, " |"),
    ),
    ``,
  ];
  await fs.writeFile(REPORT_PATH, lines.join("\n"), "utf-8");
}

async function processEpisode(scriptId: number, summaries: EpisodeSummary[]) {
  const script = await getScript(scriptId);
  const summary: EpisodeSummary = { scriptId, name: script.name, status: "running" };
  summaries.push(summary);
  await writeStatus(summaries, { scriptId, stage: "start" });
  await appendLog("episode_start", { scriptId, name: script.name });

  const assets = await getEpisodeAssets(scriptId);
  let { data } = await getWorkData(scriptId);
  data.script = data.script || script.content;
  data.assets = Array.isArray(data.assets) && data.assets.length ? data.assets : assets;
  data.workbench = data.workbench || { videoList: [] };

  const existingStoryboards = await u.db("o_storyboard").where({ projectId: PROJECT_ID, scriptId });
  if (!existingStoryboards.length) {
    if (!String(data.scriptPlan || "").trim()) {
      await writeStatus(summaries, { scriptId, stage: "director_plan" });
      data.scriptPlan = await retry(
        `scriptPlan:${scriptId}`,
        () =>
          withAbortTimeout(
            `scriptPlan:${scriptId}`,
            TEXT_MODEL_TIMEOUT_MS,
            (signal) => generateScriptPlan(script, signal),
            TEXT_MODEL_HEARTBEAT_MS,
          ),
        3,
      );
      summary.scriptPlanLength = data.scriptPlan.length;
      await saveWorkData(scriptId, data);
      await appendLog("script_plan_saved", { scriptId, length: data.scriptPlan.length });
    }

    if (!String(data.storyboardTable || "").trim()) {
      await writeStatus(summaries, { scriptId, stage: "storyboard_table" });
      data.storyboardTable = await retry(
        `storyboardTable:${scriptId}`,
        () =>
          withAbortTimeout(
            `storyboardTable:${scriptId}`,
            TEXT_MODEL_TIMEOUT_MS,
            (signal) => generateStoryboardTable(script, data.assets, data.scriptPlan, signal),
            TEXT_MODEL_HEARTBEAT_MS,
          ),
        3,
      );
      summary.storyboardTableLength = data.storyboardTable.length;
      await saveWorkData(scriptId, data);
      await appendLog("storyboard_table_saved", { scriptId, length: data.storyboardTable.length });
    }

    const panelItems = parseStoryboardTable(data.storyboardTable);
    if (!panelItems.length) throw new Error("storyboard table parsed zero panel items");
    const inserted = await insertStoryboards(scriptId, panelItems);
    data.storyboard = inserted.map((item: any) => ({
      prompt: "",
      duration: Number(item.duration),
      track: String(item.track),
      state: "未生成",
      src: "",
      videoDesc: item.videoDesc,
      shouldGenerateImage: 1,
      associateAssetsIds: item.associateAssetsIds || [],
      id: item.id,
      trackId: item.trackId,
    }));
    await saveWorkData(scriptId, data);
    await appendLog("storyboards_inserted", { scriptId, count: inserted.length });
  } else {
    await appendLog("storyboards_existing_skip_generation", { scriptId, count: existingStoryboards.length });
  }

  await writeStatus(summaries, { scriptId, stage: "repair_prompts" });
  await repairPrompts(scriptId);

  await writeStatus(summaries, { scriptId, stage: "generate_images" });
  const imageRows = await generateImagesResumable(scriptId);
  summary.storyboardCount = imageRows.length;
  summary.imageDone = imageRows.filter((row: any) => row.state === "已完成" && String(row.filePath || "").trim()).length;

  await writeStatus(summaries, { scriptId, stage: "video_prompts" });
  const promptRows = await generateVideoPrompts(scriptId);
  summary.promptDone = promptRows.filter((row: any) => row.state === "已完成" && String(row.prompt || "").trim()).length;

  await writeStatus(summaries, { scriptId, stage: "videos" });
  const videoRows = await generateVideos(scriptId);
  summary.videoDone = videoRows.filter((row: any) => row.videoId).length;

  await writeStatus(summaries, { scriptId, stage: "export" });
  summary.exportPath = await exportEpisode(scriptId);
  summary.status = "completed";
  await appendLog("episode_completed", { scriptId, exportPath: summary.exportPath });
  await writeStatus(summaries, { scriptId, stage: "completed" });
}

async function main() {
  await ensureDirs();
  await appendLog("runner_start", {
    runId: RUN_ID,
    projectId: PROJECT_ID,
    episodes: EPISODES,
    imageConcurrency: IMAGE_CONCURRENCY,
    promptConcurrency: PROMPT_CONCURRENCY,
    videoConcurrency: VIDEO_CONCURRENCY,
  });
  await backupDb();
  await loginApi();
  const summaries: EpisodeSummary[] = [];
  for (const scriptId of EPISODES) {
    try {
      await processEpisode(scriptId, summaries);
    } catch (error) {
      const existing = summaries.find((item) => item.scriptId === scriptId);
      if (existing) {
        existing.status = "failed";
        existing.error = getErrorMessage(error);
      } else {
        summaries.push({ scriptId, name: "", status: "failed", error: getErrorMessage(error) });
      }
      await appendLog("episode_failed", { scriptId, error: getErrorMessage(error) });
      await writeStatus(summaries, { scriptId, stage: "failed" });
    } finally {
      await writeReport(summaries);
    }
  }
  await writeReport(summaries);
  await appendLog("runner_finished", {
    completed: summaries.filter((item) => item.status === "completed").length,
    failed: summaries.filter((item) => item.status === "failed").length,
    reportPath: REPORT_PATH,
  });
  await u.db.destroy?.();
}

main()
  .then(() => process.exit(0))
  .catch(async (error) => {
    await appendLog("runner_crashed", { error: getErrorMessage(error) }).catch(() => undefined);
    await u.db.destroy?.();
    process.exit(1);
  });
