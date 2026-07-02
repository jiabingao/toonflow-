import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import os from "os";
import mod from "../src/utils";

const u = (mod as any).default ?? (mod as any);

type NovelChapter = {
  index: number;
  chapterNo: string;
  title: string;
  text: string;
};

type EpisodeState = {
  ep: number;
  title?: string;
  status: "pending" | "running" | "completed" | "failed";
  sourceChapter?: number;
  sourceTitle?: string;
  outputPath?: string;
  error?: string;
  updatedAt?: string;
};

type BlockState = {
  startEp: number;
  endEp: number;
  status: "pending" | "running" | "completed" | "failed";
  attempts: number;
  updatedAt?: string;
  error?: string;
};

const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const OUTPUT_ROOT = process.env.SHORT_DRAMA_OUTPUT_ROOT || "D:\\ToonflowExports\\lianzong-leadership-script-pack";
const RUN_ID = process.env.SHORT_DRAMA_RUN_ID || `short-drama-single-ep-176-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}`;
const OUTPUT_DIR = path.join(OUTPUT_ROOT, RUN_ID);
const EPISODE_DIR = path.join(OUTPUT_DIR, "episodes");
const RAW_DIR = path.join(OUTPUT_DIR, "raw-model-output");
const LOG_DIR = path.join(OUTPUT_DIR, "logs");
const STATUS_PATH = path.join(OUTPUT_DIR, "status.json");
const HTML_PATH = path.join(OUTPUT_DIR, "index.html");
const MANIFEST_PATH = path.join(OUTPUT_DIR, "manifest.json");
const LOG_PATH = path.join(LOG_DIR, `short-drama-script-${RUN_ID}.jsonl`);
const LATEST_RUN_PATH = path.join(OUTPUT_ROOT, "latest-short-drama-script-run.json");

const TARGET_EP = Math.max(1, Number(process.env.SHORT_DRAMA_TARGET_EP || 176));
const START_EP_ENV = process.env.SHORT_DRAMA_START_EP ? Number(process.env.SHORT_DRAMA_START_EP) : undefined;
const EPISODES_PER_BLOCK = Math.max(1, Math.min(5, Number(process.env.SHORT_DRAMA_EPISODES_PER_BLOCK || 5)));
const BLOCK_CONCURRENCY = Math.max(1, Number(process.env.SHORT_DRAMA_BLOCK_CONCURRENCY || 1));
const TEXT_TIMEOUT_MS = Number(process.env.SHORT_DRAMA_TEXT_TIMEOUT_MS || 15 * 60 * 1000);
const HEARTBEAT_MS = Number(process.env.SHORT_DRAMA_HEARTBEAT_MS || 60 * 1000);
const MAX_ATTEMPTS = Math.max(1, Number(process.env.SHORT_DRAMA_MAX_ATTEMPTS || 2));
const PREPARE_ONLY = process.env.SHORT_DRAMA_PREPARE_ONLY === "1";
const MIN_COMPLETED_CHARS = Math.max(0, Number(process.env.SHORT_DRAMA_MIN_COMPLETED_CHARS || 2200));
const MIN_SCENE_COUNT = Math.max(1, Number(process.env.SHORT_DRAMA_MIN_SCENE_COUNT || 5));
const QUALITY_CHECK_FROM = Math.max(1, Number(process.env.SHORT_DRAMA_QUALITY_CHECK_FROM || 11));
const FORCE_REGENERATE_FROM = process.env.SHORT_DRAMA_FORCE_REGENERATE_FROM ? Number(process.env.SHORT_DRAMA_FORCE_REGENERATE_FROM) : undefined;

let latestEpisodeStates: EpisodeState[] = [];
let latestBlockStates: BlockState[] = [];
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
  await fs.mkdir(EPISODE_DIR, { recursive: true });
  await fs.mkdir(RAW_DIR, { recursive: true });
  await fs.mkdir(LOG_DIR, { recursive: true });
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
  const found = fsSync
    .readdirSync(downloads)
    .filter((name) => name.endsWith(".txt") && name.includes("1-411"))
    .map((name) => path.join(downloads, name))
    .find((file) => fsSync.existsSync(file));
  if (!found) throw new Error("novel txt not found; set NOVEL_TXT");
  return found;
}

