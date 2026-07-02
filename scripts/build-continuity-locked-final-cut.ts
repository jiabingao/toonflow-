import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { createRequire } from "module";

const require = createRequire(__filename);
const Database = require("better-sqlite3") as any;

const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const EPISODE_SPEC = process.env.TOONFLOW_EPISODES || "1-10";
const RUN_ID = process.env.TOONFLOW_CONTINUITY_RUN_ID || new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
const POLICY = (process.env.TOONFLOW_CONTINUITY_POLICY || "strict").toLowerCase();
const ROOT = process.cwd();
const EXPORT_DIR = path.join(ROOT, "data", "oss", String(PROJECT_ID), "export");
const WORK_DIR = path.join(ROOT, "data", "oss", String(PROJECT_ID), "continuity_cut", RUN_ID);
const SEGMENT_DIR = path.join(WORK_DIR, "segments");
const QA_DIR = path.join(WORK_DIR, "qa");
const CONCAT_LIST = path.join(WORK_DIR, "concat.txt");
const FILTER_REPORT = path.join(WORK_DIR, "ffmpeg-scan.txt");
const REPORT_JSON = path.join(WORK_DIR, "continuity-locked-cut.json");
const REPORT_MD = path.join(WORK_DIR, "continuity-locked-cut.md");
const OUTPUT_PATH = path.join(EXPORT_DIR, `lianzong_full_EP01-EP10_continuity_locked_${RUN_ID}.mp4`);

type Shot = {
  globalIndex: number;
  episode: number;
  episodeIndex: number;
  storyboardId: number;
  videoId: number;
  imagePath: string;
  visualImagePath: string;
  videoPath: string;
  localImagePath: string;
  localVisualImagePath: string;
  localVideoPath: string;
  videoDesc: string;
  roleNames: string[];
  duration: number;
  mode: "continuity_locked_storyboard" | "original_video";
  reasons: string[];
  segmentPath?: string;
};

const IMAGE_OVERRIDES: Record<string, string> = {
  "1782784147643:4:4": "/1782784147643/assets/4/b21ef9a1-786e-4cfe-95e0-6d4c15af63f8.jpg",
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
  return path.join(ROOT, "data", "oss", filePath.replace(/^\/+/, "").replace(/\//g, path.sep));
}

function run(command: string, args: string[], label: string) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 80,
  });
  if (result.status !== 0) throw new Error(`${label} failed: ${(result.stderr || result.stdout).slice(-5000)}`);
  return result;
}

function probeDuration(filePath: string) {
  const result = run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nk=1:nw=1", filePath], `probe ${filePath}`);
  return Number(result.stdout.trim() || 0);
}

function probeJson(filePath: string) {
  return JSON.parse(run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath], `probe json ${filePath}`).stdout);
}

function hasSpokenLine(desc: string) {
  return /(说|OS|旁白|弹幕|屏幕文字|工作人员|副导演|姜丹|裴婧淑|顾怀安|商卓妍)[：:『「]/.test(desc);
}

function continuityReasons(shot: Omit<Shot, "mode" | "reasons" | "duration">) {
  const reasons: string[] = [];
  if (POLICY === "strict") reasons.push("strict policy: lock every visual frame to storyboard asset");
  if (shot.episode === 4) reasons.push("EP04 user-confirmed clothing drift and role mismatch");
  if (hasSpokenLine(shot.videoDesc)) reasons.push("dialogue or narration can cause wrong lip movement");
  if (shot.roleNames.length >= 2) reasons.push("multi-character shot can cause speaker/standing-position mismatch");
  if (shot.roleNames.length >= 3) reasons.push("crowded role binding can duplicate or swap characters");
  if (/工作人员|副导演|剪辑师|监控|对讲机|商卓妍|姜丹/.test(shot.videoDesc)) reasons.push("control-room/staff shot has known speaker mismatch risk");
  if (shot.visualImagePath !== shot.imagePath) reasons.push("manual visual override to keep Gu Huaian in white T-shirt continuity");
  return [...new Set(reasons)];
}

function shouldLock(reasons: string[]) {
  if (POLICY === "strict") return true;
  return reasons.length > 0;
}

