#!/usr/bin/env python3
import argparse
import base64
import json
import mimetypes
import os
import re
import sqlite3
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse


DEFAULT_PROJECT_ID = 1782784147643


HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Toonflow 剪辑审查工作台</title>
  <style>
    :root {
      --bg: #111315;
      --panel: #1c2024;
      --panel-2: #242a30;
      --line: #343b43;
      --text: #eef2f4;
      --muted: #9aa6af;
      --accent: #37a6ff;
      --danger: #ff6b6b;
      --warn: #ffd166;
      --ok: #66d17a;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    button, input, select, textarea { font: inherit; }
    button { border: 1px solid var(--line); background: var(--panel-2); color: var(--text); border-radius: 6px; padding: 7px 10px; cursor: pointer; }
    button:hover { border-color: var(--accent); }
    textarea, input, select { width: 100%; border: 1px solid var(--line); background: #11161a; color: var(--text); border-radius: 6px; padding: 8px; }
    .app { display: grid; grid-template-columns: 320px minmax(520px, 1fr) 360px; height: 100vh; min-height: 720px; }
    .side, .inspect { border-right: 1px solid var(--line); background: var(--panel); overflow: auto; }
    .inspect { border-right: 0; border-left: 1px solid var(--line); }
    .top { position: sticky; top: 0; z-index: 5; background: rgba(28,32,36,.96); padding: 12px; border-bottom: 1px solid var(--line); }
    .main { display: grid; grid-template-rows: auto 1fr; min-width: 0; overflow: hidden; }
    .videoBar { padding: 10px 12px; border-bottom: 1px solid var(--line); background: #161a1e; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .stage { overflow: auto; padding: 14px; }
    .videoWrap { max-width: 980px; margin: 0 auto 12px; }
    video { width: 100%; background: #000; border: 1px solid var(--line); border-radius: 8px; display: block; }
    .canvasWrap { position: relative; max-width: 980px; margin: 0 auto; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: #050607; }
    canvas { display: block; width: 100%; height: auto; }
    .canvasHint { position: absolute; inset: 0; display: grid; place-items: center; color: var(--muted); pointer-events: none; }
    .grid { display: grid; gap: 8px; }
    .shot { padding: 10px 12px; border-bottom: 1px solid var(--line); cursor: pointer; }
    .shot:hover, .shot.active { background: #28313a; }
    .shotTitle { display: flex; justify-content: space-between; gap: 8px; font-weight: 700; }
    .muted { color: var(--muted); }
    .badge { display: inline-flex; align-items: center; border-radius: 999px; padding: 2px 7px; background: #303943; color: #dbe7ef; margin: 2px 4px 2px 0; font-size: 12px; }
    .badge.high { background: #593238; color: #ffd7dd; }
    .badge.medium { background: #55482d; color: #ffe6ae; }
    .row { display: flex; gap: 8px; align-items: center; }
    .row > * { flex: 1; }
    .section { padding: 12px; border-bottom: 1px solid var(--line); }
    .section h3 { margin: 0 0 8px; font-size: 15px; }
    .checks { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    label.check { display: flex; gap: 6px; align-items: flex-start; color: #dde4e8; font-size: 13px; }
    label.check input { width: auto; margin-top: 3px; }
    .thumbs { display: grid; grid-template-columns: repeat(5, minmax(80px, 1fr)); gap: 6px; }
    .thumb { border: 1px solid var(--line); border-radius: 6px; overflow: hidden; background: #0a0c0e; cursor: pointer; }
    .thumb.active { outline: 2px solid var(--accent); }
    .thumb.selected { outline: 2px solid var(--ok); }
    .thumb img { width: 100%; display: block; }
    .thumb small { display: block; padding: 3px 5px; color: var(--muted); }
    .pageImage { width: 100%; border: 1px solid var(--line); border-radius: 6px; background: #000; }
    .ann { border: 1px solid var(--line); border-radius: 6px; padding: 8px; background: #151a1f; margin-bottom: 8px; }
    .ann strong { color: #fff; }
    .status { color: var(--ok); min-height: 20px; }
    .danger { color: var(--danger); }
    .selectionPanel { max-width: 980px; margin: 0 auto 12px; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: #151a1f; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .pill { border-radius: 999px; padding: 4px 8px; background: #2b333b; color: #e8eef2; }
    .pill.accent { background: #173d5a; color: #d9f0ff; }
    @media (max-width: 1200px) { .app { grid-template-columns: 280px 1fr; } .inspect { grid-column: 1 / -1; height: 420px; } }
  </style>
</head>
<body>
<div class="app">
  <aside class="side">
    <div class="top">
      <div class="row">
        <input id="search" placeholder="搜索 EP / 角色 / 错误类型" />
        <button id="reload">刷新</button>
      </div>
      <div class="muted" id="summary"></div>
    </div>
    <div id="shotList"></div>
  </aside>

  <main class="main">
    <div class="videoBar">
      <button id="prevShot">上一镜</button>
      <button id="nextShot">下一镜</button>
      <button id="backFrame">退一帧</button>
      <button id="nextFrame">进一帧</button>
      <button id="markIn">设为开始帧</button>
      <button id="markOut">设为结束帧</button>
      <button id="addFrame">加入选帧</button>
      <button id="capture">截当前帧</button>
      <button id="clearBoxes">清框</button>
      <span class="muted" id="playInfo"></span>
    </div>
    <div class="stage">
      <div class="selectionPanel">
        <span class="pill accent" id="currentFrameInfo">当前帧：未定位</span>
        <span class="pill" id="rangeInfo">范围：未设置</span>
        <span class="pill" id="selectedFramesInfo">已选帧：0</span>
        <button id="clearSelection">清除选帧/范围</button>
      </div>
      <div class="videoWrap"><video id="video" controls crossorigin="anonymous"></video></div>
      <div class="canvasWrap"><canvas id="canvas" width="1280" height="720"></canvas><div id="canvasHint" class="canvasHint">截当前帧后，在这里拖动画框标注问题区域</div></div>
      <div class="section">
        <h3>抽帧审查页</h3>
        <div class="row">
          <select id="pageSelect"></select>
          <button id="showPage">打开本页拼图</button>
        </div>
        <img id="pageImage" class="pageImage" />
      </div>
      <div class="section">
        <h3>当前镜头抽帧</h3>
        <div id="thumbs" class="thumbs"></div>
      </div>
    </div>
  </main>

  <aside class="inspect">
    <div class="top">
      <div id="currentTitle" style="font-weight:800"></div>
      <div id="currentMeta" class="muted"></div>
      <div class="status" id="status"></div>
    </div>
    <div class="section">
      <h3>AI 初识别风险</h3>
      <div id="aiFlags"></div>
    </div>
    <div class="section">
      <h3>错误类型</h3>
      <div id="errorTypes" class="checks"></div>
    </div>
    <div class="section">
      <h3>严重程度 / 处理建议</h3>
      <div class="row">
        <select id="severity">
          <option value="high">高：明显穿帮</option>
          <option value="medium">中：违和需修</option>
          <option value="low">低：可接受但记录</option>
        </select>
        <select id="repairAction">
          <option value="regenerate_video">重生成视频片段</option>
          <option value="regenerate_image">gpt-img2 重生成图</option>
          <option value="add_bridge_shot">补过渡分镜/视频</option>
          <option value="add_black_transition">加黑幕/字幕过渡</option>
          <option value="trim_or_cut">剪掉/缩短</option>
          <option value="reject_es">ES/弃用镜头</option>
          <option value="keep_note">仅记录</option>
        </select>
      </div>
    </div>
    <div class="section">
      <h3>人工原因</h3>
      <textarea id="reason" rows="5" placeholder="写清楚：哪几帧，谁错了，应该是什么，建议怎么修。"></textarea>
      <div class="row" style="margin-top:8px">
        <button id="save">保存标注</button>
        <button id="markResolved">标为已处理</button>
      </div>
    </div>
    <div class="section">
      <h3>历史标注</h3>
      <div id="annotations"></div>
    </div>
  </aside>
</div>

<script>
const ERROR_TYPES = [
  ["no_lip_motion", "说话没动嘴"],
  ["wrong_speaker", "说话人错位"],
  ["wardrobe_drift", "服饰漂移"],
  ["hard_transition", "转场割裂"],
  ["weird_walkie_talkie", "导演对讲机违和"],
  ["audio_bgm_jump", "BGM突变"],
  ["missing_bridge_story", "缺少过渡剧情"],
  ["missing_glasses", "眼镜消失"],
  ["duplicate_character", "重复人物"],
  ["sudden_appearance", "突然出现"],
  ["impossible_prop", "道具位置错误"],
  ["luggage_on_wall", "行李箱挂墙/门"],
  ["other", "其他"]
];
let manifest, shots = [], currentShotIndex = 0, currentFrame = null, annotations = [];
let rangeStart = null, rangeEnd = null, selectedFrames = [];
let boxes = [], drawing = null, capturedDataUrl = null;
const $ = (id) => document.getElementById(id);
const video = $("video"), canvas = $("canvas"), ctx = canvas.getContext("2d");

function fileUrl(rel) { return "/file/" + rel.split("/").map(encodeURIComponent).join("/"); }
function setStatus(text, isError=false) { $("status").textContent = text; $("status").className = isError ? "status danger" : "status"; }
function selectedTypes() { return [...document.querySelectorAll("input[name=etype]:checked")].map(i => i.value); }
function fmt(t) { return Number.isFinite(Number(t)) ? `${Number(t).toFixed(2)}s` : "未设置"; }

async function api(path, opts={}) {
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error(await res.text());
  return res.headers.get("content-type")?.includes("application/json") ? res.json() : res.text();
}

async function loadAll() {
  manifest = await api("/api/manifest");
  shots = manifest.shots || [];
  annotations = await api("/api/annotations");
  $("summary").textContent = `${manifest.runId} · ${shots.length}镜 · ${manifest.totalFrameThumbs}帧缩略图`;
  renderErrorTypes();
  renderShotList();
  selectShot(currentShotIndex);
}

function renderErrorTypes() {
  $("errorTypes").innerHTML = ERROR_TYPES.map(([v, t]) => `<label class="check"><input type="checkbox" name="etype" value="${v}"><span>${t}</span></label>`).join("");
}

function renderShotList() {
  const q = $("search").value.trim().toLowerCase();
  const counts = new Map();
  for (const ann of annotations) counts.set(ann.shotKey, (counts.get(ann.shotKey) || 0) + 1);
  $("shotList").innerHTML = shots.map((shot, i) => {
    const text = `${shot.shotKey} ${shot.roleNames.join(" ")} ${shot.aiFlags.map(f=>f.type).join(" ")}`.toLowerCase();
    if (q && !text.includes(q)) return "";
    const flags = (shot.aiFlags || []).slice(0, 3).map(f => `<span class="badge ${f.severity}">${f.type}</span>`).join("");
    const ann = counts.get(shot.shotKey) ? `<span class="badge high">${counts.get(shot.shotKey)}条</span>` : "";
    return `<div class="shot ${i===currentShotIndex?'active':''}" data-i="${i}">
      <div class="shotTitle"><span>${shot.shotKey}</span><span>${Math.round(shot.duration||0)}s</span></div>
      <div class="muted">${shot.roleNames.join(" / ") || "无角色绑定"}</div>
      <div>${flags}${ann}</div>
    </div>`;
  }).join("");
  document.querySelectorAll(".shot").forEach(el => el.onclick = () => selectShot(Number(el.dataset.i)));
}

function selectShot(i) {
  if (!shots.length) return;
  currentShotIndex = Math.max(0, Math.min(shots.length - 1, i));
  const shot = shots[currentShotIndex];
  video.src = fileUrl(shot.videoRel);
  video.currentTime = 0;
  currentFrame = null;
  rangeStart = null;
  rangeEnd = null;
  selectedFrames = [];
  boxes = [];
  capturedDataUrl = null;
  $("currentTitle").textContent = `${shot.shotKey} · videoId ${shot.videoId}`;
  $("currentMeta").textContent = `${shot.roleNames.join(" / ")} · ${Math.round(shot.duration||0)}s · ${shot.frameCount||0}帧`;
  $("playInfo").textContent = `${shot.shotKey}`;
  $("aiFlags").innerHTML = (shot.aiFlags || []).map(f => `<div class="ann"><strong>${f.type}</strong><br><span class="muted">${f.reason}</span></div>`).join("") || "<span class='muted'>无初筛风险</span>";
  renderPages(shot);
  renderThumbs(shot, 1);
  renderAnnotations();
  renderShotList();
  drawBlank();
  updateSelectionUI();
}

function renderPages(shot) {
  $("pageSelect").innerHTML = (shot.pages || []).map(p => `<option value="${p.page}">第 ${p.page} 页</option>`).join("");
  showPage();
}

function showPage() {
  const shot = shots[currentShotIndex];
  const page = Number($("pageSelect").value || 1);
  const found = (shot.pages || []).find(p => p.page === page);
  $("pageImage").src = found ? fileUrl(found.imageRel) : "";
  renderThumbs(shot, page);
}

function renderThumbs(shot, page) {
  const frames = (shot.frames || []).filter(f => f.page === page);
  const selectedKeys = new Set(selectedFrames.map(f => `${f.time.toFixed(3)}|${f.frameRel || ""}`));
  $("thumbs").innerHTML = frames.map(f => `<div class="thumb" data-t="${f.time}" data-rel="${f.frameRel}">
    <img src="${fileUrl(f.frameRel)}"><small>${f.time.toFixed(2)}s</small>
  </div>`).join("");
  document.querySelectorAll(".thumb").forEach(el => el.onclick = () => {
    video.currentTime = Number(el.dataset.t);
    currentFrame = {time: Number(el.dataset.t), frameRel: el.dataset.rel};
    addSelectedFrame(currentFrame);
    setStatus(`已选中 ${currentFrame.time.toFixed(2)}s 这一帧`);
  });
  document.querySelectorAll(".thumb").forEach(el => {
    const key = `${Number(el.dataset.t).toFixed(3)}|${el.dataset.rel || ""}`;
    if (selectedKeys.has(key)) el.classList.add("selected");
  });
}

function drawBlank() {
  ctx.fillStyle = "#050607";
  ctx.fillRect(0,0,canvas.width,canvas.height);
  $("canvasHint").style.display = "grid";
}

function drawCapture() {
  const ratio = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16/9;
  canvas.width = 1280;
  canvas.height = Math.round(canvas.width / ratio);
  try {
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    capturedDataUrl = canvas.toDataURL("image/jpeg", 0.86);
    $("canvasHint").style.display = "none";
  } catch (err) {
    setStatus("截图失败：" + err.message, true);
  }
  drawBoxes();
}

function addSelectedFrame(frame) {
  if (!frame) return;
  const key = `${Number(frame.time).toFixed(3)}|${frame.frameRel || ""}`;
  if (!selectedFrames.some(f => `${Number(f.time).toFixed(3)}|${f.frameRel || ""}` === key)) {
    selectedFrames.push({ time: Number(frame.time), frameRel: frame.frameRel || null });
    selectedFrames.sort((a, b) => a.time - b.time);
  }
  currentFrame = frame;
  updateSelectionUI();
  const shot = shots[currentShotIndex];
  renderThumbs(shot, Number($("pageSelect").value || 1));
}

function updateSelectionUI() {
  const t = Number(video.currentTime || currentFrame?.time || 0);
  $("currentFrameInfo").textContent = `当前帧：${fmt(t)}`;
  const a = rangeStart == null ? null : Math.min(rangeStart, rangeEnd ?? rangeStart);
  const b = rangeStart == null ? null : Math.max(rangeStart, rangeEnd ?? rangeStart);
  $("rangeInfo").textContent = a == null ? "范围：未设置" : `范围：${fmt(a)} - ${fmt(b)}`;
  $("selectedFramesInfo").textContent = selectedFrames.length
    ? `已选帧：${selectedFrames.map(f => fmt(f.time)).join(", ")}`
    : "已选帧：0";
}

function drawBoxes() {
  if (!capturedDataUrl) return;
  const img = new Image();
  img.onload = () => {
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#37a6ff";
    ctx.lineWidth = 4;
    ctx.fillStyle = "rgba(55,166,255,.16)";
    boxes.forEach((b, idx) => {
      ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = "#37a6ff";
      ctx.fillText(String(idx + 1), b.x + 6, b.y + 18);
      ctx.fillStyle = "rgba(55,166,255,.16)";
    });
    if (drawing) {
      ctx.fillRect(drawing.x, drawing.y, drawing.w, drawing.h);
      ctx.strokeRect(drawing.x, drawing.y, drawing.w, drawing.h);
    }
  };
  img.src = capturedDataUrl;
}

function canvasPoint(ev) {
  const r = canvas.getBoundingClientRect();
  return {x: Math.round((ev.clientX - r.left) * canvas.width / r.width), y: Math.round((ev.clientY - r.top) * canvas.height / r.height)};
}

canvas.addEventListener("mousedown", ev => {
  if (!capturedDataUrl) drawCapture();
  const p = canvasPoint(ev);
  drawing = {x: p.x, y: p.y, w: 0, h: 0};
});
canvas.addEventListener("mousemove", ev => {
  if (!drawing) return;
  const p = canvasPoint(ev);
  drawing.w = p.x - drawing.x;
  drawing.h = p.y - drawing.y;
  drawBoxes();
});
canvas.addEventListener("mouseup", () => {
  if (!drawing) return;
  let b = drawing;
  if (b.w < 0) { b.x += b.w; b.w = Math.abs(b.w); }
  if (b.h < 0) { b.y += b.h; b.h = Math.abs(b.h); }
  if (b.w > 8 && b.h > 8) boxes.push(b);
  drawing = null;
  drawBoxes();
});

function renderAnnotations() {
  const shot = shots[currentShotIndex];
  const list = annotations.filter(a => a.shotKey === shot.shotKey).sort((a,b) => b.id - a.id);
  $("annotations").innerHTML = list.map(a => `<div class="ann">
    <strong>#${a.id} ${a.severity} · ${Number(a.timeSeconds||0).toFixed(2)}s</strong>
    <div class="muted">${a.startSeconds == null ? "单帧" : `范围 ${Number(a.startSeconds).toFixed(2)}s - ${Number(a.endSeconds ?? a.startSeconds).toFixed(2)}s`} · 选帧 ${(a.selectedFrames || []).map(f => Number(f.time).toFixed(2) + "s").join(", ") || "无"}</div>
    <div>${(a.errorTypes||[]).join(" / ")}</div>
    <div class="muted">${a.repairAction} · ${a.status}</div>
    <div>${a.reason || ""}</div>
    ${a.captureRel ? `<img style="width:100%;margin-top:6px;border-radius:4px" src="${fileUrl(a.captureRel)}">` : ""}
  </div>`).join("") || "<span class='muted'>当前镜头还没有人工标注</span>";
}

async function saveAnnotation(status="open") {
  const shot = shots[currentShotIndex];
  if (!currentFrame) currentFrame = {time: video.currentTime, frameRel: null};
  const payload = {
    projectId: manifest.projectId,
    runId: manifest.runId,
    shotKey: shot.shotKey,
    episode: shot.episode,
    episodeIndex: shot.episodeIndex,
    globalIndex: shot.globalIndex,
    videoId: shot.videoId,
    timeSeconds: Number(video.currentTime || currentFrame.time || 0),
    startSeconds: rangeStart == null ? null : Math.min(rangeStart, rangeEnd ?? rangeStart),
    endSeconds: rangeStart == null ? null : Math.max(rangeStart, rangeEnd ?? rangeStart),
    frameRel: currentFrame.frameRel,
    selectedFrames,
    captureDataUrl: capturedDataUrl,
    errorTypes: selectedTypes(),
    severity: $("severity").value,
    repairAction: $("repairAction").value,
    reason: $("reason").value,
    boxes,
    status
  };
  const saved = await api("/api/annotations", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(payload)});
  annotations.unshift(saved);
  $("reason").value = "";
  document.querySelectorAll("input[name=etype]").forEach(i => i.checked = false);
  boxes = [];
  setStatus(`已保存标注 #${saved.id}`);
  renderAnnotations();
  renderShotList();
}

$("reload").onclick = loadAll;
$("search").oninput = renderShotList;
$("prevShot").onclick = () => selectShot(currentShotIndex - 1);
$("nextShot").onclick = () => selectShot(currentShotIndex + 1);
$("backFrame").onclick = () => { video.currentTime = Math.max(0, video.currentTime - 1 / 24); updateSelectionUI(); };
$("nextFrame").onclick = () => { video.currentTime = Math.min(video.duration || 9999, video.currentTime + 1 / 24); updateSelectionUI(); };
$("markIn").onclick = () => { rangeStart = Number(video.currentTime || 0); if (rangeEnd != null && rangeEnd < rangeStart) rangeEnd = rangeStart; updateSelectionUI(); setStatus(`开始帧 ${fmt(rangeStart)}`); };
$("markOut").onclick = () => { rangeEnd = Number(video.currentTime || 0); if (rangeStart == null) rangeStart = rangeEnd; updateSelectionUI(); setStatus(`结束帧 ${fmt(rangeEnd)}`); };
$("addFrame").onclick = () => { addSelectedFrame({ time: Number(video.currentTime || 0), frameRel: null }); setStatus(`已加入 ${fmt(video.currentTime)}`); };
$("capture").onclick = () => { drawCapture(); currentFrame = {time: video.currentTime, frameRel: null}; addSelectedFrame(currentFrame); setStatus(`已截取 ${video.currentTime.toFixed(2)}s，可拖动画框`); };
$("clearBoxes").onclick = () => { boxes = []; drawBoxes(); };
$("clearSelection").onclick = () => { rangeStart = null; rangeEnd = null; selectedFrames = []; currentFrame = null; updateSelectionUI(); renderThumbs(shots[currentShotIndex], Number($("pageSelect").value || 1)); };
$("showPage").onclick = showPage;
$("pageSelect").onchange = showPage;
$("save").onclick = () => saveAnnotation("open").catch(e => setStatus(e.message, true));
$("markResolved").onclick = () => saveAnnotation("resolved").catch(e => setStatus(e.message, true));
video.addEventListener("timeupdate", () => { $("playInfo").textContent = `${shots[currentShotIndex]?.shotKey || ""} · ${video.currentTime.toFixed(2)}s`; updateSelectionUI(); });
loadAll().catch(e => setStatus(e.message, true));
</script>
</body>
</html>"""


class ReviewStore:
    def __init__(self, db_path, root, work_dir):
        self.db_path = db_path
        self.root = root
        self.work_dir = work_dir
        self.lock = threading.Lock()
        self.init_db()

    def connect(self):
        con = sqlite3.connect(self.db_path)
        con.row_factory = sqlite3.Row
        return con

    def init_db(self):
        with self.connect() as con:
            con.execute(
                """
                create table if not exists review_annotations (
                  id integer primary key autoincrement,
                  project_id integer not null,
                  run_id text not null,
                  shot_key text not null,
                  episode integer,
                  episode_index integer,
                  global_index integer,
                  video_id integer,
                  time_seconds real,
                  start_seconds real,
                  end_seconds real,
                  frame_rel text,
                  capture_rel text,
                  selected_frames_json text not null default '[]',
                  error_types_json text not null,
                  severity text,
                  repair_action text,
                  reason text,
                  boxes_json text not null,
                  status text not null default 'open',
                  created_at text not null,
                  updated_at text not null
                )
                """
            )
            con.execute("create index if not exists idx_review_annotations_shot on review_annotations(run_id, shot_key)")
            existing = {row["name"] for row in con.execute("pragma table_info(review_annotations)").fetchall()}
            migrations = {
                "start_seconds": "alter table review_annotations add column start_seconds real",
                "end_seconds": "alter table review_annotations add column end_seconds real",
                "selected_frames_json": "alter table review_annotations add column selected_frames_json text not null default '[]'",
            }
            for column, sql in migrations.items():
                if column not in existing:
                    con.execute(sql)

    def list_annotations(self, run_id):
        with self.connect() as con:
            rows = con.execute("select * from review_annotations where run_id = ? order by id desc", (run_id,)).fetchall()
        return [self.row_to_json(row) for row in rows]

    def row_to_json(self, row):
        return {
            "id": row["id"],
            "projectId": row["project_id"],
            "runId": row["run_id"],
            "shotKey": row["shot_key"],
            "episode": row["episode"],
            "episodeIndex": row["episode_index"],
            "globalIndex": row["global_index"],
            "videoId": row["video_id"],
            "timeSeconds": row["time_seconds"],
            "startSeconds": row["start_seconds"],
            "endSeconds": row["end_seconds"],
            "frameRel": row["frame_rel"],
            "captureRel": row["capture_rel"],
            "selectedFrames": json.loads(row["selected_frames_json"] or "[]"),
            "errorTypes": json.loads(row["error_types_json"] or "[]"),
            "severity": row["severity"],
            "repairAction": row["repair_action"],
            "reason": row["reason"],
            "boxes": json.loads(row["boxes_json"] or "[]"),
            "status": row["status"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
        }

    def save_capture(self, data_url, shot_key):
        if not data_url:
            return None
        match = re.match(r"^data:image/(png|jpeg|jpg);base64,(.+)$", data_url)
        if not match:
            return None
        ext = "jpg" if match.group(1) in ("jpeg", "jpg") else "png"
        capture_dir = self.work_dir / "captures" / shot_key
        capture_dir.mkdir(parents=True, exist_ok=True)
        name = f"capture_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{int(time.time()*1000)%100000}.{ext}"
        out_path = capture_dir / name
        out_path.write_bytes(base64.b64decode(match.group(2)))
        return out_path.resolve().relative_to(self.root.resolve()).as_posix()

    def insert_annotation(self, payload):
        now = datetime.now().isoformat(timespec="seconds")
        capture_rel = self.save_capture(payload.get("captureDataUrl"), payload.get("shotKey") or "unknown")
        with self.lock, self.connect() as con:
            cur = con.execute(
                """
                insert into review_annotations (
                  project_id, run_id, shot_key, episode, episode_index, global_index, video_id,
                  time_seconds, start_seconds, end_seconds, frame_rel, capture_rel, selected_frames_json, error_types_json, severity,
                  repair_action, reason, boxes_json, status, created_at, updated_at
                ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(payload.get("projectId") or DEFAULT_PROJECT_ID),
                    payload.get("runId") or "",
                    payload.get("shotKey") or "",
                    payload.get("episode"),
                    payload.get("episodeIndex"),
                    payload.get("globalIndex"),
                    payload.get("videoId"),
                    float(payload.get("timeSeconds") or 0),
                    payload.get("startSeconds"),
                    payload.get("endSeconds"),
                    payload.get("frameRel"),
                    capture_rel,
                    json.dumps(payload.get("selectedFrames") or [], ensure_ascii=False),
                    json.dumps(payload.get("errorTypes") or [], ensure_ascii=False),
                    payload.get("severity") or "medium",
                    payload.get("repairAction") or "regenerate_video",
                    payload.get("reason") or "",
                    json.dumps(payload.get("boxes") or [], ensure_ascii=False),
                    payload.get("status") or "open",
                    now,
                    now,
                ),
            )
            row = con.execute("select * from review_annotations where id = ?", (cur.lastrowid,)).fetchone()
        return self.row_to_json(row)


def latest_run_id(root, project_id):
    latest = root / "data" / "oss" / str(project_id) / "review_workbench" / "latest.txt"
    if latest.exists():
        return latest.read_text(encoding="utf-8").strip()
    parent = root / "data" / "oss" / str(project_id) / "review_workbench"
    runs = [p for p in parent.glob("*") if p.is_dir()]
    if not runs:
        raise FileNotFoundError("No review_workbench run found. Run scripts/extract_review_frames.py first.")
    return sorted(runs, key=lambda p: p.stat().st_mtime)[-1].name


def make_handler(root, project_id, run_id, manifest_path, store):
    class Handler(BaseHTTPRequestHandler):
        server_version = "ToonflowReviewWorkbench/1.0"

        def log_message(self, fmt, *args):
            print("%s - %s" % (self.address_string(), fmt % args))

        def send_json(self, data, status=200):
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def send_text(self, text, status=200, content_type="text/html; charset=utf-8"):
            body = text.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def read_json(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            try:
                if path == "/":
                    self.send_text(HTML)
                elif path == "/api/manifest":
                    self.send_json(json.loads(manifest_path.read_text(encoding="utf-8")))
                elif path == "/api/annotations":
                    self.send_json(store.list_annotations(run_id))
                elif path.startswith("/file/"):
                    rel = unquote(path[len("/file/") :])
                    self.send_file(root / rel)
                else:
                    self.send_text("not found", 404, "text/plain; charset=utf-8")
            except Exception as exc:
                self.send_text(str(exc), 500, "text/plain; charset=utf-8")

        def do_POST(self):
            parsed = urlparse(self.path)
            try:
                if parsed.path == "/api/annotations":
                    self.send_json(store.insert_annotation(self.read_json()))
                else:
                    self.send_text("not found", 404, "text/plain; charset=utf-8")
            except Exception as exc:
                self.send_text(str(exc), 500, "text/plain; charset=utf-8")

        def send_file(self, path):
            resolved = Path(path).resolve()
            if not str(resolved).lower().startswith(str(root.resolve()).lower()):
                self.send_text("forbidden", 403, "text/plain; charset=utf-8")
                return
            if not resolved.exists() or not resolved.is_file():
                self.send_text("missing file", 404, "text/plain; charset=utf-8")
                return
            size = resolved.stat().st_size
            ctype = mimetypes.guess_type(str(resolved))[0] or "application/octet-stream"
            range_header = self.headers.get("Range")
            start, end = 0, size - 1
            status = 200
            if range_header:
                m = re.match(r"bytes=(\d*)-(\d*)", range_header)
                if m:
                    status = 206
                    if m.group(1):
                        start = int(m.group(1))
                    if m.group(2):
                        end = min(size - 1, int(m.group(2)))
            if start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(end - start + 1))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            with resolved.open("rb") as fh:
                fh.seek(start)
                remaining = end - start + 1
                while remaining > 0:
                    chunk = fh.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)

    return Handler


def main():
    parser = argparse.ArgumentParser(description="Run local Toonflow review annotation workbench.")
    parser.add_argument("--project-id", type=int, default=DEFAULT_PROJECT_ID)
    parser.add_argument("--run-id", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18666)
    args = parser.parse_args()

    root = Path.cwd().resolve()
    run_id = args.run_id or latest_run_id(root, args.project_id)
    work_dir = root / "data" / "oss" / str(args.project_id) / "review_workbench" / run_id
    manifest_path = work_dir / "manifest.json"
    if not manifest_path.exists():
        raise SystemExit(f"manifest not found: {manifest_path}")
    store = ReviewStore(work_dir / "review.sqlite", root, work_dir)
    handler = make_handler(root, args.project_id, run_id, manifest_path, store)
    httpd = ThreadingHTTPServer((args.host, args.port), handler)
    print(f"Review workbench: http://{args.host}:{args.port}")
    print(f"Manifest: {manifest_path}")
    print(f"Annotation DB: {work_dir / 'review.sqlite'}")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
