#!/usr/bin/env python3
import argparse
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime
from pathlib import Path


DEFAULT_PROJECT_ID = 1782784147643
DEFAULT_PAGE_COLS = 5
DEFAULT_PAGE_ROWS = 6


def run(cmd, cwd):
    proc = subprocess.run(cmd, cwd=cwd, text=True, capture_output=True)
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout)[-4000:]
        raise RuntimeError(f"command failed: {' '.join(cmd)}\n{tail}")
    return proc


def ffprobe_json(path, cwd):
    proc = run(
        [
            "ffprobe",
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            str(path),
        ],
        cwd,
    )
    return json.loads(proc.stdout)


def probe_duration(path, cwd):
    data = ffprobe_json(path, cwd)
    return float(data.get("format", {}).get("duration") or 0)


def probe_fps(path, cwd):
    data = ffprobe_json(path, cwd)
    video = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), {})
    rate = video.get("avg_frame_rate") or video.get("r_frame_rate") or "0/1"
    parts = rate.split("/")
    if len(parts) == 2 and float(parts[1] or 0):
        return float(parts[0]) / float(parts[1])
    return float(rate or 0)


def parse_episode_spec(spec):
    episodes = []
    for part in spec.split(","):
        part = part.strip()
        m = re.match(r"^(\d+)-(\d+)$", part)
        if m:
            start, end = int(m.group(1)), int(m.group(2))
            episodes.extend(range(start, end + 1))
        elif part:
            episodes.append(int(part))
    return set(episodes)


def oss_to_local(root, file_path):
    normalized = file_path.strip().lstrip("/").replace("/", os.sep)
    return root / "data" / "oss" / normalized


def web_rel(root, path):
    return Path(path).resolve().relative_to(root.resolve()).as_posix()


def load_shots(root, project_id, episodes):
    db_path = root / "data" / "db2.sqlite"
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    rows = con.execute(
        """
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
        """,
        (project_id,),
    ).fetchall()
    binds = con.execute(
        """
        select b.storyboardId, a.name, a.type
        from o_assets2Storyboard b
        join o_assets a on a.id = b.assetId
        """
    ).fetchall()
    con.close()

    roles = {}
    scenes = {}
    for bind in binds:
        bucket = roles if bind["type"] == "role" else scenes if bind["type"] == "scene" else None
        if bucket is not None:
            bucket.setdefault(int(bind["storyboardId"]), []).append(bind["name"] or "")

    shots = []
    for index, row in enumerate([r for r in rows if int(r["episode"]) in episodes], start=1):
        local_video = oss_to_local(root, row["videoPath"] or "")
        local_image = oss_to_local(root, row["imagePath"] or "")
        shots.append(
            {
                "globalIndex": index,
                "shotKey": f"EP{int(row['episode']):02d}_S{int(row['episodeIndex']) + 1:02d}",
                "episode": int(row["episode"]),
                "episodeIndex": int(row["episodeIndex"]) + 1,
                "storyboardId": int(row["storyboardId"]),
                "videoId": int(row["videoId"]),
                "videoPath": str(local_video),
                "imagePath": str(local_image),
                "videoRel": web_rel(root, local_video) if local_video.exists() else None,
                "imageRel": web_rel(root, local_image) if local_image.exists() else None,
                "videoDesc": row["videoDesc"] or "",
                "roleNames": roles.get(int(row["storyboardId"]), []),
                "sceneNames": scenes.get(int(row["storyboardId"]), []),
            }
        )
    return shots


def ai_flags(shot):
    desc = shot.get("videoDesc", "")
    flags = []
    if shot["episode"] == 4:
        flags.append({"type": "wardrobe_drift", "severity": "high", "reason": "EP04 has user-confirmed Gu Huaian clothing drift and speaker mismatch risk."})
    if re.search(r"(说|OS|旁白|弹幕|屏幕文字)[：:『「]", desc):
        flags.append({"type": "lip_sync_or_wrong_speaker", "severity": "medium", "reason": "Shot contains dialogue/narration text; generated video may animate the wrong mouth."})
    if len(shot.get("roleNames", [])) >= 2:
        flags.append({"type": "standing_or_speaker_conflict", "severity": "medium", "reason": "Multiple roles in one shot increase wrong-speaker and placement risk."})
    if len(shot.get("roleNames", [])) >= 3:
        flags.append({"type": "duplicate_character", "severity": "high", "reason": "Crowded role binding can duplicate characters or swap identities."})
    if re.search(r"(监控|对讲机|工作人员|副导演|导演|剪辑师)", desc):
        flags.append({"type": "logic_or_control_room_issue", "severity": "medium", "reason": "Control-room/staff shot may need manual logic review, including walkie-talkie staging."})
    if re.search(r"(行李箱|箱子|上楼|房间|门|墙)", desc):
        flags.append({"type": "prop_or_missing_bridge", "severity": "medium", "reason": "Luggage/room transition prop continuity should be checked manually."})
    return flags


