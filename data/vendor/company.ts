/**
 * Toonflow vendor for the local company OpenAI-compatible gateway.
 * Text uses chat completions through the AI SDK, image uses /images/generations,
 * and TTS uses /audio/speech. The gateway supports domain -> IP fallback.
 * @version 2.1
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

declare const createOpenAICompatible: any;
declare const axios: any;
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
  id: "company",
  version: "2.1",
  author: "Local",
  name: "Company Gateway",
  description: "Local company gateway for text, GPT/Qwen image generation, and speech-2.8 TTS. Falls back from domain to IP when the primary route is unavailable.",
  inputs: [
    { key: "apiKey", label: "API Key", type: "password", required: true },
    { key: "baseUrl", label: "Primary Base URL", type: "url", required: true, placeholder: "https://ai.farmmx.com/v1" },
    { key: "fallbackBaseUrl", label: "Fallback Base URL", type: "url", required: false, placeholder: "http://172.16.30.31:32691/v1" },
    { key: "fallbackFailureThreshold", label: "Fallback Failure Threshold", type: "text", required: false, placeholder: "2" },
    { key: "fallbackCooldownSeconds", label: "Fallback Cooldown Seconds", type: "text", required: false, placeholder: "120" },
  ],
  inputValues: {
    apiKey: "",
    baseUrl: "https://ai.farmmx.com/v1",
    fallbackBaseUrl: "http://172.16.30.31:32691/v1",
    fallbackFailureThreshold: "2",
    fallbackCooldownSeconds: "120",
  },
  models: [
    { name: "GPT-5.5", modelName: "gpt-5.5", type: "text", think: false },
    { name: "GPT-5.4", modelName: "gpt-5.4", type: "text", think: false },
    { name: "Claude Sonnet 4.6", modelName: "claude-sonnet-4-6", type: "text", think: false },
    { name: "Claude Opus 4.6", modelName: "claude-opus-4-6", type: "text", think: false },
    { name: "DeepSeek V4 Pro", modelName: "deepseek-v4-pro", type: "text", think: false },
    { name: "DeepSeek V4 Flash", modelName: "deepseek-v4-flash", type: "text", think: false },
    { name: "Qwen 3.7 Max", modelName: "qwen3.7-max", type: "text", think: false },
    { name: "Gemini 3.5 Flash", modelName: "gemini-3.5-flash", type: "text", think: false },
    { name: "GPT Image 2", modelName: "gpt-image-2", type: "image", mode: ["text"] },
    { name: "Qwen Image Plus", modelName: "qwen-image-plus", type: "image", mode: ["text"] },
    { name: "Qwen Image Edit Plus", modelName: "qwen-image-edit-plus", type: "image", mode: ["text"] },
    {
      name: "Speech 2.8 Turbo",
      modelName: "speech-2.8-turbo",
      type: "tts",
      voices: [
        { title: "Female Shaonv", voice: "female-shaonv" },
        { title: "Female Yujie", voice: "female-yujie" },
        { title: "Male Daxuesheng", voice: "male-qn-daxuesheng" },
        { title: "Male Qingse", voice: "male-qn-qingse" },
        { title: "Alloy", voice: "alloy" },
        { title: "Nova", voice: "nova" },
      ],
    },
    {
      name: "Speech 2.8 HD",
      modelName: "speech-2.8-hd",
      type: "tts",
      voices: [
        { title: "Female Shaonv", voice: "female-shaonv" },
        { title: "Female Yujie", voice: "female-yujie" },
        { title: "Male Daxuesheng", voice: "male-qn-daxuesheng" },
        { title: "Male Qingse", voice: "male-qn-qingse" },
        { title: "Alloy", voice: "alloy" },
        { title: "Nova", voice: "nova" },
      ],
    },
  ],
};

let primaryFailureCount = 0;
let primaryBlockedUntil = 0;

const normalizeUrl = (url?: string) => (url || "").replace(/\/+$/, "");

const normalizeBaseUrl = () => normalizeUrl(vendor.inputValues.baseUrl);

const normalizeFallbackBaseUrl = () => normalizeUrl(vendor.inputValues.fallbackBaseUrl);

const getFailureThreshold = () => {
  const value = Number(vendor.inputValues.fallbackFailureThreshold || 2);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 2;
};

const getCooldownMs = () => {
  const value = Number(vendor.inputValues.fallbackCooldownSeconds || 120);
  return (Number.isFinite(value) && value > 0 ? value : 120) * 1000;
};

const shouldUseFallbackFirst = () => {
  const fallback = normalizeFallbackBaseUrl();
  return Boolean(fallback && fallback !== normalizeBaseUrl() && Date.now() < primaryBlockedUntil);
};

const recordPrimarySuccess = () => {
  primaryFailureCount = 0;
  primaryBlockedUntil = 0;
};

const recordPrimaryFailure = (reason: string) => {
  primaryFailureCount += 1;
  if (primaryFailureCount >= getFailureThreshold()) {
    primaryBlockedUntil = Date.now() + getCooldownMs();
    logger(`[Company Gateway] Primary route disabled temporarily after ${primaryFailureCount} failures: ${reason}`);
  } else {
    logger(`[Company Gateway] Primary route failure ${primaryFailureCount}/${getFailureThreshold()}: ${reason}`);
  }
};

const isRetryableNetworkError = (err: any) => {
  const message = String(err?.message || err?.code || err || "");
  return /fetch failed|network|timeout|aborted|abort|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|EHOSTUNREACH|ECONNABORTED|socket hang up/i.test(message);
};

const isRetryableStatus = (status: number) => status === 408 || status === 425 || status === 429 || status >= 500;

const urlForRoute = (routeBaseUrl: string, pathOrUrl: string) => {
  const target = String(pathOrUrl);
  if (/^https?:\/\//i.test(target)) {
    const primary = normalizeBaseUrl();
    if (target.startsWith(primary)) return `${routeBaseUrl}${target.slice(primary.length)}`;
    return target;
  }
  return `${routeBaseUrl}${target.startsWith("/") ? "" : "/"}${target}`;
};

const routeOrder = () => {
  const primary = normalizeBaseUrl();
  const fallback = normalizeFallbackBaseUrl();
  if (!fallback || fallback === primary) return [primary];
  return shouldUseFallbackFirst() ? [fallback, primary] : [primary, fallback];
};

const fetchWithFailover = async (pathOrUrl: string, init: RequestInit): Promise<Response> => {
  const routes = routeOrder();
  let lastErr: any;
  for (const baseUrl of routes) {
    const isPrimary = baseUrl === normalizeBaseUrl();
    try {
      const res = await fetch(urlForRoute(baseUrl, pathOrUrl), init);
      if (isPrimary && res.ok) recordPrimarySuccess();
      if (!res.ok && isPrimary && routes.length > 1 && isRetryableStatus(res.status)) {
        const message = `HTTP ${res.status}`;
        recordPrimaryFailure(message);
        lastErr = new Error(message);
        continue;
      }
      return res;
    } catch (err: any) {
      lastErr = err;
      if (isPrimary && routes.length > 1 && isRetryableNetworkError(err)) {
        recordPrimaryFailure(err?.message || String(err));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
};

const axiosPostWithFailover = async (path: string, body: any, options: any) => {
  const routes = routeOrder();
  let lastErr: any;
  for (const baseUrl of routes) {
    const isPrimary = baseUrl === normalizeBaseUrl();
    try {
      const res = await axios.post(urlForRoute(baseUrl, path), body, { timeout: 45000, ...options });
      if (isPrimary) recordPrimarySuccess();
      return res;
    } catch (err: any) {
      lastErr = err;
      const status = err?.response?.status;
      const retryable = status ? isRetryableStatus(status) : isRetryableNetworkError(err);
      if (isPrimary && routes.length > 1 && retryable) {
        recordPrimaryFailure(status ? `HTTP ${status}` : err?.message || String(err));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
};

const authHeaders = (contentType = "application/json") => {
  if (!vendor.inputValues.apiKey) throw new Error("Missing API key");
  return {
    "Content-Type": contentType,
    Authorization: `Bearer ${vendor.inputValues.apiKey.replace(/^Bearer\s+/i, "").trim()}`,
  };
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triplet = (a << 16) | (b << 8) | c;
    output += alphabet[(triplet >> 18) & 63];
    output += alphabet[(triplet >> 12) & 63];
    output += i + 1 < bytes.length ? alphabet[(triplet >> 6) & 63] : "=";
    output += i + 2 < bytes.length ? alphabet[triplet & 63] : "=";
  }
  return output;
};

const textRequest = (model: TextModel, think: boolean, thinkLevel: 0 | 1 | 2 | 3) => {
  const apiKey = vendor.inputValues.apiKey.replace(/^Bearer\s+/i, "").trim();
  if (!apiKey) throw new Error("Missing API key");
  return createOpenAICompatible({
    name: "company",
    baseURL: shouldUseFallbackFirst() ? normalizeFallbackBaseUrl() : normalizeBaseUrl(),
    apiKey,
    fetch: async (url: string, options?: RequestInit) => fetchWithFailover(url, options || {}),
  }).chatModel(model.modelName);
};

const imageRequest = async (config: ImageConfig, model: ImageModel): Promise<string> => {
  const body = {
    model: model.modelName,
    prompt: config.prompt,
    size: "1024x1024",
    n: 1,
  };
  const res = await fetchWithFailover("/images/generations", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const message = await res.text();
    throw new Error(`Image generation failed: ${message}`);
  }
  const data = await res.json();
  const b64 = data?.data?.[0]?.b64_json || data?.b64_json || data?.image?.b64_json;
  const url = data?.data?.[0]?.url || data?.url;
  if (b64) return `data:image/png;base64,${b64}`;
  if (url) return url;
  logger(data);
  throw new Error("Image generation returned no image");
};

const videoRequest = async (config: VideoConfig, model: VideoModel): Promise<string> => {
  throw new Error("Company Gateway has no configured video model. Please add a Toonflow, AtlasCloud, Kling, Vidu, Minimax, or Volcengine video API key.");
};

const ttsRequest = async (config: TTSConfig, model: TTSModel): Promise<string> => {
  try {
    const res = await axiosPostWithFailover(
      "/audio/speech",
      {
        model: model.modelName,
        input: config.text,
        voice: config.voice || "female-shaonv",
        speed: config.speechRate || 1,
      },
      {
        headers: authHeaders(),
        responseType: "arraybuffer",
      },
    );
    const bytes = new Uint8Array(res.data);
    return `data:audio/mpeg;base64,${bytesToBase64(bytes)}`;
  } catch (err: any) {
    const message =
      err?.response?.data && typeof err.response.data !== "string"
        ? new TextDecoder().decode(new Uint8Array(err.response.data))
        : err?.response?.data || err?.message || String(err);
    throw new Error(`TTS failed: ${message}`);
  }
};

const ttsRequestFetchFallback = async (config: TTSConfig, model: TTSModel): Promise<string> => {
  const res = await fetchWithFailover("/audio/speech", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      model: model.modelName,
      input: config.text,
      voice: config.voice || "female-shaonv",
      speed: config.speechRate || 1,
    }),
  });
  if (!res.ok) {
    const message = await res.text();
    throw new Error(`TTS failed: ${message}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  return `data:audio/mpeg;base64,${bytesToBase64(bytes)}`;
};

const checkForUpdates = async (): Promise<{ hasUpdate: boolean; latestVersion: string; notice: string }> => {
  return { hasUpdate: false, latestVersion: "2.0", notice: "" };
};

const updateVendor = async (): Promise<string> => "";

exports.vendor = vendor;
exports.textRequest = textRequest;
exports.imageRequest = imageRequest;
exports.videoRequest = videoRequest;
exports.ttsRequest = ttsRequest;
exports.checkForUpdates = checkForUpdates;
exports.updateVendor = updateVendor;

export {};
