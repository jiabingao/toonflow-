const Database = require("better-sqlite3");

const BASE_URL = process.env.TOONFLOW_BASE_URL || "http://127.0.0.1:10588";
const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const EPISODES_ID = Number(process.env.TOONFLOW_EPISODES_ID || 1);

async function post(path, body, token) {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: token } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!response.ok) {
    throw new Error(`${path} failed: ${response.status} ${JSON.stringify(json)}`);
  }
  return json;
}

function getWorkData(db) {
  const row = db
    .prepare("select id,data from o_agentWorkData where projectId=? and episodesId=? and key='productionAgent'")
    .get(PROJECT_ID, EPISODES_ID);
  if (!row) throw new Error("productionAgent work data not found");
  const data = JSON.parse(row.data || "{}");
  return { row, data, storyboardTable: data.storyboardTable || "" };
}

async function main() {
  const login = await post("/api/login/login", { username: "admin", password: "admin123" });
  const token = login.data?.token;
  if (!token) throw new Error("login did not return token");

  const db = new Database("data/db2.sqlite");
  const original = getWorkData(db);
  if (original.storyboardTable.length < 500) {
    throw new Error(`storyboardTable is too short for this safety test: ${original.storyboardTable.length}`);
  }

  const partialData = {
    ...original.data,
    storyboardTable: original.storyboardTable.slice(0, 320),
  };
  await post("/api/production/saveFlowData", { projectId: PROJECT_ID, episodesId: EPISODES_ID, data: partialData }, token);
  const afterPartial = getWorkData(db);
  if (afterPartial.storyboardTable !== original.storyboardTable) {
    throw new Error(`short overwrite was not blocked: before=${original.storyboardTable.length}, after=${afterPartial.storyboardTable.length}`);
  }

  const suffix = `\n\n### 自动断点追加测试片段（仅测试，稍后恢复）\n| 序号 | 画面描述 | 时长 | 景别 | 运镜 | 台词 | 音效 |\n|------|------|------|------|------|------|------|\n| 1 | 自动追加测试，不应覆盖旧分镜表。 | 1 | 近景 | 固定 |  | 测试音效 |`;
  const appendedData = {
    ...afterPartial.data,
    storyboardTable: `${afterPartial.storyboardTable}${suffix}`,
  };
  await post("/api/production/saveFlowData", { projectId: PROJECT_ID, episodesId: EPISODES_ID, data: appendedData }, token);
  const afterAppend = getWorkData(db);
  if (!afterAppend.storyboardTable.endsWith(suffix)) {
    throw new Error("append write did not persist expected suffix");
  }

  db.prepare("update o_agentWorkData set data=? where id=?").run(JSON.stringify(original.data), original.row.id);
  const restored = getWorkData(db);
  if (restored.storyboardTable !== original.storyboardTable) {
    throw new Error("failed to restore original storyboardTable after test");
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        projectId: PROJECT_ID,
        episodesId: EPISODES_ID,
        originalLength: original.storyboardTable.length,
        partialOverwriteBlocked: afterPartial.storyboardTable.length === original.storyboardTable.length,
        appendLength: suffix.length,
        restoredLength: restored.storyboardTable.length,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
