const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const toonRoot = path.resolve(__dirname, "..");
const localRoot = "C:\\Users\\16436\\Documents\\Codex\\2026-06-22\\https-github-com-xuanyustudio-localminidrama-e7\\work\\LocalMiniDrama";
const localDbPath = path.join(localRoot, "backend-node", "data", "drama_generator.db");
const localStorageRoot = path.join(localRoot, "backend-node", "data", "storage");
const toonDbPath = path.join(toonRoot, "data", "db2.sqlite");
const outputRoot = "C:\\Users\\16436\\Documents\\Codex\\2026-06-29\\steam-github-ai-2\\outputs\\localminidrama-toonflow-import";

const artSkillPath = "localminidrama_prompt_archive";
const storySkillPath = "localminidrama_director_archive";
const artRoot = path.join(toonRoot, "data", "skills", "art_skills", artSkillPath);
const storyRoot = path.join(toonRoot, "data", "skills", "story_skills", storySkillPath);
const modelPromptRoot = path.join(toonRoot, "data", "modelPrompt");

const directorSkillFrontmatter = {
  "director_planning_style.md": {
    name: "LocalMiniDrama 风格导演规划",
    description: "基于 LocalMiniDrama 导入的项目风格、画幅、模型和分镜时长，规划人物、场景、道具与镜头风格的一致性。",
  },
  "director_storyboard.md": {
    name: "LocalMiniDrama 分镜导演提示词",
    description: "将 LocalMiniDrama 导入的故事动作拆成连续镜头，保留景别、运镜、角色动作、情绪、光影、台词和音效。",
  },
  "director_storyboard_table_style.md": {
    name: "LocalMiniDrama 分镜表风格规范",
    description: "规范 LocalMiniDrama 分镜表字段，约束画面描述、角色、场景、道具、景别、角度、运镜、台词、音效和首尾帧提示词。",
  },
  "director_planning_narrative.md": {
    name: "LocalMiniDrama 导演规划",
    description: "读取 LocalMiniDrama 项目风格、人物、场景、道具和逐镜头文本，生成可拍摄的连续分镜规划。",
  },
  "director_storyboard_table_narrative.md": {
    name: "LocalMiniDrama 分镜表叙事规范",
    description: "规范每条分镜的剧情目标、主体动作、场景位置、镜头运动、光影情绪、台词、音效和首尾帧结果。",
  },
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function ensureDirectorSkillFrontmatter(filePath, content) {
  const normalized = filePath.replace(/\\/g, "/");
  const info = directorSkillFrontmatter[path.basename(filePath)];
  if (!info || !normalized.includes("/driector_skills/") || content.startsWith("---\n") || content.startsWith("---\r\n")) {
    return content;
  }
  return `---\nname: ${info.name}\ndescription: ${info.description}\n---\n\n${content}`;
}

function writeFile(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, ensureDirectorSkillFrontmatter(filePath, content), "utf8");
}

function readJson(value, fallback = null) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function clean(value) {
  return String(value ?? "").replace(/\r\n/g, "\n").trim();
}

function section(title, body) {
  const text = clean(body);
  return text ? `\n## ${title}\n\n${text}\n` : "";
}

function tableRows(rows, pick) {
  return rows.map((row, index) => pick(row, index)).filter(Boolean).join("\n\n");
}

function copyFirstImages(rows, targetDir, limit = 6) {
  ensureDir(targetDir);
  let copied = 0;
  for (const row of rows) {
    if (copied >= limit) break;
    const localPath = row.local_path || row.localPath;
    if (!localPath) continue;
    const source = path.join(localStorageRoot, localPath.replace(/[\\/]+/g, path.sep));
    if (!fs.existsSync(source)) continue;
    const ext = path.extname(source) || ".png";
    const target = path.join(targetDir, `${copied + 1}${ext}`);
    fs.copyFileSync(source, target);
    copied += 1;
  }
  return copied;
}

function upsertModelPrompt(db, vendorId, model, fileName, relPath) {
  const exists = db.prepare("select id from o_modelPrompt where vendorId=? and model=?").get(vendorId, model);
  if (exists) {
    db.prepare("update o_modelPrompt set fileName=?, path=? where id=?").run(fileName, relPath, exists.id);
  } else {
    db.prepare("insert into o_modelPrompt (vendorId, model, fileName, path) values (?, ?, ?, ?)").run(vendorId, model, fileName, relPath);
  }
}