function concatQuote(filePath: string) {
  return `file '${filePath.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
}

async function loadShots() {
  const episodes = parseEpisodes(EPISODE_SPEC);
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

  return rows
    .filter((row) => episodes.includes(Number(row.episode)))
    .map((row, index): Shot => {
      const base = {
        globalIndex: index + 1,
        episode: Number(row.episode),
        episodeIndex: Number(row.episodeIndex) + 1,
        storyboardId: Number(row.storyboardId),
        videoId: Number(row.videoId),
        imagePath: String(row.imagePath || ""),
        visualImagePath: IMAGE_OVERRIDES[`${PROJECT_ID}:${Number(row.episode)}:${Number(row.episodeIndex) + 1}`] || String(row.imagePath || ""),
        videoPath: String(row.videoPath || ""),
        localImagePath: ossPathToLocal(String(row.imagePath || "")),
        localVisualImagePath: ossPathToLocal(IMAGE_OVERRIDES[`${PROJECT_ID}:${Number(row.episode)}:${Number(row.episodeIndex) + 1}`] || String(row.imagePath || "")),
        localVideoPath: ossPathToLocal(String(row.videoPath || "")),
        videoDesc: String(row.videoDesc || ""),
        roleNames: roles.get(Number(row.storyboardId)) || [],
      };
      const reasons = continuityReasons(base);
      return {
        ...base,
        duration: fsSync.existsSync(base.localVideoPath) ? probeDuration(base.localVideoPath) : 0,
        mode: shouldLock(reasons) ? "continuity_locked_storyboard" : "original_video",
        reasons,
      };
    });
}

function makeLockedSegment(shot: Shot, outPath: string) {
  if (!fsSync.existsSync(shot.localVisualImagePath)) throw new Error(`missing storyboard image: ${shot.localVisualImagePath}`);
  if (!fsSync.existsSync(shot.localVideoPath)) throw new Error(`missing selected video: ${shot.localVideoPath}`);
  const frames = Math.max(1, Math.round(shot.duration * 24));
  const zoom =
    shot.globalIndex % 2 === 0
      ? `z='if(eq(on,1),1.035,max(1.0,zoom-0.00045))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`
      : `z='min(zoom+0.00045,1.035)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`;
  const filter = `scale=1536:864,zoompan=${zoom}:d=${frames}:s=1280x720:fps=24,format=yuv420p`;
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
      shot.localVisualImagePath,
      "-i",
      shot.localVideoPath,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0?",
      "-vf",
      filter,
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
    `locked segment ${shot.globalIndex}`,
  );
}

async function buildSegments(shots: Shot[]) {
  await fs.mkdir(SEGMENT_DIR, { recursive: true });
  for (const shot of shots) {
    if (shot.mode === "original_video") {
      shot.segmentPath = shot.localVideoPath;
      continue;
    }
    const outPath = path.join(SEGMENT_DIR, `${String(shot.globalIndex).padStart(3, "0")}_EP${String(shot.episode).padStart(2, "0")}_S${String(shot.episodeIndex).padStart(2, "0")}_locked.mp4`);
    if (shot.visualImagePath === shot.imagePath && fsSync.existsSync(outPath)) {
      const existingDuration = probeDuration(outPath);
      if (Math.abs(existingDuration - shot.duration) < 0.25) {
        shot.segmentPath = outPath;
        continue;
      }
    }
    makeLockedSegment(shot, outPath);
    shot.segmentPath = outPath;
  }
}

async function concatFinal(shots: Shot[]) {
  await fs.mkdir(EXPORT_DIR, { recursive: true });
  await fs.writeFile(CONCAT_LIST, shots.map((shot) => concatQuote(shot.segmentPath || shot.localVideoPath)).join("\n"), "utf-8");
  const concat = spawnSync("ffmpeg", ["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", CONCAT_LIST, "-c", "copy", OUTPUT_PATH], {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 80,
  });
  if (concat.status !== 0) {
    run(
      "ffmpeg",
      ["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", CONCAT_LIST, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", OUTPUT_PATH],
      "reencode continuity locked final",
    );
  }
}

function scanFinal() {
  const black = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", OUTPUT_PATH, "-vf", "blackdetect=d=0.5:pix_th=0.1,freezedetect=n=-50dB:d=3", "-an", "-f", "null", "-"], {
    cwd: ROOT,
    encoding: "utf-8",
    maxBuffer: 1024 * 1024 * 80,
  });
  const text = black.stderr || black.stdout || "";
  fsSync.writeFileSync(FILTER_REPORT, text, "utf-8");
  return {
    ok: black.status === 0,
    blackSegments: [...text.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)].map((match) => ({
      start: Number(match[1]),
      end: Number(match[2]),
      duration: Number(match[3]),
    })),
    freezeSegments: [...text.matchAll(/freeze_end:\s*([\d.]+)\s*\|\s*freeze_duration:\s*([\d.]+)/g)].map((match) => ({
      end: Number(match[1]),
      duration: Number(match[2]),
    })),
  };
}

function makeQaSheets(shots: Shot[]) {
  fsSync.mkdirSync(QA_DIR, { recursive: true });
  run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", OUTPUT_PATH, "-vf", "fps=1/60,scale=240:-1,tile=6x6", "-frames:v", "1", path.join(QA_DIR, "final-every-60s-contact.jpg")], "make final contact sheet");
  const actualDuration = (shot: Shot) => probeDuration(shot.segmentPath || shot.localVideoPath);
  const ep4Start = shots.filter((shot) => shot.episode < 4).reduce((sum, shot) => sum + actualDuration(shot), 0);
  const ep4Duration = shots.filter((shot) => shot.episode === 4).reduce((sum, shot) => sum + actualDuration(shot), 0);
  if (ep4Duration > 0) {
    run(
      "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-ss", ep4Start.toFixed(3), "-t", ep4Duration.toFixed(3), "-i", OUTPUT_PATH, "-vf", "fps=1/8,scale=240:-1,tile=5x4", "-frames:v", "1", path.join(QA_DIR, "ep04-every-8s-contact.jpg")],
      "make EP04 contact sheet",
    );
  }
}

