import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { v4 as uuidv4 } from "uuid";
import u from "@/utils";
import { createVideoGenerationTask, UploadItem } from "@/services/videoGenerationService";

type JsonRecord = Record<string, any>;

const DEFAULT_MAX_REGENERATE_ATTEMPTS = 3;

const repairStates = {
  draft: "draft",
  analyzed: "analyzed",
  planned: "planned",
  applying: "applying",
  editing: "editing",
  regenerating: "regenerating",
  reviewing: "reviewing",
  failed: "failed",
  rolledBack: "rolled_back",
};

type ExecutorOperation = "preflight" | "analyze_item" | "edit_item" | "lip_sync_item" | "qa_item";

let ensureTablesPromise: Promise<void> | null = null;

function ensureRepairTables() {
  if (!ensureTablesPromise) {
    ensureTablesPromise = (async () => {
      const ensureTable = async (tableName: string, builder: (table: any) => void) => {
        if (await u.db.schema.hasTable(tableName)) return;
        await u.db.schema.createTable(tableName, builder);
      };

      await ensureTable("o_repairRun", (table) => {
        table.increments("id").primary();
        table.integer("projectId").notNullable();
        table.text("scriptIds");
        table.text("target");
        table.text("scope");
        table.text("status");
        table.text("snapshotJson");
        table.text("planJson");
        table.text("qaJson");
        table.text("bridgeJson");
        table.integer("createTime");
        table.integer("updateTime");
        table.index(["projectId", "status"]);
      });

      await ensureTable("o_repairItem", (table) => {
        table.increments("id").primary();
        table.integer("runId").notNullable();
        table.integer("projectId").notNullable();
        table.integer("scriptId");
        table.integer("storyboardId");
        table.integer("trackId");
        table.integer("videoId");
        table.text("issueType");
        table.text("severity");
        table.text("action");
        table.text("status");
        table.text("issueJson");
        table.text("proposalJson");
        table.text("resultJson");
        table.integer("createTime");
        table.integer("updateTime");
        table.index(["runId", "status"]);
        table.index(["projectId", "scriptId"]);
      });

      await ensureTable("o_anchorVersion", (table) => {
        table.increments("id").primary();
        table.integer("runId").notNullable();
        table.integer("projectId").notNullable();
        table.integer("assetId").notNullable();
        table.text("assetName");
        table.text("oldPrompt");
        table.text("newPrompt");
        table.text("oldDescribe");
        table.text("newDescribe");
        table.text("anchorJson");
        table.integer("applied").defaultTo(0);
        table.integer("createTime");
        table.index(["runId", "assetId"]);
      });

      await ensureTable("o_promptVersion", (table) => {
        table.increments("id").primary();
        table.integer("runId").notNullable();
        table.integer("projectId").notNullable();
        table.integer("scriptId");
        table.integer("storyboardId");
        table.integer("trackId");
        table.text("oldStoryboardPrompt");
        table.text("newStoryboardPrompt");
        table.text("oldTrackPrompt");
        table.text("newTrackPrompt");
        table.text("promptJson");
        table.integer("applied").defaultTo(0);
        table.integer("createTime");
        table.index(["runId", "trackId"]);
        table.index(["runId", "storyboardId"]);
      });

      await ensureTable("o_videoSelectionVersion", (table) => {
        table.increments("id").primary();
        table.integer("runId").notNullable();
        table.integer("projectId").notNullable();
        table.integer("scriptId");
        table.integer("trackId").notNullable();
        table.integer("oldVideoId");
        table.integer("newVideoId");
        table.integer("applied").defaultTo(0);
        table.integer("createTime");
        table.index(["runId", "trackId"]);
      });

      await ensureTable("o_repairDecision", (table) => {
        table.increments("id").primary();
        table.integer("runId").notNullable();
        table.integer("projectId").notNullable();
        table.text("action");
        table.text("targetType");
        table.integer("targetId");
        table.text("payloadJson");
        table.integer("createTime");
        table.index(["runId", "action"]);
      });
    })().catch((error) => {
      ensureTablesPromise = null;
      throw error;
    });
  }
  return ensureTablesPromise;
}

function now() {
  return Date.now();
}

function safeJson(value: unknown) {
  return JSON.stringify(value ?? null);
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function upsertRegenerationAttempt(attempts: JsonRecord[], attempt: JsonRecord) {
  const videoId = Number(attempt.videoId || attempt.regenerateTaskVideoId || attempt.id || 0);
  if (!videoId) return attempts;
  const index = attempts.findIndex((item) => Number(item.videoId || item.regenerateTaskVideoId || item.id || 0) === videoId);
  const nextAttempt = { ...attempt, videoId };
  if (index >= 0) {
    attempts[index] = { ...attempts[index], ...nextAttempt };
    return attempts;
  }
  return [...attempts, nextAttempt];
}

function getRegenerationAttempts(result: JsonRecord) {
  let attempts: JsonRecord[] = Array.isArray(result.regenerationAttempts) ? [...result.regenerationAttempts] : [];
  const legacyReviews = [result.previousRegenerationQa, result.secondRegenerationQa, result.thirdRegenerationQa].filter(Boolean);
  for (const review of legacyReviews) {
    attempts = upsertRegenerationAttempt(attempts, {
      videoId: review.videoId,
      status: review.status || (review.pass === false ? "qa_failed" : "reviewed"),
      failReasons: review.failReasons,
      reviewedAt: review.reviewedAt,
      source: "legacy_qa",
    });
  }
  if (result.regenerateTaskVideoId) {
    attempts = upsertRegenerationAttempt(attempts, {
      videoId: result.regenerateTaskVideoId,
      status: result.outputVideoId === result.regenerateTaskVideoId ? "generated_ready" : "submitted",
      outputFilePath: result.outputFilePath,
      source: "latest_task",
    });
  }
  return attempts;
}

function getMaxRegenerateAttempts(result: JsonRecord) {
  const configured = Number(result.maxRegenerateAttempts);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_REGENERATE_ATTEMPTS;
}

function projectRepairDir(runId: number) {
  const dir = u.getPath(["repair", String(runId)]);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getOpenMontageRoot() {
  const configured = process.env.OPENMONTAGE_ROOT || process.env.OPEN_MONTAGE_ROOT;
  if (configured && fs.existsSync(configured)) return configured;
  if (fs.existsSync("D:\\OpenMontage")) return "D:\\OpenMontage";
  return "";
}

function normalizeIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))];
}