function upsertVendorConfig(db, id, inputValues, enable = 1) {
  const exists = db.prepare("select id, inputValues, models from o_vendorConfig where id=?").get(id);
  const mergedValues = { ...(readJson(exists?.inputValues, {}) || {}), ...(inputValues || {}) };
  if (exists) {
    db.prepare("update o_vendorConfig set inputValues=?, enable=? where id=?").run(JSON.stringify(mergedValues), enable, id);
  } else {
    db.prepare("insert into o_vendorConfig (id, inputValues, models, enable) values (?, ?, ?, ?)").run(id, JSON.stringify(mergedValues), "[]", enable);
  }
}

function queryLocalData() {
  const db = new Database(localDbPath, { readonly: true });
  const dramas = db.prepare("select * from dramas where deleted_at is null order by id").all();
  const characters = db.prepare("select * from characters where deleted_at is null order by drama_id, sort_order, id").all();
  const scenes = db.prepare("select * from scenes where deleted_at is null order by drama_id, id").all();
  const props = db.prepare("select * from props where deleted_at is null order by drama_id, id").all();
  const storyboards = db
    .prepare(
      "select s.*, e.drama_id as drama_id from storyboards s left join episodes e on e.id=s.episode_id where s.deleted_at is null order by e.drama_id, s.storyboard_number, s.id",
    )
    .all();
  const framePrompts = db
    .prepare(
      "select f.*, s.storyboard_number, s.title as storyboard_title, e.drama_id as drama_id from frame_prompts f left join storyboards s on s.id=f.storyboard_id left join episodes e on e.id=s.episode_id order by e.drama_id, f.storyboard_id, f.frame_type",
    )
    .all();
  const promptOverrides = db.prepare("select * from prompt_overrides order by key").all();
  const aiConfigs = db.prepare("select * from ai_service_configs where deleted_at is null order by service_type, priority desc, id").all();
  db.close();
  return { dramas, characters, scenes, props, storyboards, framePrompts, promptOverrides, aiConfigs };
}