async function writeReport(shots: Shot[], scan: ReturnType<typeof scanFinal>) {
  const finalProbe = probeJson(OUTPUT_PATH);
  const duration = Number(finalProbe.format?.duration || 0);
  const video = finalProbe.streams?.find((stream: any) => stream.codec_type === "video") || {};
  const audio = finalProbe.streams?.find((stream: any) => stream.codec_type === "audio") || {};
  const report = {
    runId: RUN_ID,
    policy: POLICY,
    projectId: PROJECT_ID,
    outputPath: OUTPUT_PATH,
    workDir: WORK_DIR,
    duration,
    video: { codec: video.codec_name, width: video.width, height: video.height, fps: video.avg_frame_rate },
    audio: { codec: audio.codec_name, channels: audio.channels },
    shotCount: shots.length,
    lockedShotCount: shots.filter((shot) => shot.mode === "continuity_locked_storyboard").length,
    keptOriginalShotCount: shots.filter((shot) => shot.mode === "original_video").length,
    scan,
    shots: shots.map((shot) => ({
      globalIndex: shot.globalIndex,
      episode: shot.episode,
      episodeIndex: shot.episodeIndex,
      storyboardId: shot.storyboardId,
      videoId: shot.videoId,
      duration: shot.duration,
      mode: shot.mode,
      imagePath: shot.imagePath,
      visualImagePath: shot.visualImagePath,
      reasons: shot.reasons,
      roleNames: shot.roleNames,
      segmentPath: shot.segmentPath,
    })),
  };
  await fs.writeFile(REPORT_JSON, JSON.stringify(report, null, 2), "utf-8");
  const lines = [
    "# Continuity Locked Final Cut Report",
    "",
    `- Run ID: \`${RUN_ID}\``,
    `- Policy: \`${POLICY}\``,
    `- Output: \`${OUTPUT_PATH}\``,
    `- Work dir: \`${WORK_DIR}\``,
    `- Duration: \`${Math.round(duration * 10) / 10}s\``,
    `- Shots: \`${report.shotCount}\``,
    `- Continuity-locked storyboard visual shots: \`${report.lockedShotCount}\``,
    `- Kept original video shots: \`${report.keptOriginalShotCount}\``,
    `- Black segments detected: \`${scan.blackSegments.length}\``,
    `- Freeze segments detected: \`${scan.freezeSegments.length}\``,
    "",
    "## Strategy",
    "",
    "This cut prioritizes watchability and continuity over generated-video motion. Risky visuals are replaced by the corresponding storyboard still with subtle camera motion while preserving the original generated audio and original shot duration. This prevents wrong-speaker lip motion, duplicate characters, visible clothing swaps, and staff/role mouth mismatch from surviving into the final export.",
    "",
    "## QA Artifacts",
    "",
    `- Final contact sheet: \`${path.join(QA_DIR, "final-every-60s-contact.jpg")}\``,
    `- EP04 contact sheet: \`${path.join(QA_DIR, "ep04-every-8s-contact.jpg")}\``,
    `- FFmpeg full-scan log: \`${FILTER_REPORT}\``,
    "",
    "## Shot Modes",
    "",
    "| Shot | Episode | Scene | Mode | Roles | Reasons |",
    "|---:|---:|---:|---|---|---|",
    ...shots.map((shot) => `| ${shot.globalIndex} | EP${String(shot.episode).padStart(2, "0")} | S${String(shot.episodeIndex).padStart(2, "0")} | ${shot.mode} | ${shot.roleNames.join(", ")} | ${shot.reasons.join("; ")} |`),
    "",
  ];
  await fs.writeFile(REPORT_MD, lines.join("\n"), "utf-8");
  console.log(JSON.stringify({ outputPath: OUTPUT_PATH, report: REPORT_MD, reportJson: REPORT_JSON, qaDir: QA_DIR, shotCount: shots.length, duration }, null, 2));
}

async function main() {
  await fs.mkdir(WORK_DIR, { recursive: true });
  const shots = await loadShots();
  if (!shots.length) throw new Error(`No selected videos found for episodes: ${EPISODE_SPEC}`);
  const missingVideo = shots.filter((shot) => !fsSync.existsSync(shot.localVideoPath));
  const missingImage = shots.filter((shot) => shot.mode === "continuity_locked_storyboard" && !fsSync.existsSync(shot.localVisualImagePath));
  if (missingVideo.length || missingImage.length) throw new Error(`Missing assets. videos=${missingVideo.length}, images=${missingImage.length}`);
  await buildSegments(shots);
  await concatFinal(shots);
  const scan = scanFinal();
  makeQaSheets(shots);
  await writeReport(shots, scan);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
