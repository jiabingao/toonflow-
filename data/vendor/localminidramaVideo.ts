/**
 * Toonflow video vendor backed by the user's LocalMiniDrama AI video configs.
 * Supports VectorEngine Seedance, DashScope HappyHorse/Wan, and Agnes video.
 * @version 2.0
 */

type VideoMode =
  | "singleImage"
  | "startEndRequired"
  | "endFrameOptional"
  | "startFrameOptional"
  | "text"
  | (`videoReference:${number}` | `imageReference:${number}` | `audioReference:${number}`)[];

interface TextModel {
  name: string;
  modelName: string;
  type: "text";
  think: boolean;
}

interface ImageModel {
  name: string;
  modelName: string;
  type: "image";
  mode: ("text" | "singleImage" | "multiReference")[];
  associationSkills?: string;
}

interface VideoModel {
  name: string;
  modelName: string;
  type: "video";
  mode: VideoMode[];
  associationSkills?: string;
  audio: "optional" | false | true;
  durationResolutionMap: { duration: number[]; resolution: string[] }[];
}

interface TTSModel {
  name: string;
  modelName: string;
  type: "tts";
  voices: { title: string; voice: string }[];
}

interface VendorConfig {
  id: string;
  version: string;
  name: string;
  author: string;
  description?: string;
  icon?: string;
  inputs: { key: string; label: string; type: "text" | "password" | "url"; required: boolean; placeholder?: string }[];
  inputValues: Record<string, string>;
  models: (TextModel | ImageModel | VideoModel | TTSModel)[];
}

type ReferenceList =
  | { type: "image"; sourceType?: "base64"; base64: string }
  | { type: "audio"; sourceType?: "base64"; base64: string }
  | { type: "video"; sourceType?: "base64"; base64: string };

interface ImageConfig {
  prompt: string;
  referenceList?: Extract<ReferenceList, { type: "image" }>[];
  size: "1K" | "2K" | "4K";
  aspectRatio: `${number}:${number}`;
}

interface VideoConfig {
  duration: number;
  resolution: string;
  aspectRatio: "16:9" | "9:16";
  prompt: string;
  referenceList?: ReferenceList[];
  audio?: boolean;
  mode: VideoMode[];
}

interface TTSConfig {
  text: string;
  voice: string;
  speechRate: number;
  pitchRate: number;
  volume: number;
  referenceList?: Extract<ReferenceList, { type: "audio" }>[];
}

declare const logger: (msg: string) => void;
declare const exports: {
  vendor: VendorConfig;
  textRequest: (m: TextModel, t: boolean, tl: 0 | 1 | 2 | 3) => any;
  imageRequest: (c: ImageConfig, m: ImageModel) => Promise<string>;
  videoRequest: (c: VideoConfig, m: VideoModel) => Promise<string>;
  ttsRequest: (c: TTSConfig, m: TTSModel) => Promise<string>;
  checkForUpdates?: () => Promise<{ hasUpdate: boolean; latestVersion: string; notice: string }>;
  updateVendor?: () => Promise<string>;
};

