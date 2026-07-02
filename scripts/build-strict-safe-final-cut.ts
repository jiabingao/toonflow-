import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { createRequire } from "module";

const require = createRequire(__filename);
const Database = require("better-sqlite3") as any;

const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const RUN_ID = process.env.TOONFLOW_SAFE_RUN_ID || new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
const ROOT = process.cwd();
const EXPORT_DIR = path.join(ROOT, "data", "oss", String(PROJECT_ID), "export");
const SAFE_DIR = path.join(ROOT, "data", "oss", String(PROJECT_ID), "safe_cut", RUN_ID);
const SEGMENT_DIR = path.join(SAFE_DIR, "segments");
const REPORT_JSON = path.join(SAFE_DIR, "strict-safe-cut.json");
const REPORT_MD = path.join(SAFE_DIR, "strict-safe-cut.md");
const CONCAT_LIST = path.join(SAFE_DIR, "strict-safe-concat.txt");
const OUTPUT_PATH = path.join(EXPORT_DIR, `lianzong_full_EP01-EP10_strict_safe_${RUN_ID}.mp4`);

type Shot = {
  globalIndex: number;
  episode: number;
  episodeIndex: number;
  storyboardId: number;
  videoId: number;
  videoPath: string;
  imagePath: string;
  localVideoPath: string;
  localImagePath: string;
  videoDesc: string;
  roleNames: string[];
  duration: number;
  risky: boolean;
  riskReasons: string[];
  segmentPath?: string;
};

function ossPathToLocal(filePath: string) {
  return path.join(ROOT, "data", "oss", filePath.replace(/^\/+/, "").replace(/\//g, path.sep));
}

function run(command: string, args: string[], label: string) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 50,
  });
  if (result.status !== 0) throw new Error(`${label} failed: ${(result.stderr || result.stdout).slice(-3000)}`);
  return result;
}

function probeDuration(filePath: string) {
  const result = run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nk=1:nw=1", filePath], `probe ${filePath}`);
  return Number(result.stdout.trim() || 0);
}

