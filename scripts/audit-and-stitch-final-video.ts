import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { createRequire } from "module";
import sharp from "sharp";

const require = createRequire(__filename);
const Database = require("better-sqlite3") as any;

const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const EPISODE_SPEC = process.env.TOONFLOW_EPISODES || "1-10";
const RUN_ID = process.env.TOONFLOW_FINAL_RUN_ID || new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
const ROOT = process.cwd();
const EXPORT_DIR = path.join(ROOT, "data", "oss", String(PROJECT_ID), "export");
const AUDIT_DIR = path.join(ROOT, "data", "oss", String(PROJECT_ID), "audit", RUN_ID);
const FRAME_DIR = path.join(AUDIT_DIR, "frames");
const SEGMENT_DIR = path.join(AUDIT_DIR, "segments");
const REPORT_JSON = path.join(AUDIT_DIR, "final-audit.json");
const REPORT_MD = path.join(AUDIT_DIR, "final-audit.md");
const CONCAT_LIST = path.join(AUDIT_DIR, "final-concat.txt");
const OUTPUT_PATH = path.join(EXPORT_DIR, `lianzong_full_EP01-EP10_audited_${RUN_ID}.mp4`);

type Severity = "blocker" | "warning" | "info";

type AssetInfo = {
  id: number;
  name: string;
  type: string;
};

type Shot = {
  globalIndex: number;
  episode: number;
  episodeIndex: number;
  storyboardId: number;
  trackId: number;
  videoId: number;
  filePath: string;
  localPath: string;
  videoDesc: string;
  assets: AssetInfo[];
  roleNames: string[];
  sceneNames: string[];
  probe?: ProbeInfo;
  frames?: ShotFrames;
  trimStartSeconds?: number;
};

type ProbeInfo = {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoCodec: string;
  audioCodec?: string;
};

type FrameStats = {
  file: string;
  avg: [number, number, number];
  centerAvg: [number, number, number];
  luma: number;
  histogram: number[];
  hash: number[];
};

type ShotFrames = {
  first: FrameStats;
  middle: FrameStats;
  last: FrameStats;
};

type Issue = {
  severity: Severity;
  code: string;
  message: string;
  shot?: number;
  nextShot?: number;
  episode?: number;
  details?: Record<string, unknown>;
};

function parseEpisodes(spec: string) {
  return spec.split(",").flatMap((part) => {
    const trimmed = part.trim();
    const range = trimmed.match(/^(\d+)-(\d+)$/);
    if (!range) return [Number(trimmed)].filter(Boolean);
    const start = Number(range[1]);
    const end = Number(range[2]);
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  });
}

