import express from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { z } from "zod";
import { buildStoryboardImagePrompt } from "@/utils/productionStoryboardPrompt";

const router = express.Router();

async function getOrderedAssets(storyboardIds: number[]) {
  if (!storyboardIds.length) return new Map<number, any[]>();

  const binds = await u
    .db("o_assets2Storyboard")
    .whereIn("storyboardId", storyboardIds)
    .orderBy("rowid")
    .select("storyboardId", "assetId");

  const assetIds = [...new Set(binds.map((item: any) => item.assetId).filter((id: any) => id != null))];
  const assetRows = assetIds.length ? await u.db("o_assets").whereIn("id", assetIds) : [];
  const assetMap = new Map<number, any>();
  assetRows.forEach((item: any) => assetMap.set(item.id, item));

  const result = new Map<number, any[]>();
  binds.forEach((bind: any) => {
    const asset = assetMap.get(bind.assetId);
    if (!asset) return;
    const list = result.get(bind.storyboardId) ?? [];
    list.push(asset);
    result.set(bind.storyboardId, list);
  });
  return result;
}

export default router.post(
  "/",
  validateFields({
    projectId: z.number(),
    scriptId: z.number(),
    storyboardIds: z.array(z.number()).optional().nullable(),
  }),
  async (req, res) => {
    const {
      projectId,
      scriptId,
      storyboardIds,
    }: {
      projectId: number;
      scriptId: number;
      storyboardIds?: number[] | null;
    } = req.body;

    const project = await u.db("o_project").where("id", projectId).first();
    const query = u.db("o_storyboard").where("projectId", projectId).where("scriptId", scriptId);
    if (storyboardIds?.length) query.whereIn("id", storyboardIds);
    const storyboards = await query.orderBy("id", "asc");

    const repairTargets = storyboards.filter((item: any) => !String(item.prompt ?? "").trim() && String(item.videoDesc ?? "").trim());
    const noVideoDescTargets = storyboards.filter((item: any) => !String(item.prompt ?? "").trim() && !String(item.videoDesc ?? "").trim());

    if (noVideoDescTargets.length) {
      await u
        .db("o_storyboard")
        .whereIn(
          "id",
          noVideoDescTargets.map((item: any) => item.id),
        )
        .where("projectId", projectId)
        .where("scriptId", scriptId)
        .update({
          state: "生成失败",
          reason: "缺少 videoDesc，无法自动补全 prompt",
        });
    }

    const assetsByStoryboard = await getOrderedAssets(repairTargets.map((item: any) => item.id));
    const repairedIds: number[] = [];

    for (const item of repairTargets) {
      const storyboardId = Number(item.id);
      const prompt = buildStoryboardImagePrompt({
        project,
        storyboard: item,
        assets: assetsByStoryboard.get(storyboardId) ?? [],
      });
      await u
        .db("o_storyboard")
        .where("id", storyboardId)
        .where("projectId", projectId)
        .where("scriptId", scriptId)
        .update({
          prompt,
          shouldGenerateImage: 1,
          state: "未生成",
          reason: "",
          filePath: "",
        });
      repairedIds.push(storyboardId);
    }

    res.status(200).send(
      success({
        total: storyboards.length,
        repairedCount: repairedIds.length,
        repairedIds,
        skippedCount: storyboards.length - repairedIds.length - noVideoDescTargets.length,
        failedNoVideoDescIds: noVideoDescTargets.map((item: any) => item.id),
      }),
    );
  },
);