function makeArchive(data) {
  ensureDir(outputRoot);
  const byDrama = new Map(data.dramas.map((drama) => [drama.id, drama]));

  for (const drama of data.dramas) {
    const metadata = readJson(drama.metadata, {}) || {};
    const filename = `${String(drama.id).padStart(4, "0")}_${drama.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")}.md`;
    const chars = data.characters.filter((row) => row.drama_id === drama.id);
    const scenes = data.scenes.filter((row) => row.drama_id === drama.id);
    const props = data.props.filter((row) => row.drama_id === drama.id);
    const storyboards = data.storyboards.filter((row) => row.drama_id === drama.id);
    const frames = data.framePrompts.filter((row) => row.drama_id === drama.id);
    const content = [
      `# ${drama.title}`,
      "",
      `- LocalMiniDrama drama_id: ${drama.id}`,
      `- style: ${drama.style || ""}`,
      `- aspect_ratio: ${metadata.aspect_ratio || ""}`,
      `- selected_video_model: ${metadata.selected_video_model || metadata.video_model || ""}`,
      section("项目风格提示词", [metadata.style_prompt_zh, metadata.style_prompt_en].filter(Boolean).join("\n\n")),
      section("原始简介/剧本", drama.description),
      section(
        "人物提示词",
        tableRows(chars, (row) =>
          [
            `### ${row.name} (${row.role || ""})`,
            row.description && `- 背景: ${row.description}`,
            row.personality && `- 性格: ${row.personality}`,
            row.appearance && `- 外貌: ${row.appearance}`,
            row.polished_prompt && `\n**成图提示词**\n\n${row.polished_prompt}`,
            row.negative_prompt && `\n**负面提示词**\n\n${row.negative_prompt}`,
          ]
            .filter(Boolean)
            .join("\n"),
        ),
      ),
      section(
        "场景提示词",
        tableRows(scenes, (row) =>
          [
            `### ${row.location}${row.time ? ` - ${row.time}` : ""}`,
            row.prompt && `**基础提示词**\n\n${row.prompt}`,
            row.polished_prompt && `\n**成图提示词**\n\n${row.polished_prompt}`,
            row.negative_prompt && `\n**负面提示词**\n\n${row.negative_prompt}`,
          ]
            .filter(Boolean)
            .join("\n"),
        ),
      ),
      section(
        "道具提示词",
        tableRows(props, (row) =>
          [`### ${row.name}`, row.description && `- 描述: ${row.description}`, row.prompt && `\n**提示词**\n\n${row.prompt}`, row.negative_prompt && `\n**负面提示词**\n\n${row.negative_prompt}`]
            .filter(Boolean)
            .join("\n"),
        ),
      ),
      section(
        "分镜与导演提示词",
        tableRows(storyboards, (row) =>
          [
            `### ${row.storyboard_number || row.id}. ${row.title || ""}`,
            row.description && `**分镜说明**\n\n${row.description}`,
            row.image_prompt && `\n**图像提示词**\n\n${row.image_prompt}`,
            row.video_prompt && `\n**视频提示词**\n\n${row.video_prompt}`,
            row.universal_segment_text && `\n**导演/通用分镜文本**\n\n${row.universal_segment_text}`,
          ]
            .filter(Boolean)
            .join("\n"),
        ),
      ),
      section(
        "首尾帧提示词",
        tableRows(frames, (row) =>
          [`### storyboard ${row.storyboard_id} ${row.frame_type}`, row.description && `- ${row.description}`, row.prompt && `\n${row.prompt}`].filter(Boolean).join("\n"),
        ),
      ),
    ].join("\n");
    writeFile(path.join(outputRoot, "project-archives", filename), content);
  }

  const sourceMap = [
    "# LocalMiniDrama -> Toonflow 导入位置",
    "",
    `- LocalMiniDrama 根目录: ${localRoot}`,
    `- LocalMiniDrama 数据库: ${localDbPath}`,
    `- LocalMiniDrama 素材目录: ${localStorageRoot}`,
    `- Toonflow 根目录: ${toonRoot}`,
    `- Toonflow 数据库: ${toonDbPath}`,
    `- Toonflow 视觉手册: ${artRoot}`,
    `- Toonflow 导演手册: ${storyRoot}`,
    `- Toonflow 模型提示词: ${modelPromptRoot}`,
    `- 用户侧归档包: ${outputRoot}`,
    "",
    "## 已导入数量",
    "",
    `- 项目: ${data.dramas.length}`,
    `- 人物: ${data.characters.length}`,
    `- 场景: ${data.scenes.length}`,
    `- 道具: ${data.props.length}`,
    `- 分镜: ${data.storyboards.length}`,
    `- 首尾帧提示词: ${data.framePrompts.length}`,
    `- Prompt override: ${data.promptOverrides.length}`,
    "",
    "## 项目列表",
    "",
    ...data.dramas.map((drama) => {
      const metadata = readJson(drama.metadata, {}) || {};
      return `- ${drama.id}: ${drama.title} | style=${drama.style || ""} | ratio=${metadata.aspect_ratio || ""} | video=${metadata.selected_video_model || metadata.video_model || ""}`;
    }),
  ].join("\n");
  writeFile(path.join(outputRoot, "README.md"), sourceMap);

  return byDrama;
}