const vendor: VendorConfig = {
  id: "localminidramaVideo",
  version: "2.0",
  author: "LocalMiniDrama",
  name: "LocalMiniDrama Videos",
  description: "Video models copied from the local LocalMiniDrama runtime: VectorEngine Seedance, DashScope HappyHorse/Wan, and Agnes.",
  inputs: [
    { key: "vectorKey", label: "VectorEngine API Key", type: "password", required: true },
    { key: "vectorBaseUrl", label: "VectorEngine Base URL", type: "url", required: true },
    { key: "vectorEndpoint", label: "VectorEngine Create Path", type: "text", required: true },
    { key: "vectorQueryEndpoint", label: "VectorEngine Query Path", type: "text", required: true },
    { key: "dashscopeKey", label: "DashScope API Key", type: "password", required: true },
    { key: "dashscopeBaseUrl", label: "DashScope Base URL", type: "url", required: true },
    { key: "dashscopeEndpoint", label: "DashScope Create Path", type: "text", required: true },
    { key: "dashscopeQueryEndpoint", label: "DashScope Query Path", type: "text", required: true },
    { key: "agnesKey", label: "Agnes API Key", type: "password", required: true },
    { key: "agnesBaseUrl", label: "Agnes Base URL", type: "url", required: true },
    { key: "agnesEndpoint", label: "Agnes Create Path", type: "text", required: true },
    { key: "agnesQueryEndpoint", label: "Agnes Query URL", type: "text", required: true },
  ],
  inputValues: {
    vectorKey: "",
    vectorBaseUrl: "https://api.vectorengine.ai/volc/v1",
    vectorEndpoint: "/contents/generations/tasks",
    vectorQueryEndpoint: "/contents/generations/tasks/{taskId}",
    dashscopeKey: "",
    dashscopeBaseUrl: "https://dashscope.aliyuncs.com",
    dashscopeEndpoint: "/api/v1/services/aigc/video-generation/video-synthesis",
    dashscopeQueryEndpoint: "/api/v1/tasks/{taskId}",
    agnesKey: "",
    agnesBaseUrl: "https://apihub.agnes-ai.com/v1",
    agnesEndpoint: "/videos",
    agnesQueryEndpoint: "https://apihub.agnes-ai.com/agnesapi?video_id={taskId}",
  },
  models: [
    {
      name: "VectorEngine Seedance 1.5 Pro",
      modelName: "doubao-seedance-1-5-pro-251215",
      type: "video",
      mode: ["text", "startFrameOptional", ["imageReference:9"]],
      audio: false,
      durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12], resolution: ["480p", "720p", "1080p"] }],
    },
    {
      name: "VectorEngine Seedance 1.0 Pro Fast",
      modelName: "doubao-seedance-1-0-pro-fast-251015",
      type: "video",
      mode: ["text", "singleImage"],
      audio: false,
      durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12], resolution: ["480p", "720p", "1080p"] }],
    },
    {
      name: "VectorEngine Seedance 1.0 Pro",
      modelName: "doubao-seedance-1-0-pro-250528",
      type: "video",
      mode: ["text", "startFrameOptional"],
      audio: false,
      durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12], resolution: ["480p", "720p", "1080p"] }],
    },
    {
      name: "VectorEngine Seedance 1.0 Lite",
      modelName: "doubao-seedance-1-0-lite-250428",
      type: "video",
      mode: ["text"],
      audio: false,
      durationResolutionMap: [{ duration: [4, 5, 6, 7, 8, 9, 10, 11, 12], resolution: ["480p", "720p", "1080p"] }],
    },
    {
      name: "HappyHorse 1.1 R2V",
      modelName: "happyhorse-1.1-r2v",
      type: "video",
      mode: [["imageReference:5"]],
      audio: false,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      name: "HappyHorse 1.1 I2V",
      modelName: "happyhorse-1.1-i2v",
      type: "video",
      mode: ["singleImage", "startFrameOptional"],
      audio: false,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      name: "HappyHorse 1.1 T2V",
      modelName: "happyhorse-1.1-t2v",
      type: "video",
      mode: ["text"],
      audio: false,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      name: "Wan 2.7 R2V",
      modelName: "wan2.7-r2v",
      type: "video",
      mode: [["imageReference:5"]],
      audio: false,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      name: "Wan 2.7 I2V",
      modelName: "wan2.7-i2v",
      type: "video",
      mode: ["endFrameOptional", "startFrameOptional"],
      audio: false,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      name: "Wan 2.7 T2V",
      modelName: "wan2.7-t2v",
      type: "video",
      mode: ["text"],
      audio: false,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720p", "1080p"] }],
    },
    {
      name: "Wan 2.6 R2V Flash",
      modelName: "wan2.6-r2v-flash",
      type: "video",
      mode: [["imageReference:5"]],
      audio: false,
      durationResolutionMap: [{ duration: [5], resolution: ["720p"] }],
    },
    {
      name: "Wan 2.6 I2V Flash",
      modelName: "wan2.6-i2v-flash",
      type: "video",
      mode: ["singleImage", "startFrameOptional"],
      audio: false,
      durationResolutionMap: [{ duration: [5], resolution: ["720p"] }],
    },
    {
      name: "Wan 2.6 T2V",
      modelName: "wan2.6-t2v",
      type: "video",
      mode: ["text"],
      audio: false,
      durationResolutionMap: [{ duration: [5], resolution: ["720p"] }],
    },
    {
      name: "Wan 2.2 KF2V Flash",
      modelName: "wan2.2-kf2v-flash",
      type: "video",
      mode: ["startEndRequired"],
      audio: false,
      durationResolutionMap: [{ duration: [5], resolution: ["480p", "720p"] }],
    },
    {
      name: "Wanx 2.1 VACE Plus",
      modelName: "wanx2.1-vace-plus",
      type: "video",
      mode: [["imageReference:3"]],
      audio: false,
      durationResolutionMap: [{ duration: [5], resolution: ["720p"] }],
    },
    {
      name: "Agnes Video V2.0",
      modelName: "agnes-video-v2.0",
      type: "video",
      mode: ["text", "singleImage", ["imageReference:8"]],
      audio: false,
      durationResolutionMap: [{ duration: [2, 3, 4, 5, 6, 7, 8], resolution: ["768x432", "432x768"] }],
    },
  ],
};