function appendBlock(base: string | null | undefined, title: string, body: string) {
  const cleanBase = String(base ?? "").trim();
  const block = `[${title}]\n${body.trim()}`;
  return cleanBase ? `${cleanBase}\n\n${block}` : block;
}

async function getRun(runId: number) {
  await ensureRepairTables();
  const run = await u.db("o_repairRun").where("id", runId).first();
  if (!run) throw new Error(`repairRun not found: ${runId}`);
  return run;
}

async function collectContext(input: {
  projectId: number;
  scriptIds: number[];
  target: string;
  scope?: string | null;
}) {
  const project = await u.db("o_project").where("id", input.projectId).first();
  if (!project) throw new Error(`project not found: ${input.projectId}`);

  const scriptIds = input.scriptIds.length ? input.scriptIds : [];
  const scriptsQuery = u.db("o_script").where("projectId", input.projectId);
  if (scriptIds.length) scriptsQuery.whereIn("id", scriptIds);
  const scripts = await scriptsQuery.orderBy("id", "asc");
  const resolvedScriptIds = scripts.map((s: any) => Number(s.id)).filter(Boolean);

  const assets = await u.db("o_assets").where("projectId", input.projectId).orderBy("id", "asc");

  const storyboardQuery = u.db("o_storyboard").where("projectId", input.projectId);
  if (resolvedScriptIds.length) storyboardQuery.whereIn("scriptId", resolvedScriptIds);
  const storyboards = await storyboardQuery.orderBy("scriptId", "asc").orderBy("index", "asc").orderBy("id", "asc");

  const trackQuery = u.db("o_videoTrack").where("projectId", input.projectId);
  if (resolvedScriptIds.length) trackQuery.whereIn("scriptId", resolvedScriptIds);
  const videoTracks = await trackQuery.orderBy("scriptId", "asc").orderBy("id", "asc");

  const trackIds = videoTracks.map((t: any) => Number(t.id)).filter(Boolean);
  const videos = trackIds.length ? await u.db("o_video").whereIn("videoTrackId", trackIds).orderBy("time", "desc") : [];

  const binds = storyboards.length
    ? await u
        .db("o_assets2Storyboard")
        .whereIn(
          "storyboardId",
          storyboards.map((s: any) => s.id),
        )
        .select("*")
    : [];

  return {
    project,
    scripts,
    assets,
    storyboards,
    videoTracks,
    videos,
    assetStoryboardBinds: binds,
    target: input.target,
    scope: input.scope ?? "",
    collectedAt: now(),
  };
}

