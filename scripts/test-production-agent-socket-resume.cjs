const path = require("path");
const Database = require("better-sqlite3");

const BASE_URL = process.env.TOONFLOW_BASE_URL || "http://127.0.0.1:10588";
const PROJECT_ID = Number(process.env.TOONFLOW_PROJECT_ID || 1782784147643);
const EPISODES_ID = Number(process.env.TOONFLOW_EPISODES_ID || 1);
const TIMEOUT_MS = Number(process.env.TOONFLOW_AGENT_TEST_TIMEOUT_MS || 180000);
const PROMPT =
  process.env.TOONFLOW_AGENT_TEST_PROMPT ||
  "继续断点续写分镜表，不要从头生成，不要二次确认，只从当前 storyboardTable 尾部之后安全追加缺失内容。";

async function post(pathname, body, token) {
  const response = await fetch(`${BASE_URL}${pathname}`, {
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
    throw new Error(`${pathname} failed: ${response.status} ${JSON.stringify(json)}`);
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

function restoreWorkData(db, original) {
  db.prepare("update o_agentWorkData set data=? where id=?").run(JSON.stringify(original.data), original.row.id);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeEvents(events) {
  const joined = events.join("\n");
  return {
    eventCount: events.length,
    askedForPreConfirm: /确认后会继续执行|是否确认继续|确认继续/.test(joined),
    usedAppendTool: /append_storyboardTable_suffix|安全追加分镜表断点后缀|分镜表断点追加完成/.test(joined),
    sawResumeContext: /get_storyboardTable_resume_context|分镜表断点分析完成|lastSceneHeader|resumeHint/.test(joined),
    tail: joined.slice(-1200),
  };
}

async function main() {
  const login = await post("/api/login/login", { username: "admin", password: "admin123" });
  const token = login.data?.token;
  if (!token) throw new Error("login did not return token");

  const db = new Database("data/db2.sqlite");
  const original = getWorkData(db);
  if (original.storyboardTable.length < 500) {
    throw new Error(`storyboardTable is too short for socket resume test: ${original.storyboardTable.length}`);
  }

  const clientPath = path.resolve("node_modules/socket.io/client-dist/socket.io.js");
  const { io } = require(clientPath);
  const isolationKey = `${PROJECT_ID}:productionAgent:${EPISODES_ID}`;
  const events = [];
  let appended = false;
  let appendLength = 0;

  const socket = io(`${BASE_URL}/api/socket/productionAgent`, {
    auth: { token, isolationKey, projectId: PROJECT_ID, scriptId: EPISODES_ID },
    reconnection: false,
    timeout: 10000,
    transports: ["websocket", "polling"],
  });

  socket.on("getFlowData", (_payload, callback) => {
    const current = getWorkData(db);
    callback?.({
      script: current.data.script || "",
      scriptPlan: current.data.scriptPlan || "",
      assets: current.data.assets || [],
      storyboardTable: current.data.storyboardTable || "",
      storyboard: current.data.storyboard || [],
    });
  });

  socket.onAny((eventName, ...args) => {
    if (["message", "message:update", "content:add", "content:update"].includes(eventName)) {
      const serialized = JSON.stringify(args).slice(0, 2000);
      events.push(`${eventName} ${serialized}`);
    }
  });

  try {
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });

    socket.emit("chat", { content: PROMPT });
    const startedAt = Date.now();

    while (Date.now() - startedAt < TIMEOUT_MS) {
      await sleep(2000);
      const current = getWorkData(db).storyboardTable;
      if (current.length > original.storyboardTable.length) {
        appended = true;
        appendLength = current.length - original.storyboardTable.length;
        break;
      }
      const summary = summarizeEvents(events);
      if (summary.askedForPreConfirm && Date.now() - startedAt > 10000) {
        break;
      }
    }
  } finally {
    socket.emit("stop");
    await sleep(1000);
    socket.disconnect();
    restoreWorkData(db, original);
  }

  const restored = getWorkData(db);
  if (restored.storyboardTable !== original.storyboardTable) {
    throw new Error("failed to restore original storyboardTable after socket resume test");
  }

  const summary = summarizeEvents(events);
  console.log(
    JSON.stringify(
      {
        ok: appended && !summary.askedForPreConfirm,
        projectId: PROJECT_ID,
        episodesId: EPISODES_ID,
        originalLength: original.storyboardTable.length,
        appended,
        appendLength,
        restoredLength: restored.storyboardTable.length,
        ...summary,
      },
      null,
      2,
    ),
  );

  if (!appended || summary.askedForPreConfirm) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
