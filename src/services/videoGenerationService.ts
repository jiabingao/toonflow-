import { v4 as uuidv4 } from "uuid";
import u from "@/utils";
import { ReferenceList } from "@/utils/ai";

type Type = "imageReference" | "startImage" | "endImage" | "videoReference" | "audioReference";

export interface UploadItem {
  fileType?: "image" | "video" | "audio";
  type?: Type;
  sources?: "assets" | "storyboard" | string;
  id?: number;
  src?: string;
  label?: string;
  prompt?: string;
}

export interface VideoGenerationInput {
  projectId: number;
  scriptId: number;
  uploadData?: UploadItem[];
  prompt: string;
  model: string;
  mode: string | string[];
  resolution: string;
  duration: number;
  audio?: boolean;
  trackId: number;
  onComplete?: (result: { videoId: number; filePath: string }) => Promise<void>;
  onFail?: (result: { videoId: number; filePath: string; error: string }) => Promise<void>;
}

function parseMode(mode: string | string[]) {
  if (Array.isArray(mode)) return mode;
  if (typeof mode === "string" && mode.startsWith('["') && mode.endsWith('"]')) {
    try {
      return JSON.parse(mode);
    } catch {}
  }
  return mode;
}

async function resolveUploadPath(item: UploadItem) {
  if (item.src) {
    return {
      path: item.src,
      sources: item.fileType === "audio" ? "audio" : item.fileType === "video" ? "video" : "image",
    };
  }
  if (item.sources === "storyboard") {
    const filePath = await u.db("o_storyboard").where("id", item.id).select("filePath").first();
    return { path: filePath?.filePath, sources: "storyBoard" };
  }
  if (item.sources === "assets") {
    const filePath = await u
      .db("o_assets")
      .where("o_assets.id", item.id)
      .leftJoin("o_image", "o_assets.imageId", "o_image.id")
      .select("o_image.filePath", "o_image.type")
      .first();
    return { path: filePath?.filePath, sources: filePath?.type };
  }
  return null;
}

async function buildReferences(uploadData: UploadItem[] = []) {
  const files = await Promise.all(uploadData.map(resolveUploadPath));
  const base64 = await Promise.all(
    files.map(async (item) => {
      if (!item?.path) return null;
      const type = item.sources === "audio" ? "audio" : item.sources === "video" ? "video" : "image";
      return { base64: await u.oss.getImageBase64(item.path), type };
    }),
  );
  return base64.filter(Boolean) as ReferenceList[];
}

export async function createVideoGenerationTask(input: VideoGenerationInput) {
  const ratio = await u.db("o_project").select("videoRatio").where("id", input.projectId).first();
  const videoPath = `/${input.projectId}/video/${uuidv4()}.mp4`;
  const [videoId] = await u.db("o_video").insert({
    filePath: videoPath,
    time: Date.now(),
    state: "生成中",
    scriptId: input.scriptId,
    projectId: input.projectId,
    videoTrackId: input.trackId,
  });

  const run = async () => {
    const referenceList = await buildReferences(input.uploadData ?? []);
    const relatedObjects = {
      projectId: input.projectId,
      videoId,
      scriptId: input.scriptId,
      type: "视频",
    };
    const aiVideo = u.Ai.Video(input.model as `${string}:${string}`);
    await aiVideo.run(
      {
        prompt: input.prompt,
        referenceList,
        mode: parseMode(input.mode) as any,
        duration: input.duration,
        aspectRatio: (ratio?.videoRatio as "16:9" | "9:16") || "16:9",
        resolution: input.resolution,
        audio: input.audio,
      },
      {
        projectId: input.projectId,
        taskClass: "视频生成",
        describe: "根据提示词生成视频",
        relatedObjects: JSON.stringify(relatedObjects),
      },
    );
    await aiVideo.save(videoPath);
    await u.db("o_video").where("id", videoId).update({ state: "生成成功" });
    await input.onComplete?.({ videoId: Number(videoId), filePath: videoPath });
  };

  run().catch(async (error: any) => {
    const message = u.error(error).message;
    await u.db("o_video").where("id", videoId).update({
      state: "生成失败",
      errorReason: message,
    });
    await input.onFail?.({ videoId: Number(videoId), filePath: videoPath, error: message });
  });

  return { videoId: Number(videoId), filePath: videoPath };
}