const textRequest = () => {
  throw new Error("LocalMiniDrama Videos only provides video models.");
};

const imageRequest = async (): Promise<string> => {
  throw new Error("LocalMiniDrama Videos only provides video models.");
};

const ttsRequest = async (): Promise<string> => {
  throw new Error("LocalMiniDrama Videos only provides video models.");
};

const joinUrl = (base: string, path: string) => {
  if (/^https?:\/\//i.test(path)) return path;
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
};

const cleanKey = (value: string) => value.replace(/^Bearer\s+/i, "").trim();

const refImages = (config: VideoConfig) => (config.referenceList || []).filter((i) => i.type === "image").map((i) => i.base64).filter(Boolean);

const dataUrl = (value: string) => {
  if (!value) return "";
  if (/^data:/i.test(value)) return value;
  return `data:image/png;base64,${value}`;
};

const snapDuration = (value: number, allowed: number[]) => {
  const n = Number(value) || allowed[0];
  let best = allowed[0];
  let diff = Math.abs(n - best);
  for (const item of allowed) {
    const d = Math.abs(n - item);
    if (d < diff) {
      best = item;
      diff = d;
    }
  }
  return best;
};

const normalizeResolution = (value: string, fallback = "720p") => {
  const raw = String(value || fallback).trim();
  if (/^\d+p$/i.test(raw)) return raw.toLowerCase();
  if (/^\d+p$/i.test(fallback)) return fallback.toLowerCase();
  return raw;
};

const parseVideoUrl = (data: any): string => {
  return (
    data?.video_url ||
    data?.url ||
    data?.data?.video_url ||
    data?.data?.url ||
    data?.output?.video_url ||
    data?.output?.url ||
    data?.output?.results?.[0]?.url ||
    data?.output?.results?.[0]?.video_url ||
    data?.output?.video?.url ||
    data?.creations?.[0]?.url ||
    data?.result?.video_url ||
    data?.result?.url ||
    data?.data?.task_result?.videos?.[0]?.url ||
    data?.videos?.[0]?.url ||
    ""
  );
};

const parseTaskId = (data: any): string => {
  return String(data?.id || data?.task_id || data?.data?.id || data?.data?.task_id || data?.output?.task_id || data?.video_id || data?.data?.video_id || "");
};

const parseStatus = (data: any): string => {
  return String(data?.status || data?.state || data?.task_status || data?.data?.status || data?.data?.task_status || data?.output?.task_status || "").toLowerCase();
};

const ensureOk = async (res: any, label: string) => {
  const raw = await res.text();
  if (!res.ok) throw new Error(`${label} failed: ${res.status} ${raw.slice(0, 500)}`);
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`${label} returned non-JSON: ${raw.slice(0, 200)}`);
  }
};

const pollTaskUrl = async (url: string, key: string, label: string, extraHeaders?: Record<string, string>) => {
  for (let i = 0; i < 180; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10000));
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, ...(extraHeaders || {}) },
    });
    if (!res.ok) continue;
    const data = await res.json();
    const videoUrl = parseVideoUrl(data);
    if (videoUrl) return videoUrl;
    const status = parseStatus(data);
    if (["failed", "error", "canceled", "cancelled"].includes(status)) {
      throw new Error(`${label} task failed: ${JSON.stringify(data).slice(0, 500)}`);
    }
  }
  throw new Error(`${label} task polling timed out`);
};

