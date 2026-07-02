const fs = require("fs");
const path = require("path");

const DEFAULT_REVIEW_STATUS =
  "D:\\ToonflowExports\\lianzong-leadership-script-pack\\leadership-lianzong-multiagent-176-20260701-1154\\status.json";
const DEFAULT_SHORT_STATUS =
  "D:\\ToonflowExports\\lianzong-leadership-script-pack\\short-drama-single-ep-176-20260701-1512\\status.json";
const OUTPUT_ROOT = process.env.LIANZONG_INTEGRATED_OUTPUT_ROOT || "D:\\ToonflowExports\\lianzong-current-integrated";
const REVIEW_STATUS = process.env.LIANZONG_REVIEW_STATUS || DEFAULT_REVIEW_STATUS;
const SHORT_STATUS = process.env.LIANZONG_SHORT_STATUS || DEFAULT_SHORT_STATUS;
const RUN_ID =
  process.env.LIANZONG_INTEGRATED_RUN_ID ||
  `lianzong-current-integrated-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 12)}`;
const OUTPUT_DIR = path.join(OUTPUT_ROOT, RUN_ID);
const HTML_PATH = path.join(OUTPUT_DIR, "index.html");
const MANIFEST_PATH = path.join(OUTPUT_DIR, "manifest.json");
const LATEST_PATH = path.join(OUTPUT_ROOT, "latest-integrated-export.json");