function hasDialogue(desc: string) {
  const normalized = desc.replace(/<br\s*\/?>/gi, "\n");
  return /[\u4e00-\u9fa5A-Za-z0-9_]{1,12}[：:][『"“]?[^|\n]{2,}/.test(normalized);
}

function needsSafeVisual(shot: Shot) {
  const reasons: string[] = [];
  if (shot.episode === 4) reasons.push("EP04 user-confirmed wardrobe/role drift");
  if (hasDialogue(shot.videoDesc)) reasons.push("dialogue/lip-sync risk");
  if (shot.roleNames.length >= 4) reasons.push("crowded multi-role staging risk");
  if (/工作人员|副导演|剪辑师|姜丹|监控间|对讲机/.test(shot.videoDesc)) reasons.push("staff/control-room speaker mismatch risk");
  return reasons;
}

function shellQuoteForConcat(filePath: string) {
  return `file '${filePath.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
}

async function loadShots() {
  const db = new Database(path.join(ROOT, "data", "db2.sqlite"), { readonly: true });
  const rows = db
    .prepare(
      `
      select
        sb.id as storyboardId,
        sb.scriptId as episode,
        sb."index" as episodeIndex,
        sb.filePath as imagePath,
        sb.videoDesc as videoDesc,
        vt.videoId as videoId,
        v.filePath as videoPath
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
      select b.storyboardId, a.name, a.type
      from o_assets2Storyboard b
      join o_assets a on a.id = b.assetId
    `,
    )
    .all() as any[];
  db.close();
  const roles = new Map<number, string[]>();
  for (const bind of binds) {
    if (bind.type !== "role") continue;
    const list = roles.get(Number(bind.storyboardId)) || [];
    list.push(String(bind.name || ""));
    roles.set(Number(bind.storyboardId), list);
  }

  return rows.map((row, index): Shot => {
    const localVideoPath = ossPathToLocal(String(row.videoPath || ""));
    const localImagePath = ossPathToLocal(String(row.imagePath || ""));
    const shot: Shot = {
      globalIndex: index + 1,
      episode: Number(row.episode),
      episodeIndex: Number(row.episodeIndex) + 1,
      storyboardId: Number(row.storyboardId),
      videoId: Number(row.videoId),
      videoPath: String(row.videoPath || ""),
      imagePath: String(row.imagePath || ""),
      localVideoPath,
      localImagePath,
      videoDesc: String(row.videoDesc || ""),
      roleNames: roles.get(Number(row.storyboardId)) || [],
      duration: fsSync.existsSync(localVideoPath) ? probeDuration(localVideoPath) : 0,
      risky: false,
      riskReasons: [],
    };
    shot.riskReasons = needsSafeVisual(shot);
    shot.risky = shot.riskReasons.length > 0;
    return shot;
  });
}

function makeSafeSegment(shot: Shot, outPath: string) {
  if (!fsSync.existsSync(shot.localImagePath)) throw new Error(`missing storyboard image for safe segment: ${shot.localImagePath}`);
  const frames = Math.max(1, Math.round(shot.duration * 24));
  const zoompan = `scale=1408:792,zoompan=z='min(zoom+0.00045,1.035)':d=${frames}:s=1280x720:fps=24,format=yuv420p`;
  run(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-loop",
      "1",
      "-framerate",
      "24",
      "-t",
      shot.duration.toFixed(3),
      "-i",
      shot.localImagePath,
      "-i",
      shot.localVideoPath,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0?",
      "-vf",
      zoompan,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "18",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-shortest",
      outPath,
    ],
    `safe segment ${shot.globalIndex}`,
  );
}

async function main() {
  await fs.mkdir(SEGMENT_DIR, { recursive: true });
  await fs.mkdir(EXPORT_DIR, { recursive: true });
  const shots = await loadShots();
  const missing = shots.filter((shot) => !fsSync.existsSync(shot.localVideoPath));
  if (missing.length) throw new Error(`missing selected videos: ${missing.map((shot) => shot.globalIndex).join(",")}`);

  for (const shot of shots) {
    if (!shot.risky) {
      shot.segmentPath = shot.localVideoPath;
      continue;
    }
    const outPath = path.join(SEGMENT_DIR, `${String(shot.globalIndex).padStart(3, "0")}_EP${String(shot.episode).padStart(2, "0")}_S${String(shot.episodeIndex).padStart(2, "0")}_safe.mp4`);
    makeSafeSegment(shot, outPath);
    shot.segmentPath = outPath;
  }

  await fs.writeFile(CONCAT_LIST, shots.map((shot) => shellQuoteForConcat(shot.segmentPath || shot.localVideoPath)).join("\n"), "utf-8");
  const concat = spawnSync("ffmpeg", ["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", CONCAT_LIST, "-c", "copy", OUTPUT_PATH], {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 50,
  });
  if (concat.status !== 0) {
    run(
      "ffmpeg",
      ["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", CONCAT_LIST, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", OUTPUT_PATH],
      "reencode strict safe final",
    );
  }

  const report = {
    runId: RUN_ID,
    projectId: PROJECT_ID,
    outputPath: OUTPUT_PATH,
    shotCount: shots.length,
    safeVisualShotCount: shots.filter((shot) => shot.risky).length,
    keptVideoShotCount: shots.filter((shot) => !shot.risky).length,
    duration: probeDuration(OUTPUT_PATH),
    shots: shots.map((shot) => ({
      globalIndex: shot.globalIndex,
      episode: shot.episode,
      episodeIndex: shot.episodeIndex,
      storyboardId: shot.storyboardId,
      videoId: shot.videoId,
      duration: shot.duration,
      mode: shot.risky ? "safe_storyboard_visual_with_original_audio" : "original_video",
      riskReasons: shot.riskReasons,
      roleNames: shot.roleNames,
      segmentPath: shot.segmentPath,
    })),
  };
  await fs.writeFile(REPORT_JSON, JSON.stringify(report, null, 2), "utf-8");
  const lines = [
    `# 严格安全版全片剪辑报告`,
    ``,
    `- Run ID: \`${RUN_ID}\``,
    `- Output: \`${OUTPUT_PATH}\``,
    `- Shots: \`${report.shotCount}\``,
    `- 原视频镜头: \`${report.keptVideoShotCount}\``,
    `- 安全替换视觉镜头: \`${report.safeVisualShotCount}\``,
    `- Duration: \`${Math.round(report.duration * 10) / 10}s\``,
    ``,
    `## 策略`,
    ``,
    `对白、多人、控制室/工作人员、以及用户确认有服装漂移的 EP04 镜头，改用对应分镜图做轻推拉安全画面，并保留原音频和原时长。这样避免错误口型、错人说话、同角色复制、服装乱变继续出现在画面里。`,
    ``,
    `## 安全替换镜头`,
    ``,
    `| 镜头 | 剧集 | 分镜 | 角色 | 原因 |`,
    `|---:|---:|---:|---|---|`,
    ...shots
      .filter((shot) => shot.risky)
      .map((shot) => `| ${shot.globalIndex} | EP${String(shot.episode).padStart(2, "0")} | S${String(shot.episodeIndex).padStart(2, "0")} | ${shot.roleNames.join(", ")} | ${shot.riskReasons.join("; ")} |`),
    ``,
  ];
  await fs.writeFile(REPORT_MD, lines.join("\n"), "utf-8");
  console.log(JSON.stringify({ report: REPORT_MD, reportJson: REPORT_JSON, ...report }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
