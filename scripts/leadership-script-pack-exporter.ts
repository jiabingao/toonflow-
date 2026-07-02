import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import os from "os";
import mod from "../src/utils";
import ResTool from "../src/socket/resTool";
import { runDecisionAI } from "../src/agents/productionAgent/index";

const u = (mod as any).default ?? (mod as any);

type Chapter = {
  index: number;
  chapterNo: string;
  title: string;
  start: number;
  end: number;
  script: string;
};

type ChapterState = {
  index: number;
  chapterNo: string;
  title: string;
  status: "pending" | "running" | "completed" | "failed" | "script_only";
  scriptPath?: string;
  directorPlanPath?: string;
  storyboardTablePath?: string;
  reviewReportPath?: string;
  reviewGrade?: string;
  reviewSummary?: string;
  reviewRepairAttempts?: number;
  reviewTargetGrade?: string;
  reviewRepairStatus?: string;
  error?: string;
  updatedAt?: string;
};

type FlowDataLike = {
  script: string;
  scriptPlan: string;
  assets: any[];
  storyboardTable: string;
  storyboard: any[];
  workbench?: { videoList: any[] };
};

const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const OUTPUT_ROOT = process.env.TOONFLOW_LEADERSHIP_OUTPUT_ROOT || "D:\\ToonflowExports\\lianzong-leadership-script-pack";
const RUN_ID = process.env.TOONFLOW_LEADERSHIP_RUN_ID || `leadership-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}`;
const OUTPUT_DIR = path.join(OUTPUT_ROOT, RUN_ID);
const CHAPTER_DIR = path.join(OUTPUT_DIR, "chapters");
const LOG_DIR = path.join(OUTPUT_DIR, "logs");
const LOG_PATH = path.join(LOG_DIR, `leadership-script-pack-${RUN_ID}.jsonl`);
const STATUS_PATH = path.join(OUTPUT_DIR, "status.json");
const HTML_PATH = path.join(OUTPUT_DIR, "index.html");
const MANIFEST_PATH = path.join(OUTPUT_DIR, "manifest.json");
const LATEST_RUN_PATH = path.join(OUTPUT_ROOT, "latest-run.json");
const AI_CHAPTER_SPEC = process.env.TOONFLOW_LEADERSHIP_AI_CHAPTERS || "1-176";
const EXPORT_CHAPTER_SPEC = process.env.TOONFLOW_LEADERSHIP_EXPORT_CHAPTERS || "all";
const CONCURRENCY = Math.max(1, Number(process.env.TOONFLOW_LEADERSHIP_CONCURRENCY || 3));
const TEXT_TIMEOUT_MS = Number(process.env.TOONFLOW_TEXT_MODEL_TIMEOUT_MS || 18 * 60 * 1000);
const HEARTBEAT_MS = Number(process.env.TOONFLOW_TEXT_MODEL_HEARTBEAT_MS || 60 * 1000);
const PREPARE_ONLY = process.env.TOONFLOW_LEADERSHIP_PREPARE_ONLY === "1";
const REVIEW_ENABLED = process.env.TOONFLOW_LEADERSHIP_REVIEW !== "0";
const REVIEW_TARGET_GRADE = (process.env.TOONFLOW_LEADERSHIP_REVIEW_TARGET || "B").trim().toUpperCase();
const REVIEW_REPAIR_ENABLED = REVIEW_ENABLED && process.env.TOONFLOW_LEADERSHIP_REPAIR === "1";
const REVIEW_REPAIR_MAX_ATTEMPTS = Math.max(0, Number(process.env.TOONFLOW_LEADERSHIP_REPAIR_MAX_ATTEMPTS || 2));

let latestStates: ChapterState[] = [];
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

function nowIso() {
  return new Date().toISOString();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function msToSeconds(ms: number) {
  return Math.round(ms / 1000);
}

async function ensureDirs() {
  await fs.mkdir(LOG_DIR, { recursive: true });
  await fs.mkdir(CHAPTER_DIR, { recursive: true });
  await fs.mkdir(OUTPUT_ROOT, { recursive: true });
}

async function appendLog(event: string, data: Record<string, unknown> = {}) {
  const line = JSON.stringify({ ts: nowIso(), event, ...data });
  await fs.appendFile(LOG_PATH, `${line}\n`, "utf-8");
  console.log(line);
}

function discoverNovelPath() {
  const fromEnv = process.env.NOVEL_TXT || process.env.TOONFLOW_NOVEL_TXT;
  if (fromEnv && fsSync.existsSync(fromEnv)) return fromEnv;
  const downloads = path.join(os.homedir(), "Downloads");
  const candidates = fsSync
    .readdirSync(downloads)
    .filter((name) => name.endsWith(".txt") && (name.includes("1-411") || name.includes("恋综") || name.includes("小鲜肉")))
    .map((name) => path.join(downloads, name));
  const found = candidates.find((file) => fsSync.existsSync(file));
  if (!found) throw new Error("novel txt not found; set NOVEL_TXT to the source file path");
  return found;
}

function parseChapters(text: string): Chapter[] {
  const clean = text.replace(/^\uFEFF/, "");
  const headers: { chapterNo: string; title: string; start: number }[] = [];
  const re = /^第([^\s章]+)章\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(clean))) {
    headers.push({ chapterNo: match[1], title: match[2].trim(), start: match.index });
  }
  if (!headers.length) throw new Error("no chapter headers found");
  return headers.map((header, index) => {
    const end = headers[index + 1]?.start ?? clean.length;
    return {
      index: index + 1,
      chapterNo: header.chapterNo,
      title: header.title,
      start: header.start,
      end,
      script: clean.slice(header.start, end).trim(),
    };
  });
}