function ossPathToLocal(filePath: string) {
  const normalized = filePath.replace(/^\/+/, "").replace(/\//g, path.sep);
  return path.join(ROOT, "data", "oss", normalized);
}

function run(command: string, args: string[], label: string) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 50,
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed: ${(result.stderr || result.stdout).slice(-4000)}`);
  }
  return result;
}

function ffprobe(filePath: string): ProbeInfo {
  const result = run(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath],
    `ffprobe ${filePath}`,
  );
  const data = JSON.parse(result.stdout);
  const video = data.streams.find((stream: any) => stream.codec_type === "video");
  const audio = data.streams.find((stream: any) => stream.codec_type === "audio");
  if (!video) throw new Error(`no video stream: ${filePath}`);
  const fpsParts = String(video.avg_frame_rate || "0/1").split("/").map(Number);
  const fps = fpsParts[1] ? fpsParts[0] / fpsParts[1] : Number(video.avg_frame_rate || 0);
  return {
    duration: Number(video.duration || data.format?.duration || 0),
    width: Number(video.width || 0),
    height: Number(video.height || 0),
    fps,
    hasAudio: Boolean(audio),
    videoCodec: String(video.codec_name || ""),
    audioCodec: audio ? String(audio.codec_name || "") : undefined,
  };
}

function runDetectFilter(filePath: string, filter: string, label: string) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", filePath, "-vf", filter, "-an", "-f", "null", "-"], {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 50,
  });
  return {
    ok: result.status === 0,
    stderr: result.stderr || "",
    label,
  };
}

function parseBlackDetect(stderr: string) {
  return [...stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)].map((match) => ({
    start: Number(match[1]),
    end: Number(match[2]),
    duration: Number(match[3]),
  }));
}

function parseFreezeDetect(stderr: string) {
  const starts = [...stderr.matchAll(/freeze_start:\s*([\d.]+)/g)].map((match) => Number(match[1]));
  const ends = [...stderr.matchAll(/freeze_end:\s*([\d.]+)\s*\|\s*freeze_duration:\s*([\d.]+)/g)].map((match) => ({
    end: Number(match[1]),
    duration: Number(match[2]),
  }));
  return ends.map((item, index) => ({ start: starts[index] ?? Math.max(0, item.end - item.duration), ...item }));
}

function safeTime(duration: number, position: "first" | "middle" | "last") {
  if (position === "first") return Math.min(0.35, Math.max(0, duration * 0.1));
  if (position === "middle") return Math.max(0, duration / 2);
  return Math.max(0, duration - Math.min(0.35, Math.max(0.05, duration * 0.1)));
}

function extractFrame(videoPath: string, time: number, outPath: string) {
  run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-ss", time.toFixed(3), "-i", videoPath, "-frames:v", "1", "-vf", "scale=320:-1", outPath], `extract frame ${outPath}`);
}

async function frameStats(file: string): Promise<FrameStats> {
  const image = sharp(file).removeAlpha();
  const meta = await image.metadata();
  const width = meta.width || 320;
  const height = meta.height || 180;
  const full = await image.clone().resize(64, 36, { fit: "fill" }).raw().toBuffer();
  const center = await image
    .clone()
    .extract({
      left: Math.floor(width * 0.25),
      top: Math.floor(height * 0.2),
      width: Math.max(1, Math.floor(width * 0.5)),
      height: Math.max(1, Math.floor(height * 0.6)),
    })
    .resize(32, 32, { fit: "fill" })
    .raw()
    .toBuffer();
  const avg = averageRgb(full);
  const centerAvg = averageRgb(center);
  const luma = 0.2126 * avg[0] + 0.7152 * avg[1] + 0.0722 * avg[2];
  const histogram = histogram16(center);
  const hash = await grayscaleHash(file);
  return { file, avg, centerAvg, luma, histogram, hash };
}

function averageRgb(buffer: Buffer): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  const pixels = Math.max(1, buffer.length / 3);
  for (let index = 0; index < buffer.length; index += 3) {
    r += buffer[index];
    g += buffer[index + 1];
    b += buffer[index + 2];
  }
  return [Math.round(r / pixels), Math.round(g / pixels), Math.round(b / pixels)];
}

function histogram16(buffer: Buffer) {
  const hist = Array.from({ length: 48 }, () => 0);
  const pixels = Math.max(1, buffer.length / 3);
  for (let index = 0; index < buffer.length; index += 3) {
    hist[Math.floor(buffer[index] / 16)]++;
    hist[16 + Math.floor(buffer[index + 1] / 16)]++;
    hist[32 + Math.floor(buffer[index + 2] / 16)]++;
  }
  return hist.map((value) => value / pixels);
}

async function grayscaleHash(file: string) {
  const data = await sharp(file).resize(16, 16, { fit: "fill" }).greyscale().raw().toBuffer();
  const avg = data.reduce((sum, value) => sum + value, 0) / data.length;
  return [...data].map((value) => (value >= avg ? 1 : 0));
}

function histogramDistance(left: number[], right: number[]) {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += Math.abs(left[index] - right[index]);
  return sum / left.length;
}

function hashDistance(left: number[], right: number[]) {
  let diff = 0;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) diff++;
  return diff / left.length;
}

function colorDistance(left: [number, number, number], right: [number, number, number]) {
  return Math.sqrt((left[0] - right[0]) ** 2 + (left[1] - right[1]) ** 2 + (left[2] - right[2]) ** 2);
}

function shellQuoteForConcat(filePath: string) {
  return `file '${filePath.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
}