function parseNovelChapters(text: string): NovelChapter[] {
  const clean = text.replace(/^\uFEFF/, "");
  const headerRe = new RegExp("^\\u7b2c\\s*([0-9\\u4e00-\\u9fa5]+)\\s*\\u7ae0\\s+(.+)$", "gm");
  const headers = [...clean.matchAll(headerRe)].map((match) => ({
    chapterNo: match[1],
    title: match[2].trim(),
    start: match.index ?? 0,
  }));
  if (!headers.length) throw new Error("no novel chapter headers found");
  return headers.map((header, index) => {
    const end = headers[index + 1]?.start ?? clean.length;
    return {
      index: index + 1,
      chapterNo: header.chapterNo,
      title: header.title,
      text: clean.slice(header.start, end).trim(),
    };
  });
}

function episodePath(ep: number) {
  return path.join(EPISODE_DIR, `EP${String(ep).padStart(3, "0")}.md`);
}

function rawPath(startEp: number, endEp: number, attempt: number) {
  return path.join(RAW_DIR, `EP${String(startEp).padStart(3, "0")}-EP${String(endEp).padStart(3, "0")}-attempt-${attempt}.txt`);
}

function readIfExists(filePath: string) {
  return fsSync.existsSync(filePath) ? fsSync.readFileSync(filePath, "utf-8") : "";
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripCodeFence(text: string) {
  return text.replace(/```(?:xml|markdown|md)?/gi, "").replace(/```/g, "").trim();
}

function parseScriptItems(text: string) {
  const cleaned = stripCodeFence(text);
  const out: { name: string; content: string }[] = [];
  const re = /<scriptItem\s+name="([^"]+)">([\s\S]*?)<\/scriptItem>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned))) {
    out.push({ name: match[1].trim(), content: match[2].trim() });
  }
  return out;
}

function normalizeExistingScript(content: string) {
  return stripCodeFence(content).trim();
}

function buildSymbolLegend() {
  return [
    "## 符号说明",
    "",
    "- `△`：画面动作、场景调度、人物行为、可拍摄的视觉描述。",
    "- `人物名：`：该人物台词。",
    "- `[硬切]`：剪辑转场，直接切到下一场或下一镜。",
    "- `OS`：人物内心独白或主观声音。",
    "- `VO`：旁白或画外音。",
    "- `---`：场次分隔。",
  ].join("\n");
}

function contentWithLegend(content: string) {
  const cleaned = content.trim();
  return /##\s*符号说明/.test(cleaned) ? cleaned : `${cleaned}\n\n---\n\n${buildSymbolLegend()}\n`;
}

function extractTitle(content: string, fallback: string) {
  const match = content.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() || fallback;
}

function countSceneHeadings(content: string) {
  return content.match(/^\s*\d+[-－]\d+\s+/gm)?.length || 0;
}

function contentQualityIssues(content: string) {
  const normalized = content.trim();
  const issues: string[] = [];
  if (MIN_COMPLETED_CHARS > 0 && normalized.length < MIN_COMPLETED_CHARS) {
    issues.push(`正文长度 ${normalized.length} < ${MIN_COMPLETED_CHARS}`);
  }
  const sceneCount = countSceneHeadings(normalized);
  if (sceneCount < MIN_SCENE_COUNT) {
    issues.push(`场次数 ${sceneCount} < ${MIN_SCENE_COUNT}`);
  }
  if (!/^##\s*剧情梗概/m.test(normalized)) {
    issues.push("缺少剧情梗概");
  }
  if (!/[△▲]/.test(normalized)) {
    issues.push("缺少可拍摄动作/画面描述");
  }
  return issues;
}

