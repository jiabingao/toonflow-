import { tool, jsonSchema, Tool } from "ai";
import { z } from "zod";
import _ from "lodash";
import ResTool from "@/socket/resTool";
import u from "@/utils";
import { buildStoryboardImagePrompt, isTruthyImageFlag } from "@/utils/productionStoryboardPrompt";
import {
  analyzeRepairRun,
  applyAnchors,
  applyPrompts,
  createRepairRun,
  editRepairRun,
  exportRepairRun,
  getRepairRun,
  markRegenerateQueue,
  rollbackRepairRun,
  selectRepairVideos,
} from "@/services/repairService";

const deriveAssetSchema = z.object({
  id: z.number().describe("衍生资产ID,如果新增则为空"),
  assetsId: z.number().describe("关联的资产ID"),
  prompt: z.string().describe("生成提示词"),
  name: z.string().describe("衍生资产名称"),
  desc: z.string().describe("衍生资产描述"),
  src: z.string().nullable().describe("衍生资产资源路径"),
  state: z.enum(["未生成", "生成中", "已完成", "生成失败"]).describe("衍生资产生成状态"),
  type: z.enum(["role", "tool", "scene", "clip"]).describe("衍生资产类型"),
});
export const assetItemSchema = z.object({
  id: z.number().describe("资产唯一标识"),
  name: z.string().describe("资产名称"),
  type: z.enum(["role", "tool", "scene", "clip"]).describe("资产类型"),
  prompt: z.string().describe("生成提示词"),
  desc: z.string().describe("资产描述"),
  derive: z.array(deriveAssetSchema).describe("衍生资产列表"),
});
const storyboardSchema = z.object({
  id: z.number().describe("分镜ID，必须为真实id"),
  duration: z.number().describe("持续时长(秒)"),
  prompt: z.string().describe("生成提示词"),
  associateAssetsIds: z.array(z.number()).describe("关联资产ID列表"),
  src: z.string().nullable().describe("分镜资源路径"),
  index: z.number().nullable().optional().describe("分镜排序字段"),
});
const workbenchDataSchema = z.object({
  name: z.string().describe("项目名称"),
  duration: z.string().describe("视频时长"),
  resolution: z.string().describe("分辨率"),
  fps: z.string().describe("帧率"),
  cover: z.string().optional().describe("封面图片路径"),
  gradient: z.string().optional().describe("渐变色配置"),
});
const posterItemSchema = z.object({
  id: z.number().describe("海报ID"),
  image: z.string().describe("海报图片路径"),
});
export const flowDataSchema = z.object({
  script: z.string().describe("剧本内容"),
  scriptPlan: z.string().describe("拍摄计划"),
  assets: z.array(assetItemSchema).describe("衍生资产"),
  storyboardTable: z.string().describe("分镜表"),
  storyboard: z.array(storyboardSchema).describe("分镜面板"),
});

export type FlowData = z.infer<typeof flowDataSchema>;

const keySchema = z.enum(Object.keys(flowDataSchema.shape) as [keyof FlowData, ...Array<keyof FlowData>]);
const flowDataKeyLabels = Object.fromEntries(
  Object.entries(flowDataSchema.shape).map(([key, schema]) => [key, (schema as z.ZodTypeAny).description ?? key]),
) as Record<keyof FlowData, string>;

function unwrapStoryboardTable(value: string) {
  return value.replace(/```(?:xml|html|markdown|md)?/gi, "").replace(/```/g, "").replace(/<storyboardTable[^>]*>/gi, "").replace(/<\/storyboardTable>/gi, "").trim();
}

function getNonDuplicatedSuffix(current: string, incoming: string) {
  const suffix = unwrapStoryboardTable(incoming);
  if (!suffix) return "";
  if (!current) return suffix;
  if (suffix.startsWith(current)) return suffix.slice(current.length).trimStart();

  const max = Math.min(current.length, suffix.length, 8000);
  for (let size = max; size > 20; size--) {
    if (current.slice(-size) === suffix.slice(0, size)) {
      return suffix.slice(size).trimStart();
    }
  }
  return suffix;
}

function countStoryboardRows(text: string) {
  return text.split(/\r?\n/).filter((line) => /^\|\s*\d+\s*\|/.test(line)).length;
}