function fallbackPlan(context: JsonRecord) {
  const targetText = String(context.target ?? "");
  const assets: JsonRecord[] = Array.isArray(context.assets) ? context.assets : [];
  const storyboards: JsonRecord[] = Array.isArray(context.storyboards) ? context.storyboards : [];
  const tracks: JsonRecord[] = Array.isArray(context.videoTracks) ? context.videoTracks : [];
  const videos: JsonRecord[] = Array.isArray(context.videos) ? context.videos : [];

  const roleAssets = assets.filter((a) => a.type === "role");
  const anchorVersions = roleAssets
    .filter((a) => targetText.includes(String(a.name ?? "")) || /服装|服饰|锚点|人物一致|眼镜|顾怀安|裴/.test(targetText))
    .slice(0, 12)
    .map((asset) => {
      const name = String(asset.name ?? "");
      let anchor = "locked wardrobe, stable face, stable hair, stable body shape, no duplicated character";
      if (name.includes("顾怀安") || targetText.includes("顾怀安")) {
        anchor =
          "顾怀安固定造型: black loose short-sleeve T-shirt, charcoal-black knee-length loose shorts, orange-yellow sunglasses, same hairstyle, same face, no outfit color drift";
      } else if (name.includes("裴")) {
        anchor = "裴婧淑/裴情淑固定造型: long straight black hair, ivory minimalist outfit, single person only, no duplicated body";
      }
      return {
        assetId: asset.id,
        assetName: name,
        oldPrompt: asset.prompt ?? "",
        oldDescribe: asset.describe ?? "",
        newAnchor: anchor,
        reason: "角色一致性锚点，避免服饰/眼镜/重复人物漂移",
      };
    });

  const items = tracks.map((track) => {
    const linkedStoryboards = storyboards.filter((s) => Number(s.trackId) === Number(track.id));
    const descText = linkedStoryboards.map((s) => `${s.videoDesc ?? ""} ${s.prompt ?? ""}`).join("\n");
    const selectedVideo = videos.find((v) => Number(v.id) === Number(track.videoId)) || videos.find((v) => Number(v.videoTrackId) === Number(track.id));
    const issues: JsonRecord[] = [];
    if (/嘴|口型|唇|说话/.test(targetText + descText)) issues.push({ type: "lip_sync", severity: "high", action: "lip_sync_or_regenerate" });
    if (/错位|A说话|B|说话人/.test(targetText)) issues.push({ type: "speaker_mismatch", severity: "critical", action: "regenerate" });
    if (/服装|服饰|眼镜|漂移|顾怀安|裴/.test(targetText + descText)) issues.push({ type: "wardrobe_drift", severity: "high", action: "prompt_anchor_regenerate" });
    if (/转场|割裂|BGM|音乐|突变|首尾/.test(targetText)) issues.push({ type: "transition_audio", severity: "medium", action: "edit" });
    if (/上楼|搬箱|闪现|突然|挂墙|行李箱|道具/.test(targetText + descText)) issues.push({ type: "continuity_or_prop", severity: "high", action: "bridge_or_regenerate" });
    if (!issues.length) issues.push({ type: "general_review", severity: "low", action: "review" });

    const action = issues.some((i) => ["speaker_mismatch", "wardrobe_drift", "continuity_or_prop"].includes(i.type))
      ? "regenerate"
      : issues.some((i) => ["transition_audio"].includes(i.type))
        ? "edit"
        : "review";
    const promptPatch = [
      String(track.prompt ?? ""),
      "Repair constraints:",
      "Keep speaker, visible mouth movement, physically plausible props, consistent wardrobe anchors, no duplicated people, smooth transition from previous and next shot.",
      "If dialogue exists, only the speaking character moves lips.",
    ]
      .filter(Boolean)
      .join("\n");

    return {
      trackId: track.id,
      scriptId: track.scriptId,
      selectedVideoId: track.videoId ?? null,
      selectedVideoPath: selectedVideo?.filePath ?? "",
      storyboardIds: linkedStoryboards.map((s) => s.id),
      action,
      issues,
      promptPatch,
      editDecision:
        action === "edit"
          ? {
              operations: ["scene_detect", "crossfade", "audio_ducking", "loudness_normalize", "color_grade"],
              note: "OpenMontage editable repair package; v1 creates a versioned repaired clip and QA record.",
            }
          : null,
      regeneratePayload:
        action === "regenerate"
          ? {
              trackId: track.id,
              prompt: promptPatch,
              duration: Number(track.duration) || 5,
              reason: issues.map((i) => i.type).join(","),
            }
          : null,
    };
  });

  return {
    ok: true,
    source: "openmontage-bridge-fallback",
    repairPlan: {
      summary: {
        target: targetText,
        totalTracks: tracks.length,
        totalStoryboards: storyboards.length,
        anchorCount: anchorVersions.length,
      },
      anchorVersions,
      items,
      qaChecklist: [
        "No original prompt/asset/video selection is overwritten without a version row.",
        "Every generated clip enters o_video history before selection.",
        "Speaker, wardrobe, prop physics, transition, BGM, and first/last continuity are checked after each action.",
      ],
    },
    qaReport: {
      status: "planned",
      engine: "fallback",
      checks: ["metadata", "prompt_constraints", "versioning"],
    },
  };
}

async function runOpenMontageBridge(runId: number, context: JsonRecord) {
  const dir = projectRepairDir(runId);
  const inputPath = path.join(dir, "toonflow_context.json");
  const outputPath = path.join(dir, "openmontage_repair_package.json");
  await fsp.writeFile(inputPath, JSON.stringify(context, null, 2), "utf-8");

  const root = getOpenMontageRoot();
  const scriptPath = root ? path.join(root, "scripts", "toonflow_repair_bridge.py") : "";
  if (!root || !fs.existsSync(scriptPath)) {
    const plan = fallbackPlan(context);
    await fsp.writeFile(outputPath, JSON.stringify(plan, null, 2), "utf-8");
    return { ...plan, bridge: { used: false, reason: "OpenMontage bridge script not found", inputPath, outputPath } };
  }

  const venvPython = path.join(root, ".venv", "Scripts", "python.exe");
  const pyCandidates = [venvPython, "py", "python", "python3"].filter((item, index, list) => item && list.indexOf(item) === index);
  let lastError = "";
  for (const py of pyCandidates) {
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(py, [scriptPath, "--input", inputPath, "--output", outputPath], {
          cwd: root,
          windowsHide: true,
          env: { ...process.env, PYTHONUTF8: "1" },
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr || `OpenMontage bridge exited with code ${code}`));
        });
      });
      const raw = await fsp.readFile(outputPath, "utf-8");
      return { ...parseJson<JsonRecord>(raw, fallbackPlan(context)), bridge: { used: true, python: py, inputPath, outputPath } };
    } catch (error: any) {
      lastError = error?.message ?? String(error);
    }
  }

  const plan = fallbackPlan(context);
  await fsp.writeFile(outputPath, JSON.stringify(plan, null, 2), "utf-8");
  return { ...plan, bridge: { used: false, reason: lastError, inputPath, outputPath } };
}

function getPythonCandidates(root: string) {
  const venvPython = path.join(root, ".venv", "Scripts", "python.exe");
  return [venvPython, "py", "python", "python3"].filter((item, index, list) => item && list.indexOf(item) === index);
}