async function loadShots(episodes: number[]) {
  const db = new Database(path.join(ROOT, "data", "db2.sqlite"), { readonly: true });
  const rows = db
    .prepare(
      `
      select
        sb.id as storyboardId,
        sb.scriptId as episode,
        sb."index" as episodeIndex,
        sb.trackId as trackId,
        sb.videoDesc as videoDesc,
        vt.videoId as videoId,
        v.filePath as filePath
      from o_storyboard sb
      join o_videoTrack vt on vt.id = sb.trackId
      join o_video v on v.id = vt.videoId
      where sb.projectId = ?
      order by sb.scriptId asc, sb."index" asc
    `,
    )
    .all(PROJECT_ID) as any[];
  const binds = db
    .prepare(
      `
      select b.storyboardId, a.id, a.name, a.type
      from o_assets2Storyboard b
      join o_assets a on a.id = b.assetId
    `,
    )
    .all() as any[];
  db.close();

  const assetsByStoryboard = new Map<number, AssetInfo[]>();
  for (const bind of binds) {
    const list = assetsByStoryboard.get(Number(bind.storyboardId)) || [];
    list.push({ id: Number(bind.id), name: String(bind.name || ""), type: String(bind.type || "") });
    assetsByStoryboard.set(Number(bind.storyboardId), list);
  }

  return rows
    .filter((row) => episodes.includes(Number(row.episode)))
    .map((row, index): Shot => {
      const assets = assetsByStoryboard.get(Number(row.storyboardId)) || [];
      return {
        globalIndex: index + 1,
        episode: Number(row.episode),
        episodeIndex: Number(row.episodeIndex) + 1,
        storyboardId: Number(row.storyboardId),
        trackId: Number(row.trackId),
        videoId: Number(row.videoId),
        filePath: String(row.filePath || ""),
        localPath: ossPathToLocal(String(row.filePath || "")),
        videoDesc: String(row.videoDesc || ""),
        assets,
        roleNames: assets.filter((asset) => asset.type === "role").map((asset) => asset.name),
        sceneNames: assets.filter((asset) => asset.type === "scene").map((asset) => asset.name),
      };
    });
}

async function auditShots(shots: Shot[]) {
  const issues: Issue[] = [];
  await fs.mkdir(FRAME_DIR, { recursive: true });
  for (const shot of shots) {
    if (!fsSync.existsSync(shot.localPath)) {
      issues.push({ severity: "blocker", code: "missing_video", message: `Missing selected video file`, shot: shot.globalIndex, episode: shot.episode, details: { path: shot.localPath } });
      continue;
    }
    try {
      shot.probe = ffprobe(shot.localPath);
    } catch (error) {
      issues.push({ severity: "blocker", code: "unreadable_video", message: `Unreadable selected video`, shot: shot.globalIndex, episode: shot.episode, details: { error: String(error) } });
      continue;
    }
    if (!shot.probe.duration || shot.probe.duration < 1) {
      issues.push({ severity: "blocker", code: "too_short", message: `Video duration is too short`, shot: shot.globalIndex, episode: shot.episode, details: { duration: shot.probe.duration } });
    }
    if (!shot.probe.hasAudio) {
      issues.push({ severity: "warning", code: "missing_audio", message: `Video has no audio stream`, shot: shot.globalIndex, episode: shot.episode });
    }
    const black = runDetectFilter(shot.localPath, "blackdetect=d=0.5:pix_th=0.1", "blackdetect");
    for (const segment of parseBlackDetect(black.stderr)) {
      issues.push({ severity: segment.duration >= 1.5 ? "blocker" : "warning", code: "black_segment", message: `Black segment detected`, shot: shot.globalIndex, episode: shot.episode, details: segment });
    }
    const freeze = runDetectFilter(shot.localPath, "freezedetect=n=-50dB:d=2", "freezedetect");
    for (const segment of parseFreezeDetect(freeze.stderr)) {
      issues.push({ severity: segment.duration >= 4 ? "blocker" : "warning", code: "freeze_segment", message: `Freeze segment detected`, shot: shot.globalIndex, episode: shot.episode, details: segment });
    }

    const frameBase = `${String(shot.globalIndex).padStart(3, "0")}_EP${String(shot.episode).padStart(2, "0")}_S${String(shot.episodeIndex).padStart(2, "0")}`;
    const first = path.join(FRAME_DIR, `${frameBase}_first.jpg`);
    const middle = path.join(FRAME_DIR, `${frameBase}_middle.jpg`);
    const last = path.join(FRAME_DIR, `${frameBase}_last.jpg`);
    extractFrame(shot.localPath, safeTime(shot.probe.duration, "first"), first);
    extractFrame(shot.localPath, safeTime(shot.probe.duration, "middle"), middle);
    extractFrame(shot.localPath, safeTime(shot.probe.duration, "last"), last);
    shot.frames = {
      first: await frameStats(first),
      middle: await frameStats(middle),
      last: await frameStats(last),
    };

    const duplicateRoleNames = shot.roleNames.filter((name, index) => shot.roleNames.indexOf(name) !== index);
    if (duplicateRoleNames.length) {
      issues.push({ severity: "blocker", code: "duplicate_role_binding", message: `Duplicate role binding in one shot`, shot: shot.globalIndex, episode: shot.episode, details: { duplicateRoleNames } });
    }
    if (shot.roleNames.length > 4) {
      issues.push({ severity: "warning", code: "crowded_role_binding", message: `Many role references may cause standing-position conflict`, shot: shot.globalIndex, episode: shot.episode, details: { roleNames: shot.roleNames } });
    }
  }

  for (let index = 0; index < shots.length - 1; index++) {
    const left = shots[index];
    const right = shots[index + 1];
    if (!left.frames || !right.frames) continue;
    const hash = hashDistance(left.frames.last.hash, right.frames.first.hash);
    const hist = histogramDistance(left.frames.last.histogram, right.frames.first.histogram);
    const centerColor = colorDistance(left.frames.last.centerAvg, right.frames.first.centerAvg);
    const roleOverlap = left.roleNames.filter((name) => right.roleNames.includes(name));
    const sceneOverlap = left.sceneNames.filter((name) => right.sceneNames.includes(name));
    if (hash < 0.035 && hist < 0.02) {
      right.trimStartSeconds = Math.max(right.trimStartSeconds || 0, 0.25);
      issues.push({
        severity: "warning",
        code: "near_duplicate_seam_trimmed",
        message: `Adjacent seam is nearly identical; next shot will be trimmed by 0.25s`,
        shot: left.globalIndex,
        nextShot: right.globalIndex,
        episode: left.episode,
        details: { hash, hist },
      });
    }
    if (left.episode === right.episode && roleOverlap.length && sceneOverlap.length && centerColor > 95 && hist > 0.08) {
      issues.push({
        severity: "warning",
        code: "wardrobe_or_lighting_jump_risk",
        message: `Same role and scene have a large seam color jump; review clothing/lighting continuity`,
        shot: left.globalIndex,
        nextShot: right.globalIndex,
        episode: left.episode,
        details: { roleOverlap, sceneOverlap, centerColor: Math.round(centerColor), hist },
      });
    }
    if (left.episode === right.episode && sceneOverlap.length && !roleOverlap.length && hash > 0.55 && hist > 0.1) {
      issues.push({
        severity: "info",
        code: "hard_scene_cut",
        message: `Hard visual cut inside same scene`,
        shot: left.globalIndex,
        nextShot: right.globalIndex,
        episode: left.episode,
        details: { sceneOverlap, hash, hist },
      });
    }
  }
  return issues;
}