function buildStoryboardTableResumeContext(text: string) {
  const table = typeof text === "string" ? text : "";
  const lines = table.split(/\r?\n/);
  const nonEmptyLines = lines.filter((line) => line.trim());
  const tailText = nonEmptyLines.slice(-16).join("\n");
  const lastLine = nonEmptyLines.at(-1) ?? "";
  const lastSceneHeader = [...lines].reverse().find((line) => line.startsWith("## ")) ?? "";
  const lastSegmentHeader = [...lines].reverse().find((line) => line.startsWith("### ")) ?? "";
  let resumeHint = "从现有分镜表尾部之后继续。";
  if (/^\|[-\s|]+\|?$/.test(lastLine)) {
    resumeHint = "尾部停在表格分隔行，从当前片段第1条镜头开始续写。";
  } else if (lastLine.includes("画面描述") && lastLine.includes("音效")) {
    resumeHint = "尾部停在表头，从当前片段第1条镜头开始续写。";
  } else if (/^\|\s*\d+\s*\|/.test(lastLine)) {
    resumeHint = "尾部停在完整表格行之后，从下一条镜头或下一片段继续。";
  } else if (lastLine.includes("引用资产")) {
    resumeHint = "尾部停在引用资产信息后，从当前片段表格内容继续。";
  }

  return {
    length: table.length,
    sceneCount: lines.filter((line) => line.startsWith("## ")).length,
    segmentCount: lines.filter((line) => line.startsWith("### ")).length,
    rowCount: countStoryboardRows(table),
    lastSceneHeader,
    lastSegmentHeader,
    resumeHint,
    tail: tailText.length > 1800 ? tailText.slice(-1800) : tailText,
  };
}

async function buildFallbackStoryboardPrompt(input: {
  projectId: number;
  videoDesc: string;
  duration: number;
  track: string;
  associateAssetsIds: number[];
}) {
  const project = await u.db("o_project").where("id", input.projectId).first();
  const assetIds = input.associateAssetsIds.filter((id) => Number.isFinite(id));
  const assets = assetIds.length ? await u.db("o_assets").whereIn("id", assetIds) : [];
  const assetMap = new Map<number, any>();
  assets.forEach((item: any) => assetMap.set(item.id, item));
  const orderedAssets = assetIds.map((id) => assetMap.get(id)).filter(Boolean);
  return buildStoryboardImagePrompt({
    project,
    storyboard: {
      videoDesc: input.videoDesc,
      duration: input.duration,
      track: input.track,
    },
    assets: orderedAssets,
  });
}

interface ToolConfig {
  resTool: ResTool;
  toolsNames?: string[];
  msg: ReturnType<ResTool["newMessage"]>;
}

/**
 * 串行队列：确保 socket 操作排队执行，避免并发过高导致假死
 * @param delayMs 每个操作之间的最小间隔(ms)
 */
function createSocketQueue(delayMs = 800) {
  let lastPromise: Promise<any> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    lastPromise = lastPromise.then(
      () =>
        new Promise<T>((resolve, reject) => {
          setTimeout(() => fn().then(resolve, reject), delayMs);
        }),
    );
    return lastPromise;
  };
}

