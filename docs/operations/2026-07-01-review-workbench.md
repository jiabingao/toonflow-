# Toonflow Review Workbench

## Purpose

This workflow is for human + AI review of generated Toonflow shots before final stitching. It keeps original video assets unchanged and writes all extracted frames, contact sheets, captures, and manual annotations into a separate review workspace.

## Frame Extraction

Default extraction command:

```powershell
& "C:\Users\16436\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" `
  scripts\extract_review_frames.py `
  --project-id 1782784147643 `
  --episodes 1-10 `
  --run-id review-20260701-frames-2fps `
  --sample-fps 2 `
  --page-cols 5 `
  --page-rows 6
```

The default review density is 2 fps. Each contact page has 30 frames, arranged as 5 columns by 6 rows. This is dense enough to catch obvious continuity errors while keeping each frame readable.

Use `--every-frame` only when native-fps extraction is required. For a 30+ minute 24 fps cut, this can create more than 40,000 images.

## Workbench

Start the local review workbench:

```powershell
& "C:\Users\16436\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" `
  scripts\review_workbench_server.py `
  --project-id 1782784147643 `
  --run-id review-20260701-frames-2fps `
  --host 127.0.0.1 `
  --port 18666
```

Open:

```text
http://127.0.0.1:18666/
```

The workbench supports:

- selected-shot video playback with frame-step buttons
- per-shot contact sheets and extracted frame thumbnails
- AI heuristic risk flags for dialogue, multi-character staging, staff/control-room logic, luggage/prop continuity, and known EP04 issues
- current-frame capture into a canvas
- rectangular box annotations
- error types such as wrong speaker, no lip motion, wardrobe drift, duplicate character, hard transition, missing bridge story, missing glasses, sudden appearance, and impossible props
- repair intent such as regenerate video, regenerate image, add bridge shot, add black transition, trim/cut, or reject
- SQLite persistence in `review.sqlite`

## Audio And FPS Policy

Frame extraction is read-only and does not change audio.

When a shot is repaired by rebuilding visuals from frames or still images, the replacement segment must preserve the original shot duration and map the original audio stream back onto the new visual stream. Rebuilding video at the wrong fps or duration can cause lip-sync and BGM drift. For repairs, create a new segment file and keep the original selected video as history.

## Current Artifacts

- Manifest: `data\oss\1782784147643\review_workbench\review-20260701-frames-2fps\manifest.json`
- Annotation DB: `data\oss\1782784147643\review_workbench\review-20260701-frames-2fps\review.sqlite`
- Extracted frames: `data\oss\1782784147643\review_workbench\review-20260701-frames-2fps\frames`