function nowIso() {
  return new Date().toISOString();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

function readText(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  return fs.readFileSync(filePath, "utf-8").trim();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function shortText(value, length = 180) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > length ? `${text.slice(0, length)}...` : text;
}

function statusBadge(status) {
  const s = status || "missing";
  return `<span class="badge ${escapeHtml(s)}">${escapeHtml(s)}</span>`;
}

function renderPre(title, content, open = false) {
  if (!content) return "";
  return `<details class="doc" ${open ? "open" : ""}>
<summary><strong>${escapeHtml(title)}</strong><span>${escapeHtml(content.length)} 字</span></summary>
<pre>${escapeHtml(content)}</pre>
</details>`;
}

function normalizeReviewStates(reviewStatus) {
  return new Map((reviewStatus.states || []).map((state) => [Number(state.index), state]));
}

function normalizeShortStates(shortStatus) {
  return new Map((shortStatus.episodes || []).map((episode) => [Number(episode.ep), episode]));
}

function buildRecords(reviewStatus, shortStatus) {
  const reviewMap = normalizeReviewStates(reviewStatus);
  const shortMap = normalizeShortStates(shortStatus);
  const keys = new Set([...reviewMap.keys(), ...shortMap.keys()]);
  return [...keys]
    .filter((key) => Number.isFinite(key) && key > 0)
    .sort((a, b) => a - b)
    .map((index) => {
      const review = reviewMap.get(index);
      const short = shortMap.get(index);
      const title = short?.title || review?.title || `第 ${index} 章`;
      return {
        index,
        title,
        review,
        short,
        shortScript: short?.status === "completed" ? readText(short.outputPath) : "",
        productionScript: review?.status === "completed" ? readText(review.scriptPath) : "",
        directorPlan: review?.status === "completed" ? readText(review.directorPlanPath) : "",
        storyboardTable: review?.status === "completed" ? readText(review.storyboardTablePath) : "",
        reviewReport: review?.status === "completed" ? readText(review.reviewReportPath) : "",
      };
    });
}

function renderOverview(reviewStatus, shortStatus, records) {
  const reviewCompleted = (reviewStatus.states || []).filter((state) => state.status === "completed").length;
  const shortCompleted = (shortStatus.episodes || []).filter((episode) => episode.status === "completed").length;
  const reviewRunning = (reviewStatus.states || []).filter((state) => state.status === "running").map((state) => state.index);
  const shortRunning = (shortStatus.episodes || []).filter((episode) => episode.status === "running").map((episode) => episode.ep);
  const readyBoth = records.filter((record) => record.shortScript && record.storyboardTable).length;
  return `<section class="overview" id="overview">
<h2>当前进度</h2>
<div class="cards">
  <div class="card"><span>短剧单集剧本</span><strong>${shortCompleted}</strong><em>运行中：${escapeHtml(shortRunning.join(", ") || "无")}</em></div>
  <div class="card"><span>制作拆解资料</span><strong>${reviewCompleted}</strong><em>运行中：${escapeHtml(reviewRunning.join(", ") || "无")}</em></div>
  <div class="card"><span>双线均有内容</span><strong>${readyBoth}</strong><em>已完成对齐章节数</em></div>
  <div class="card"><span>整合时间</span><strong>${escapeHtml(new Date().toLocaleString("zh-CN", { hour12: false }))}</strong><em>后台任务继续运行</em></div>
</div>
<p class="note">本页整合当前已经生成的内容；未完成章节只显示状态，不补写、不替换原始产物。</p>
</section>`;
}

function renderToc(records) {
  return records
    .map((record) => {
      const shortStatus = record.short?.status || "missing";
      const reviewStatus = record.review?.status || "missing";
      const hasContent = record.shortScript || record.productionScript || record.directorPlan || record.storyboardTable || record.reviewReport;
      if (!hasContent && shortStatus === "pending" && reviewStatus === "pending") return "";
      return `<a href="#item-${String(record.index).padStart(3, "0")}" class="toc-row ${hasContent ? "" : "thin"}">
<span>${String(record.index).padStart(3, "0")} ${escapeHtml(shortText(record.title, 28))}</span>
<em>剧本 ${escapeHtml(shortStatus)} / 拆解 ${escapeHtml(reviewStatus)}</em>
</a>`;
    })
    .filter(Boolean)
    .join("\n");
}

function renderRecord(record) {
  const review = record.review;
  const short = record.short;
  const reviewMeta = review
    ? `<span>原章节：第 ${escapeHtml(review.chapterNo || record.index)} 章 ${escapeHtml(review.title || "")}</span>`
    : "";
  const shortMeta = short
    ? `<span>短剧：EP${String(record.index).padStart(3, "0")} ${statusBadge(short.status)}</span>`
    : `<span>短剧：${statusBadge("missing")}</span>`;
  const productionMeta = review
    ? `<span>制作拆解：${statusBadge(review.status)}</span>`
    : `<span>制作拆解：${statusBadge("missing")}</span>`;
  const grade = review?.reviewGrade ? `<span>审核等级：<b>${escapeHtml(review.reviewGrade)}</b></span>` : "";
  const summary = review?.reviewSummary
    ? `<div class="review-summary"><strong>审核摘要：</strong>${escapeHtml(review.reviewSummary)}</div>`
    : "";
  const empty = !record.shortScript && !record.productionScript && !record.directorPlan && !record.storyboardTable && !record.reviewReport;
  return `<article class="item" id="item-${String(record.index).padStart(3, "0")}">
<h2>${String(record.index).padStart(3, "0")} ${escapeHtml(record.title)}</h2>
<div class="meta">${shortMeta}${productionMeta}${reviewMeta}${grade}</div>
${summary}
${renderPre("短剧单集剧本", record.shortScript, true)}
${renderPre("制作拆解剧本", record.productionScript)}
${renderPre("导演计划", record.directorPlan)}
${renderPre("分镜表", record.storyboardTable)}
${renderPre("审核反馈", record.reviewReport)}
${empty ? `<p class="empty">当前章节暂未形成可展示内容。</p>` : ""}
</article>`;
}

function renderHtml(reviewStatus, shortStatus, records) {
  const toc = renderToc(records);
  const body = records
    .filter((record) => record.shortScript || record.productionScript || record.directorPlan || record.storyboardTable || record.reviewReport || record.short?.status === "running" || record.review?.status === "running")
    .map(renderRecord)
    .join("\n");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>恋综项目当前整合稿</title>
<style>
:root{color-scheme:light;--bg:#f5f7fb;--panel:#fff;--line:#e5e7eb;--text:#111827;--muted:#6b7280;--accent:#2563eb}
*{box-sizing:border-box}body{margin:0;font-family:"Microsoft YaHei",Arial,sans-serif;background:var(--bg);color:var(--text)}
.layout{display:grid;grid-template-columns:340px minmax(0,1fr);min-height:100vh}
aside{position:sticky;top:0;height:100vh;overflow:auto;background:#101827;color:#f9fafb;padding:18px}
main{padding:28px 38px}
h1{font-size:24px;margin:0 0 8px}h2{font-size:22px;margin:0 0 14px}.sub{margin:0 0 18px;color:#cbd5e1;line-height:1.5}
.toc-row{display:block;color:#d1d5db;text-decoration:none;border-bottom:1px solid #283244;padding:9px 0}
.toc-row span{display:block;font-size:13px;line-height:1.35}.toc-row em{display:block;color:#9ca3af;font-size:11px;font-style:normal;margin-top:4px}.toc-row.thin{opacity:.65}
.overview,.item{background:var(--panel);border:1px solid var(--line);border-radius:8px;margin-bottom:18px;padding:20px}
.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.card{border:1px solid var(--line);border-radius:8px;padding:14px;background:#fafafa}.card span,.card em{display:block;color:var(--muted);font-size:13px}.card strong{display:block;font-size:28px;margin:8px 0}
.note,.empty{color:var(--muted);line-height:1.7}.meta{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px;color:var(--muted);font-size:13px}.meta span{background:#f3f4f6;border:1px solid var(--line);border-radius:999px;padding:4px 9px}
.badge{display:inline-block;border-radius:999px;padding:2px 7px;font-size:12px;background:#e5e7eb;color:#374151}.badge.completed{background:#dcfce7;color:#166534}.badge.running{background:#dbeafe;color:#1d4ed8}.badge.failed{background:#fee2e2;color:#991b1b}.badge.pending{background:#fef3c7;color:#92400e}
.review-summary{border-left:4px solid #f59e0b;background:#fffbeb;padding:10px 12px;margin:12px 0;color:#78350f;line-height:1.65}
details.doc{border:1px solid var(--line);border-radius:8px;margin:12px 0;background:#fff}details.doc summary{cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;background:#f9fafb;border-radius:8px}details.doc[open] summary{border-bottom:1px solid var(--line);border-radius:8px 8px 0 0}.source{font-size:12px;color:var(--muted);padding:10px 14px 0;word-break:break-all}
pre{white-space:pre-wrap;word-break:break-word;line-height:1.72;font-size:15px;margin:0;padding:14px 16px 18px;font-family:"Microsoft YaHei",Arial,sans-serif}
@media(max-width:980px){.layout{display:block}aside{position:relative;height:auto}.cards{grid-template-columns:repeat(2,minmax(0,1fr))}main{padding:18px}}
@media(max-width:620px){.cards{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="layout">
<aside>
<h1>恋综项目当前整合稿</h1>
<p class="sub">短剧单集剧本 + 制作拆解资料<br>生成时间：${escapeHtml(new Date().toLocaleString("zh-CN", { hour12: false }))}</p>
<a class="toc-row" href="#overview"><span>当前进度</span><em>双线后台继续运行</em></a>
${toc}
</aside>
<main>
${renderOverview(reviewStatus, shortStatus, records)}
${body}
</main>
</div>
</body>
</html>`;
}

function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(OUTPUT_ROOT, { recursive: true });
  const reviewStatus = readJson(REVIEW_STATUS);
  const shortStatus = readJson(SHORT_STATUS);
  const records = buildRecords(reviewStatus, shortStatus);
  const html = renderHtml(reviewStatus, shortStatus, records);
  fs.writeFileSync(HTML_PATH, html, "utf-8");
  const manifest = {
    runId: RUN_ID,
    generatedAt: nowIso(),
    outputDir: OUTPUT_DIR,
    htmlPath: HTML_PATH,
    reviewStatusPath: REVIEW_STATUS,
    shortStatusPath: SHORT_STATUS,
    reviewCounts: reviewStatus.counts,
    shortCounts: shortStatus.counts,
    records: records.map((record) => ({
      index: record.index,
      title: record.title,
      shortStatus: record.short?.status || null,
      productionStatus: record.review?.status || null,
      hasShortScript: Boolean(record.shortScript),
      hasProductionScript: Boolean(record.productionScript),
      hasDirectorPlan: Boolean(record.directorPlan),
      hasStoryboardTable: Boolean(record.storyboardTable),
      hasReviewReport: Boolean(record.reviewReport),
      reviewGrade: record.review?.reviewGrade || null,
    })),
  };
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), "utf-8");
  fs.writeFileSync(LATEST_PATH, JSON.stringify({ runId: RUN_ID, outputDir: OUTPUT_DIR, htmlPath: HTML_PATH, generatedAt: manifest.generatedAt }, null, 2), "utf-8");
  console.log(JSON.stringify({ htmlPath: HTML_PATH, records: records.length, reviewCounts: reviewStatus.counts, shortCounts: shortStatus.counts }, null, 2));
}

main();
