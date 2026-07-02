type ProjectLike = {
  name?: string | null;
  artStyle?: string | null;
  type?: string | null;
  videoRatio?: string | null;
};

type StoryboardLike = {
  id?: number | null;
  videoDesc?: string | null;
  duration?: string | number | null;
  track?: string | null;
};

type AssetLike = {
  id?: number | null;
  name?: string | null;
  type?: string | null;
  describe?: string | null;
  prompt?: string | null;
};

function compactText(value: unknown, maxLength = 900) {
  const text = String(value ?? "")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function assetTypeLabel(type?: string | null) {
  if (type === "role") return "角色";
  if (type === "scene") return "场景";
  if (type === "tool") return "道具";
  if (type === "clip") return "素材";
  return "资产";
}

export function isTruthyImageFlag(value: unknown) {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function buildStoryboardImagePrompt(input: {
  project?: ProjectLike | null;
  storyboard: StoryboardLike;
  assets?: AssetLike[];
}) {
  const { project, storyboard, assets = [] } = input;
  const projectName = compactText(project?.name, 80);
  const artStyle = compactText(project?.artStyle, 120);
  const projectType = compactText(project?.type, 80);
  const videoRatio = compactText(project?.videoRatio, 40);
  const videoDesc = compactText(storyboard.videoDesc, 1800);
  const duration = compactText(storyboard.duration, 40);
  const track = compactText(storyboard.track, 80);

  const referenceLines = assets.length
    ? assets
        .map((asset, index) => {
          const label = `@图${index + 1}`;
          const name = compactText(asset.name, 80);
          const type = assetTypeLabel(asset.type);
          const desc = compactText(asset.describe, 180);
          const prompt = compactText(asset.prompt, 260);
          return `${label} 为${type}「${name}」参考图；用途：${
            type === "角色"
              ? "锁定人物身份、脸型、发型、服装与体态"
              : type === "场景"
                ? "锁定空间结构、陈设、时代与环境语义"
                : "锁定道具外观、材质、尺度与使用状态"
          }。${desc ? `描述：${desc}。` : ""}${prompt ? `原提示词摘要：${prompt}` : ""}`;
        })
        .join("\n")
    : "无可用参考图；仅根据分镜描述生成。";

  return [
    `画面风格和类型: ${projectType || "短剧"}, ${artStyle || "cinematic photorealistic"}, 高清画质, 电影感构图, 单镜头完整连续画面${videoRatio ? `, ${videoRatio}` : ""}`,
    "",
    "生成一张用于视频生产的分镜图。画面必须严格对应当前分镜，不要扩写其它剧情，不要混入无关角色。",
    "",
    "参考图绑定:",
    referenceLines,
    "",
    "当前分镜:",
    projectName ? `项目: ${projectName}` : "",
    track ? `分组: ${track}` : "",
    duration ? `时长: ${duration}秒` : "",
    videoDesc,
    "",
    "构图与连续性要求:",
    "1. 单镜头、单画幅、无宫格、无拼贴、无分屏、无字幕、无水印、无文字说明。",
    "2. 参考图只作为人物身份、服装、场景结构和道具尺度的约束，禁止把参考图界面、边框、多视角排版复制进成片。",
    "3. 人物必须使用参考图中的同一身份、脸型、发型、服饰状态和体态比例；远景也要保持人物与场景融合自然，不能像抠图。",
    "4. 道具尺度遵循真实透视，不夸张放大；除非分镜明确要求特写，否则不要让道具遮挡主体。",
    "5. 场景必须与参考图空间一致，只根据当前分镜改变机位、景别、人物动作和情绪。",
    "6. 只呈现当前分镜首帧最关键的一瞬，动作清晰、叙事可读、画面干净。",
  ]
    .filter(Boolean)
    .join("\n");
}
