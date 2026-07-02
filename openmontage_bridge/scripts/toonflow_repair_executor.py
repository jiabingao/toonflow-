"""Execute real Toonflow repair actions with OpenMontage tools.

This script is intentionally file-oriented: Toonflow owns project state and
passes one repair item at a time. OpenMontage runs local tools and returns a
structured JSON result without mutating Toonflow data directly.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import asdict, is_dataclass
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.base_tool import ToolResult  # noqa: E402
from tools.tool_registry import ToolRegistry  # noqa: E402


TOOL_NAMES = [
    "frame_sampler",
    "scene_detect",
    "visual_qa",
    "audio_energy",
    "video_stitch",
    "video_trimmer",
    "audio_mixer",
    "lip_sync",
    "transcriber",
    "color_grade",
]


def json_safe(value: Any) -> Any:
    if isinstance(value, Path):
        return str(value)
    if is_dataclass(value):
        return json_safe(asdict(value))
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    return value


def tool_result_to_dict(result: ToolResult) -> dict[str, Any]:
    return {
        "success": result.success,
        "data": json_safe(result.data),
        "artifacts": json_safe(result.artifacts),
        "error": result.error,
        "costUsd": result.cost_usd,
        "durationSeconds": result.duration_seconds,
        "seed": result.seed,
        "model": result.model,
    }


class Executor:
    def __init__(self) -> None:
        self.registry = ToolRegistry()
        self.registry.ensure_discovered()
        self.tool_runs: list[dict[str, Any]] = []

    def get_tool(self, name: str):
        return self.registry.get(name)

    def preflight(self) -> dict[str, Any]:
        tools: dict[str, Any] = {}
        for name in TOOL_NAMES:
            tool = self.get_tool(name)
            if not tool:
                tools[name] = {"status": "missing"}
                continue
            info = tool.get_info()
            tools[name] = {
                "status": tool.get_status().value,
                "provider": info.get("provider"),
                "capability": info.get("capability"),
                "runtime": info.get("runtime"),
                "installInstructions": info.get("install_instructions"),
            }
        return {
            "ffmpeg": shutil.which("ffmpeg") or "",
            "ffprobe": shutil.which("ffprobe") or "",
            "tools": tools,
        }

    def run_tool(self, name: str, inputs: dict[str, Any], required: bool = False) -> dict[str, Any]:
        started = time.time()
        tool = self.get_tool(name)
        record: dict[str, Any] = {
            "tool": name,
            "inputs": json_safe(inputs),
            "required": required,
            "success": False,
        }
        if not tool:
            record["error"] = "tool missing"
            record["durationSeconds"] = round(time.time() - started, 2)
            self.tool_runs.append(record)
            return record
        status = tool.get_status().value
        record["status"] = status
        if status == "unavailable":
            record["error"] = "tool unavailable"
            record["durationSeconds"] = round(time.time() - started, 2)
            self.tool_runs.append(record)
            return record
        try:
            result = tool.execute(inputs)
            record.update(tool_result_to_dict(result))
        except Exception as exc:  # keep one tool failure isolated
            record["error"] = str(exc)
        record["durationSeconds"] = round(time.time() - started, 2)
        self.tool_runs.append(record)
        return record

    def probe_video(self, input_path: Path) -> dict[str, Any]:
        ffprobe = shutil.which("ffprobe")
        if not ffprobe:
            return {"duration": 0, "hasAudio": False, "error": "ffprobe not found"}
        cmd = [
            ffprobe,
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            str(input_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        data = json.loads(proc.stdout or "{}")
        streams = data.get("streams", [])
        duration = 0.0
        try:
            duration = float(data.get("format", {}).get("duration") or 0)
        except Exception:
            duration = 0.0
        return {
            "duration": duration,
            "hasAudio": any(s.get("codec_type") == "audio" for s in streams),
            "hasVideo": any(s.get("codec_type") == "video" for s in streams),
            "width": next((s.get("width") for s in streams if s.get("codec_type") == "video"), None),
            "height": next((s.get("height") for s in streams if s.get("codec_type") == "video"), None),
            "frameRate": next((s.get("avg_frame_rate") for s in streams if s.get("codec_type") == "video"), "24/1"),
            "audioSampleRate": next((s.get("sample_rate") for s in streams if s.get("codec_type") == "audio"), "48000"),
        }

    def _extract_problem_frames(self, request: dict[str, Any]) -> list[dict[str, Any]]:
        result_json = request.get("resultJson") if isinstance(request.get("resultJson"), dict) else {}
        proposal_json = request.get("proposalJson") if isinstance(request.get("proposalJson"), dict) else {}
        frames = request.get("problemFrames") or result_json.get("problemFrames") or proposal_json.get("problemFrames") or []
        return frames if isinstance(frames, list) else []

    def _parse_seconds(self, value: Any) -> float | None:
        if isinstance(value, (int, float)):
            return float(value)
        if not isinstance(value, str):
            return None
        match = re.search(r"(\d+(?:\.\d+)?)\s*s", value, flags=re.I)
        if match:
            return float(match.group(1))
        parts = value.strip().split(":")
        try:
            if len(parts) == 3:
                return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
            if len(parts) == 2:
                return int(parts[0]) * 60 + float(parts[1])
        except ValueError:
            return None
        match = re.search(r"(\d+(?:\.\d+)?)", value)
        return float(match.group(1)) if match else None

    def _problem_cut_spans(self, request: dict[str, Any], duration: float) -> list[dict[str, Any]]:
        seconds: list[float] = []
        for frame in self._extract_problem_frames(request):
            if not isinstance(frame, dict):
                continue
            value = (
                frame.get("timestamp")
                or frame.get("timestampSeconds")
                or frame.get("timeSeconds")
                or frame.get("seconds")
                or frame.get("timeLabel")
                or frame.get("time")
            )
            parsed = self._parse_seconds(value)
            if parsed is not None and 0 <= parsed <= duration:
                seconds.append(parsed)
        if not seconds:
            return []

        pad = float(request.get("problemFramePadSeconds") or 0.85)
        spans = [{"start": max(0.0, s - pad), "end": min(duration, s + pad), "reason": "problem_frame"} for s in sorted(set(seconds))]
        merged: list[dict[str, Any]] = []
        for span in spans:
            if not merged or span["start"] > merged[-1]["end"] + 0.18:
                merged.append(span)
            else:
                merged[-1]["end"] = max(merged[-1]["end"], span["end"])
        return [s for s in merged if s["end"] - s["start"] >= 0.25]

    def _build_keep_spans(self, duration: float, cut_spans: list[dict[str, Any]]) -> list[dict[str, float]]:
        keep: list[dict[str, float]] = []
        cursor = 0.0
        for cut in cut_spans:
            if cut["start"] - cursor >= 0.25:
                keep.append({"start": cursor, "end": cut["start"]})
            cursor = max(cursor, cut["end"])
        if duration - cursor >= 0.25:
            keep.append({"start": cursor, "end": duration})
        return keep

    def ffmpeg_problem_frame_cut(self, input_path: Path, output_path: Path, request: dict[str, Any]) -> dict[str, Any]:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            return {"success": False, "error": "ffmpeg not found"}
        meta = self.probe_video(input_path)
        duration = float(meta.get("duration") or 0)
        if duration <= 0:
            return {"success": False, "error": "could not probe video duration"}

        cut_spans = self._problem_cut_spans(request, duration)
        keep_spans = self._build_keep_spans(duration, cut_spans)
        if not cut_spans or not keep_spans:
            return {"success": False, "error": "no usable problem frame cuts", "cutSpans": cut_spans, "keepSpans": keep_spans}

        width = int(meta.get("width") or 1280)
        height = int(meta.get("height") or 720)
        sample_rate = int(str(meta.get("audioSampleRate") or "48000").split("/")[0])
        bridge = float(request.get("blackCardSeconds") or 0.72)
        font = "C\\:/Windows/Fonts/NotoSansSC-VF.ttf"
        label = str(request.get("blackCardText") or "已删除连续性错误段")
        label = label.replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")

        filters: list[str] = []
        concat_inputs: list[str] = []
        part_count = 0
        for index, span in enumerate(keep_spans):
            start = span["start"]
            end = span["end"]
            seg_dur = end - start
            fade = min(0.18, max(seg_dur / 5, 0.04))
            fade_out = max(seg_dur - fade, 0)
            filters.append(
                f"[0:v]trim=start={start:.3f}:end={end:.3f},setpts=PTS-STARTPTS,"
                f"fade=t=in:st=0:d={fade:.3f},fade=t=out:st={fade_out:.3f}:d={fade:.3f},"
                f"format=yuv420p[v{index}]"
            )
            concat_inputs.append(f"[v{index}]")
            if meta.get("hasAudio"):
                filters.append(
                    f"[0:a]atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS,"
                    f"afade=t=in:st=0:d={fade:.3f},afade=t=out:st={fade_out:.3f}:d={fade:.3f},"
                    f"aresample={sample_rate}[a{index}]"
                )
                concat_inputs.append(f"[a{index}]")
            part_count += 1

            if index < len(keep_spans) - 1:
                filters.append(
                    f"color=c=black:s={width}x{height}:r=24:d={bridge:.3f},"
                    f"drawtext=fontfile='{font}':text='{label}':fontcolor=white:fontsize=42:"
                    f"x=(w-text_w)/2:y=(h-text_h)/2,format=yuv420p[vb{index}]"
                )
                concat_inputs.append(f"[vb{index}]")
                if meta.get("hasAudio"):
                    filters.append(f"anullsrc=channel_layout=stereo:sample_rate={sample_rate}:d={bridge:.3f}[ab{index}]")
                    concat_inputs.append(f"[ab{index}]")
                part_count += 1

        if meta.get("hasAudio"):
            filters.append("".join(concat_inputs) + f"concat=n={part_count}:v=1:a=1[v][a]")
        else:
            filters.append("".join(concat_inputs) + f"concat=n={part_count}:v=1:a=0[v]")

        cmd = [ffmpeg, "-y", "-i", str(input_path), "-filter_complex", ";".join(filters), "-map", "[v]"]
        if meta.get("hasAudio"):
            cmd.extend(["-map", "[a]", "-c:a", "aac", "-b:a", "192k"])
        else:
            cmd.append("-an")
        cmd.extend(["-c:v", "libx264", "-preset", "medium", "-crf", "19", "-movflags", "+faststart", str(output_path)])

        started = time.time()
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
        record = {
            "tool": "ffmpeg_problem_frame_cut",
            "inputs": {
                "input_path": str(input_path),
                "output_path": str(output_path),
                "cutSpans": cut_spans,
                "keepSpans": keep_spans,
                "blackCardSeconds": bridge,
            },
            "success": proc.returncode == 0,
            "durationSeconds": round(time.time() - started, 2),
            "stderrTail": proc.stderr[-2000:],
        }
        self.tool_runs.append(record)
        if proc.returncode != 0:
            return {"success": False, "error": proc.stderr[-2000:], "command": cmd, "cutSpans": cut_spans, "keepSpans": keep_spans}
        return {"success": True, "output": str(output_path), "cutSpans": cut_spans, "keepSpans": keep_spans, "blackCardSeconds": bridge}

    def analyze_item(self, request: dict[str, Any]) -> dict[str, Any]:
        input_path = Path(request["sourceVideoAbsPath"])
        work_dir = Path(request.get("workDir") or input_path.parent)
        work_dir.mkdir(parents=True, exist_ok=True)
        frames_dir = work_dir / f"item_{request.get('itemId', 'x')}_frames"
        review_dir = work_dir / f"item_{request.get('itemId', 'x')}_review"

        artifacts: dict[str, Any] = {}
        qa: dict[str, Any] = {}

        probe = self.run_tool("visual_qa", {"operation": "probe", "input_path": str(input_path)}, required=True)
        qa["probe"] = probe.get("data", {})

        review = self.run_tool(
            "visual_qa",
            {"operation": "review", "input_path": str(input_path), "output_dir": str(review_dir)},
        )
        artifacts["reviewFrames"] = review.get("artifacts", [])

        frames = self.run_tool(
            "frame_sampler",
            {"input_path": str(input_path), "strategy": "count", "count": 5, "output_dir": str(frames_dir)},
        )
        artifacts["sampleFrames"] = frames.get("artifacts", [])

        scenes = self.run_tool(
            "scene_detect",
            {
                "input_path": str(input_path),
                "threshold": request.get("sceneThreshold", 0.3),
                "output_path": str(work_dir / f"item_{request.get('itemId', 'x')}_scenes.json"),
            },
        )
        qa["sceneDetect"] = scenes.get("data", {})

        audio = self.run_tool("visual_qa", {"operation": "audio_levels", "input_path": str(input_path)})
        qa["audioLevels"] = audio.get("data", {})

        energy = self.run_tool("audio_energy", {"input_path": str(input_path), "energy_threshold_lufs": -40})
        qa["audioEnergy"] = energy.get("data", {})

        return {
            "success": True,
            "status": "analyzed_real",
            "toolPreflight": self.preflight(),
            "toolRuns": self.tool_runs,
            "artifacts": artifacts,
            "qa": qa,
        }

    def ffmpeg_repair_clip(self, input_path: Path, output_path: Path) -> dict[str, Any]:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            return {"success": False, "error": "ffmpeg not found"}
        meta = self.probe_video(input_path)
        duration = float(meta.get("duration") or 0)
        if duration <= 0:
            return {"success": False, "error": "could not probe video duration"}
        fade = min(0.35, max(duration / 6, 0.08))
        fade_out_start = max(duration - fade, 0)
        vf = f"fade=t=in:st=0:d={fade:.3f},fade=t=out:st={fade_out_start:.3f}:d={fade:.3f},format=yuv420p"
        cmd = [
            ffmpeg,
            "-y",
            "-i",
            str(input_path),
            "-map",
            "0:v:0",
        ]
        if meta.get("hasAudio"):
            af = (
                f"afade=t=in:st=0:d={fade:.3f},"
                f"afade=t=out:st={fade_out_start:.3f}:d={fade:.3f},"
                "loudnorm=I=-16:LRA=11:TP=-1.5"
            )
            cmd.extend(["-map", "0:a?", "-vf", vf, "-af", af, "-c:a", "aac", "-b:a", "192k"])
        else:
            cmd.extend(["-vf", vf, "-an"])
        cmd.extend(["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-movflags", "+faststart", str(output_path)])
        started = time.time()
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
        record = {
            "tool": "ffmpeg_repair_clip",
            "inputs": {"input_path": str(input_path), "output_path": str(output_path), "fadeDuration": fade},
            "success": proc.returncode == 0,
            "durationSeconds": round(time.time() - started, 2),
            "stderrTail": proc.stderr[-2000:],
        }
        self.tool_runs.append(record)
        if proc.returncode != 0:
            return {"success": False, "error": proc.stderr[-2000:], "command": cmd}
        return {"success": True, "output": str(output_path), "fadeDuration": fade}

    def edit_item(self, request: dict[str, Any]) -> dict[str, Any]:
        input_path = Path(request["sourceVideoAbsPath"])
        output_path = Path(request["outputAbsPath"])
        work_dir = Path(request.get("workDir") or output_path.parent)
        work_dir.mkdir(parents=True, exist_ok=True)
        output_path.parent.mkdir(parents=True, exist_ok=True)

        analysis = self.analyze_item({**request, "workDir": str(work_dir)})
        self.run_tool("video_stitch", {"operation": "validate", "clips": [str(input_path)]})

        repaired_tmp = output_path.with_name(f"{output_path.stem}.fade{output_path.suffix}")
        problem_frames = self._extract_problem_frames(request)
        repaired = self.ffmpeg_problem_frame_cut(input_path, repaired_tmp, request) if problem_frames else self.ffmpeg_repair_clip(input_path, repaired_tmp)
        if not repaired.get("success"):
            return {
                "success": False,
                "status": "qa_failed",
                "toolPreflight": self.preflight(),
                "toolRuns": self.tool_runs,
                "artifacts": {
                    **analysis.get("artifacts", {}),
                    "editDecision": {
                        "method": "problem_frame_cut" if problem_frames else "fade_only",
                        "cutSpans": repaired.get("cutSpans", []),
                        "keepSpans": repaired.get("keepSpans", []),
                    },
                },
                "qa": {
                    **analysis.get("qa", {}),
                    "editDecision": {
                        "method": "problem_frame_cut" if problem_frames else "fade_only",
                        "failure": repaired.get("error"),
                    },
                },
                "error": repaired.get("error"),
            }

        grade = self.run_tool(
            "color_grade",
            {
                "input_path": str(repaired_tmp),
                "output_path": str(output_path),
                "profile": request.get("colorProfile", "neutral"),
                "intensity": 0.35,
                "crf": 20,
            },
        )
        if not grade.get("success"):
            shutil.copyfile(repaired_tmp, output_path)
        try:
            if repaired_tmp.exists() and repaired_tmp != output_path:
                repaired_tmp.unlink()
        except OSError:
            pass

        qa = self.qa_item({**request, "sourceVideoAbsPath": str(output_path), "workDir": str(work_dir)})
        qa_pass = output_path.exists() and output_path.stat().st_size > 0 and qa.get("success", False)
        final_status = "needs_regenerate" if qa_pass and problem_frames else "edited_ready" if qa_pass else "qa_failed"
        return {
            "success": qa_pass,
            "status": final_status,
            "toolPreflight": self.preflight(),
            "toolRuns": self.tool_runs,
            "artifacts": {
                **analysis.get("artifacts", {}),
                **qa.get("artifacts", {}),
                "editDecision": {
                    "method": "problem_frame_cut" if problem_frames else "fade_only",
                    "cutSpans": repaired.get("cutSpans", []),
                    "keepSpans": repaired.get("keepSpans", []),
                    "blackCardSeconds": repaired.get("blackCardSeconds"),
                },
            },
            "qa": {
                **qa.get("qa", {}),
                "editDecision": {
                    "method": "problem_frame_cut" if problem_frames else "fade_only",
                    "cutSpans": repaired.get("cutSpans", []),
                    "keepSpans": repaired.get("keepSpans", []),
                    "stillNeedsRegeneration": bool(problem_frames),
                    "reason": "Problem-frame editing is only a preview/mitigation. Identity, wardrobe, accessory, speaker, and prop drift must be fixed by regeneration before replacement.",
                },
            },
            "outputVideoAbsPath": str(output_path),
            "error": None if qa_pass else "QA failed after edit",
        }

    def lip_sync_item(self, request: dict[str, Any]) -> dict[str, Any]:
        preflight = self.preflight()
        lip_status = preflight.get("tools", {}).get("lip_sync", {}).get("status")
        if lip_status != "available":
            return {
                "success": False,
                "status": "blocked_tool_unavailable",
                "toolPreflight": preflight,
                "toolRuns": self.tool_runs,
                "blockedReason": "lip_sync tool unavailable; send this item to Toonflow regeneration",
                "error": "lip_sync unavailable",
            }
        input_path = Path(request["sourceVideoAbsPath"])
        output_path = Path(request["outputAbsPath"])
        work_dir = Path(request.get("workDir") or output_path.parent)
        audio_path = work_dir / f"item_{request.get('itemId', 'x')}_speech.wav"
        self.run_tool("audio_mixer", {"operation": "extract", "input_path": str(input_path), "output_path": str(audio_path)}, required=True)
        result = self.run_tool(
            "lip_sync",
            {"video_path": str(input_path), "audio_path": str(audio_path), "output_path": str(output_path)},
            required=True,
        )
        if not result.get("success"):
            return {
                "success": False,
                "status": "needs_regenerate",
                "toolPreflight": preflight,
                "toolRuns": self.tool_runs,
                "blockedReason": result.get("error") or "lip_sync failed",
                "error": result.get("error"),
            }
        qa = self.qa_item({**request, "sourceVideoAbsPath": str(output_path), "workDir": str(work_dir)})
        return {
            "success": qa.get("success", False),
            "status": "edited_ready" if qa.get("success") else "qa_failed",
            "toolPreflight": preflight,
            "toolRuns": self.tool_runs,
            "artifacts": qa.get("artifacts", {}),
            "qa": qa.get("qa", {}),
            "outputVideoAbsPath": str(output_path),
        }

    def qa_item(self, request: dict[str, Any]) -> dict[str, Any]:
        input_path = Path(request["sourceVideoAbsPath"])
        work_dir = Path(request.get("workDir") or input_path.parent)
        review_dir = work_dir / f"item_{request.get('itemId', 'x')}_qa_review"
        artifacts: dict[str, Any] = {}
        qa: dict[str, Any] = {}
        probe = self.run_tool("visual_qa", {"operation": "probe", "input_path": str(input_path)}, required=True)
        review = self.run_tool("visual_qa", {"operation": "review", "input_path": str(input_path), "output_dir": str(review_dir)})
        audio = self.run_tool("visual_qa", {"operation": "audio_levels", "input_path": str(input_path)})
        scenes = self.run_tool("scene_detect", {"input_path": str(input_path), "threshold": 0.35})
        artifacts["qaReviewFrames"] = review.get("artifacts", [])
        qa["probe"] = probe.get("data", {})
        qa["audioLevels"] = audio.get("data", {})
        qa["sceneDetect"] = scenes.get("data", {})
        success = bool(probe.get("success")) and input_path.exists() and input_path.stat().st_size > 0
        return {
            "success": success,
            "status": "qa_pass" if success else "qa_failed",
            "toolPreflight": self.preflight(),
            "toolRuns": self.tool_runs,
            "artifacts": artifacts,
            "qa": qa,
            "error": None if success else probe.get("error") or "QA failed",
        }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--operation", required=True, choices=["preflight", "analyze_item", "edit_item", "lip_sync_item", "qa_item"])
    parser.add_argument("--input")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    request: dict[str, Any] = {}
    if args.input:
        request = json.loads(Path(args.input).read_text(encoding="utf-8-sig"))

    executor = Executor()
    try:
        if args.operation == "preflight":
            result = {"success": True, "status": "preflight", "toolPreflight": executor.preflight()}
        elif args.operation == "analyze_item":
            result = executor.analyze_item(request)
        elif args.operation == "edit_item":
            result = executor.edit_item(request)
        elif args.operation == "lip_sync_item":
            result = executor.lip_sync_item(request)
        else:
            result = executor.qa_item(request)
    except Exception as exc:
        result = {
            "success": False,
            "status": "executor_failed",
            "toolPreflight": executor.preflight(),
            "toolRuns": executor.tool_runs,
            "error": str(exc),
        }

    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(json_safe(result), ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if result.get("success") or result.get("status") in {"blocked_tool_unavailable", "needs_regenerate", "qa_failed"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