async function runPythonJson(scriptPath: string, args: string[], outputPath: string, cwd: string) {
  let lastError = "";
  for (const py of getPythonCandidates(cwd)) {
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(py, [scriptPath, ...args], {
          cwd,
          windowsHide: true,
          env: { ...process.env, PYTHONUTF8: "1" },
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0 || fs.existsSync(outputPath)) resolve();
          else reject(new Error(stderr || `${path.basename(scriptPath)} exited with code ${code}`));
        });
      });
      return parseJson<JsonRecord>(await fsp.readFile(outputPath, "utf-8"), {});
    } catch (error: any) {
      lastError = error?.message ?? String(error);
    }
  }
  throw new Error(lastError || `Unable to execute ${scriptPath}`);
}

async function runOpenMontageExecutor(runId: number, operation: ExecutorOperation, request: JsonRecord) {
  const root = getOpenMontageRoot();
  const scriptPath = root ? path.join(root, "scripts", "toonflow_repair_executor.py") : "";
  const dir = path.join(projectRepairDir(runId), "executor");
  fs.mkdirSync(dir, { recursive: true });
  const inputPath = path.join(dir, `${operation}_${request.itemId ?? "run"}_${Date.now()}.json`);
  const outputPath = path.join(dir, `${operation}_${request.itemId ?? "run"}_${Date.now()}.result.json`);

  if (!root || !fs.existsSync(scriptPath)) {
    return {
      success: false,
      status: "blocked_tool_unavailable",
      error: "OpenMontage executor script not found",
      blockedReason: "OpenMontage executor script not found",
    };
  }

  await fsp.writeFile(inputPath, JSON.stringify(request, null, 2), "utf-8");
  return runPythonJson(scriptPath, ["--operation", operation, "--input", inputPath, "--output", outputPath], outputPath, root);
}

function ossAbsPath(relPath: string) {
  return path.join(u.getPath("oss"), String(relPath || "").replace(/^[/\\]+/, ""));
}

function mergeResultJson(item: any, patch: JsonRecord) {
  return {
    ...parseJson<JsonRecord>(item.resultJson, {}),
    ...patch,
  };
}

async function updateRepairItemResult(item: any, status: string, patch: JsonRecord) {
  await u.db("o_repairItem").where("id", item.id).update({
    status,
    resultJson: safeJson(mergeResultJson(item, patch)),
    updateTime: now(),
  });
}

async function getItemExecutionContext(run: any, item: any, outputRelPath?: string) {
  const video = item.videoId ? await u.db("o_video").where("id", item.videoId).first() : null;
  const track = item.trackId ? await u.db("o_videoTrack").where("id", item.trackId).first() : null;
  const storyboard = item.storyboardId ? await u.db("o_storyboard").where("id", item.storyboardId).first() : null;
  const proposal = parseJson<JsonRecord>(item.proposalJson, {});
  const result = parseJson<JsonRecord>(item.resultJson, {});
  const sourceVideoAbsPath = video?.filePath ? ossAbsPath(video.filePath) : "";
  const outputAbsPath = outputRelPath ? ossAbsPath(outputRelPath) : "";
  const workDir = path.join(projectRepairDir(Number(run.id)), `item_${item.id}`);
  fs.mkdirSync(workDir, { recursive: true });
  return {
    proposal,
    video,
    track,
    storyboard,
    executorRequest: {
      runId: Number(run.id),
      itemId: Number(item.id),
      projectId: Number(run.projectId),
      sourceVideoAbsPath,
      outputAbsPath,
      itemAction: item.action,
      issueType: item.issueType,
      proposalJson: proposal,
      resultJson: result,
      problemFrames: Array.isArray(result.problemFrames) ? result.problemFrames : [],
      storyboardContext: storyboard ?? {},
      trackContext: track ?? {},
      workDir,
    },
  };
}

function shouldAttemptLipSync(item: any) {
  return /lip|sync|嘴|口型|唇|说话/.test(`${item.issueType ?? ""} ${item.action ?? ""}`);
}

function hasProblemFrameCut(item: any) {
  const result = parseJson<JsonRecord>(item.resultJson, {});
  return Array.isArray(result.problemFrames) && result.problemFrames.length > 0;
}

function canLocalEdit(item: any) {
  if (hasProblemFrameCut(item)) return true;
  if (["edit", "bridge_or_regenerate"].includes(String(item.action))) return true;
  return shouldAttemptLipSync(item);
}

async function buildRegenerateInput(run: any, item: any, proposal: JsonRecord) {
  const project = await u.db("o_project").where("id", run.projectId).first();
  const track = item.trackId ? await u.db("o_videoTrack").where("id", item.trackId).first() : null;
  const result = parseJson<JsonRecord>(item.resultJson, {});
  if (!project?.videoModel) throw new Error("Project videoModel is not configured");
  if (!track) throw new Error(`videoTrack not found: ${item.trackId}`);
  const storyboardIds = Array.isArray(proposal.storyboardIds) ? proposal.storyboardIds.map(Number).filter(Boolean) : [];
  if (!storyboardIds.length && item.storyboardId) storyboardIds.push(Number(item.storyboardId));
  const uploadData: UploadItem[] = storyboardIds.map((id) => ({ id, sources: "storyboard" }));
  if (storyboardIds.length) {
    const binds = await u.db("o_assets2Storyboard").whereIn("storyboardId", storyboardIds).select("assetId");
    for (const bind of binds) {
      const assetId = Number(bind.assetId);
      if (assetId) uploadData.push({ id: assetId, sources: "assets" });
    }
  }
  const regen = proposal.regeneratePayload ?? {};
  const cleanPrompt = String(result.cleanRegeneratePrompt || result.regeneratePrompt || "").trim();
  return {
    projectId: Number(run.projectId),
    scriptId: Number(item.scriptId || track.scriptId),
    uploadData,
    prompt: String(cleanPrompt || regen.prompt || proposal.promptPatch || track.prompt || "").trim(),
    model: String(regen.model || project.videoModel),
    mode: regen.mode || project.mode || "text",
    resolution: String(regen.resolution || (project as any).videoResolution || "720p"),
    duration: Number(regen.duration || track.duration || 5),
    audio: typeof regen.audio === "boolean" ? regen.audio : true,
    trackId: Number(track.id),
  };
}