function parseNumberSpec(spec: string, max: number) {
  if (spec.trim().toLowerCase() === "all") return new Set(Array.from({ length: max }, (_, index) => index + 1));
  const out = new Set<number>();
  for (const raw of spec.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      for (let i = Math.max(1, start); i <= Math.min(max, end); i++) out.add(i);
      continue;
    }
    const value = Number(part);
    if (Number.isFinite(value) && value >= 1 && value <= max) out.add(value);
  }
  return out;
}

function chapterFolder(index: number) {
  return path.join(CHAPTER_DIR, String(index).padStart(3, "0"));
}

function chapterPaths(index: number) {
  const dir = chapterFolder(index);
  return {
    dir,
    meta: path.join(dir, "chapter.json"),
    script: path.join(dir, "script.txt"),
    directorPlan: path.join(dir, "director-plan.md"),
    storyboardTable: path.join(dir, "storyboard-table.md"),
    reviewReport: path.join(dir, "review-report.md"),
    reviewRepairMeta: path.join(dir, "review-repair-meta.json"),
    reviewRetryDir: path.join(dir, "review-retries"),
    error: path.join(dir, "error.json"),
  };
}

function stripXmlTag(text: string, tag: string) {
  const cleaned = text.replace(/```(?:xml|html|markdown|md)?/gi, "").replace(/```/g, "").trim();
  const match = cleaned.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return (match ? match[1] : cleaned).trim();
}

function pickStageOutput(result: { text?: string; flowData?: Record<string, unknown> }, tag: string, key: string) {
  const flowValue = typeof result.flowData?.[key] === "string" ? String(result.flowData[key]).trim() : "";
  if (flowValue) return flowValue;
  return stripXmlTag(result.text || "", tag);
}

function cleanMarkdownOutput(text: string) {
  return text.replace(/```(?:markdown|md)?/gi, "").replace(/```/g, "").trim();
}