function makeToonflowManuals(data) {
  const metadataLines = data.dramas
    .map((drama) => {
      const meta = readJson(drama.metadata, {}) || {};
      return `- ${drama.title}: ${meta.style_prompt_zh || drama.style || ""} ${meta.style_prompt_en ? ` / ${meta.style_prompt_en}` : ""}`;
    })
    .join("\n");
  const characterExamples = data.characters
    .slice(0, 25)
    .map((row) => `- ${row.name}: ${row.appearance || row.description || ""}`)
    .join("\n");
  const sceneExamples = data.scenes
    .slice(0, 25)
    .map((row) => `- ${row.location}: ${row.prompt || ""}`)
    .join("\n");
  const propExamples = data.props
    .slice(0, 25)
    .map((row) => `- ${row.name}: ${row.description || row.prompt || ""}`)
    .join("\n");
  const storyboardExamples = data.storyboards
    .slice(0, 25)
    .map((row) => `- ${row.title || `分镜${row.id}`}: ${row.universal_segment_text || row.video_prompt || row.description || ""}`)
    .join("\n");

  writeFile(
    path.join(artRoot, "README.md"),
    `LocalMiniDrama 人物分镜提示词归档\n\n从 LocalMiniDrama 自动导入的人物、场景、道具、分镜和首尾帧提示词集合。完整逐项目归档在 ${outputRoot}\\project-archives。\n`,
  );
  writeFile(path.join(artRoot, "prefix.md"), `使用 LocalMiniDrama 原项目的风格锚点、人物一致性约束、分镜导演文本和首尾帧提示词。保持角色脸型、服饰、场景光线、镜头运动和情绪连续。`);
  writeFile(
    path.join(artRoot, "art_prompt", "art_character.md"),
    `# LocalMiniDrama 角色图提示词规则\n\n1. 优先使用角色 appearance、identity_anchors、style_tokens、color_palette 和 polished_prompt。\n2. 角色图保持正面/侧面/全身信息完整，禁止多余人物、字幕、水印、英文杂字。\n3. gpt-image-2 普通质量即可，不额外要求质量档位。\n\n## 已导入人物示例\n\n${characterExamples}\n`,
  );
  writeFile(path.join(artRoot, "art_prompt", "art_character_derivative.md"), `# LocalMiniDrama 角色衍生图规则\n\n基于已生成角色参考图延展表情、半身、动作和服装小变化。不得改变核心五官、发型、年龄、体态、服饰主色。`);
  writeFile(path.join(artRoot, "art_prompt", "art_scene.md"), `# LocalMiniDrama 场景图提示词规则\n\n优先使用 LocalMiniDrama scenes.prompt 与 polished_prompt。场景图保持纯背景、无多余人物、无字幕水印。\n\n## 已导入场景示例\n\n${sceneExamples}\n`);
  writeFile(path.join(artRoot, "art_prompt", "art_scene_derivative.md"), `# LocalMiniDrama 场景衍生图规则\n\n保持同一地点的结构、陈设、光源方向和时代质感，只变化景别、时间氛围或镜头角度。`);
  writeFile(path.join(artRoot, "art_prompt", "art_prop.md"), `# LocalMiniDrama 道具图提示词规则\n\n道具提示词聚焦材质、形状、磨损、剧情功能。单物体、纯背景、无手持人物，便于后续分镜引用。\n\n## 已导入道具示例\n\n${propExamples}\n`);
  writeFile(path.join(artRoot, "art_prompt", "art_prop_derivative.md"), `# LocalMiniDrama 道具衍生图规则\n\n保持道具身份不变，可生成近景、使用前后状态、破损状态或剧情关键状态。`);
  writeFile(path.join(artRoot, "driector_skills", "director_storyboard.md"), `# LocalMiniDrama 分镜导演提示词\n\n将故事动作拆成连续镜头，保留景别、运镜、角色动作、情绪、光影、台词和音效。优先读取 universal_segment_text，其次 video_prompt，再其次 description。\n\n## 已导入分镜示例\n\n${storyboardExamples}\n`);
  writeFile(path.join(artRoot, "art_prompt", "art_storyboard_video.md"), `# LocalMiniDrama 分镜视频提示词规则\n\n视频提示词必须包含：主体、动作、空间层次、光影、镜头运动、台词/无台词、音效、禁止字幕水印。首尾帧模型优先保持首帧构图和尾帧结果，多参考模型按资产顺序引用。`);
  writeFile(path.join(artRoot, "driector_skills", "director_planning_style.md"), `# LocalMiniDrama 风格导演规划\n\n## 风格来源\n\n${metadataLines}\n\n规划时先锁定项目风格、画幅、视频模型和分镜时长，再展开人物/场景/道具资产。`);
  writeFile(path.join(artRoot, "driector_skills", "director_storyboard_table_style.md"), `# LocalMiniDrama 分镜表风格规范\n\n分镜表字段建议：镜头编号、标题、画面描述、角色、场景、道具、景别、角度、运镜、动作、台词、音效、情绪、时长、首帧提示词、尾帧提示词、视频提示词。`);

  writeFile(path.join(storyRoot, "README.md"), `LocalMiniDrama 导演手册归档\n\n从 LocalMiniDrama 导入的导演规划、分镜表、人物分镜提示词和视频模型提示词规则。完整归档在 ${outputRoot}。\n`);
  writeFile(path.join(storyRoot, "driector_skills", "director_planning_narrative.md"), `# LocalMiniDrama 导演规划\n\n1. 先读项目风格提示词和画幅。\n2. 读取人物 appearance/polished_prompt，作为一致性约束。\n3. 读取场景和道具提示词，建立资产表。\n4. 逐镜头读取 universal_segment_text、video_prompt、frame_prompts，生成可拍摄分镜。\n5. 输出时保留台词、音效、情绪强度和镜头运动。\n\n## 项目风格\n\n${metadataLines}\n`);
  writeFile(path.join(storyRoot, "driector_skills", "director_storyboard_table_narrative.md"), `# LocalMiniDrama 分镜表叙事规范\n\n每条分镜必须说明：剧情目标、主体动作、场景位置、镜头运动、光影情绪、台词/旁白/无台词、音效、首尾帧结果。避免凭空增加角色和现代物品。\n\n## 分镜示例\n\n${storyboardExamples}\n`);

  const copiedArtImages = copyFirstImages([...data.characters, ...data.scenes, ...data.props], path.join(artRoot, "images"), 8);
  const copiedStoryImages = copyFirstImages(data.storyboards, path.join(storyRoot, "images"), 2);
  if (!copiedStoryImages && copiedArtImages) {
    const first = fs.readdirSync(path.join(artRoot, "images"))[0];
    if (first) fs.copyFileSync(path.join(artRoot, "images", first), path.join(storyRoot, "images", `title${path.extname(first) || ".png"}`));
  }
  return { copiedArtImages, copiedStoryImages };
}