const runVectorSeedance = async (config: VideoConfig, model: VideoModel) => {
  const key = cleanKey(vendor.inputValues.vectorKey);
  if (!key) throw new Error("Missing VectorEngine API key");
  const images = refImages(config).slice(0, 9);
  const body: any = {
    model: model.modelName,
    content: [{ type: "text", text: config.prompt || "" }],
    ratio: config.aspectRatio || "16:9",
    duration: snapDuration(config.duration, model.durationResolutionMap[0].duration),
    watermark: false,
  };
  const resolution = normalizeResolution(config.resolution, "720p");
  if (resolution) body.resolution = resolution;
  for (let i = 0; i < images.length; i++) {
    body.content.push({
      type: "image_url",
      image_url: { url: dataUrl(images[i]) },
      role: i === 0 ? "first_frame" : "reference_image",
    });
  }
  if (images.length > 0) body.task_type = "i2v";
  const createUrl = joinUrl(vendor.inputValues.vectorBaseUrl, vendor.inputValues.vectorEndpoint);
  const created = await ensureOk(
    await fetch(createUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    }),
    "VectorEngine video create",
  );
  const direct = parseVideoUrl(created);
  if (direct) return direct;
  const taskId = parseTaskId(created);
  if (!taskId) throw new Error(`VectorEngine returned no task id: ${JSON.stringify(created).slice(0, 500)}`);
  const queryUrl = joinUrl(vendor.inputValues.vectorBaseUrl, vendor.inputValues.vectorQueryEndpoint).replace(/\{taskId\}|\{task_id\}|\{id\}/g, encodeURIComponent(taskId));
  return pollTaskUrl(queryUrl, key, "VectorEngine");
};

const dashscopeBody = (config: VideoConfig, model: VideoModel) => {
  const name = model.modelName;
  const images = refImages(config).slice(0, 5).map(dataUrl);
  const duration = snapDuration(config.duration, model.durationResolutionMap[0].duration);
  const resolution = normalizeResolution(config.resolution, "720p").toUpperCase();
  const ratio = config.aspectRatio || "16:9";
  const prompt = config.prompt || "";
  const parameters: any = { resolution, duration, watermark: false };
  if (/t2v|r2v|vace/i.test(name)) parameters.ratio = ratio;
  if (/wan2\.7/i.test(name)) parameters.prompt_extend = true;
  if (/^happyhorse-1\.[01]-t2v$/i.test(name) || /^wan2\.7-t2v/i.test(name)) return { model: name, input: { prompt }, parameters };
  if (/^happyhorse-1\.[01]-i2v$/i.test(name) || /^wan2\.7-i2v/i.test(name)) {
    if (!images[0]) throw new Error(`${name} requires at least one reference image`);
    const media: any[] = [{ type: "first_frame", url: images[0] }];
    if (/wan2\.7/i.test(name) && images[1]) media.push({ type: "last_frame", url: images[1] });
    return { model: name, input: { prompt, media }, parameters };
  }
  if (/^happyhorse-1\.[01]-r2v$/i.test(name) || /^wan2\.7-r2v/i.test(name)) {
    if (images.length === 0) throw new Error(`${name} requires reference images`);
    return { model: name, input: { prompt, media: images.map((url) => ({ type: "reference_image", url })) }, parameters };
  }
  if (name === "wan2.2-kf2v-flash") {
    if (!images[0]) throw new Error(`${name} requires first and last frame images`);
    return { model: name, input: { prompt, first_frame_url: images[0], last_frame_url: images[1] || images[0] }, parameters: { resolution, prompt_extend: true } };
  }
  if (name === "wan2.6-t2v") return { model: name, input: { prompt }, parameters: { size: "1280*720", prompt_extend: true, duration, shot_type: "multi" } };
  if (name === "wan2.6-i2v-flash") {
    if (!images[0]) throw new Error(`${name} requires a reference image`);
    return { model: name, input: { prompt, img_url: images[0] }, parameters: { resolution: "720P", prompt_extend: true, duration, shot_type: "multi" } };
  }
  if (name === "wan2.6-r2v-flash") {
    if (images.length === 0) throw new Error(`${name} requires reference images`);
    return { model: name, input: { prompt, reference_urls: images }, parameters: { prompt_extend: true } };
  }
  if (name === "wanx2.1-vace-plus") {
    if (images.length === 0) throw new Error(`${name} requires reference images`);
    return { model: name, input: { function: "image_reference", prompt, ref_images_url: images.slice(0, 3) }, parameters: { prompt_extend: true, obj_or_bg: ["obj", "bg"], size: "1280*720" } };
  }
  throw new Error(`Unsupported DashScope model: ${name}`);
};