function normalizeReviewReport(text: string) {
  const cleaned = cleanMarkdownOutput(text);
  const markers = [...cleaned.matchAll(/^#\s*审核报告/mg)].map((match) => match.index ?? -1).filter((index) => index >= 0);
  if (markers.length > 1) return cleaned.slice(markers[markers.length - 1]).trim();
  return cleaned;
}

function extractReviewGrade(report: string) {
  const plain = report.replace(/\*/g, "");
  const match =
    plain.match(/评分[：:]\s*([ABCD])\b/i) ||
    plain.match(/总评[\s\S]{0,120}?([ABCD])\s*[—-]\s*(?:可直接使用|小修后可用|需较大修改|建议重做)/i);
  return match?.[1]?.toUpperCase();
}

function extractReviewSummary(report: string) {
  const plain = report.replace(/\*/g, "");
  const match = plain.match(/概要[：:]\s*([^\n]+)/);
  return match?.[1]?.trim();
}

const GRADE_SCORE: Record<string, number> = { A: 4, B: 3, C: 2, D: 1, UNKNOWN: 0 };

function normalizeGrade(grade?: string) {
  const value = (grade || "").trim().toUpperCase();
  return value && GRADE_SCORE[value] != null ? value : "UNKNOWN";
}

function reviewMeetsTarget(grade?: string) {
  return GRADE_SCORE[normalizeGrade(grade)] >= GRADE_SCORE[normalizeGrade(REVIEW_TARGET_GRADE)];
}

type ReviewRepairMeta = {
  targetGrade: string;
  maxAttempts: number;
  status?: string;
  updatedAt?: string;
  attempts: Array<{
    attempt: number;
    beforeGrade: string;
    afterGrade?: string;
    storyboardBackupPath?: string;
    reviewBackupPath?: string;
    repairedStoryboardPath?: string;
    repairedReviewPath?: string;
    updatedAt: string;
  }>;
};

function readJsonIfExists<T>(filePath: string, fallback: T): T {
  if (!fsSync.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fsSync.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function readReviewRepairMeta(paths: ReturnType<typeof chapterPaths>): ReviewRepairMeta {
  return readJsonIfExists<ReviewRepairMeta>(paths.reviewRepairMeta, {
    targetGrade: REVIEW_TARGET_GRADE,
    maxAttempts: REVIEW_REPAIR_MAX_ATTEMPTS,
    attempts: [],
  });
}

async function writeReviewRepairMeta(paths: ReturnType<typeof chapterPaths>, meta: ReviewRepairMeta) {
  await fs.writeFile(
    paths.reviewRepairMeta,
    JSON.stringify({ ...meta, targetGrade: REVIEW_TARGET_GRADE, maxAttempts: REVIEW_REPAIR_MAX_ATTEMPTS, updatedAt: nowIso() }, null, 2),
    "utf-8",
  );
}

class BatchProductionSocket {
  public flowData: FlowDataLike;
  public capturedText = "";
  public events: { event: string; payload: any }[] = [];

  constructor(flowData: FlowDataLike) {
    this.flowData = flowData;
  }

  emit(event: string, payload?: any, callback?: (value: any) => void) {
    this.events.push({ event, payload });
    if (event === "getFlowData") {
      callback?.(this.flowData);
      return true;
    }
    if (event === "syncFlowData" && payload?.key) {
      this.flowData = { ...this.flowData, [payload.key]: payload.value };
      return true;
    }
    if (event === "content:update" && payload?.type === "text" && payload?.strategy === "append" && typeof payload.data === "string") {
      this.capturedText += payload.data;
      return true;
    }
    if (typeof callback === "function") callback({ ok: false, message: `batch socket ignored event: ${event}` });
    return true;
  }
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function readIfExists(filePath: string) {
  return fsSync.existsSync(filePath) ? fsSync.readFileSync(filePath, "utf-8") : "";
}

async function getAssets() {
  const rows = await u.db("o_assets").where({ projectId: PROJECT_ID }).orderBy("id", "asc");
  return rows.map((asset: any) => ({
    id: asset.id,
    name: asset.name,
    type: asset.type,
    prompt: asset.prompt || "",
    describe: asset.describe || "",
    imageId: asset.imageId || undefined,
  }));
}

async function getExistingWorkData(chapterIndex: number) {
  const row = await u.db("o_agentWorkData").where({ projectId: PROJECT_ID, episodesId: chapterIndex, key: "productionAgent" }).first();
  if (!row?.data) return {};
  try {
    return JSON.parse(row.data);
  } catch {
    return {};
  }
}

async function writeStatus(states: ChapterState[], current: Record<string, unknown> = {}) {
  latestStates = states;
  const counts = states.reduce(
    (acc, state) => {
      acc[state.status] = (acc[state.status] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );
  const payload = {
    runId: RUN_ID,
    projectId: PROJECT_ID,
    outputDir: OUTPUT_DIR,
    htmlPath: HTML_PATH,
    aiChapterSpec: AI_CHAPTER_SPEC,
    exportChapterSpec: EXPORT_CHAPTER_SPEC,
    concurrency: CONCURRENCY,
    updatedAt: nowIso(),
    current,
    counts,
    reviewEnabled: REVIEW_ENABLED,
    reviewGrades: states.reduce(
      (acc, state) => {
        if (state.reviewGrade) acc[state.reviewGrade] = (acc[state.reviewGrade] || 0) + 1;
        return acc;
      },
      {} as Record<string, number>,
    ),
    reviewTargetGrade: REVIEW_TARGET_GRADE,
    reviewRepairEnabled: REVIEW_REPAIR_ENABLED,
    reviewRepairMaxAttempts: REVIEW_REPAIR_MAX_ATTEMPTS,
    states,
  };
  await fs.writeFile(STATUS_PATH, JSON.stringify(payload, null, 2), "utf-8");
  await fs.writeFile(
    LATEST_RUN_PATH,
    JSON.stringify({ runId: RUN_ID, outputDir: OUTPUT_DIR, statusPath: STATUS_PATH, htmlPath: HTML_PATH, updatedAt: nowIso() }, null, 2),
    "utf-8",
  );
}

async function withAbortTimeout<T>(label: string, timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>) {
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
      appendLog("operation_timeout_abort", { label, elapsedSeconds, timeoutSeconds: msToSeconds(timeoutMs) }).catch(() => undefined);
      reject(new Error(message));
    }, timeoutMs);
  });
  await appendLog("operation_start", { label, timeoutSeconds: msToSeconds(timeoutMs) });
  try {
    const result = await Promise.race([fn(controller.signal), timeoutPromise]);
    await appendLog("operation_done", { label, elapsedSeconds: msToSeconds(Date.now() - started) });
    return result;
  } catch (error) {
    if (timedOut || controller.signal.aborted) throw new Error(`${label} timed out after ${msToSeconds(Date.now() - started)}s`);
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function retry<T>(label: string, fn: () => Promise<T>, attempts = 3) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await appendLog(attempt === 1 ? "attempt_start" : "retry", { label, attempt, attempts });
      return await fn();
    } catch (error) {
      lastError = error;
      await appendLog("attempt_failed", { label, attempt, error: error instanceof Error ? error.message : String(error) });
      if (attempt < attempts) await sleep(3000 * attempt);
    }
  }
  throw lastError;
}

async function runProductionDecisionStage(chapter: Chapter, flowData: FlowDataLike, prompt: string, label: string, signal: AbortSignal) {
  const socket = new BatchProductionSocket(flowData);
  const resTool = new ResTool(socket as any, { projectId: PROJECT_ID, scriptId: chapter.index });
  const msg = resTool.newMessage("assistant", "视频策划");
  const started = Date.now();
  const progressTimer = setInterval(() => {
    const lastEvent = socket.events.length ? socket.events[socket.events.length - 1].event : null;
    const elapsedSeconds = msToSeconds(Date.now() - started);
    appendLog("production_decision_stage_waiting", {
      index: chapter.index,
      label,
      elapsedSeconds,
      capturedTextLength: socket.capturedText.length,
      emittedEvents: socket.events.length,
      lastEvent,
    }).catch(() => undefined);
    writeStatus(latestStates, {
      chapter: chapter.index,
      stage: label,
      elapsedSeconds,
      capturedTextLength: socket.capturedText.length,
      emittedEvents: socket.events.length,
      lastEvent,
    }).catch(() => undefined);
  }, 30 * 1000);
  await appendLog("production_decision_stage_start", { index: chapter.index, label });
  try {
    await runDecisionAI({
      socket: socket as any,
      isolationKey: `${RUN_ID}:chapter:${chapter.index}:${label}`,
      text: prompt,
      abortSignal: signal,
      resTool,
      msg,
      thinkConfig: { think: false, thinlLevel: 0 },
    });
  } finally {
    clearInterval(progressTimer);
  }
  await appendLog("production_decision_stage_done", {
    index: chapter.index,
    label,
    elapsedSeconds: msToSeconds(Date.now() - started),
    capturedTextLength: socket.capturedText.length,
    emittedEvents: socket.events.length,
  });
  return { text: socket.capturedText, flowData: socket.flowData, events: socket.events };
}

async function generateDirectorPlan(chapter: Chapter, assets: any[], signal: AbortSignal) {
  const flowData: FlowDataLike = {
    script: chapter.script,
    scriptPlan: "",
    assets,
    storyboardTable: "",
    storyboard: [],
    workbench: { videoList: [] },
  };
  const result = await runProductionDecisionStage(
    chapter,
    flowData,
    [
      `当前任务：为第${chapter.chapterNo}章《${chapter.title}》执行生产 Agent 阶段：导演规划。`,
      "必须通过决策层派发 run_sub_agent_director_plan。",
      "只生成 scriptPlan，不要衍生资产、不要生成资产图、不要生成分镜表、不要写分镜面板、不要生图、不要生视频。",
      "完成后停止。",
    ].join("\n"),
    "director_plan",
    signal,
  );
  return pickStageOutput(result, "scriptPlan", "scriptPlan");
}

async function generateStoryboardTable(chapter: Chapter, assets: any[], scriptPlan: string, signal: AbortSignal) {
  const slimAssets = assets.map((asset) => ({
    id: asset.id,
    name: asset.name,
    type: asset.type,
    describe: String(asset.describe || asset.prompt || "").slice(0, 240),
    imageId: asset.imageId,
  }));
  const flowData: FlowDataLike = {
    script: chapter.script,
    scriptPlan,
    assets: slimAssets,
    storyboardTable: "",
    storyboard: [],
    workbench: { videoList: [] },
  };
  const result = await runProductionDecisionStage(
    chapter,
    flowData,
    [
      `当前任务：为第${chapter.chapterNo}章《${chapter.title}》执行生产 Agent 阶段：构建分镜表。`,
      "必须通过决策层派发 run_sub_agent_storyboard_table。",
      "读取当前工作区 script、assets、scriptPlan，生成完整 storyboardTable。",
      "必须保持剧情、台词、弹幕/观众反应按原文顺序完整覆盖。",
      "只生成分镜表，不要写分镜面板、不要生成分镜图、不要生成视频 prompt、不要生视频。",
      "完成后停止。",
    ].join("\n"),
    "storyboard_table",
    signal,
  );
  return pickStageOutput(result, "storyboardTable", "storyboardTable");
}

async function generateStoryboardReview(chapter: Chapter, assets: any[], scriptPlan: string, storyboardTable: string, signal: AbortSignal) {
  const slimAssets = assets.map((asset) => ({
    id: asset.id,
    name: asset.name,
    type: asset.type,
    describe: String(asset.describe || asset.prompt || "").slice(0, 240),
    imageId: asset.imageId,
  }));
  const flowData: FlowDataLike = {
    script: chapter.script,
    scriptPlan,
    assets: slimAssets,
    storyboardTable,
    storyboard: [],
    workbench: { videoList: [] },
  };
  const result = await runProductionDecisionStage(
    chapter,
    flowData,
    [
      `当前任务：为第${chapter.chapterNo}章《${chapter.title}》执行生产 Agent 质量门：分镜表审核。`,
      "必须通过决策层派发 run_sub_agent_supervision。",
      "审核对象：分镜表审核 / review storyboard。",
      "只输出审核报告，必须包含评分A/B/C/D、问题清单、修改建议；不要修改分镜表。",
      "完成后停止。",
    ].join("\n"),
    "storyboard_review",
    signal,
  );
  return normalizeReviewReport(result.text || "");
}

async function generateStoryboardRepair(
  chapter: Chapter,
  assets: any[],
  scriptPlan: string,
  storyboardTable: string,
  reviewReport: string,
  attempt: number,
  signal: AbortSignal,
) {
  const slimAssets = assets.map((asset) => ({
    id: asset.id,
    name: asset.name,
    type: asset.type,
    describe: String(asset.describe || asset.prompt || "").slice(0, 240),
    imageId: asset.imageId,
  }));
  const flowData: FlowDataLike = {
    script: chapter.script,
    scriptPlan,
    assets: slimAssets,
    storyboardTable,
    storyboard: [],
    workbench: { videoList: [] },
  };
  const result = await runProductionDecisionStage(
    chapter,
    flowData,
    [
      `当前任务：为第${chapter.chapterNo}章《${chapter.title}》执行生产 Agent 阶段：修复分镜表，第${attempt}轮。`,
      "必须通过决策层派发 run_sub_agent_storyboard_table。",
      "这是完整修复，不是断点续写，不是追加；必须输出修复后的完整 storyboardTable。",
      `目标：监督层复审评分至少达到 ${REVIEW_TARGET_GRADE}。`,
      "修复依据如下：",
      reviewReport.slice(0, 8000),
      "完成后停止；不要写分镜面板、不要生图、不要生视频。",
    ].join("\n"),
    `storyboard_repair_${attempt}`,
    signal,
  );
  return pickStageOutput(result, "storyboardTable", "storyboardTable");
}

async function renderHtml(chapters: Chapter[], aiTargets: Set<number>, states: ChapterState[]) {
  const stateMap = new Map(states.map((state) => [state.index, state]));
  const toc = chapters
    .map((chapter) => {
      const state = stateMap.get(chapter.index);
      const label = state?.status || "pending";
      return `<a class="toc-item ${label}" href="#ch-${chapter.index}"><span>${chapter.index}. ${escapeHtml(chapter.title)}</span><em>${label}</em></a>`;
    })
    .join("\n");
  const sections = chapters
    .map((chapter) => {
      const paths = chapterPaths(chapter.index);
      const state = stateMap.get(chapter.index);
      const plan = readIfExists(paths.directorPlan);
      const table = readIfExists(paths.storyboardTable);
      const review = readIfExists(paths.reviewReport);
      const err = readIfExists(paths.error);
      const shouldAi = aiTargets.has(chapter.index);
      const grade = state?.reviewGrade || extractReviewGrade(review);
      return `<section id="ch-${chapter.index}" class="chapter ${state?.status || "pending"}">
  <h2>第${escapeHtml(chapter.chapterNo)}章 ${escapeHtml(chapter.title)}</h2>
  <div class="meta">
    <span>序号：${chapter.index}</span>
    <span>AI处理：${shouldAi ? "已纳入" : "未纳入本轮"}</span>
    <span>状态：${escapeHtml(state?.status || "pending")}</span>
    ${shouldAi && REVIEW_ENABLED ? `<span class="grade grade-${escapeHtml(grade || "pending")}">审核：${escapeHtml(grade || "待审核")}</span>` : ""}
    ${
      shouldAi && REVIEW_REPAIR_ENABLED
        ? `<span>目标：≥${escapeHtml(REVIEW_TARGET_GRADE)}</span><span>修复轮数：${state?.reviewRepairAttempts ?? 0}/${REVIEW_REPAIR_MAX_ATTEMPTS}</span>`
        : ""
    }
  </div>
  ${state?.reviewSummary ? `<div class="review-summary">审核概要：${escapeHtml(state.reviewSummary)}</div>` : ""}
  ${state?.reviewRepairStatus ? `<div class="review-summary">自动修复：${escapeHtml(state.reviewRepairStatus)}</div>` : ""}
  ${state?.error ? `<div class="error">错误：${escapeHtml(state.error)}</div>` : ""}
  <details open>
    <summary>原文章节剧本</summary>
    <pre>${escapeHtml(chapter.script)}</pre>
  </details>
  <details ${plan ? "open" : ""}>
    <summary>导演计划</summary>
    ${plan ? `<pre>${escapeHtml(plan)}</pre>` : `<p class="empty">本轮尚未生成。</p>`}
  </details>
  <details ${table ? "open" : ""}>
    <summary>分镜表</summary>
    ${table ? `<pre>${escapeHtml(table)}</pre>` : `<p class="empty">本轮尚未生成。</p>`}
  </details>
  ${
    shouldAi && REVIEW_ENABLED
      ? `<details ${review ? "open" : ""}>
    <summary>监督层审核报告</summary>
    ${review ? `<pre>${escapeHtml(review)}</pre>` : `<p class="empty">分镜表生成后自动审核，尚未完成。</p>`}
  </details>`
      : ""
  }
  ${err ? `<details><summary>错误详情</summary><pre>${escapeHtml(err)}</pre></details>` : ""}
</section>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>恋综小说领导审阅包 - 剧本/导演计划/分镜表</title>
<style>
body{margin:0;font-family:"Microsoft YaHei",Arial,sans-serif;background:#f6f7f9;color:#1f2937;}
header{position:sticky;top:0;z-index:3;background:#111827;color:white;padding:14px 22px;display:flex;gap:18px;align-items:center;box-shadow:0 2px 10px rgba(0,0,0,.18);}
header h1{font-size:18px;margin:0;white-space:nowrap;}
header input{flex:1;max-width:520px;border:0;border-radius:6px;padding:9px 12px;font-size:14px;}
.layout{display:grid;grid-template-columns:320px minmax(0,1fr);min-height:calc(100vh - 58px);}
nav{position:sticky;top:58px;align-self:start;height:calc(100vh - 58px);overflow:auto;background:#fff;border-right:1px solid #e5e7eb;padding:12px;}
.toc-item{display:flex;justify-content:space-between;gap:8px;padding:7px 8px;border-radius:6px;color:#374151;text-decoration:none;font-size:13px;line-height:1.35;}
.toc-item:hover{background:#eef2ff;}
.toc-item em{font-style:normal;color:#6b7280;font-size:12px;white-space:nowrap;}
.toc-item.completed em{color:#047857}.toc-item.failed em{color:#b91c1c}.toc-item.running em{color:#1d4ed8}.toc-item.script_only em{color:#92400e}
main{padding:22px;max-width:1180px;}
.summary{background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin-bottom:18px;}
.summary p{margin:5px 0;color:#4b5563;}
.grade{font-weight:700}.grade-A{background:#ecfdf5!important;color:#047857!important}.grade-B{background:#eff6ff!important;color:#1d4ed8!important}.grade-C{background:#fffbeb!important;color:#b45309!important}.grade-D{background:#fef2f2!important;color:#b91c1c!important}
.review-summary{background:#f8fafc;border-left:4px solid #64748b;border-radius:4px;padding:9px 11px;margin:8px 0 10px;color:#334155;}
.chapter{background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:16px;margin-bottom:18px;}
.chapter h2{font-size:20px;margin:0 0 8px;}
.meta{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;}
.meta span{background:#f3f4f6;border-radius:999px;padding:4px 9px;color:#4b5563;font-size:12px;}
details{border-top:1px solid #edf0f3;padding-top:10px;margin-top:10px;}
summary{cursor:pointer;font-weight:700;color:#111827;}
pre{white-space:pre-wrap;word-break:break-word;line-height:1.68;background:#fafafa;border:1px solid #eceff3;border-radius:6px;padding:12px;overflow:auto;}
.empty{color:#6b7280;background:#fafafa;border:1px dashed #d1d5db;border-radius:6px;padding:10px;}
.error{background:#fef2f2;color:#991b1b;border:1px solid #fecaca;border-radius:6px;padding:10px;margin:8px 0;}
mark{background:#fde68a;padding:0 2px;}
@media(max-width:900px){.layout{grid-template-columns:1fr}nav{position:relative;top:0;height:280px}.toc-item{font-size:12px}main{padding:14px}header{flex-wrap:wrap}header input{max-width:none;width:100%;}}
</style>
</head>
<body>
<header>
  <h1>恋综小说领导审阅包</h1>
  <input id="search" placeholder="搜索章节标题或正文关键词" />
</header>
<div class="layout">
<nav id="toc">${toc}</nav>
<main>
<div class="summary">
  <p>Run ID：${escapeHtml(RUN_ID)}</p>
  <p>输出目录：${escapeHtml(OUTPUT_DIR)}</p>
  <p>章节总数：${chapters.length}；AI处理范围：${escapeHtml(AI_CHAPTER_SPEC)}；并发：${CONCURRENCY}；监督层审核：${REVIEW_ENABLED ? "开启" : "关闭"}；自动修复：${REVIEW_REPAIR_ENABLED ? `开启，目标≥${escapeHtml(REVIEW_TARGET_GRADE)}，最多${REVIEW_REPAIR_MAX_ATTEMPTS}轮` : "关闭"}</p>
  <p>最后更新：${nowIso()}</p>
</div>
${sections}
</main>
</div>
<script>
const input=document.getElementById('search');
input.addEventListener('input',()=>{const q=input.value.trim().toLowerCase();document.querySelectorAll('.chapter').forEach(sec=>{sec.style.display=!q||sec.innerText.toLowerCase().includes(q)?'block':'none'});document.querySelectorAll('.toc-item').forEach(a=>{a.style.display=!q||a.innerText.toLowerCase().includes(q)?'flex':'none'});});
</script>
</body>
</html>`;
  await fs.writeFile(HTML_PATH, html, "utf-8");
}

async function prepareChapterFiles(chapters: Chapter[], exportTargets: Set<number>, aiTargets: Set<number>) {
  const states: ChapterState[] = [];
  for (const chapter of chapters) {
    if (!exportTargets.has(chapter.index)) continue;
    const paths = chapterPaths(chapter.index);
    await fs.mkdir(paths.dir, { recursive: true });
    await fs.writeFile(paths.script, chapter.script, "utf-8");
    await fs.writeFile(
      paths.meta,
      JSON.stringify({ index: chapter.index, chapterNo: chapter.chapterNo, title: chapter.title, start: chapter.start, end: chapter.end }, null, 2),
      "utf-8",
    );
    const hasPlan = fsSync.existsSync(paths.directorPlan) && fsSync.statSync(paths.directorPlan).size > 20;
    const hasTable = fsSync.existsSync(paths.storyboardTable) && fsSync.statSync(paths.storyboardTable).size > 20;
    const hasReview = fsSync.existsSync(paths.reviewReport) && fsSync.statSync(paths.reviewReport).size > 20;
    const reviewText = hasReview ? readIfExists(paths.reviewReport) : "";
    const reviewGrade = extractReviewGrade(reviewText);
    const repairMeta = readReviewRepairMeta(paths);
    const repairAttempts = repairMeta.attempts.length;
    let status: ChapterState["status"] = "script_only";
    let error: string | undefined;
    if (aiTargets.has(chapter.index)) {
      if (!hasPlan || !hasTable || (REVIEW_ENABLED && !hasReview)) {
        status = "pending";
      } else if (!REVIEW_ENABLED || reviewMeetsTarget(reviewGrade) || !REVIEW_REPAIR_ENABLED) {
        status = "completed";
      } else if (REVIEW_REPAIR_ENABLED && repairAttempts < REVIEW_REPAIR_MAX_ATTEMPTS) {
        status = "pending";
      } else {
        status = "failed";
        error = `审核评分 ${normalizeGrade(reviewGrade)} 未达到目标 ${REVIEW_TARGET_GRADE}，自动修复轮数 ${repairAttempts}/${REVIEW_REPAIR_MAX_ATTEMPTS}`;
      }
    }
    states.push({
      index: chapter.index,
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      status,
      scriptPath: paths.script,
      directorPlanPath: hasPlan ? paths.directorPlan : undefined,
      storyboardTablePath: hasTable ? paths.storyboardTable : undefined,
      reviewReportPath: hasReview ? paths.reviewReport : undefined,
      reviewGrade,
      reviewSummary: extractReviewSummary(reviewText),
      reviewRepairAttempts: repairAttempts,
      reviewTargetGrade: REVIEW_TARGET_GRADE,
      reviewRepairStatus: repairMeta.status,
      error,
      updatedAt: nowIso(),
    });
  }
  return states;
}

async function processChapter(chapter: Chapter, state: ChapterState, assets: any[]) {
  const paths = chapterPaths(chapter.index);
  state.status = "running";
  state.updatedAt = nowIso();
  await writeStatus(latestStates, { chapter: chapter.index, stage: "running" });
  await appendLog("chapter_start", { index: chapter.index, title: chapter.title });

  try {
    const workData = await getExistingWorkData(chapter.index);
    let scriptPlan = readIfExists(paths.directorPlan).trim();
    if (!scriptPlan && typeof workData.scriptPlan === "string" && workData.scriptPlan.trim()) {
      scriptPlan = workData.scriptPlan.trim();
      await fs.writeFile(paths.directorPlan, scriptPlan, "utf-8");
      await appendLog("director_plan_reused_from_db", { index: chapter.index, length: scriptPlan.length });
    }
    if (!scriptPlan) {
      scriptPlan = await retry(`directorPlan:${chapter.index}`, () =>
        withAbortTimeout(`directorPlan:${chapter.index}`, TEXT_TIMEOUT_MS, (signal) => generateDirectorPlan(chapter, assets, signal)),
      );
      await fs.writeFile(paths.directorPlan, scriptPlan, "utf-8");
      await appendLog("director_plan_saved", { index: chapter.index, length: scriptPlan.length });
    }

    let storyboardTable = readIfExists(paths.storyboardTable).trim();
    if (!storyboardTable && typeof workData.storyboardTable === "string" && workData.storyboardTable.trim()) {
      storyboardTable = workData.storyboardTable.trim();
      await fs.writeFile(paths.storyboardTable, storyboardTable, "utf-8");
      await appendLog("storyboard_table_reused_from_db", { index: chapter.index, length: storyboardTable.length });
    }
    if (!storyboardTable) {
      storyboardTable = await retry(`storyboardTable:${chapter.index}`, () =>
        withAbortTimeout(`storyboardTable:${chapter.index}`, TEXT_TIMEOUT_MS, (signal) => generateStoryboardTable(chapter, assets, scriptPlan, signal)),
      );
      await fs.writeFile(paths.storyboardTable, storyboardTable, "utf-8");
      await appendLog("storyboard_table_saved", { index: chapter.index, length: storyboardTable.length });
    }

    let reviewReport = readIfExists(paths.reviewReport).trim();
    if (REVIEW_ENABLED && !reviewReport) {
      reviewReport = await retry(`storyboardReview:${chapter.index}`, () =>
        withAbortTimeout(`storyboardReview:${chapter.index}`, TEXT_TIMEOUT_MS, (signal) =>
          generateStoryboardReview(chapter, assets, scriptPlan, storyboardTable, signal),
        ),
      );
      if (!reviewReport.trim()) throw new Error("storyboard review returned empty report");
      await fs.writeFile(paths.reviewReport, reviewReport, "utf-8");
      await appendLog("storyboard_review_saved", {
        index: chapter.index,
        length: reviewReport.length,
        grade: extractReviewGrade(reviewReport) || "UNKNOWN",
      });
    } else if (REVIEW_ENABLED) {
      await appendLog("storyboard_review_reused", {
        index: chapter.index,
        length: reviewReport.length,
        grade: extractReviewGrade(reviewReport) || "UNKNOWN",
      });
    }

    let reviewGrade = REVIEW_ENABLED && reviewReport ? extractReviewGrade(reviewReport) || "UNKNOWN" : undefined;
    const repairMeta = readReviewRepairMeta(paths);
    if (REVIEW_ENABLED) {
      while (
        REVIEW_REPAIR_ENABLED &&
        !reviewMeetsTarget(reviewGrade) &&
        repairMeta.attempts.length < REVIEW_REPAIR_MAX_ATTEMPTS
      ) {
        const attempt = repairMeta.attempts.length + 1;
        await fs.mkdir(paths.reviewRetryDir, { recursive: true });
        const storyboardBackupPath = path.join(paths.reviewRetryDir, `storyboard-before-attempt-${attempt}.md`);
        const reviewBackupPath = path.join(paths.reviewRetryDir, `review-before-attempt-${attempt}.md`);
        const repairedStoryboardPath = path.join(paths.reviewRetryDir, `storyboard-after-attempt-${attempt}.md`);
        const repairedReviewPath = path.join(paths.reviewRetryDir, `review-after-attempt-${attempt}.md`);

        await fs.writeFile(storyboardBackupPath, storyboardTable, "utf-8");
        await fs.writeFile(reviewBackupPath, reviewReport, "utf-8");

        repairMeta.status = `attempt ${attempt}/${REVIEW_REPAIR_MAX_ATTEMPTS}: repairing ${normalizeGrade(reviewGrade)} to target ${REVIEW_TARGET_GRADE}`;
        repairMeta.attempts.push({
          attempt,
          beforeGrade: normalizeGrade(reviewGrade),
          storyboardBackupPath,
          reviewBackupPath,
          updatedAt: nowIso(),
        });
        await writeReviewRepairMeta(paths, repairMeta);

        state.status = "running";
        state.reviewGrade = normalizeGrade(reviewGrade);
        state.reviewRepairAttempts = repairMeta.attempts.length;
        state.reviewRepairStatus = repairMeta.status;
        state.updatedAt = nowIso();
        await writeStatus(latestStates, { chapter: chapter.index, stage: "review_repair", attempt });
        await appendLog("storyboard_repair_started", {
          index: chapter.index,
          attempt,
          beforeGrade: normalizeGrade(reviewGrade),
          targetGrade: REVIEW_TARGET_GRADE,
        });

        const repairedStoryboard = await retry(`storyboardRepair:${chapter.index}:${attempt}`, () =>
          withAbortTimeout(`storyboardRepair:${chapter.index}:${attempt}`, TEXT_TIMEOUT_MS, (signal) =>
            generateStoryboardRepair(chapter, assets, scriptPlan, storyboardTable, reviewReport, attempt, signal),
          ),
          1,
        );
        storyboardTable = cleanMarkdownOutput(repairedStoryboard);
        if (storyboardTable.length < 50) throw new Error(`storyboard repair ${attempt} returned empty storyboard table`);
        await fs.writeFile(paths.storyboardTable, storyboardTable, "utf-8");
        await fs.writeFile(repairedStoryboardPath, storyboardTable, "utf-8");
        await appendLog("storyboard_repair_saved", {
          index: chapter.index,
          attempt,
          length: storyboardTable.length,
        });

        reviewReport = await retry(`storyboardReviewAfterRepair:${chapter.index}:${attempt}`, () =>
          withAbortTimeout(`storyboardReviewAfterRepair:${chapter.index}:${attempt}`, TEXT_TIMEOUT_MS, (signal) =>
            generateStoryboardReview(chapter, assets, scriptPlan, storyboardTable, signal),
          ),
        );
        reviewReport = normalizeReviewReport(reviewReport);
        if (!reviewReport.trim()) throw new Error(`storyboard review after repair ${attempt} returned empty report`);
        await fs.writeFile(paths.reviewReport, reviewReport, "utf-8");
        await fs.writeFile(repairedReviewPath, reviewReport, "utf-8");
        reviewGrade = extractReviewGrade(reviewReport) || "UNKNOWN";

        const currentAttempt = repairMeta.attempts[repairMeta.attempts.length - 1];
        currentAttempt.afterGrade = normalizeGrade(reviewGrade);
        currentAttempt.repairedStoryboardPath = repairedStoryboardPath;
        currentAttempt.repairedReviewPath = repairedReviewPath;
        currentAttempt.updatedAt = nowIso();
        repairMeta.status = reviewMeetsTarget(reviewGrade)
          ? `met target ${REVIEW_TARGET_GRADE} after attempt ${attempt}; grade ${normalizeGrade(reviewGrade)}`
          : `attempt ${attempt}/${REVIEW_REPAIR_MAX_ATTEMPTS} finished with grade ${normalizeGrade(reviewGrade)}`;
        await writeReviewRepairMeta(paths, repairMeta);

        state.reviewGrade = normalizeGrade(reviewGrade);
        state.reviewSummary = extractReviewSummary(reviewReport);
        state.reviewRepairAttempts = repairMeta.attempts.length;
        state.reviewRepairStatus = repairMeta.status;
        state.updatedAt = nowIso();
        await writeStatus(latestStates, { chapter: chapter.index, stage: "review_repaired", attempt, grade: normalizeGrade(reviewGrade) });
        await appendLog("storyboard_repair_review_saved", {
          index: chapter.index,
          attempt,
          grade: normalizeGrade(reviewGrade),
          targetGrade: REVIEW_TARGET_GRADE,
          metTarget: reviewMeetsTarget(reviewGrade),
        });
      }

      if (REVIEW_REPAIR_ENABLED && !reviewMeetsTarget(reviewGrade)) {
        throw new Error(
          `review grade ${normalizeGrade(reviewGrade)} did not meet target ${REVIEW_TARGET_GRADE} after ${repairMeta.attempts.length}/${REVIEW_REPAIR_MAX_ATTEMPTS} repair attempts`,
        );
      }
    }

    state.status = "completed";
    state.directorPlanPath = paths.directorPlan;
    state.storyboardTablePath = paths.storyboardTable;
    state.reviewReportPath = REVIEW_ENABLED && reviewReport ? paths.reviewReport : undefined;
    state.reviewGrade = REVIEW_ENABLED && reviewReport ? normalizeGrade(reviewGrade) : undefined;
    state.reviewSummary = REVIEW_ENABLED && reviewReport ? extractReviewSummary(reviewReport) : undefined;
    state.reviewRepairAttempts = REVIEW_ENABLED ? repairMeta.attempts.length : undefined;
    state.reviewTargetGrade = REVIEW_ENABLED ? REVIEW_TARGET_GRADE : undefined;
    state.reviewRepairStatus = REVIEW_ENABLED ? repairMeta.status : undefined;
    state.error = undefined;
    state.updatedAt = nowIso();
    if (fsSync.existsSync(paths.error)) await fs.unlink(paths.error);
    await appendLog("chapter_completed", { index: chapter.index });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.status = "failed";
    state.error = message;
    state.updatedAt = nowIso();
    await fs.writeFile(paths.error, JSON.stringify({ index: chapter.index, title: chapter.title, error: message, updatedAt: nowIso() }, null, 2), "utf-8");
    await appendLog("chapter_failed", { index: chapter.index, error: message });
  }
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(workers);
}

async function main() {
  await ensureDirs();
  const novelPath = discoverNovelPath();
  const novelText = await fs.readFile(novelPath, "utf-8");
  const allChapters = parseChapters(novelText);
  const exportTargets = parseNumberSpec(EXPORT_CHAPTER_SPEC, allChapters.length);
  const aiTargets = parseNumberSpec(AI_CHAPTER_SPEC, allChapters.length);
  const chapters = allChapters.filter((chapter) => exportTargets.has(chapter.index));
  const states = await prepareChapterFiles(chapters, exportTargets, aiTargets);
  latestStates = states;
  const assets = await getAssets();

  await appendLog("runner_start", {
    runId: RUN_ID,
    projectId: PROJECT_ID,
    novelPath,
    outputDir: OUTPUT_DIR,
    totalChapters: allChapters.length,
    exportedChapters: chapters.length,
    aiChapterSpec: AI_CHAPTER_SPEC,
    concurrency: CONCURRENCY,
    assets: assets.length,
  });
  await fs.writeFile(MANIFEST_PATH, JSON.stringify({ runId: RUN_ID, novelPath, outputDir: OUTPUT_DIR, chapters: allChapters, aiChapterSpec: AI_CHAPTER_SPEC }, null, 2), "utf-8");
  await writeStatus(states, { stage: "prepared" });
  await renderHtml(chapters, aiTargets, states);

  heartbeatTimer = setInterval(() => {
    appendLog("heartbeat", {
      completed: states.filter((state) => state.status === "completed").length,
      failed: states.filter((state) => state.status === "failed").length,
      running: states.filter((state) => state.status === "running").length,
      pending: states.filter((state) => state.status === "pending").length,
    }).catch(() => undefined);
    writeStatus(states, { stage: "heartbeat" }).catch(() => undefined);
  }, HEARTBEAT_MS);

  if (PREPARE_ONLY) {
    await appendLog("prepare_only_done", { htmlPath: HTML_PATH });
    await writeStatus(states, { stage: "prepare_only_done" });
    return;
  }

  const work = states.filter((state) => aiTargets.has(state.index) && state.status !== "completed");
  await runPool(work, CONCURRENCY, async (state) => {
    const chapter = chapters.find((item) => item.index === state.index);
    if (!chapter) return;
    await processChapter(chapter, state, assets);
    await writeStatus(states, { chapter: state.index, stage: state.status });
    await renderHtml(chapters, aiTargets, states);
  });

  await renderHtml(chapters, aiTargets, states);
  await writeStatus(states, { stage: "completed" });
  await appendLog("runner_finished", {
    completed: states.filter((state) => state.status === "completed").length,
    failed: states.filter((state) => state.status === "failed").length,
    scriptOnly: states.filter((state) => state.status === "script_only").length,
    htmlPath: HTML_PATH,
  });
}

main()
  .catch(async (error) => {
    await appendLog("runner_crashed", { error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
    process.exitCode = 1;
  })
  .finally(async () => {
    let exitCode = typeof process.exitCode === "number" ? process.exitCode : 0;
    try {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      await u.db.destroy?.();
    } catch (error) {
      exitCode = exitCode || 1;
      console.error("[leadership-exporter] cleanup failed", error);
    } finally {
      process.exit(exitCode);
    }
  });