function makeModelPrompts(data) {
  const sampleVideoPrompts = data.storyboards
    .filter((row) => row.video_prompt || row.universal_segment_text)
    .slice(0, 20)
    .map((row) => `- ${row.title || row.id}: ${row.universal_segment_text || row.video_prompt}`)
    .join("\n");
  const sampleFramePrompts = data.framePrompts
    .slice(0, 12)
    .map((row) => `- storyboard ${row.storyboard_id} ${row.frame_type}: ${row.prompt}`)
    .join("\n");

  const prompts = {
    "image/localminidramaGptImage2Default.md": `# gpt-image-2 LocalMiniDrama 普通图像生成规则\n\n使用 gpt-image-2 的默认普通生成质量，不传额外 quality 限制。提示词聚焦角色一致性、场景结构、画幅、镜头构图和禁止项。\n\n输出图像必须无字幕、无水印、无英文杂字、无分屏，除非剧情明确需要。\n`,
    "video/localminidramaSeedancePrompt.md": `# LocalMiniDrama Seedance 视频提示词规则\n\n适用于豆包/即梦/Seedance 系列中转模型。保留 LocalMiniDrama 的主体、叙事动态、空间层次、光影、镜头、台词、音效和禁止项。多参考模型按资产和分镜图顺序使用 @图N；首帧模型用纯文本描述首帧到动作结果。\n\n## 历史项目示例\n\n${sampleVideoPrompts}\n`,
    "video/localminidramaHappyHorsePrompt.md": `# LocalMiniDrama HappyHorse 视频提示词规则\n\nHappyHorse R2V/I2V/T2V 优先使用角色与场景参考图，提示词强调连贯动作、镜头运动、情绪推进和不切镜。不要添加字幕、水印、现代物品或无关人物。\n\n## 首尾帧示例\n\n${sampleFramePrompts}\n`,
    "video/localminidramaWanPrompt.md": `# LocalMiniDrama Wan/万象 视频提示词规则\n\nWan 系列使用清晰的三段式英文或中英混合提示：风格基调；主体动作、场景环境、光线氛围；镜头收尾。首帧/尾帧模式要描述起始构图和最终动作结果。\n\n## 历史项目示例\n\n${sampleVideoPrompts}\n`,
    "video/localminidramaUniversalVideoPrompt.md": `# LocalMiniDrama 通用视频提示词规则\n\n适用于 Agnes、通用中转、文本转视频、图生视频、多参考视频。严格读取 Toonflow 分镜 videoDesc 和 LocalMiniDrama 导入手册，不凭空增加剧情。\n\n必须覆盖：主体、动作、场景、景别、角度、运镜、情绪、光影、台词/无台词、音效、时长、禁止字幕水印。\n\n## 历史项目示例\n\n${sampleVideoPrompts}\n`,
  };

  for (const [relPath, content] of Object.entries(prompts)) {
    writeFile(path.join(modelPromptRoot, relPath), content);
  }
  return prompts;
}