async function replaceRunPackage(runId: number, pkg: JsonRecord, status: string) {
  await u
    .db("o_repairRun")
    .where("id", runId)
    .update({
      status,
      planJson: safeJson(pkg.repairPlan ?? pkg),
      qaJson: safeJson(pkg.qaReport ?? {}),
      bridgeJson: safeJson(pkg.bridge ?? {}),
      updateTime: now(),
    });

  await u.db("o_repairItem").where("runId", runId).delete();
  const items: JsonRecord[] = pkg.repairPlan?.items ?? [];
  for (const item of items) {
    await u.db("o_repairItem").insert({
      runId,
      projectId: (await getRun(runId)).projectId,
      scriptId: item.scriptId ?? null,
      storyboardId: Array.isArray(item.storyboardIds) ? item.storyboardIds[0] ?? null : null,
      trackId: item.trackId ?? null,
      videoId: item.selectedVideoId ?? null,
      issueType: (item.issues ?? []).map((i: JsonRecord) => i.type).join(",") || "general_review",
      severity: (item.issues ?? [])[0]?.severity ?? "low",
      action: item.action ?? "review",
      status: "planned",
      issueJson: safeJson(item.issues ?? []),
      proposalJson: safeJson(item),
      resultJson: safeJson({}),
      createTime: now(),
      updateTime: now(),
    });
  }
}

export async function createRepairRun(input: {
  projectId: number;
  scriptIds?: number[];
  target: string;
  scope?: string | null;
}) {
  await ensureRepairTables();
  const scriptIds = normalizeIds(input.scriptIds);
  const context = await collectContext({
    projectId: input.projectId,
    scriptIds,
    target: input.target,
    scope: input.scope,
  });

  const [runId] = await u.db("o_repairRun").insert({
    projectId: input.projectId,
    scriptIds: safeJson(context.scripts.map((s: any) => s.id)),
    target: input.target,
    scope: input.scope ?? "",
    status: repairStates.draft,
    snapshotJson: safeJson({
      assets: context.assets,
      storyboards: context.storyboards,
      videoTracks: context.videoTracks,
      videos: context.videos,
      assetStoryboardBinds: context.assetStoryboardBinds,
    }),
    planJson: safeJson({}),
    qaJson: safeJson({}),
    bridgeJson: safeJson({}),
    createTime: now(),
    updateTime: now(),
  });

  return getRepairRun(Number(runId));
}

export async function getRepairRun(runId: number) {
  const run = await getRun(runId);
  const items = await u.db("o_repairItem").where("runId", runId).orderBy("id", "asc");
  return {
    ...run,
    scriptIds: parseJson<number[]>(run.scriptIds, []),
    snapshot: parseJson<JsonRecord>(run.snapshotJson, {}),
    plan: parseJson<JsonRecord>(run.planJson, {}),
    qa: parseJson<JsonRecord>(run.qaJson, {}),
    bridge: parseJson<JsonRecord>(run.bridgeJson, {}),
    items: items.map((item: any) => ({
      ...item,
      issues: parseJson<JsonRecord[]>(item.issueJson, []),
      proposal: parseJson<JsonRecord>(item.proposalJson, {}),
      result: parseJson<JsonRecord>(item.resultJson, {}),
    })),
  };
}

export async function analyzeRepairRun(runId: number) {
  const run = await getRun(runId);
  const scriptIds = parseJson<number[]>(run.scriptIds, []);
  const context = await collectContext({
    projectId: Number(run.projectId),
    scriptIds,
    target: String(run.target ?? ""),
    scope: String(run.scope ?? ""),
  });
  const pkg = await runOpenMontageBridge(runId, context);
  await replaceRunPackage(runId, pkg, repairStates.planned);
  const refreshedRun = await getRun(runId);
  const items = await u.db("o_repairItem").where("runId", runId).orderBy("id", "asc");
  const analyzed: JsonRecord[] = [];
  const skipped: JsonRecord[] = [];
  let toolPreflight: JsonRecord | null = null;

  for (const item of items) {
    const { video, executorRequest } = await getItemExecutionContext(refreshedRun, item);
    if (!video?.filePath || !executorRequest.sourceVideoAbsPath || !fs.existsSync(executorRequest.sourceVideoAbsPath)) {
      await updateRepairItemResult(item, "analyze_skipped_no_video", {
        blockedReason: "No selected local video file to analyze",
      });
      skipped.push({ itemId: item.id, reason: "no_video" });
      continue;
    }
    const result = await runOpenMontageExecutor(runId, "analyze_item", executorRequest);
    toolPreflight = result.toolPreflight ?? toolPreflight;
    await updateRepairItemResult(item, result.status || "analyzed_real", {
      toolPreflight: result.toolPreflight,
      artifacts: result.artifacts,
      qa: result.qa,
      toolRuns: result.toolRuns,
      error: result.error,
      blockedReason: result.blockedReason,
    });
    analyzed.push({ itemId: item.id, status: result.status, success: result.success });
  }

  await u
    .db("o_repairRun")
    .where("id", runId)
    .update({
      status: repairStates.analyzed,
      qaJson: safeJson({
        ...(((pkg as JsonRecord).qaReport as JsonRecord) ?? {}),
        status: "analyzed_real",
        analyzedCount: analyzed.length,
        skippedCount: skipped.length,
        toolPreflight,
      }),
      updateTime: now(),
    });
  return getRepairRun(runId);
}