const runDashscope = async (config: VideoConfig, model: VideoModel) => {
  const key = cleanKey(vendor.inputValues.dashscopeKey);
  if (!key) throw new Error("Missing DashScope API key");
  const createUrl = joinUrl(vendor.inputValues.dashscopeBaseUrl, vendor.inputValues.dashscopeEndpoint);
  const created = await ensureOk(
    await fetch(createUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, "X-DashScope-Async": "enable" },
      body: JSON.stringify(dashscopeBody(config, model)),
    }),
    "DashScope video create",
  );
  const direct = parseVideoUrl(created);
  if (direct) return direct;
  const taskId = parseTaskId(created);
  if (!taskId) throw new Error(`DashScope returned no task id: ${JSON.stringify(created).slice(0, 500)}`);
  const queryUrl = joinUrl(vendor.inputValues.dashscopeBaseUrl, vendor.inputValues.dashscopeQueryEndpoint).replace(/\{taskId\}|\{task_id\}|\{id\}/g, encodeURIComponent(taskId));
  return pollTaskUrl(queryUrl, key, "DashScope");
};

const agnesSize = (aspectRatio: string, resolution: string) => {
  const portrait = aspectRatio === "9:16";
  const raw = String(resolution || "").match(/^(\d+)x(\d+)$/);
  if (raw) return { width: Number(raw[1]), height: Number(raw[2]) };
  return portrait ? { width: 432, height: 768 } : { width: 768, height: 432 };
};

const runAgnes = async (config: VideoConfig, model: VideoModel) => {
  const key = cleanKey(vendor.inputValues.agnesKey);
  if (!key) throw new Error("Missing Agnes API key");
  const images = refImages(config).slice(0, 8).map(dataUrl);
  const dims = agnesSize(config.aspectRatio || "16:9", config.resolution);
  const frameRate = 24;
  const duration = snapDuration(config.duration, model.durationResolutionMap[0].duration);
  const body: any = {
    model: model.modelName,
    prompt: config.prompt || "",
    width: dims.width,
    height: dims.height,
    num_frames: Math.max(49, Math.min(193, Math.round(duration * frameRate))),
    frame_rate: frameRate,
  };
  if (images.length === 1) body.image = images[0];
  if (images.length > 1) body.extra_body = { mode: "reference", images };
  const createUrl = joinUrl(vendor.inputValues.agnesBaseUrl, vendor.inputValues.agnesEndpoint);
  const created = await ensureOk(
    await fetch(createUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    }),
    "Agnes video create",
  );
  const direct = parseVideoUrl(created);
  if (direct) return direct;
  const taskId = parseTaskId(created);
  if (!taskId) throw new Error(`Agnes returned no task id: ${JSON.stringify(created).slice(0, 500)}`);
  const queryUrl = vendor.inputValues.agnesQueryEndpoint.replace(/\{taskId\}|\{task_id\}|\{id\}/g, encodeURIComponent(taskId));
  return pollTaskUrl(queryUrl, key, "Agnes");
};

const videoRequest = async (config: VideoConfig, model: VideoModel): Promise<string> => {
  const name = model.modelName.toLowerCase();
  logger(`LocalMiniDrama video request: ${model.modelName}`);
  if (name.includes("seedance")) return runVectorSeedance(config, model);
  if (name.startsWith("happyhorse") || name.startsWith("wan")) return runDashscope(config, model);
  if (name.startsWith("agnes")) return runAgnes(config, model);
  throw new Error(`Unsupported video model: ${model.modelName}`);
};

const checkForUpdates = async () => ({ hasUpdate: false, latestVersion: "2.0", notice: "Local provider" });
const updateVendor = async () => "";

exports.vendor = vendor;
exports.textRequest = textRequest;
exports.imageRequest = imageRequest;
exports.videoRequest = videoRequest;
exports.ttsRequest = ttsRequest;
exports.checkForUpdates = checkForUpdates;
exports.updateVendor = updateVendor;

export {};