def extract_shot_frames(root, out_dir, shot, sample_fps, every_frame, page_cols, page_rows, force):
    video_path = Path(shot["videoPath"])
    if not video_path.exists():
        shot["missing"] = True
        return []

    duration = probe_duration(video_path, root)
    source_fps = probe_fps(video_path, root)
    fps = source_fps if every_frame else sample_fps
    fps = max(0.1, fps)

    shot_dir = out_dir / "frames" / shot["shotKey"]
    thumb_dir = shot_dir / "thumbs"
    page_dir = shot_dir / "pages"
    thumb_dir.mkdir(parents=True, exist_ok=True)
    page_dir.mkdir(parents=True, exist_ok=True)

    expected_count = max(1, math.ceil(duration * fps))
    existing = sorted(thumb_dir.glob("frame_*.jpg"))
    if force or len(existing) < max(1, int(expected_count * 0.95)):
        for old in thumb_dir.glob("frame_*.jpg"):
            old.unlink()
        run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(video_path),
                "-vf",
                f"fps={fps:.6f},scale=320:-1",
                "-q:v",
                "4",
                str(thumb_dir / "frame_%06d.jpg"),
            ],
            root,
        )
        existing = sorted(thumb_dir.glob("frame_*.jpg"))

    page_size = page_cols * page_rows
    frames = []
    for idx, frame_path in enumerate(existing, start=1):
        time_seconds = (idx - 1) / fps
        frames.append(
            {
                "index": idx,
                "time": round(time_seconds, 3),
                "globalTime": None,
                "frameRel": web_rel(root, frame_path),
                "page": (idx - 1) // page_size + 1,
                "pageSlot": (idx - 1) % page_size + 1,
            }
        )

    if force or not list(page_dir.glob("page_*.jpg")):
        for old in page_dir.glob("page_*.jpg"):
            old.unlink()
        if existing:
            run(
                [
                    "ffmpeg",
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-framerate",
                    str(fps),
                    "-i",
                    str(thumb_dir / "frame_%06d.jpg"),
                    "-vf",
                    f"tile={page_cols}x{page_rows}:margin=8:padding=4:color=0x111111",
                    "-q:v",
                    "4",
                    str(page_dir / "page_%04d.jpg"),
                ],
                root,
            )

    pages = sorted(page_dir.glob("page_*.jpg"))
    shot.update(
        {
            "duration": round(duration, 3),
            "sourceFps": round(source_fps, 3),
            "sampleFps": round(fps, 3),
            "frameCount": len(frames),
            "pageCount": len(pages),
            "pages": [{"page": i + 1, "imageRel": web_rel(root, p)} for i, p in enumerate(pages)],
            "frames": frames,
            "aiFlags": ai_flags(shot),
        }
    )
    return frames


def main():
    parser = argparse.ArgumentParser(description="Extract review frames/contact sheets for Toonflow selected videos.")
    parser.add_argument("--project-id", type=int, default=DEFAULT_PROJECT_ID)
    parser.add_argument("--episodes", default="1-10")
    parser.add_argument("--run-id", default=None)
    parser.add_argument("--sample-fps", type=float, default=2.0)
    parser.add_argument("--every-frame", action="store_true", help="Extract at source fps. This can create tens of thousands of files.")
    parser.add_argument("--page-cols", type=int, default=DEFAULT_PAGE_COLS)
    parser.add_argument("--page-rows", type=int, default=DEFAULT_PAGE_ROWS)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    root = Path.cwd().resolve()
    run_id = args.run_id or datetime.now().strftime("review-%Y%m%d-%H%M%S")
    out_dir = root / "data" / "oss" / str(args.project_id) / "review_workbench" / run_id
    out_dir.mkdir(parents=True, exist_ok=True)

    episodes = parse_episode_spec(args.episodes)
    shots = load_shots(root, args.project_id, episodes)
    if not shots:
        raise SystemExit("No selected shots found.")

    global_time = 0.0
    for shot in shots:
        print(f"[extract] {shot['shotKey']} videoId={shot['videoId']}")
        frames = extract_shot_frames(root, out_dir, shot, args.sample_fps, args.every_frame, args.page_cols, args.page_rows, args.force)
        for frame in frames:
            frame["globalTime"] = round(global_time + frame["time"], 3)
        global_time += float(shot.get("duration") or 0)

    manifest = {
        "projectId": args.project_id,
        "runId": run_id,
        "createdAt": datetime.now().isoformat(timespec="seconds"),
        "episodes": sorted(episodes),
        "policy": {
            "sampleFps": "source" if args.every_frame else args.sample_fps,
            "pageCols": args.page_cols,
            "pageRows": args.page_rows,
            "framesPerPage": args.page_cols * args.page_rows,
            "note": "Default 5x6 pages keep 30 frames readable. Use --every-frame only for full native-fps extraction.",
        },
        "workDir": str(out_dir),
        "shotCount": len(shots),
        "totalDuration": round(global_time, 3),
        "totalFrameThumbs": sum(int(s.get("frameCount") or 0) for s in shots),
        "shots": shots,
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    latest_path = out_dir.parent / "latest.txt"
    latest_path.write_text(run_id, encoding="utf-8")
    print(json.dumps({"manifest": str(manifest_path), "runId": run_id, "shots": len(shots), "frames": manifest["totalFrameThumbs"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