export async function applyAnchors(runId: number, confirmed: boolean, assetIds?: number[]) {
  if (!confirmed) throw new Error("Applying anchors requires confirmed=true");
  const run = await getRun(runId);
  const plan = parseJson<JsonRecord>(run.planJson, {});
  const allowed = new Set(normalizeIds(assetIds));
  const anchors: JsonRecord[] = plan.anchorVersions ?? [];
  const applied: number[] = [];

  for (const anchor of anchors) {
    const assetId = Number(anchor.assetId);
    if (!assetId || (allowed.size && !allowed.has(assetId))) continue;
    const asset = await u.db("o_assets").where("id", assetId).where("projectId", run.projectId).first();
    if (!asset) continue;
    const nextPrompt = appendBlock(asset.prompt, "Repair Character Anchor", String(anchor.newAnchor ?? ""));
    const nextDescribe = appendBlock(asset.describe, "Repair Character Anchor", String(anchor.newAnchor ?? ""));
    const [versionId] = await u.db("o_anchorVersion").insert({
      runId,
      projectId: run.projectId,
      assetId,
      assetName: asset.name ?? "",
      oldPrompt: asset.prompt ?? "",
      newPrompt: nextPrompt,
      oldDescribe: asset.describe ?? "",
      newDescribe: nextDescribe,
      anchorJson: safeJson(anchor),
      applied: 1,
      createTime: now(),
    });
    await u.db("o_assets").where("id", assetId).update({
      prompt: nextPrompt,
      describe: nextDescribe,
    });
    await u.db("o_repairDecision").insert({
      runId,
      projectId: run.projectId,
      action: "apply_anchor",
      targetType: "asset",
      targetId: assetId,
      payloadJson: safeJson({ versionId, anchor }),
      createTime: now(),
    });
    applied.push(assetId);
  }

  await u.db("o_repairRun").where("id", runId).update({ status: repairStates.applying, updateTime: now() });
  return { applied };
}

export async function applyPrompts(runId: number, confirmed: boolean, itemIds?: number[]) {
  if (!confirmed) throw new Error("Applying prompts requires confirmed=true");
  const run = await getRun(runId);
  const allowed = new Set(normalizeIds(itemIds));
  const items = await u.db("o_repairItem").where("runId", runId);
  const applied: JsonRecord[] = [];

  for (const item of items) {
    if (allowed.size && !allowed.has(Number(item.id))) continue;
    const proposal = parseJson<JsonRecord>(item.proposalJson, {});
    const promptPatch = String(proposal.promptPatch ?? "").trim();
    if (!promptPatch) continue;
    const trackId = Number(item.trackId);
    const storyboardId = Number(item.storyboardId);
    const track = trackId ? await u.db("o_videoTrack").where("id", trackId).first() : null;
    const storyboard = storyboardId ? await u.db("o_storyboard").where("id", storyboardId).first() : null;

    const [versionId] = await u.db("o_promptVersion").insert({
      runId,
      projectId: run.projectId,
      scriptId: item.scriptId ?? null,
      storyboardId: storyboardId || null,
      trackId: trackId || null,
      oldStoryboardPrompt: storyboard?.prompt ?? "",
      newStoryboardPrompt: storyboard ? appendBlock(storyboard.prompt, "Repair Prompt", promptPatch) : "",
      oldTrackPrompt: track?.prompt ?? "",
      newTrackPrompt: track ? promptPatch : "",
      promptJson: safeJson(proposal),
      applied: 1,
      createTime: now(),
    });

    if (track) await u.db("o_videoTrack").where("id", trackId).update({ prompt: promptPatch });
    if (storyboard) await u.db("o_storyboard").where("id", storyboardId).update({ prompt: appendBlock(storyboard.prompt, "Repair Prompt", promptPatch) });
    await u.db("o_repairItem").where("id", item.id).update({ status: "prompt_applied", updateTime: now() });
    applied.push({ itemId: item.id, versionId, trackId, storyboardId });
  }

  return { applied };
}