async function buildFinalVideo(shots: Shot[], issues: Issue[]) {
  await fs.mkdir(EXPORT_DIR, { recursive: true });
  await fs.mkdir(SEGMENT_DIR, { recursive: true });
  const hasTrim = shots.some((shot) => shot.trimStartSeconds);
  const concatFiles: string[] = [];
  if (hasTrim) {
    for (const shot of shots) {
      if (!shot.trimStartSeconds) {
        concatFiles.push(shot.localPath);
        continue;
      }
      const segment = path.join(SEGMENT_DIR, `${String(shot.globalIndex).padStart(3, "0")}_trimmed.mp4`);
      run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-ss", String(shot.trimStartSeconds), "-i", shot.localPath, "-c", "copy", segment], `trim shot ${shot.globalIndex}`);
      concatFiles.push(segment);
    }
  } else {
    concatFiles.push(...shots.map((shot) => shot.localPath));
  }

  await fs.writeFile(CONCAT_LIST, concatFiles.map(shellQuoteForConcat).join("\n"), "utf-8");
  const concat = spawnSync("ffmpeg", ["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", CONCAT_LIST, "-c", "copy", OUTPUT_PATH], {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 50,
  });
  if (concat.status !== 0) {
    issues.push({ severity: "warning", code: "concat_copy_failed", message: "Stream-copy concat failed; re-encoding final video", details: { stderr: concat.stderr.slice(-3000) } });
    run(
      "ffmpeg",
      ["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", CONCAT_LIST, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", OUTPUT_PATH],
      "reencode final video",
    );
  }
  return ffprobe(OUTPUT_PATH);
}

async function writeReports(shots: Shot[], issues: Issue[], finalProbe: ProbeInfo) {
  const blockerCount = issues.filter((issue) => issue.severity === "blocker").length;
  const warningCount = issues.filter((issue) => issue.severity === "warning").length;
  const report = {
    runId: RUN_ID,
    projectId: PROJECT_ID,
    outputPath: OUTPUT_PATH,
    auditDir: AUDIT_DIR,
    shotCount: shots.length,
    finalProbe,
    blockerCount,
    warningCount,
    issues,
    shots: shots.map((shot) => ({
      globalIndex: shot.globalIndex,
      episode: shot.episode,
      episodeIndex: shot.episodeIndex,
      storyboardId: shot.storyboardId,
      trackId: shot.trackId,
      videoId: shot.videoId,
      localPath: shot.localPath,
      duration: shot.probe?.duration,
      roleNames: shot.roleNames,
      sceneNames: shot.sceneNames,
      trimStartSeconds: shot.trimStartSeconds || 0,
    })),
  };
  await fs.writeFile(REPORT_JSON, JSON.stringify(report, null, 2), "utf-8");
  const lines = [
    `# 恋综全片自动审查与拼接报告`,
    ``,
    `- Run ID: \`${RUN_ID}\``,
    `- Project ID: \`${PROJECT_ID}\``,
    `- Output: \`${OUTPUT_PATH}\``,
    `- Shots: \`${shots.length}\``,
    `- Duration: \`${Math.round(finalProbe.duration * 10) / 10}s\``,
    `- Video: \`${finalProbe.width}x${finalProbe.height} ${Math.round(finalProbe.fps * 100) / 100}fps ${finalProbe.videoCodec}\``,
    `- Audio: \`${finalProbe.hasAudio ? finalProbe.audioCodec || "yes" : "missing"}\``,
    `- Blockers: \`${blockerCount}\``,
    `- Warnings: \`${warningCount}\``,
    ``,
    `## 自动审查规则`,
    ``,
    `1. ffmpeg 逐帧扫描黑屏与冻结段。`,
    `2. 每个镜头抽取首帧/中帧/尾帧，计算中心区域颜色、直方图与感知 hash。`,
    `3. 相邻镜头检测近重复接缝；命中时自动 trim 下一镜头 0.25 秒。`,
    `4. 同角色 + 同场景接缝检测中心颜色突变，标记服装/灯光连续性风险。`,
    `5. 检测单镜头重复角色绑定和过多人设绑定，标记站位冲突风险。`,
    ``,
    `## Issues`,
    ``,
    issues.length ? `| 严重度 | 代码 | 镜头 | 下一镜头 | 剧集 | 说明 |` : `无阻断项；未发现需要自动剔除的坏片段。`,
    issues.length ? `|---|---|---:|---:|---:|---|` : ``,
    ...issues.map((issue) => `| ${issue.severity} | ${issue.code} | ${issue.shot ?? ""} | ${issue.nextShot ?? ""} | ${issue.episode ?? ""} | ${issue.message.replace(/\|/g, "/")} |`),
    ``,
    `## 每集镜头数`,
    ``,
    `| 剧集 | 镜头 |`,
    `|---:|---:|`,
    ...Array.from(new Set(shots.map((shot) => shot.episode))).map((episode) => `| EP${String(episode).padStart(2, "0")} | ${shots.filter((shot) => shot.episode === episode).length} |`),
    ``,
  ];
  await fs.writeFile(REPORT_MD, lines.join("\n"), "utf-8");
}

async function main() {
  const episodes = parseEpisodes(EPISODE_SPEC);
  await fs.mkdir(AUDIT_DIR, { recursive: true });
  const shots = await loadShots(episodes);
  if (!shots.length) throw new Error(`No selected videos found for episodes: ${episodes.join(",")}`);
  const issues = await auditShots(shots);
  if (issues.some((issue) => issue.severity === "blocker")) {
    await writeReports(shots, issues, { duration: 0, width: 0, height: 0, fps: 0, hasAudio: false, videoCodec: "" });
    throw new Error(`Audit has blocker issues; report: ${REPORT_MD}`);
  }
  const finalProbe = await buildFinalVideo(shots, issues);
  await writeReports(shots, issues, finalProbe);
  console.log(JSON.stringify({ outputPath: OUTPUT_PATH, report: REPORT_MD, reportJson: REPORT_JSON, shotCount: shots.length, finalProbe }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