function configureToonflow(data, promptFiles) {
  const toonDb = new Database(toonDbPath);
  const imageConfig = data.aiConfigs.find((row) => row.service_type === "image" && row.is_active) || data.aiConfigs.find((row) => row.service_type === "text" && row.is_active);
  if (imageConfig) {
    upsertVendorConfig(
      toonDb,
      "company",
      {
        apiKey: imageConfig.api_key || "",
        baseUrl: "https://ai.farmmx.com/v1",
        fallbackBaseUrl: imageConfig.base_url || "http://172.16.30.31:32691/v1",
        fallbackFailureThreshold: "2",
        fallbackCooldownSeconds: "120",
      },
      1,
    );
  } else {
    upsertVendorConfig(
      toonDb,
      "company",
      {
        baseUrl: "https://ai.farmmx.com/v1",
        fallbackBaseUrl: "http://172.16.30.31:32691/v1",
        fallbackFailureThreshold: "2",
        fallbackCooldownSeconds: "120",
      },
      1,
    );
  }
  const localVideoRow = toonDb.prepare("select inputValues from o_vendorConfig where id=?").get("localminidramaVideo");
  upsertVendorConfig(toonDb, "localminidramaVideo", readJson(localVideoRow?.inputValues, {}) || {}, 1);

  upsertModelPrompt(toonDb, "company", "gpt-image-2", "localminidramaGptImage2Default", "image/localminidramaGptImage2Default.md");

  const vendorCode = fs.readFileSync(path.join(toonRoot, "data", "vendor", "localminidramaVideo.ts"), "utf8");
  const modelNames = [...vendorCode.matchAll(/modelName:\s*"([^"]+)"/g)].map((match) => match[1]);
  for (const model of modelNames) {
    const lower = model.toLowerCase();
    let relPath = "video/localminidramaUniversalVideoPrompt.md";
    let fileName = "localminidramaUniversalVideoPrompt";
    if (lower.includes("seedance") || lower.includes("doubao")) {
      relPath = "video/localminidramaSeedancePrompt.md";
      fileName = "localminidramaSeedancePrompt";
    } else if (lower.includes("happyhorse")) {
      relPath = "video/localminidramaHappyHorsePrompt.md";
      fileName = "localminidramaHappyHorsePrompt";
    } else if (lower.includes("wan")) {
      relPath = "video/localminidramaWanPrompt.md";
      fileName = "localminidramaWanPrompt";
    }
    upsertModelPrompt(toonDb, "localminidramaVideo", model, fileName, relPath);
  }

  const characterOverride = data.promptOverrides.find((row) => row.key === "character_extraction");
  if (characterOverride?.content) {
    writeFile(path.join(outputRoot, "prompt-overrides", "character_extraction.md"), characterOverride.content);
  }

  toonDb.close();
  return { modelNames };
}

function main() {
  if (!fs.existsSync(localDbPath)) throw new Error(`LocalMiniDrama DB not found: ${localDbPath}`);
  if (!fs.existsSync(toonDbPath)) throw new Error(`Toonflow DB not found: ${toonDbPath}`);
  const data = queryLocalData();
  makeArchive(data);
  const manualResult = makeToonflowManuals(data);
  const promptFiles = makeModelPrompts(data);
  const configResult = configureToonflow(data, promptFiles);

  const summary = {
    imported: {
      dramas: data.dramas.length,
      characters: data.characters.length,
      scenes: data.scenes.length,
      props: data.props.length,
      storyboards: data.storyboards.length,
      framePrompts: data.framePrompts.length,
      promptOverrides: data.promptOverrides.length,
      localminidramaVideoModelsBound: configResult.modelNames.length,
      copiedArtImages: manualResult.copiedArtImages,
      copiedStoryImages: manualResult.copiedStoryImages,
    },
    toonflow: {
      artManual: artRoot,
      directorManual: storyRoot,
      modelPromptRoot,
      database: toonDbPath,
    },
    outputRoot,
  };
  writeFile(path.join(outputRoot, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main();