function shouldKeepCompletedEpisode(ep: number, content: string) {
  if (FORCE_REGENERATE_FROM && ep >= FORCE_REGENERATE_FROM) return false;
  if (ep < QUALITY_CHECK_FROM) return true;
  return contentQualityIssues(content).length === 0;
}

function sourcePack(chapters: NovelChapter[], startEp: number, endEp: number) {
  const lines: string[] = [];
  for (let ep = startEp; ep <= endEp; ep++) {
    const chapter = chapters[ep - 1];
    if (!chapter) continue;
    lines.push(
      [
        `## EP${String(ep).padStart(2, "0")} source`,
        `原文章节：第${chapter.chapterNo}章 ${chapter.title}`,
        chapter.text.slice(0, 5500),
      ].join("\n"),
    );
  }
  return lines.join("\n\n---\n\n");
}

function neighborTitles(chapters: NovelChapter[], startEp: number, endEp: number) {
  const prev = chapters[startEp - 2];
  const next = chapters[endEp];
  return [
    prev ? `上一章：第${prev.chapterNo}章 ${prev.title}` : "",
    next ? `下一章：第${next.chapterNo}章 ${next.title}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function makeEpisodeStates(chapters: NovelChapter[], existingScripts: { id: number; name: string; content: string }[]) {
  const existingByEp = new Map<number, { name: string; content: string }>();
  for (const script of existingScripts) {
    const match = script.name.match(/EP\s*0*(\d+)/i);
    if (match) existingByEp.set(Number(match[1]), script);
  }
  const states: EpisodeState[] = [];
  for (let ep = 1; ep <= TARGET_EP; ep++) {
    const chapter = chapters[ep - 1];
    const outPath = episodePath(ep);
    if (fsSync.existsSync(outPath) && fsSync.statSync(outPath).size > 200) {
      const content = readIfExists(outPath);
      if (shouldKeepCompletedEpisode(ep, content)) {
        states.push({
          ep,
          title: extractTitle(content, `EP${ep}`),
          status: "completed",
          sourceChapter: chapter?.index,
          sourceTitle: chapter?.title,
          outputPath: outPath,
          updatedAt: nowIso(),
        });
        continue;
      }
    }
    const existing = existingByEp.get(ep);
    if (existing) {
      const content = contentWithLegend(normalizeExistingScript(existing.content));
      if (shouldKeepCompletedEpisode(ep, content)) {
        fsSync.mkdirSync(EPISODE_DIR, { recursive: true });
        fsSync.writeFileSync(outPath, content, "utf-8");
        states.push({
          ep,
          title: extractTitle(content, existing.name),
          status: "completed",
          sourceChapter: chapter?.index,
          sourceTitle: chapter?.title,
          outputPath: outPath,
          updatedAt: nowIso(),
        });
        continue;
      }
    }
    states.push({
      ep,
      title: chapter ? `EP${String(ep).padStart(2, "0")}：${chapter.title}` : `EP${String(ep).padStart(2, "0")}`,
      status: "pending",
      sourceChapter: chapter?.index,
      sourceTitle: chapter?.title,
      outputPath: outPath,
      updatedAt: nowIso(),
    });
  }
  return states;
}

function makeBlockStates(states: EpisodeState[]) {
  const pending = states.filter((state) => state.status !== "completed");
  const blocks: BlockState[] = [];
  for (let i = 0; i < pending.length; i += EPISODES_PER_BLOCK) {
    const slice = pending.slice(i, i + EPISODES_PER_BLOCK);
    blocks.push({
      startEp: slice[0].ep,
      endEp: slice[slice.length - 1].ep,
      status: "pending",
      attempts: 0,
      updatedAt: nowIso(),
    });
  }
  return blocks;
}

async function writeStatus(current: Record<string, unknown> = {}) {
  const counts = latestEpisodeStates.reduce(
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
    targetEp: TARGET_EP,
    episodesPerBlock: EPISODES_PER_BLOCK,
    blockConcurrency: BLOCK_CONCURRENCY,
    updatedAt: nowIso(),
    current,
    counts,
    running: latestEpisodeStates.filter((state) => state.status === "running").map((state) => state.ep),
    failed: latestEpisodeStates.filter((state) => state.status === "failed").map((state) => ({ ep: state.ep, error: state.error })),
    episodes: latestEpisodeStates,
    blocks: latestBlockStates,
  };
  await fs.writeFile(STATUS_PATH, JSON.stringify(payload, null, 2), "utf-8");
  await fs.writeFile(LATEST_RUN_PATH, JSON.stringify({ runId: RUN_ID, outputDir: OUTPUT_DIR, htmlPath: HTML_PATH, statusPath: STATUS_PATH, updatedAt: nowIso() }, null, 2), "utf-8");
}

async function renderHtml() {
  const toc = latestEpisodeStates
    .map((state) => `<a class="toc-item ${state.status}" href="#ep-${state.ep}"><span>EP${String(state.ep).padStart(3, "0")} ${escapeHtml(state.title || "")}</span><em>${state.status}</em></a>`)
    .join("\n");
  const sections = latestEpisodeStates
    .map((state) => {
      const content = state.outputPath ? readIfExists(state.outputPath) : "";
      return `<section id="ep-${state.ep}" class="${state.status}">
<h2>EP${String(state.ep).padStart(3, "0")} ${escapeHtml(state.title || "")}</h2>
<div class="meta"><span>状态：${escapeHtml(state.status)}</span><span>源章节：${escapeHtml(String(state.sourceChapter || ""))} ${escapeHtml(state.sourceTitle || "")}</span></div>
${state.error ? `<div class="error">错误：${escapeHtml(state.error)}</div>` : ""}
${content ? `<pre>${escapeHtml(content)}</pre>` : "<p class=\"empty\">待生成</p>"}
</section>`;
    })
    .join("\n");
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>恋综短剧单集剧本成稿</title>
<style>
body{margin:0;font-family:"Microsoft YaHei",Arial,sans-serif;background:#f6f7f9;color:#111827}
.layout{display:grid;grid-template-columns:320px minmax(0,1fr);min-height:100vh}
aside{position:sticky;top:0;height:100vh;overflow:auto;background:#111827;color:#f9fafb;padding:18px;box-sizing:border-box}
main{padding:28px 36px}
h1{font-size:24px;margin:0 0 10px} h2{font-size:22px;margin:0 0 12px}
.summary{background:white;border:1px solid #e5e7eb;border-radius:8px;padding:16px;margin-bottom:18px}
.toc-item{display:flex;justify-content:space-between;gap:8px;color:#d1d5db;text-decoration:none;border-bottom:1px solid #293241;padding:8px 0;font-size:13px}
.toc-item.completed em{color:#34d399}.toc-item.running em{color:#60a5fa}.toc-item.failed em{color:#f87171}.toc-item.pending em{color:#fbbf24}
section{background:white;border:1px solid #e5e7eb;border-radius:8px;margin-bottom:18px;padding:20px}
.meta{display:flex;gap:12px;flex-wrap:wrap;color:#6b7280;font-size:13px;margin-bottom:12px}
pre{white-space:pre-wrap;line-height:1.72;font-size:15px;margin:0}
.error{background:#fef2f2;color:#991b1b;border:1px solid #fecaca;border-radius:6px;padding:10px;margin:10px 0}
.empty{color:#9ca3af}
@media(max-width:900px){.layout{display:block}aside{position:relative;height:auto}}
</style>
</head>
<body>
<div class="layout">
<aside>
<h1>恋综短剧单集剧本</h1>
<p>Run: ${escapeHtml(RUN_ID)}</p>
<p>目标：EP01-EP${TARGET_EP}</p>
${toc}
</aside>
<main>
<div class="summary">
<h1>领导版短剧剧本成稿</h1>
<p>输出目录：${escapeHtml(OUTPUT_DIR)}</p>
<p>每集格式：标题、目标时长、平台风格、剧情梗概、场次剧本、符号说明。</p>
<pre>${escapeHtml(buildSymbolLegend())}</pre>
<p>最后更新：${nowIso()}</p>
</div>
${sections}
</main>
</div>
</body>
</html>`;
  await fs.writeFile(HTML_PATH, html, "utf-8");
}

async function withTimeout<T>(label: string, ms: number, fn: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const started = Date.now();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  try {
    await appendLog("operation_start", { label, timeoutSeconds: msToSeconds(ms) });
    const result = await fn(controller.signal);
    await appendLog("operation_done", { label, elapsedSeconds: msToSeconds(Date.now() - started) });
    return result;
  } catch (error) {
    if (timedOut || controller.signal.aborted) throw new Error(`${label} timed out after ${msToSeconds(Date.now() - started)}s`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function retry<T>(label: string, fn: () => Promise<T>) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await appendLog(attempt === 1 ? "attempt_start" : "retry", { label, attempt, attempts: MAX_ATTEMPTS });
      return await fn();
    } catch (error) {
      lastError = error;
      await appendLog("attempt_failed", { label, attempt, error: error instanceof Error ? error.message : String(error) });
      if (attempt < MAX_ATTEMPTS) await sleep(5000 * attempt);
    }
  }
  throw lastError;
}

async function getExistingScripts() {
  const rows = await u.db("o_script").where({ projectId: PROJECT_ID }).select("id", "name", "content").orderBy("id", "asc");
  return rows as { id: number; name: string; content: string }[];
}

async function getPlanData() {
  const row = await u.db("o_agentWorkData").where({ projectId: PROJECT_ID, key: "scriptAgent" }).first();
  const parsed = row?.data ? JSON.parse(row.data) : {};
  return {
    storySkeleton: String(parsed.storySkeleton || ""),
    adaptationStrategy: String(parsed.adaptationStrategy || ""),
  };
}

function previousContext(startEp: number) {
  const contexts: string[] = [];
  for (let ep = Math.max(1, startEp - 2); ep < startEp; ep++) {
    const content = readIfExists(episodePath(ep));
    if (!content) continue;
    contexts.push(`## EP${String(ep).padStart(2, "0")} 已有剧本\n${content.slice(-2600)}`);
  }
  return contexts.join("\n\n---\n\n");
}

async function generateBlock(
  chapters: NovelChapter[],
  planData: { storySkeleton: string; adaptationStrategy: string },
  block: BlockState,
  signal: AbortSignal,
) {
  const systemBase = await fs.readFile(path.join(process.cwd(), "data", "skills", "script_execution_script.md"), "utf-8");
  const epList = Array.from({ length: block.endEp - block.startEp + 1 }, (_, index) => block.startEp + index);
  const prompt = [
    "你是 Toonflow 剧本 Agent 的剧本编写执行层。本次后台批处理已直接提供工作区数据，不需要调用工具。",
    "请严格沿用已有 EP01-EP10 的短剧单集剧本格式与轻喜恋综口吻。",
    "本次一次性输出连续多集，每集必须用完整 XML 包裹：<scriptItem name=\"剧本名称\">...</scriptItem>。",
    "必须输出这些集，不得漏集、不得改序、不得只写摘要：",
    epList.map((ep) => `EP${String(ep).padStart(2, "0")}`).join(", "),
    "",
    "领导审阅版完整度硬指标（优先级最高）：",
    `- 每集正文目标 ${MIN_COMPLETED_CHARS}-3200 汉字，不能只写短摘要；宁可多写动作、台词、弹幕和心理承接，也不要压缩到看不懂。`,
    `- 每集默认 ${MIN_SCENE_COUNT} 个场次；原文章节信息量很大时可写 6 个场次，只有极短过渡章才允许 4 个场次。`,
    "- 每场至少包含 4 个以上可拍摄动作节拍，必须有场景、人物、情绪、镜头能拍出来的动作，不要空泛概述。",
    "- 严格按原文章节顺序改编，保留关键误会、系统提示、观众/弹幕代表反应、人物出场、心理转折和章节结尾钩子。",
    "- 弹幕和观众吐槽不逐条照抄，但每章至少保留 2-4 个代表信息点，用弹幕、现场声、VO 或角色反应进入剧本。",
    "- 场次之间必须顺接：上一场发生的行为、物品、位置、误会和情绪，下一场要有承接，禁止突然跳到无关场景。",
    "",
    "硬性格式：",
    "- 每集标题格式：# 穿着人字拖上恋综 EP{NN}：{短标题}",
    "- 每集包含：目标时长、平台风格、剧情梗概、3-6 个场次。",
    "- 场次格式参考：11-1 小院 日/外；人物：顾怀安 裴婧淑。",
    "- 使用 △ 写动作/画面；使用 [硬切] 做转场；台词用 人物名：台词。",
    "- 台词短、动作具体、保留原文关键事件，不要凭空换主线。",
    "- 每集末尾必须留下钩子，保证下一集可接。",
    "",
    "项目风格：横屏16:9 | 现代都市、恋综修罗场、系统攻略、轻喜甜宠、爽感逆袭。",
    "",
    "【故事骨架】",
    planData.storySkeleton.slice(0, 10000),
    "",
    "【改编策略】",
    planData.adaptationStrategy.slice(0, 8000),
    "",
    "【上一集衔接】",
    previousContext(block.startEp) || "无，按 EP01 开篇逻辑处理。",
    "",
    "【相邻章节标题】",
    neighborTitles(chapters, block.startEp, block.endEp),
    "",
    "【本批原文】",
    sourcePack(chapters, block.startEp, block.endEp),
  ].join("\n");

  const result = await u.Ai.Text("scriptAgent:scriptAgent").invoke({
    system: `${systemBase}\n\n后台批处理补充规则：你必须一次性输出请求的所有 scriptItem；不得输出解释；不得询问用户。`,
    messages: [{ role: "user", content: prompt }],
    abortSignal: signal,
  });
  return String(result.text || "");
}

async function processBlock(chapters: NovelChapter[], planData: { storySkeleton: string; adaptationStrategy: string }, block: BlockState) {
  block.status = "running";
  block.updatedAt = nowIso();
  const epStates = latestEpisodeStates.filter((state) => state.ep >= block.startEp && state.ep <= block.endEp);
  for (const state of epStates) {
    if (state.status !== "completed") {
      state.status = "running";
      state.updatedAt = nowIso();
    }
  }
  await writeStatus({ stage: "block_running", startEp: block.startEp, endEp: block.endEp });
  await renderHtml();

  try {
    const raw = await retry(`scriptBlock:${block.startEp}-${block.endEp}`, async () => {
      block.attempts += 1;
      block.updatedAt = nowIso();
      await writeStatus({ stage: "block_attempt", startEp: block.startEp, endEp: block.endEp, attempt: block.attempts });
      const text = await withTimeout(`scriptBlock:${block.startEp}-${block.endEp}`, TEXT_TIMEOUT_MS, (signal) =>
        generateBlock(chapters, planData, block, signal),
      );
      await fs.writeFile(rawPath(block.startEp, block.endEp, block.attempts), text, "utf-8");
      return text;
    });

    const items = parseScriptItems(raw);
    if (items.length < epStates.length) {
      throw new Error(`model returned ${items.length} scriptItem(s), expected ${epStates.length}`);
    }
    const normalizedItems = epStates.map((state, index) => {
      const item = items[index];
      const content = contentWithLegend(item.content);
      const issues = contentQualityIssues(content);
      if (issues.length > 0) {
        throw new Error(`EP${String(state.ep).padStart(3, "0")} quality check failed: ${issues.join("; ")}`);
      }
      return { item, content };
    });
    for (let i = 0; i < epStates.length; i++) {
      const state = epStates[i];
      const { item, content } = normalizedItems[i];
      await fs.writeFile(episodePath(state.ep), content, "utf-8");
      state.title = extractTitle(content, item.name);
      state.status = "completed";
      state.outputPath = episodePath(state.ep);
      state.error = undefined;
      state.updatedAt = nowIso();
    }
    block.status = "completed";
    block.error = undefined;
    block.updatedAt = nowIso();
    await appendLog("block_completed", { startEp: block.startEp, endEp: block.endEp, items: items.length });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    block.status = "failed";
    block.error = message;
    block.updatedAt = nowIso();
    for (const state of epStates) {
      if (state.status === "running") {
        state.status = "failed";
        state.error = message;
        state.updatedAt = nowIso();
      }
    }
    await appendLog("block_failed", { startEp: block.startEp, endEp: block.endEp, error: message });
  } finally {
    await writeStatus({ stage: block.status, startEp: block.startEp, endEp: block.endEp });
    await renderHtml();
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
  const chapters = parseNovelChapters(novelText);
  const existingScripts = await getExistingScripts();
  const planData = await getPlanData();
  latestEpisodeStates = makeEpisodeStates(chapters, existingScripts);
  if (START_EP_ENV && START_EP_ENV > 1) {
    latestEpisodeStates = latestEpisodeStates.map((state) => (state.ep < START_EP_ENV && state.status !== "completed" ? { ...state, status: "completed" as const } : state));
  }
  latestBlockStates = makeBlockStates(latestEpisodeStates);

  await fs.writeFile(
    MANIFEST_PATH,
    JSON.stringify(
      {
        runId: RUN_ID,
        projectId: PROJECT_ID,
        novelPath,
        targetEp: TARGET_EP,
        episodesPerBlock: EPISODES_PER_BLOCK,
        minCompletedChars: MIN_COMPLETED_CHARS,
        minSceneCount: MIN_SCENE_COUNT,
        qualityCheckFrom: QUALITY_CHECK_FROM,
        forceRegenerateFrom: FORCE_REGENERATE_FROM,
        chapters: chapters.slice(0, TARGET_EP),
      },
      null,
      2,
    ),
    "utf-8",
  );
  await appendLog("runner_start", {
    runId: RUN_ID,
    projectId: PROJECT_ID,
    outputDir: OUTPUT_DIR,
    novelPath,
    targetEp: TARGET_EP,
    episodesPerBlock: EPISODES_PER_BLOCK,
    blockConcurrency: BLOCK_CONCURRENCY,
    minCompletedChars: MIN_COMPLETED_CHARS,
    minSceneCount: MIN_SCENE_COUNT,
    qualityCheckFrom: QUALITY_CHECK_FROM,
    forceRegenerateFrom: FORCE_REGENERATE_FROM,
    existingScripts: existingScripts.length,
    blocks: latestBlockStates.length,
  });
  await writeStatus({ stage: "prepared" });
  await renderHtml();

  heartbeatTimer = setInterval(() => {
    appendLog("heartbeat", {
      completed: latestEpisodeStates.filter((state) => state.status === "completed").length,
      failed: latestEpisodeStates.filter((state) => state.status === "failed").length,
      running: latestEpisodeStates.filter((state) => state.status === "running").length,
      pending: latestEpisodeStates.filter((state) => state.status === "pending").length,
    }).catch(() => undefined);
    writeStatus({ stage: "heartbeat" }).catch(() => undefined);
  }, HEARTBEAT_MS);

  if (PREPARE_ONLY) {
    await appendLog("prepare_only_done", { htmlPath: HTML_PATH });
    return;
  }

  const work = latestBlockStates.filter((block) => block.status !== "completed");
  await runPool(work, BLOCK_CONCURRENCY, (block) => processBlock(chapters, planData, block));

  await renderHtml();
  await writeStatus({ stage: "completed" });
  await appendLog("runner_finished", {
    completed: latestEpisodeStates.filter((state) => state.status === "completed").length,
    failed: latestEpisodeStates.filter((state) => state.status === "failed").length,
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
      console.error("[short-drama-script-exporter] cleanup failed", error);
    } finally {
      process.exit(exitCode);
    }
  });
