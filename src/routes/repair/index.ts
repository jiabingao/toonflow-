import express from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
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

const router = express.Router();

const runIdParams = { id: z.coerce.number() };
const confirmedBody = { confirmed: z.boolean() };

function handleError(res: express.Response, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  res.status(400).send({ code: 400, data: null, message });
}

router.post(
  "/runs",
  validateFields({
    projectId: z.number(),
    scriptIds: z.array(z.number()).optional(),
    target: z.string(),
    scope: z.string().optional().nullable(),
  }),
  async (req, res) => {
    try {
      res.status(200).send(success(await createRepairRun(req.body)));
    } catch (err) {
      handleError(res, err);
    }
  },
);

router.get("/runs/:id", validateFields(runIdParams, "params"), async (req, res) => {
  try {
    res.status(200).send(success(await getRepairRun(Number(req.params.id))));
  } catch (err) {
    handleError(res, err);
  }
});

router.post("/runs/:id/analyze", validateFields(runIdParams, "params"), async (req, res) => {
  try {
    res.status(200).send(success(await analyzeRepairRun(Number(req.params.id))));
  } catch (err) {
    handleError(res, err);
  }
});

router.post("/runs/:id/plan", validateFields(runIdParams, "params"), async (req, res) => {
  try {
    res.status(200).send(success(await analyzeRepairRun(Number(req.params.id))));
  } catch (err) {
    handleError(res, err);
  }
});

router.post(
  "/runs/:id/apply-anchors",
  validateFields({
    ...confirmedBody,
    assetIds: z.array(z.number()).optional(),
  }),
  validateFields(runIdParams, "params"),
  async (req, res) => {
    try {
      res.status(200).send(success(await applyAnchors(Number(req.params.id), req.body.confirmed, req.body.assetIds)));
    } catch (err) {
      handleError(res, err);
    }
  },
);

router.post(
  "/runs/:id/apply-prompts",
  validateFields({
    ...confirmedBody,
    itemIds: z.array(z.number()).optional(),
  }),
  validateFields(runIdParams, "params"),
  async (req, res) => {
    try {
      res.status(200).send(success(await applyPrompts(Number(req.params.id), req.body.confirmed, req.body.itemIds)));
    } catch (err) {
      handleError(res, err);
    }
  },
);

router.post(
  "/runs/:id/edit",
  validateFields({
    ...confirmedBody,
    itemIds: z.array(z.number()).optional(),
  }),
  validateFields(runIdParams, "params"),
  async (req, res) => {
    try {
      res.status(200).send(success(await editRepairRun(Number(req.params.id), req.body.confirmed, req.body.itemIds)));
    } catch (err) {
      handleError(res, err);
    }
  },
);

router.post(
  "/runs/:id/regenerate",
  validateFields({
    ...confirmedBody,
    itemIds: z.array(z.number()).optional(),
  }),
  validateFields(runIdParams, "params"),
  async (req, res) => {
    try {
      res.status(200).send(success(await markRegenerateQueue(Number(req.params.id), req.body.confirmed, req.body.itemIds)));
    } catch (err) {
      handleError(res, err);
    }
  },
);

router.post(
  "/runs/:id/select-video",
  validateFields({
    ...confirmedBody,
    selections: z.array(z.object({ trackId: z.number(), videoId: z.number() })),
  }),
  validateFields(runIdParams, "params"),
  async (req, res) => {
    try {
      res.status(200).send(success(await selectRepairVideos(Number(req.params.id), req.body.confirmed, req.body.selections)));
    } catch (err) {
      handleError(res, err);
    }
  },
);

router.post("/runs/:id/export", validateFields(confirmedBody), validateFields(runIdParams, "params"), async (req, res) => {
  try {
    res.status(200).send(success(await exportRepairRun(Number(req.params.id), req.body.confirmed)));
  } catch (err) {
    handleError(res, err);
  }
});

router.post("/runs/:id/rollback", validateFields(confirmedBody), validateFields(runIdParams, "params"), async (req, res) => {
  try {
    res.status(200).send(success(await rollbackRepairRun(Number(req.params.id), req.body.confirmed)));
  } catch (err) {
    handleError(res, err);
  }
});

export default router;