export async function editRepairRun(runId: number, confirmed: boolean, itemIds?: number[]) {
  if (!confirmed) throw new Error("Editing repair items requires confirmed=true");
  const run = await getRun(runId);
  const allowed = new Set(normalizeIds(itemIds));
  const items = await u.db("o_repairItem").where("runId", runId);
  const edited: JsonRecord[] = [];

  for (const item of items) {
    if (allowed.size && !allowed.has(Number(item.id))) continue;
    if (!canLocalEdit(item)) continue;
    const nextRel = `/${run.projectId}/video/repair_${runId}_${item.id}_${uuidv4()}.mp4`;
    const { video, executorRequest } = await getItemExecutionContext(run, item, nextRel);
    if (!video?.filePath || !executorRequest.sourceVideoAbsPath || !fs.existsSync(executorRequest.sourceVideoAbsPath)) {
      await u.db("o_repairItem").where("id", item.id).update({ status: "edit_skipped_no_video", updateTime: now() });
      continue;
    }

    await u.db("o_repairItem").where("id", item.id).update({ status: "edit_running", updateTime: now() });
    const operation: ExecutorOperation = hasProblemFrameCut(item) ? "edit_item" : shouldAttemptLipSync(item) ? "lip_sync_item" : "edit_item";
    const result = await runOpenMontageExecutor(runId, operation, executorRequest);
    const outputExists = result.outputVideoAbsPath && fs.existsSync(result.outputVideoAbsPath) && fs.statSync(result.outputVideoAbsPath).size > 0;

    if (!result.success || !outputExists) {
      const nextStatus = result.status === "blocked_tool_unavailable" ? "needs_regenerate" : result.status || "qa_failed";
      await u.db("o_repairItem").where("id", item.id).update({
        status: nextStatus,
        resultJson: safeJson({
          ...parseJson<JsonRecord>(item.resultJson, {}),
          toolPreflight: result.toolPreflight,
          artifacts: result.artifacts,
          qa: result.qa,
          toolRuns: result.toolRuns,
          error: result.error,
          blockedReason: result.blockedReason || result.error,
        }),
        updateTime: now(),
      });
      edited.push({ itemId: item.id, status: nextStatus, success: false, blockedReason: result.blockedReason || result.error });
      continue;
    }

    const [videoId] = await u.db("o_video").insert({
      filePath: nextRel,
      time: now(),
      state: "生成成功",
      scriptId: item.scriptId,
      projectId: run.projectId,
      videoTrackId: item.trackId,
      errorReason: "",
    });
    await u.db("o_repairItem").where("id", item.id).update({
      status: result.status || "edited_ready",
      resultJson: safeJson({
        ...parseJson<JsonRecord>(item.resultJson, {}),
        videoId,
        outputVideoId: videoId,
        filePath: nextRel,
        outputFilePath: nextRel,
        sourceVideoId: item.videoId,
        engine: "openmontage_executor_v1_1",
        toolPreflight: result.toolPreflight,
        artifacts: result.artifacts,
        qa: result.qa,
        toolRuns: result.toolRuns,
      }),
      updateTime: now(),
    });
    edited.push({ itemId: item.id, videoId, filePath: nextRel, status: result.status || "edited_ready", success: true });
  }

  await u.db("o_repairRun").where("id", runId).update({ status: repairStates.editing, updateTime: now() });
  return { edited };
}

export async function markRegenerateQueue(runId: number, confirmed: boolean, itemIds?: number[]) {
  if (!confirmed) throw new Error("Regeneration requires confirmed=true");
  const run = await getRun(runId);
  const allowed = new Set(normalizeIds(itemIds));
  const items = await u.db("o_repairItem").where("runId", runId);
  const queued: JsonRecord[] = [];

  for (const item of items) {
    if (allowed.size && !allowed.has(Number(item.id))) continue;
    if (!["regenerate", "prompt_anchor_regenerate"].includes(String(item.action)) && item.status !== "needs_regenerate") continue;
    const proposal = parseJson<JsonRecord>(item.proposalJson, {});
    const currentResult = parseJson<JsonRecord>(item.resultJson, {});
    const attemptsBefore = getRegenerationAttempts(currentResult);
    const maxAttempts = getMaxRegenerateAttempts(currentResult);
    if (attemptsBefore.length >= maxAttempts) {
      const blockedReason = `Regeneration attempt limit reached (${attemptsBefore.length}/${maxAttempts}). User review is required before spending more model credits.`;
      await u.db("o_repairItem").where("id", item.id).update({
        status: "blocked_review_required",
        resultJson: safeJson({
          ...currentResult,
          regenerationAttempts: attemptsBefore,
          maxRegenerateAttempts: maxAttempts,
          blockedReason,
          blockedCode: "regen_limit_reached",
        }),
        updateTime: now(),
      });
      queued.push({ itemId: item.id, trackId: item.trackId, success: false, status: "blocked_review_required", blockedReason });
      continue;
    }
    try {
      const input = await buildRegenerateInput(run, item, proposal);
      if (!input.prompt) throw new Error("Regenerate prompt is empty");
      const task = await createVideoGenerationTask({
        ...input,
        onComplete: async ({ videoId, filePath }) => {
          const latest = await u.db("o_repairItem").where("id", item.id).first();
          const latestResult = parseJson<JsonRecord>(latest?.resultJson, {});
          const attempts = upsertRegenerationAttempt(getRegenerationAttempts(latestResult), {
            videoId,
            status: "generated_ready",
            outputFilePath: filePath,
            completedAt: now(),
          });
          await u.db("o_repairItem").where("id", item.id).update({
            status: "generated_ready",
            resultJson: safeJson({
              ...latestResult,
              regenerationAttempts: attempts,
              regenerateTaskVideoId: videoId,
              outputVideoId: videoId,
              outputFilePath: filePath,
              filePath,
              qa: {
                ...(parseJson<JsonRecord>(latest?.resultJson, {}).qa ?? {}),
                regeneration: { state: "生成成功" },
              },
            }),
            updateTime: now(),
          });
        },
        onFail: async ({ videoId, filePath, error }) => {
          const latest = await u.db("o_repairItem").where("id", item.id).first();
          const latestResult = parseJson<JsonRecord>(latest?.resultJson, {});
          const attempts = upsertRegenerationAttempt(getRegenerationAttempts(latestResult), {
            videoId,
            status: "generation_failed",
            outputFilePath: filePath,
            error,
            failedAt: now(),
          });
          await u.db("o_repairItem").where("id", item.id).update({
            status: "qa_failed",
            resultJson: safeJson({
              ...latestResult,
              regenerationAttempts: attempts,
              regenerateTaskVideoId: videoId,
              outputFilePath: filePath,
              error,
            }),
            updateTime: now(),
          });
        },
      });
      const submittedAttempts = upsertRegenerationAttempt(attemptsBefore, {
        videoId: task.videoId,
        status: "submitted",
        outputFilePath: task.filePath,
        submittedAt: now(),
      });
      await u.db("o_repairItem").where("id", item.id).update({
        status: "regenerating",
        resultJson: safeJson({
          ...currentResult,
          regenerationAttempts: submittedAttempts,
          maxRegenerateAttempts: maxAttempts,
          payload: input,
          regenerateTaskVideoId: task.videoId,
          outputFilePath: task.filePath,
          note: "Submitted to Toonflow native video generation. New video enters history only.",
        }),
        updateTime: now(),
      });
      queued.push({ itemId: item.id, trackId: item.trackId, regenerateTaskVideoId: task.videoId, outputFilePath: task.filePath });
    } catch (error: any) {
      await u.db("o_repairItem").where("id", item.id).update({
        status: "qa_failed",
        resultJson: safeJson({
          ...parseJson<JsonRecord>(item.resultJson, {}),
          error: u.error(error).message,
          blockedReason: u.error(error).message,
        }),
        updateTime: now(),
      });
      queued.push({ itemId: item.id, trackId: item.trackId, success: false, error: u.error(error).message });
    }
  }

  await u.db("o_repairRun").where("id", runId).update({ status: repairStates.regenerating, updateTime: now() });
  return { queued };
}

