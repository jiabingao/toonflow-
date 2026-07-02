import express from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { z } from "zod";

const router = express.Router();

type StateCount = Record<string, number>;

function addState(counts: StateCount, state: unknown) {
  const key = String(state || "未知");
  counts[key] = (counts[key] ?? 0) + 1;
}

function inferStage(input: { total: number; running: number; failed: number; missingPrompt: number; completed: number }) {
  if (!input.total) return "尚未写入分镜面板";
  if (input.missingPrompt > 0) return "阶段5已写入分镜，但缺少 prompt，阶段6已阻止";
  if (input.running > 0) return "阶段6分镜图生成中";
  if (input.failed > 0) return "阶段6存在失败项，可修复后重试";
  if (input.completed === input.total) return "阶段6分镜图已完成";
  return "分镜面板已就绪";
}

async function resolveContext(projectId?: number | null, scriptId?: number | null) {
  let project = projectId ? await u.db("o_project").where("id", projectId).first() : null;
  if (!project) {
    project = await u.db("o_project").orderBy("createTime", "desc").first();
  }

  let script = scriptId && project ? await u.db("o_script").where("projectId", project.id).where("id", scriptId).first() : null;
  if (!script && project) {
    script = await u.db("o_script").where("projectId", project.id).orderBy("id", "asc").first();
  }

  return { project, script };
}

export default router.post(
  "/",
  validateFields({
    projectId: z.number().optional().nullable(),
    scriptId: z.number().optional().nullable(),
  }),
  async (req, res) => {
    const { projectId, scriptId }: { projectId?: number | null; scriptId?: number | null } = req.body;
    const { project, script } = await resolveContext(projectId, scriptId);

    if (!project || !script) {
      return res.status(200).send(
        success({
          project: null,
          script: null,
          stage: "没有可用项目或剧集",
          storyboard: {
            total: 0,
            states: {},
            running: 0,
            failed: 0,
            completed: 0,
            skipped: 0,
            missingPromptCount: 0,
            missingPromptIds: [],
          },
          tasks: {
            states: {},
            running: 0,
            failed: 0,
            completed: 0,
            latestFailures: [],
          },
          cost: { available: false },
          lastUpdated: Date.now(),
        }),
      );
    }

    const storyboards = await u
      .db("o_storyboard")
      .where("projectId", project.id)
      .where("scriptId", script.id)
      .select("id", "state", "prompt", "shouldGenerateImage", "reason", "videoDesc", "duration", "track", "filePath");

    const storyboardStates: StateCount = {};
    storyboards.forEach((item: any) => addState(storyboardStates, item.state));

    const missingPromptRows = storyboards.filter(
      (item: any) => item.shouldGenerateImage === 1 && !String(item.prompt ?? "").trim(),
    );
    const running = storyboards.filter((item: any) => item.state === "生成中").length;
    const failed = storyboards.filter((item: any) => item.state === "生成失败").length;
    const completed = storyboards.filter((item: any) => item.state === "已完成").length;
    const skipped = storyboards.filter((item: any) => item.shouldGenerateImage === 0).length;

    const tasks = await u.db("o_tasks").where("projectId", project.id).orderBy("id", "desc").limit(50);
    const taskStates: StateCount = {};
    tasks.forEach((item: any) => addState(taskStates, item.state));

    const latestFailures = tasks
      .filter((item: any) => item.state === "生成失败")
      .slice(0, 8)
      .map((item: any) => ({
        id: item.id,
        taskClass: item.taskClass,
        model: item.model,
        describe: item.describe,
        reason: item.reason ?? "",
        startTime: item.startTime,
      }));

    res.status(200).send(
      success({
        project: {
          id: project.id,
          name: project.name,
          imageModel: project.imageModel,
          videoModel: project.videoModel,
          artStyle: project.artStyle,
        },
        script: {
          id: script.id,
          name: script.name,
        },
        stage: inferStage({
          total: storyboards.length,
          running,
          failed,
          missingPrompt: missingPromptRows.length,
          completed,
        }),
        storyboard: {
          total: storyboards.length,
          states: storyboardStates,
          running,
          failed,
          completed,
          skipped,
          missingPromptCount: missingPromptRows.length,
          missingPromptIds: missingPromptRows.map((item: any) => item.id),
          latestProblems: storyboards
            .filter((item: any) => item.state === "生成失败" || (item.shouldGenerateImage === 1 && !String(item.prompt ?? "").trim()))
            .slice(0, 8)
            .map((item: any) => ({
              id: item.id,
              state: item.state,
              reason: item.reason || (item.shouldGenerateImage === 1 && !String(item.prompt ?? "").trim() ? "缺少 prompt" : ""),
              promptLen: String(item.prompt ?? "").trim().length,
              videoDescLen: String(item.videoDesc ?? "").trim().length,
            })),
        },
        tasks: {
          states: taskStates,
          running: tasks.filter((item: any) => item.state === "进行中").length,
          failed: tasks.filter((item: any) => item.state === "生成失败").length,
          completed: tasks.filter((item: any) => item.state === "已完成").length,
          latestFailures,
        },
        cost: { available: false, reason: "当前任务表未记录网关 usage/cost 字段" },
        lastUpdated: Date.now(),
      }),
    );
  },
);