export default (toolCpnfig: ToolConfig) => {
  const { resTool, toolsNames, msg } = toolCpnfig;
  const { socket } = resTool;
  const socketQueue = createSocketQueue(800);
  const workMap: Record<any, any> = {};
  const tools: Record<string, Tool> = {
    get_flowData: tool({
      description: "获取工作区数据",
      inputSchema: jsonSchema<{ key: keyof FlowData }>(
        z
          .object({
            key: keySchema.describe("数据key"),
          })
          .toJSONSchema(),
      ),
      execute: async ({ key }) => {
        const thinking = msg.thinking(`正在获取${flowDataKeyLabels[key]}工作区数据...`);

        const flowData: FlowData = await new Promise((resolve) => socket.emit("getFlowData", { key }, (res: any) => resolve(res)));
        const displayData = key === "storyboardTable" ? buildStoryboardTableResumeContext(String(flowData[key] ?? "")) : flowData[key];
        thinking.appendText(`获取到${flowDataKeyLabels[key]}:\n` + JSON.stringify(displayData, null, 2));
        thinking.updateTitle(`获取${flowDataKeyLabels[key]}完成`);
        thinking.complete();
        if (workMap[key] && JSON.stringify(workMap[key]) === JSON.stringify(flowData[key])) {
          console.info(`[tools] get_flowData: ${flowDataKeyLabels[key]}数据未变化，无需更新`);
          return `${flowDataKeyLabels[key]}数据未变化，无需更新`;
        }
        workMap[key] = flowData[key];
        return flowData[key];
      },
    }),
    get_storyboardTable_resume_context: tool({
      description: "获取当前分镜表的断点摘要，只返回长度、最后场/片段、尾部内容和续写提示，不返回整张分镜表",
      inputSchema: jsonSchema<{}>(z.object({}).toJSONSchema()),
      execute: async () => {
        const thinking = msg.thinking("正在分析分镜表断点...");
        const { projectId, scriptId } = resTool.data;
        const row = await u
          .db("o_agentWorkData")
          .where("projectId", String(projectId))
          .andWhere("episodesId", String(scriptId))
          .andWhere("key", "productionAgent")
          .first();

        let table = "";
        if (row?.data) {
          try {
            const data = JSON.parse(row.data);
            table = typeof data?.storyboardTable === "string" ? data.storyboardTable : "";
          } catch {
            table = "";
          }
        }

        const context = buildStoryboardTableResumeContext(table);
        thinking.appendText(JSON.stringify(context, null, 2));
        thinking.updateTitle("分镜表断点分析完成");
        thinking.complete();
        return context;
      },
    }),
    append_storyboardTable_suffix: tool({
      description: "断点续写分镜表时，只把缺失的 markdown 后缀追加到当前工作区 storyboardTable；禁止用它重写已有内容",
      inputSchema: jsonSchema<{ suffix: string }>(
        z
          .object({
            suffix: z.string().describe("只包含缺失后缀的 markdown 分镜表内容，不要包含已有前缀，不要包含 storyboardTable XML 标签"),
          })
          .toJSONSchema(),
      ),
      execute: async ({ suffix }) => {
        const thinking = msg.thinking("正在安全追加分镜表断点后缀...");
        const { projectId, scriptId } = resTool.data;
        const row = await u
          .db("o_agentWorkData")
          .where("projectId", String(projectId))
          .andWhere("episodesId", String(scriptId))
          .andWhere("key", "productionAgent")
          .first();

        let data: Partial<FlowData> = {};
        if (row?.data) {
          try {
            data = JSON.parse(row.data);
          } catch {
            data = {};
          }
        }

        const current = typeof data.storyboardTable === "string" ? data.storyboardTable : "";
        const safeSuffix = getNonDuplicatedSuffix(current, suffix);
        console.info(
          `[productionAgent] append_storyboardTable_suffix projectId=${projectId} scriptId=${scriptId} currentLength=${current.length} incomingLength=${suffix.length} safeSuffixLength=${safeSuffix.length}`,
        );
        if (!safeSuffix) {
          thinking.appendText("没有可追加的新内容，已保留当前分镜表。");
          thinking.updateTitle("分镜表无需追加");
          thinking.complete();
          return { ok: true, appendedLength: 0, totalLength: current.length };
        }

        const separator = current && !current.endsWith("\n") && !safeSuffix.startsWith("\n") ? "\n" : "";
        const nextStoryboardTable = `${current}${separator}${safeSuffix}`;
        const nextData = { ...data, storyboardTable: nextStoryboardTable };
        const now = Date.now();

        if (row) {
          await u
            .db("o_agentWorkData")
            .where("id", row.id)
            .update({
              data: JSON.stringify(nextData),
              updateTime: now,
            });
        } else {
          await u.db("o_agentWorkData").insert({
            projectId,
            episodesId: scriptId,
            key: "productionAgent",
            data: JSON.stringify(nextData),
            createTime: now,
            updateTime: now,
          });
        }

        socket.emit("syncFlowData", {
          key: "storyboardTable",
          value: nextStoryboardTable,
          totalLength: nextStoryboardTable.length,
          appendedLength: safeSuffix.length,
        });

        thinking.appendText(`已追加 ${safeSuffix.length} 字，当前分镜表共 ${nextStoryboardTable.length} 字。`);
        thinking.updateTitle("分镜表断点追加完成");
        thinking.complete();
        return {
          ok: true,
          appendedLength: safeSuffix.length,
          totalLength: nextStoryboardTable.length,
        };
      },
    }),
    add_deriveAsset: tool({
      description: "新增或更新衍生资产",
      inputSchema: jsonSchema<{ assetsId: number; id: number | null; name: string; desc: string }>(
        z
          .object({
            assetsId: z.number().describe("关联的资产ID"),
            id: z.number().nullable().describe("衍生资产ID,如果新增则为空"),
            name: z.string().describe("衍生资产名称"),
            desc: z.string().describe("衍生资产描述"),
          })
          .toJSONSchema(),
      ),
      execute: async (raw) => {
        // 容错：LLM 偶尔传 "null" 字符串或空串，统一规范为 null
        const idRaw = raw.id as unknown;
        const normalizedId = idRaw === "null" || idRaw === "" || idRaw === undefined ? null : (idRaw as number | null);
        const deriveAsset = { ...raw, id: normalizedId };

        const thinking = msg.thinking("正在操作资产...");
        const { projectId, scriptId } = resTool.data;
        const startTime = Date.now();
        const parentAssets = await u.db("o_assets").where("id", deriveAsset.assetsId).select("id", "type").first();
        if (!parentAssets) return "关联的资产不存在";

        const data = {
          id: deriveAsset.id ?? undefined,
          assetsId: deriveAsset.assetsId,
          projectId,
          name: deriveAsset.name,
          type: parentAssets.type,
          describe: deriveAsset.desc,
          startTime,
        };
        if (deriveAsset.id) {
          await u.db("o_assets").where("id", deriveAsset.id).update(data);
          thinking.appendText(`已更新衍生资产，ID: ${deriveAsset.id}\n`);
        } else {
          const [insertedId] = await u.db("o_assets").insert(data);
          data.id = insertedId;
          await u.db("o_scriptAssets").insert({ scriptId, assetId: insertedId });
          thinking.appendText(`已新增衍生资产，ID: ${insertedId}\n`);
        }
        const res = await new Promise((resolve) => socket.emit("addDeriveAsset", data, (res: any) => resolve(res)));
        thinking.updateTitle("资产操作完成");
        thinking.complete();
        return res ?? "操作成功";
      },
    }),
    del_deriveAsset: tool({
      description: "删除衍生资产",
      inputSchema: jsonSchema<{ assetsId: number; id: number }>(
        z
          .object({
            assetsId: z.number().describe("关联的资产ID"),
            id: z.number().describe("衍生资产ID"),
          })
          .toJSONSchema(),
      ),
      execute: async ({ assetsId, id }) => {
        const thinking = msg.thinking("正在操作资产...");
        const { scriptId } = resTool.data;
        await u.db("o_assets").where("id", id).del();
        await u.db("o_scriptAssets").where({ scriptId, assetId: id }).del();
        thinking.appendText(`已删除衍生资产，ID: ${id}\n`);
        const res = await new Promise((resolve) => socket.emit("delDeriveAsset", { assetsId, id }, (res: any) => resolve(res)));
        thinking.updateTitle("资产操作完成");
        thinking.complete();
        return res ?? "删除成功";
      },
    }),
    generate_deriveAsset: tool({
      description: "生成衍生资产图片",
      inputSchema: jsonSchema<{ ids: number[] }>(
        z
          .object({
            ids: z.array(z.number()).describe("需要生成的 衍生资产ID"),
          })
          .toJSONSchema(),
      ),
      execute: async ({ ids }) => {
        const thinking = msg.thinking("正在生成衍生资产...");
        new Promise((resolve) => socket.emit("generateDeriveAsset", { ids }, (res: any) => resolve(res)))
          .then((res) => {
            thinking.appendText(`已生成衍生资产，ID: ${JSON.stringify(res, null, 2)}\n`);
            thinking.updateTitle("衍生资产开始完成");
            thinking.complete();
          })
          .catch((e) => {
            thinking.appendText("衍生资产生成失败:\n" + u.error(e).message);
            thinking.updateTitle("衍生资产生成失败");
            thinking.complete();
          });

        return "开始生成衍生资产";
      },
    }),
    generate_storyboard: tool({
      description: "生成分镜图片",
      inputSchema: jsonSchema<{ ids: number[] }>(
        z
          .object({
            ids: z.array(z.number()).describe("必须获取真实的分镜ID，支持批量生成"),
          })
          .toJSONSchema(),
      ),
      execute: async ({ ids }) => {
        const thinking = msg.thinking("正在生成分镜...");
        socketQueue(
          () =>
            new Promise((resolve, reject) =>
              socket.emit("generateStoryboard", { ids }, (res: any) => {
                if (res?.error) return reject(new Error(res.error));
                resolve(res);
              }),
            ),
        )
          .then((res) => {
            thinking.appendText("生成的分镜数据:\n" + JSON.stringify(res, null, 2));
            thinking.updateTitle("分镜生成完成");
            thinking.complete();
          })
          .catch((e) => {
            thinking.appendText("分镜生成失败:\n" + u.error(e).message);
            thinking.updateTitle("分镜生成失败");
            thinking.complete();
          });

        return "开始生成分镜";
      },
    }),
    add_flowData_storyboard: tool({
      description: "新增分镜面板到工作区",
      inputSchema: jsonSchema<{
        videoDesc: string;
        prompt: string | null;
        track: string;
        duration: number;
        associateAssetsIds: number[] | null;
        shouldGenerateImage: string;
      }>(
        z
          .object({
            videoDesc: z.string().describe("画面描述、场景、关联资产名称、时长、景别、运镜、角色动作、情绪、光影氛围、台词、音效、关联资产ID"),
            prompt: z.string().nullable().describe("分镜图片提示词"),
            track: z.string().describe("分组"),
            duration: z.number().describe("视频推荐时间"),
            associateAssetsIds: z.array(z.number()).nullable().describe("该分镜所需的资产ID列表"),
            shouldGenerateImage: z.enum(["true", "false"]).describe("是否需要生成分镜图片"),
          })
          .toJSONSchema(),
      ),
      execute: async (raw) => {
        const thinking = msg.thinking("正在新增 分镜面板 数据...");
        const associateAssetsIds = raw.associateAssetsIds ?? [];
        const prompt =
          isTruthyImageFlag(raw.shouldGenerateImage) && !String(raw.prompt ?? "").trim()
            ? await buildFallbackStoryboardPrompt({
                projectId: Number(resTool.data.projectId),
                videoDesc: raw.videoDesc,
                duration: raw.duration,
                track: raw.track,
                associateAssetsIds,
              })
            : raw.prompt;
        const data = {
          videoDesc: raw.videoDesc,
          prompt,
          track: raw.track,
          duration: raw.duration,
          associateAssetsIds,
          shouldGenerateImage: raw.shouldGenerateImage,
        };
        socketQueue(
          () =>
            new Promise((resolve, reject) =>
              socket.emit("addStoryboard", { ...data }, (res: any) => {
                if (res?.error) return reject(new Error(res.error));
                resolve(res);
              }),
            ),
        )
          .then((res) => {
            thinking.appendText("新增的分镜数据:\n" + JSON.stringify(data, null, 2));
            if (prompt !== raw.prompt) {
              thinking.appendText("\n已根据 videoDesc 和资产绑定自动补全分镜图 prompt。");
            }
            thinking.updateTitle("新增分镜成功");
            thinking.complete();
          })
          .catch((e) => {
            thinking.appendText("新增的分镜数据:\n" + JSON.stringify(data, null, 2));
            thinking.updateTitle("新增分镜失败");
            thinking.complete();
          });
        return true;
      },
    }),
    start_repair_run: tool({
      description:
        "Create and analyze a Toonflow short-drama repair run. Safe action: reads project data, snapshots history, asks OpenMontage for a repair plan, and does not apply anchors, prompts, paid generation, video selection, export, or rollback.",
      inputSchema: jsonSchema<{ target: string; scriptIds?: number[]; scope?: string | null }>(
        z
          .object({
            target: z.string().describe("User repair goal, quality issues, episode range, and constraints."),
            scriptIds: z.array(z.number()).optional().describe("Optional episode/script ids. Defaults to current script id."),
            scope: z.string().nullable().optional().describe("Optional human-readable range, such as episodes 1-10."),
          })
          .toJSONSchema(),
      ),
      execute: async ({ target, scriptIds, scope }) => {
        const thinking = msg.thinking("Starting OpenMontage repair analysis...");
        const projectId = Number(resTool.data.projectId);
        const currentScriptId = Number(resTool.data.scriptId);
        const resolvedScriptIds = scriptIds?.length ? scriptIds : Number.isFinite(currentScriptId) && currentScriptId > 0 ? [currentScriptId] : [];
        const run = await createRepairRun({ projectId, scriptIds: resolvedScriptIds, target, scope });
        const analyzed = await analyzeRepairRun(Number(run.id));
        const summary = {
          id: analyzed.id,
          status: analyzed.status,
          summary: analyzed.plan?.summary ?? {},
          itemCount: analyzed.items?.length ?? 0,
          bridge: analyzed.bridge ?? {},
        };
        thinking.appendText(JSON.stringify(summary, null, 2));
        thinking.updateTitle("OpenMontage repair plan ready");
        thinking.complete();
        return summary;
      },
    }),
    get_repair_run: tool({
      description: "Read a Toonflow repair run, including versioned anchors, prompt proposals, repair queue items, bridge info, and QA report.",
      inputSchema: jsonSchema<{ runId: number }>(
        z
          .object({
            runId: z.number().describe("Repair run id."),
          })
          .toJSONSchema(),
      ),
      execute: async ({ runId }) => {
        const run = await getRepairRun(runId);
        return {
          id: run.id,
          status: run.status,
          target: run.target,
          summary: run.plan?.summary ?? {},
          anchorVersions: run.plan?.anchorVersions ?? [],
          items: run.items,
          qa: run.qa,
          bridge: run.bridge,
        };
      },
    }),
    execute_repair_action: tool({
      description:
        "Execute a high-impact repair action. Requires confirmed=true. Use only after the user explicitly confirms applying anchors/prompts, local edit, regeneration queue, selecting replacement videos, export, or rollback.",
      inputSchema: jsonSchema<{
        runId: number;
        action: "apply_anchors" | "apply_prompts" | "edit" | "regenerate" | "select_video" | "export" | "rollback";
        confirmed: boolean;
        assetIds?: number[];
        itemIds?: number[];
        selections?: Array<{ trackId: number; videoId: number }>;
      }>(
        z
          .object({
            runId: z.number().describe("Repair run id."),
            action: z.enum(["apply_anchors", "apply_prompts", "edit", "regenerate", "select_video", "export", "rollback"]),
            confirmed: z.boolean().describe("Must be true only after explicit user confirmation."),
            assetIds: z.array(z.number()).optional(),
            itemIds: z.array(z.number()).optional(),
            selections: z.array(z.object({ trackId: z.number(), videoId: z.number() })).optional(),
          })
          .toJSONSchema(),
      ),
      execute: async ({ runId, action, confirmed, assetIds, itemIds, selections }) => {
        if (!confirmed) {
          return {
            ok: false,
            message:
              "Confirmation required. Ask the user to confirm before applying anchors/prompts, paid regeneration queue, selecting videos, export, or rollback.",
          };
        }
        const thinking = msg.thinking(`Executing repair action: ${action}`);
        let result: any;
        if (action === "apply_anchors") result = await applyAnchors(runId, confirmed, assetIds);
        else if (action === "apply_prompts") result = await applyPrompts(runId, confirmed, itemIds);
        else if (action === "edit") result = await editRepairRun(runId, confirmed, itemIds);
        else if (action === "regenerate") result = await markRegenerateQueue(runId, confirmed, itemIds);
        else if (action === "select_video") result = await selectRepairVideos(runId, confirmed, selections ?? []);
        else if (action === "export") result = await exportRepairRun(runId, confirmed);
        else result = await rollbackRepairRun(runId, confirmed);
        thinking.appendText(JSON.stringify(result, null, 2));
        thinking.updateTitle(`Repair action complete: ${action}`);
        thinking.complete();
        return result;
      },
    }),
  };

  return toolsNames ? Object.fromEntries(Object.entries(tools).filter(([n]) => toolsNames.includes(n))) : tools;
};