export async function selectRepairVideos(runId: number, confirmed: boolean, selections: Array<{ trackId: number; videoId: number }>) {
  if (!confirmed) throw new Error("Selecting repair videos requires confirmed=true");
  const run = await getRun(runId);
  const applied: JsonRecord[] = [];
  for (const selection of selections) {
    const track = await u.db("o_videoTrack").where("id", selection.trackId).where("projectId", run.projectId).first();
    const video = await u.db("o_video").where("id", selection.videoId).where("projectId", run.projectId).first();
    if (!track || !video) continue;
    const [versionId] = await u.db("o_videoSelectionVersion").insert({
      runId,
      projectId: run.projectId,
      scriptId: track.scriptId ?? null,
      trackId: track.id,
      oldVideoId: track.videoId ?? null,
      newVideoId: video.id,
      applied: 1,
      createTime: now(),
    });
    await u.db("o_videoTrack").where("id", track.id).update({ videoId: video.id });
    await u.db("o_repairDecision").insert({
      runId,
      projectId: run.projectId,
      action: "select_video",
      targetType: "videoTrack",
      targetId: track.id,
      payloadJson: safeJson({ versionId, selection }),
      createTime: now(),
    });
    applied.push({ versionId, trackId: track.id, oldVideoId: track.videoId ?? null, newVideoId: video.id });
  }
  return { applied };
}

export async function exportRepairRun(runId: number, confirmed: boolean) {
  if (!confirmed) throw new Error("Export requires confirmed=true");
  const run = await getRepairRun(runId);
  const dir = projectRepairDir(runId);
  const exportPath = path.join(dir, "repair_export.json");
  await fsp.writeFile(exportPath, JSON.stringify(run, null, 2), "utf-8");
  await u.db("o_repairRun").where("id", runId).update({ status: "exported", updateTime: now() });
  return { exportPath };
}

export async function rollbackRepairRun(runId: number, confirmed: boolean) {
  if (!confirmed) throw new Error("Rollback requires confirmed=true");
  const run = await getRun(runId);
  const anchors = await u.db("o_anchorVersion").where("runId", runId).where("applied", 1).orderBy("id", "desc");
  const prompts = await u.db("o_promptVersion").where("runId", runId).where("applied", 1).orderBy("id", "desc");
  const selections = await u.db("o_videoSelectionVersion").where("runId", runId).where("applied", 1).orderBy("id", "desc");

  for (const row of anchors) {
    await u.db("o_assets").where("id", row.assetId).where("projectId", run.projectId).update({
      prompt: row.oldPrompt ?? "",
      describe: row.oldDescribe ?? "",
    });
    await u.db("o_anchorVersion").where("id", row.id).update({ applied: 0 });
  }

  for (const row of prompts) {
    if (row.trackId) await u.db("o_videoTrack").where("id", row.trackId).where("projectId", run.projectId).update({ prompt: row.oldTrackPrompt ?? "" });
    if (row.storyboardId) await u.db("o_storyboard").where("id", row.storyboardId).where("projectId", run.projectId).update({ prompt: row.oldStoryboardPrompt ?? "" });
    await u.db("o_promptVersion").where("id", row.id).update({ applied: 0 });
  }

  for (const row of selections) {
    await u.db("o_videoTrack").where("id", row.trackId).where("projectId", run.projectId).update({ videoId: row.oldVideoId ?? null });
    await u.db("o_videoSelectionVersion").where("id", row.id).update({ applied: 0 });
  }

  await u.db("o_repairDecision").insert({
    runId,
    projectId: run.projectId,
    action: "rollback",
    targetType: "repairRun",
    targetId: runId,
    payloadJson: safeJson({ anchors: anchors.length, prompts: prompts.length, selections: selections.length }),
    createTime: now(),
  });
  await u.db("o_repairRun").where("id", runId).update({ status: repairStates.rolledBack, updateTime: now() });
  return { anchors: anchors.length, prompts: prompts.length, selections: selections.length };
}
