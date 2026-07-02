import express from "express";
import u from "@/utils";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
const router = express.Router();
import { flowDataSchema } from "@/agents/productionAgent/tools";

function storyboardRowCount(text: string) {
  return text.split(/\r?\n/).filter((line) => /^\|\s*\d+\s*\|/.test(line)).length;
}

function shouldKeepExistingStoryboardTable(existing: unknown, incoming: unknown) {
  if (typeof existing !== "string" || typeof incoming !== "string") return false;
  const oldTable = existing.trim();
  const nextTable = incoming.trim();
  if (!oldTable || oldTable.length < 300) return false;
  if (!nextTable || nextTable.length >= oldTable.length) return false;

  const oldRows = storyboardRowCount(oldTable);
  const nextRows = storyboardRowCount(nextTable);
  const looksLikeStreamPrefix =
    oldTable.startsWith(nextTable) ||
    nextTable.startsWith(oldTable.slice(0, Math.min(nextTable.length, 1200))) ||
    (nextTable.startsWith("## ") && nextRows < oldRows);

  return looksLikeStreamPrefix;
}

export default router.post(
  "/",
  validateFields({
    projectId: z.number(),
    episodesId: z.number(),
    data: z.any(),
  }),
  async (req, res) => {
    const {
      data,
      projectId,
      episodesId,
    }: {
      data: z.infer<typeof flowDataSchema>;
      projectId: number;
      episodesId: number;
    } = req.body;
    const sqlData = await u.db("o_agentWorkData").where("projectId", String(projectId)).andWhere("episodesId", String(episodesId)).first();
    let nextData: z.infer<typeof flowDataSchema> = data;
    if (sqlData?.data) {
      try {
        const existingData = JSON.parse(sqlData.data);
        if (shouldKeepExistingStoryboardTable(existingData?.storyboardTable, data?.storyboardTable)) {
          console.warn(
            `[production/saveFlowData] ignored shorter storyboardTable overwrite projectId=${projectId} episodesId=${episodesId} oldLength=${existingData.storyboardTable.length} incomingLength=${data.storyboardTable.length}`,
          );
          nextData = {
            ...data,
            storyboardTable: existingData.storyboardTable,
          };
        }
      } catch (error) {
        console.warn("[production/saveFlowData] failed to inspect existing storyboardTable", error);
      }
    }
    if (nextData.storyboard && nextData.storyboard.length) {
      const filterDatas = nextData?.storyboard.filter((i) => !i.id);
      if (!filterDatas.length) {
        try {
          await Promise.all(
            nextData.storyboard
              .filter((i) => i.id)
              .map(async (i, index) => {
                await u.db("o_storyboard").where("id", i.id).update({
                  index: index,
                });
              }),
          );
        } catch (error) {
          console.error("更新分镜排序失败", error);
        }
      }
    }

    if (!sqlData) {
      await u.db("o_agentWorkData").insert({
        projectId,
        episodesId,
        key: "productionAgent",
        data: JSON.stringify(nextData),
      });
    } else {
      await u
        .db("o_agentWorkData")
        .where("projectId", String(projectId))
        .where("key", "productionAgent")
        .andWhere("episodesId", String(episodesId))
        .update({
          data: JSON.stringify(nextData),
        });
    }
    return res.status(200).send(success());
  },
);
