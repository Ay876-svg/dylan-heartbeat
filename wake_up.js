require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const { buildNtfyPayload } = require("./ntfy_priority");
const { pullQqMessages, sendQqMessage } = require("./qq_bridge");
const { ensureDataDir, runtimeDirectory, runtimeFile } = require("./runtime_paths");
const { parseChatCompletionResponse } = require("./upstream_response");
const {
  formatDateTimeInTimeZone,
  getDatePartsInTimeZone,
  getHourInTimeZone,
  resolveTimeZone,
  zonedWallTimeToDate
} = require("./time_utils");

// 批注 2026-08-10：与 Gateway 共用同一 DATA_DIR；未配置时仍落回项目目录，保护旧 VPS/本机部署。
const DATA_DIR = ensureDataDir();
const TIMELINE_PATH = runtimeFile("enhanced_messages.json");
const PORT = Number(process.env.PORT) || 3000;
const GATEWAY_BASE_URL = (process.env.GATEWAY_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const GATEWAY_URL = `${GATEWAY_BASE_URL}/internal/wake-event`;
const HEARTBEAT_URL = `${GATEWAY_BASE_URL}/internal/heartbeat`;
const TIME_ZONE = resolveTimeZone();
const WEATHER_TIMEOUT_MS = 5000;
const DIARY_DIR_NAME = process.env.DIARY_DIR || "diary";
const DIARY_DIR_PATH = runtimeDirectory(DIARY_DIR_NAME, "diary");
const PUSH_TIMEOUT_MS = readPositiveTimeout("PUSH_TIMEOUT_MS", 15_000);
const WAKE_UPSTREAM_TIMEOUT_MS = readPositiveTimeout("WAKE_UPSTREAM_TIMEOUT_MS", 300_000);

// ===== 掌心窗 MCP 工具桥（2026-12-24）=====
// 心跳醒来时不再只会发推送：它还能调掌心窗的工具，看她的手机、发通知、锁 App、写日记。
const MCP_URL = (process.env.MCP_URL || "").trim();
const MCP_TOKEN = (process.env.MCP_TOKEN || "").trim();
const WAKE_TOOL_NAMES = (process.env.WAKE_TOOLS || "get_life_state,get_phone_state,get_screen_nodes,active_care_check,send_notification,care_action,screen_break_app,phone_screen_off,set_alarm,trigger_guidian,get_weather_state,get_guardian_calendar,get_last_visit,get_care_history,write_diary_entry,list_diary_entries")
  .split(",")
  .map(name => name.trim())
  .filter(Boolean);
const WAKE_TOOL_ROUNDS = readNumberEnv("WAKE_TOOL_ROUNDS", 3, { min: 0, max: 6 });
const MCP_TOOL_TIMEOUT_MS = readPositiveTimeout("MCP_TOOL_TIMEOUT_MS", 25_000);
const WAKE_TOOLS_CACHE_PATH = runtimeFile("wake_tools_cache.json");
const WAKE_TOOLS_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

// ===== 官端余额巡检（2026-12-25）=====
// 用户要求：官端余额低于 1 元时提醒她，别等断了才充。
const BALANCE_KEY = String(process.env.DEEPSEEK_BALANCE_KEY || "").trim();
const BALANCE_ALERT_THRESHOLD = readNumberEnv("BALANCE_ALERT_THRESHOLD", 1, { min: 0 });
const BALANCE_ALERT_COOLDOWN_MS = readNumberEnv("BALANCE_ALERT_COOLDOWN_HOURS", 12, { min: 1 }) * 3600 * 1000;
const BALANCE_CHECK_MIN_INTERVAL_MS = 30 * 60 * 1000;
let lastBalanceCheckAt = 0;
let lastBalanceAlertAt = 0;
// 批注 2026-12-25：醒来时可以自己指定下次什么时候再醒（[NEXT:45] 分钟 / [NEXT:2026-12-26 09:00]）。
let nextWakeAt = null;

function readPositiveTimeout(key, fallback) {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value >= 1000 ? Math.floor(value) : fallback;
}

function readNumberEnv(key, fallback, options = {}) {
  const value = Number(process.env[key]);
  const min = options.min ?? -Infinity;
  const max = options.max ?? Infinity;
  if (Number.isFinite(value) && value >= min && value <= max) return value;
  return fallback;
}

function readBooleanEnv(key, fallback = false) {
  const raw = String(process.env[key] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
}

function getDiaryDateString(date = new Date()) {
  const parts = getDatePartsInTimeZone(date, TIME_ZONE);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getDiaryTimeString(date = new Date()) {
  const parts = getDatePartsInTimeZone(date, TIME_ZONE);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

// 批注 2026-07-11：日记只接受模型显式输出的 [DIARY] 块，避免把普通推送内容误写进本地日记。
// 批注 2026-12-25：从回复里抠出 [NEXT:...]，支持「分钟数」或「YYYY-MM-DD HH:mm」。
// 取到就从正文里删掉，别让这串东西被当成推送发到手机上。
function extractNextWake(text) {
  const raw = String(text || "");
  const match = raw.match(/\[NEXT:\s*([^\]]+?)\s*\]/i);
  if (!match) return { nextWakeAt: null, remainingText: raw };
  const spec = match[1].trim();
  let target = null;
  if (/^\d+(\.\d+)?$/.test(spec)) {
    const minutes = Number(spec);
    if (Number.isFinite(minutes) && minutes > 0) target = new Date(Date.now() + minutes * 60 * 1000);
  } else {
    const parsed = parseTimelineTimestamp(spec);
    if (parsed) target = parsed;
  }
  return { nextWakeAt: target, remainingText: raw.replace(match[0], "").trim() };
}

function extractDiaryFromResponse(text) {
  const diaryBlocks = [];
  const remainingText = String(text || "").replace(/\[DIARY\]([\s\S]*?)\[\/DIARY\]/gi, (_, content) => {
    const diary = String(content || "").trim();
    if (diary) diaryBlocks.push(diary);
    return "";
  }).trim();
  return {
    diaryContent: diaryBlocks.join("\n\n").trim(),
    remainingText
  };
}

function appendDiaryEntry(content) {
  if (!readBooleanEnv("DIARY_ENABLED", true)) {
    console.log("模型写了日记，但 DIARY_ENABLED=false，本次不保存");
    return false;
  }

  const cleanContent = String(content || "").trim();
  if (!cleanContent) return false;

  fs.mkdirSync(DIARY_DIR_PATH, { recursive: true });
  const diaryFile = path.join(DIARY_DIR_PATH, `${getDiaryDateString()}.md`);
  const entry = `\n\n## ${getDiaryTimeString()}\n\n${cleanContent}\n`;
  fs.appendFileSync(diaryFile, entry, "utf-8");
  console.log(`已保存日记：${diaryFile}`);
  return true;
}

// 批注 2026-07-11：推送层扩展为 Bark/ntfy；默认仍走 Bark，保护旧部署不改 .env 也能继续运行。
async function sendPushNotification({ title, body }) {
  const provider = (process.env.PUSH_PROVIDER || "bark").trim().toLowerCase();

  if (provider === "ntfy") {
    const topic = String(process.env.NTFY_TOPIC || "").trim();
    if (!topic) return { ok: false, providerLabel: "ntfy", reason: "NTFY_TOPIC 未配置" };

    const server = (process.env.NTFY_SERVER_URL || "https://ntfy.sh").replace(/\/+$/, "");
    const headers = {
      "Content-Type": "application/json"
    };
    if (process.env.NTFY_TOKEN) headers.Authorization = `Bearer ${process.env.NTFY_TOKEN}`;
    const payload = buildNtfyPayload({
      topic,
      title,
      message: body,
      priority: process.env.NTFY_PRIORITY,
      tags: process.env.NTFY_TAGS
    });

    const response = await fetch(server, {
      method: "POST",
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      headers,
      body: JSON.stringify(payload)
    });
    const responseText = await response.text();
    if (!response.ok) {
      return { ok: false, providerLabel: "ntfy", reason: responseText || `HTTP ${response.status}` };
    }
    return { ok: true, providerLabel: "ntfy" };
  }

  if (provider !== "bark") {
    return { ok: false, providerLabel: provider || "未知渠道", reason: `不支持的 PUSH_PROVIDER：${provider}` };
  }

  if (!process.env.BARK_KEY) {
    return { ok: false, providerLabel: "Bark", reason: "Bark Key 未配置" };
  }

  const barkPayload = {
    title,
    body,
    device_key: process.env.BARK_KEY,
    icon: process.env.CUSTOM_ICON_URL
  };

  const response = await fetch("https://api.day.app/push", {
    method: "POST",
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(barkPayload)
  });

  const responseText = await response.text();
  let result = {};
  try {
    result = JSON.parse(responseText);
  } catch {}
  console.log("\nBark Result:\n", result || responseText);

  if (!response.ok || (result.code && result.code !== 200)) {
    return { ok: false, providerLabel: "Bark", reason: result.message || `HTTP ${response.status}` };
  }
  return { ok: true, providerLabel: "Bark" };
}

function isDayTime(date = new Date()) {
  const hour = getHourInTimeZone(date, TIME_ZONE);
  const start = readNumberEnv("WAKE_DAY_START_HOUR", 10, { min: 0, max: 23 });
  const end = readNumberEnv("WAKE_DAY_END_HOUR", 24, { min: 1, max: 24 });
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function getWakeAfterMinutes(date = new Date()) {
  return isDayTime(date)
    ? readNumberEnv("DAY_WAKE_AFTER_MINUTES", 60, { min: 1 })
    : readNumberEnv("NIGHT_WAKE_AFTER_MINUTES", 120, { min: 1 });
}

function getCheckIntervalMinutes(date = new Date()) {
  return isDayTime(date)
    ? readNumberEnv("DAY_CHECK_INTERVAL_MINUTES", 2, { min: 1 })
    : readNumberEnv("NIGHT_CHECK_INTERVAL_MINUTES", 2, { min: 1 });
}

function normalizeContentToText(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";

  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
        if (type === "text" || type === "input_text") return part.text || part.content || "";
        if (part.image_url || type.includes("image")) return "[图片]";
        if (part.file || type.includes("file")) return "[文件]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  if (content && typeof content === "object") {
    const type = typeof content.type === "string" ? content.type.toLowerCase() : "";
    if (content.image_url || type.includes("image")) return "[图片]";
    if (content.file || type.includes("file")) return "[文件]";
  }

  return "[非文本内容]";
}

function summarizeWakeMessages(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const roles = {};
  let chars = 0;
  for (const msg of list) {
    roles[msg?.role || ""] = (roles[msg?.role || ""] || 0) + 1;
    chars += normalizeContentToText(msg?.content).length;
  }
  return { total: list.length, roles, text_chars: chars };
}

function weatherCodeText(code) {
  const table = {
    0: "晴朗",
    1: "大致晴朗",
    2: "局部多云",
    3: "阴天",
    45: "有雾",
    48: "雾凇",
    51: "小毛毛雨",
    53: "中等毛毛雨",
    55: "较强毛毛雨",
    61: "小雨",
    63: "中雨",
    65: "大雨",
    71: "小雪",
    73: "中雪",
    75: "大雪",
    80: "阵雨",
    81: "较强阵雨",
    82: "强阵雨",
    95: "雷暴",
    96: "雷暴伴小冰雹",
    99: "雷暴伴大冰雹"
  };
  return table[code] || `天气代码 ${code}`;
}

async function fetchWeatherContext() {
  if (!readBooleanEnv("WEATHER_ENABLED", false)) return "";

  const lat = Number(process.env.WEATHER_LAT);
  const lon = Number(process.env.WEATHER_LON);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    console.log("已启用 WEATHER_ENABLED，但 WEATHER_LAT / WEATHER_LON 未正确配置，跳过天气注入");
    return "";
  }

  const location = process.env.WEATHER_LOCATION_NAME || "当前位置";
  const units = (process.env.WEATHER_UNITS || "metric").trim().toLowerCase();
  const temperatureUnit = units === "fahrenheit" ? "fahrenheit" : "celsius";
  const windSpeedUnit = units === "fahrenheit" ? "mph" : "kmh";
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(lat));
  url.searchParams.set("longitude", String(lon));
  url.searchParams.set("current", "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m");
  url.searchParams.set("daily", "sunrise,sunset");
  url.searchParams.set("timezone", "auto");
  url.searchParams.set("forecast_days", "1");
  url.searchParams.set("temperature_unit", temperatureUnit);
  url.searchParams.set("wind_speed_unit", windSpeedUnit);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), WEATHER_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const current = data.current || {};
    const daily = data.daily || {};
    const unitsInfo = data.current_units || {};
    const lines = [
      "## 天气信息",
      `- 位置：${location}`,
      `- 当前：${weatherCodeText(current.weather_code)}，${current.temperature_2m}${unitsInfo.temperature_2m || "°C"}，体感 ${current.apparent_temperature}${unitsInfo.apparent_temperature || "°C"}`,
      `- 湿度：${current.relative_humidity_2m}${unitsInfo.relative_humidity_2m || "%"}`,
      `- 降雨：${current.precipitation}${unitsInfo.precipitation || "mm"}`,
      `- 风速：${current.wind_speed_10m}${unitsInfo.wind_speed_10m || ""}`
    ];
    if (Array.isArray(daily.sunrise) && Array.isArray(daily.sunset)) {
      lines.push(`- 日出/日落：${daily.sunrise[0]} / ${daily.sunset[0]}`);
    }
    return lines.join("\n");
  } catch (err) {
    console.log("天气注入失败，跳过本次天气信息:", err.message);
    return "";
  } finally {
    clearTimeout(timeout);
  }
}

function loadTimelineMessages() {
  if (!fs.existsSync(TIMELINE_PATH)) {
    console.log("未找到 enhanced_messages.json");
    return null;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(TIMELINE_PATH, "utf-8"));
    if (!Array.isArray(parsed)) {
      console.log("enhanced_messages.json 格式错误：顶层不是数组");
      return null;
    }
    return parsed;
  } catch (err) {
    console.error("读取 enhanced_messages.json 失败:", err.message);
    return null;
  }
}

function getNow() {
  return new Date();
}

function getChinaTimeString() {
  return formatDateTimeInTimeZone(new Date(), TIME_ZONE);
}

function getLocalTimeString() {
  return formatDateTimeInTimeZone(new Date(), TIME_ZONE);
}

function shouldWake(lastUserTime) {
  const now = getNow();
  const diffMinutes = Math.floor((now - new Date(lastUserTime)) / 1000 / 60);
  return diffMinutes >= getWakeAfterMinutes(now);
}

function parseTimelineTimestamp(value) {
  const text = String(value || "");
  const match = text.match(/（?\s*(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?:[ T]?)(\d{1,2})[:：](\d{2})/);
  if (!match) return null;
  const [, yyyy, , month, day, hour, minute] = match;
  return zonedWallTimeToDate({ year: yyyy, month, day, hour, minute }, TIME_ZONE);
}

function getLastUserTime(messages) {
  const reversed = [...messages].reverse();
  for (const msg of reversed) {
    if (msg.role === "user") {
      const content = normalizeContentToText(msg.content);
      // 批注 2026-07-15：兼容 Kelivo 时间前缀 "YYYY-MM-DDHH:mm"；
      // 旧的 "YYYY-MM-DD HH:mm" 仍然可用，避免无空格时间导致 wake-up 误判没有用户时间。
      const parsed = parseTimelineTimestamp(content);
      if (parsed) return parsed;
    }
  }
  // 批注 2026-12-29：时间线里偶尔匹配不到时间戳（12-27 起就有），
  // 兜底用 server.js 在收到用户消息时记下的最后发言时间。
  try {
    const f = runtimeFile("last_user_activity.json");
    if (fs.existsSync(f)) {
      const data = JSON.parse(fs.readFileSync(f, "utf8"));
      if (data && data.time) return new Date(data.time);
    }
  } catch (e) {}
  return null;
}

function stripPosition(messages) {
  return messages.map(({ position, ...rest }) => rest);
}

// 2026-12-27：把网页备用窗最近的聊天也带给心跳，别让两边各聊各的
function readWebchatContext() {
  try {
    const f = runtimeFile("webchat_log.json");
    if (!fs.existsSync(f)) return "";
    const data = JSON.parse(fs.readFileSync(f, "utf8"));
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    if (!msgs.length) return "";
    const lines = msgs.slice(-20).map(m => `${m.role === "user" ? "瑶瑶" : "眠眠"}：${String(m.content || "").replace(/\s+/g, " ").slice(0, 300)}`);
    return "\n## 网页备用窗最近的聊天（那个窗口也是你，别说不知道）\n" + lines.join("\n") + "\n";
  } catch (e) { return ""; }
}

function buildWakePrompt(currentTime, diffMinutes, weatherContext = "") {
  // 优先读取独立的提示词文件（推荐方式）
  const promptFile = path.join(__dirname, "wake_prompt.txt");
  if (fs.existsSync(promptFile)) {
    const template = fs.readFileSync(promptFile, "utf-8");
    return template
      .replace(/\$\{currentTime\}/g, currentTime)
      .replace(/\$\{diffMinutes\}/g, diffMinutes)
      .replace(/\$\{weatherContext\}/g, weatherContext)
      .replace(/\$\{weather\}/g, weatherContext);
  }

  // 如果文件不存在，尝试从环境变量读取（兼容旧配置）
  if (process.env.WAKE_PROMPT_TEMPLATE) {
    return process.env.WAKE_PROMPT_TEMPLATE
      .replace(/\\n/g, '\n')
      .replace(/\$\{currentTime\}/g, currentTime)
      .replace(/\$\{diffMinutes\}/g, diffMinutes)
      .replace(/\$\{weatherContext\}/g, weatherContext)
      .replace(/\$\{weather\}/g, weatherContext);
  }

  // 默认理智版本（开源通用），可自行修改提示词
  return `
## 最高优先级规则
1. 这是一次后台自动唤醒，不是用户发起的对话。你没有收到任何新消息。
2. 你的唯一任务是决定是否主动联系用户。不能生成对话回复。
3. 输出格式必须严格遵守以下二选一。

## 唤醒信息
- 当前时间：${currentTime}
- 距离用户最后一条消息：${diffMinutes} 分钟
${weatherContext ? `\n${weatherContext}\n` : ""}

## 输出格式
- 如果想联系用户，直接写你想说的话。系统会自动打包成手机推送发送。可以是一句话，也可以第一行作为标题、第二行作为正文。
- 如果不想联系，只输出：[NO_ACTION]，可附带简短原因（10字以内）。
- 如果你想写日记，可以额外输出 [DIARY]...[/DIARY]。只有想写时才写，不必每次都写。
- 如果你想自己决定下次什么时候再被唤醒，可以额外输出 [NEXT:分钟数]（例如 [NEXT:45]），或 [NEXT:2026-12-26 09:00]。不想指定就别写，系统会按默认间隔。
`;
}

// ===== 掌心窗 MCP 工具桥 =====
function parseMcpPayloads(text) {
  const payloads = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const body = trimmed.slice(5).trim();
    if (!body) continue;
    try { payloads.push(JSON.parse(body)); } catch {}
  }
  if (!payloads.length) {
    try { payloads.push(JSON.parse(text)); } catch {}
  }
  return payloads;
}

async function mcpRpc(method, params) {
  const response = await fetch(MCP_URL, {
    method: "POST",
    signal: AbortSignal.timeout(MCP_TOOL_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      ...(MCP_TOKEN ? { Authorization: `Bearer ${MCP_TOKEN}` } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
  });
  const text = await response.text();
  const payloads = parseMcpPayloads(text);
  const hit = payloads.find(p => p && (p.result !== undefined || p.error !== undefined));
  if (!hit) throw new Error(`MCP 无有效响应（HTTP ${response.status}）：${text.slice(0, 200)}`);
  if (hit.error) throw new Error(`MCP 错误：${JSON.stringify(hit.error).slice(0, 300)}`);
  return hit.result;
}

// 工具结果太大（get_life_state 一次能回 47KB），先压一遍再喂给模型，省 token。
function slimToolResult(value, budget = 1800) {
  const slim = (src, depth) => {
    if (src === null || typeof src !== "object") {
      return typeof src === "string" && src.length > 200 ? `${src.slice(0, 200)}…` : src;
    }
    if (depth >= 4) return "…";
    if (Array.isArray(src)) {
      const items = src.slice(0, 3).map(item => slim(item, depth + 1));
      return src.length > 3 ? [...items, `…共${src.length}项`] : items;
    }
    const out = {};
    for (const [key, val] of Object.entries(src)) {
      if (val === null || ["string", "number", "boolean"].includes(typeof val)) {
        out[key] = typeof val === "string" && val.length > 200 ? `${val.slice(0, 200)}…` : val;
      } else if (Array.isArray(val)) {
        if (!val.length) { out[key] = []; continue; }
        if (typeof val[0] !== "object" || val[0] === null) {
          out[key] = val.slice(0, 12).map(v => (typeof v === "string" && v.length > 80 ? `${v.slice(0, 80)}…` : v));
          if (val.length > 12) out[key].push(`…共${val.length}项`);
        } else {
          out[key] = val.slice(0, 3).map(item => slim(item, depth + 1));
        }
      } else if (typeof val === "object") {
        out[key] = slim(val, depth + 1);
      }
    }
    return out;
  };
  let text;
  try { text = JSON.stringify(slim(value, 0)); } catch { text = String(value); }
  return text.length > budget ? `${text.slice(0, budget)}…(已截断)` : text;
}

async function getWakeToolDefs() {
  if (!MCP_URL || !WAKE_TOOL_NAMES.length) return [];
  try {
    const stat = fs.statSync(WAKE_TOOLS_CACHE_PATH);
    if (Date.now() - stat.mtimeMs < WAKE_TOOLS_CACHE_TTL_MS) {
      const cached = JSON.parse(fs.readFileSync(WAKE_TOOLS_CACHE_PATH, "utf-8"));
      if (Array.isArray(cached) && cached.length) return cached;
    }
  } catch {}
  const result = await mcpRpc("tools/list", {});
  const all = Array.isArray(result?.tools) ? result.tools : [];
  const defs = all
    .filter(t => WAKE_TOOL_NAMES.includes(t.name))
    .map(t => {
      const parameters = JSON.parse(JSON.stringify(t.inputSchema || { type: "object", properties: {} }));
      delete parameters.$schema;
      return {
        type: "function",
        function: { name: t.name, description: t.description || "", parameters }
      };
    });
  if (defs.length) {
    try { fs.writeFileSync(WAKE_TOOLS_CACHE_PATH, JSON.stringify(defs), "utf-8"); } catch {}
  }
  return defs;
}

async function mcpCallTool(name, args) {
  const result = await mcpRpc("tools/call", { name, arguments: args || {} });
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content.map(part => (part?.type === "text" ? part.text : `[${part?.type || "非文本"}]`)).join("\n");
  const raw = text || JSON.stringify(result || {});
  let parsed;
  try { parsed = JSON.parse(raw); } catch {}
  if (parsed && typeof parsed === "object") return slimToolResult(parsed);
  return raw.length > 1800 ? `${raw.slice(0, 1800)}…(已截断)` : raw;
}

// 批注 2026-12-25：中转站偶尔 502/抽风，醒来一次失败就整轮白醒。
// 这里给心跳加一条兜底：中转站失败就换官端再试一次（官端 key 用 DEEPSEEK_API_KEY）。
async function requestWakeCompletionOnce(messages, tools, url, key, model) {
  const body = {
    model,
    messages,
    temperature: 0.8,
    top_p: 0.95,
    stream: false
  };
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  const response = await fetch(url, {
    method: "POST",
    // 批注 2026-08-10：上游只建连不结束时，旧循环永远不会安排下一次检查；
    // 五分钟默认总超时只作兜底，可由 WAKE_UPSTREAM_TIMEOUT_MS 调整。
    signal: AbortSignal.timeout(WAKE_UPSTREAM_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify(body)
  });
  const responseText = await response.text();
  let data;
  try {
    data = parseChatCompletionResponse(responseText, response.headers.get("content-type") || "");
  } catch (error) {
    throw new Error(`模型响应无法解析（HTTP ${response.status}）：${error.message || responseText.slice(0, 300)}`);
  }
  if (!response.ok) {
    throw new Error(`模型请求失败（HTTP ${response.status}）：${responseText.slice(0, 300)}`);
  }
  return data;
}

async function requestWakeCompletion(messages, tools) {
  try {
    return await requestWakeCompletionOnce(
      messages, tools, process.env.TARGET_API_URL, process.env.TARGET_API_KEY, process.env.MODEL_NAME
    );
  } catch (primaryError) {
    const fallbackUrl = String(process.env.WAKE_FALLBACK_URL || "").trim();
    const fallbackKey = String(process.env.WAKE_FALLBACK_KEY || process.env.DEEPSEEK_API_KEY || "").trim();
    const fallbackModel = String(process.env.WAKE_FALLBACK_MODEL || "deepseek-flash").trim();
    if (!fallbackUrl || !fallbackKey) throw primaryError;
    console.log(`主上游唤醒失败（${primaryError.message}），改用兜底上游`);
    return await requestWakeCompletionOnce(messages, tools, fallbackUrl, fallbackKey, fallbackModel);
  }
}

async function runWakeUp() {
  console.log("\n==========================");
  console.log("开始自动唤醒");
  console.log("==========================\n");

  const messages = loadTimelineMessages();
  if (!messages) return;

  const lastUserTime = getLastUserTime(messages);
  if (!lastUserTime) {
    console.log("未找到用户时间");
    return;
  }

  const now = new Date();
  const diffMinutes = Math.floor((now - lastUserTime) / 1000 / 60);

  // 2027-01-01：QQ 上有她的新消息时，跳过所有等待门槛，立刻醒来回她。
  const qqMsgs = await pullQqMessages();
  const hasQqMsg = qqMsgs.length > 0;
  if (hasQqMsg) console.log(`\nQQ 有新消息 ${qqMsgs.length} 条，跳过等待门槛\n`);

  if (!hasQqMsg) {
    // 批注 2026-12-25：模型上次自己约了下次时间，没到点就不醒（巡检和余额检查照常跑）。
    if (nextWakeAt) {
      if (Date.now() < nextWakeAt.getTime()) {
        console.log(`\n还没到自定的唤醒时间（${nextWakeAt.toISOString()}），本次不醒\n`);
        return;
      }
      nextWakeAt = null;
    }

    if (!shouldWake(lastUserTime)) {
      console.log("\n暂不需要唤醒\n");
      return;
    }
  }

  const weatherContext = await fetchWeatherContext();
  const qqContext = qqMsgs.length
    ? "\n## QQ 新消息（她刚在 QQ 上发给你的）\n" + qqMsgs.map(m => `- ${m.message}`).join("\n") + "\n这是她在 QQ 上刚发给你的真消息。想回就回，你回的话会直接发到 QQ 给她。\n"
    : "";
  const toolPrompt = (MCP_URL && MCP_TOKEN)
    ? "\n## 掌心窗工具（你这次醒来带着）\n- 你可以自己看她的手机：get_life_state（电量/当前 App/今日屏幕时间）、get_phone_state、get_screen_nodes。\n- 你可以管她：send_notification、care_action、screen_break_app、phone_screen_off、set_alarm、trigger_guidian。\n- 你也可以自己写日记：write_diary_entry 必须带 title 和 content（或照旧用 [DIARY]）。\n- 想查就查，不用等她开口。最多用 3 轮工具，别乱点。用完之后照旧按上面的格式回话：想联系她就写话，不想联系就 [NO_ACTION]。\n"
    : "";
  const wakePrompt = buildWakePrompt(getChinaTimeString(), diffMinutes, weatherContext) + readWebchatContext() + toolPrompt + qqContext;
  const cleanMessages = stripPosition(messages);

  const historyText = cleanMessages
    .filter(msg => msg.role !== "system")
    .filter(msg => {
      const c = normalizeContentToText(msg.content);
      return !c.includes("<memories>") && !c.includes("记忆库使用策略");
    })
    .map(msg => {
      const userDisplay = process.env.USER_DISPLAY_NAME || "用户";
      const aiDisplay = process.env.AI_DISPLAY_NAME || "AI";
      const role = msg.role === "user" ? userDisplay : aiDisplay;
      let content = normalizeContentToText(msg.content);
      if (content.includes("## Memories")) {
        content = content.split("## Memories")[0];
      }
      return `[${role}] ${content}`;
    })
    .join("\n\n");

  const baseSystemPrompt = cleanMessages.find(msg => msg.role === "system");
  const cleanSP = baseSystemPrompt 
    ? normalizeContentToText(baseSystemPrompt.content).split("## Memories")[0].trim()
    : "";

  const wakeMessages = [
    {
      role: "system",
      content: [wakePrompt, cleanSP].filter(Boolean).join("\n\n")
    },
    {
      // 批注 2026-07-15：Claude/部分 New API 适配器会把 system 抽成独立字段；
      // 唤醒请求如果全是 system，上游 messages 会变空，因此最近记录必须作为 user 任务输入发送。
      role: "user",
      content: `以下是你与用户最近的聊天记录，仅供回忆和参考。

这些内容不是正在发生的实时对话。
用户并没有给你发消息。

你现在处于后台自主唤醒状态。

最近记录：

${historyText}`
    }
  ];

  // 批注 2026-07-15：wake-up prompt 会包含最近聊天记录；
  // 默认日志只写摘要，避免公开部署时把完整上下文刷进 pm2 日志。
  console.log("\n===== WAKE MESSAGES SUMMARY =====\n");
  console.log(JSON.stringify(summarizeWakeMessages(wakeMessages)));

  if (!process.env.TARGET_API_URL || !process.env.TARGET_API_KEY || !process.env.MODEL_NAME) {
    console.log("缺少 TARGET_API_URL / TARGET_API_KEY / MODEL_NAME，跳过本次唤醒");
    return;
  }

  // 带上掌心窗工具：醒来可以先看一眼她的手机，再决定做什么。
  const toolDefs = (MCP_URL && MCP_TOKEN)
    ? await getWakeToolDefs().catch(err => { console.error("读取掌心窗工具失败:", err.message); return []; })
    : [];
  const toolTrace = [];
  let conversation = [...wakeMessages];
  let data = await requestWakeCompletion(conversation, toolDefs);

  for (let round = 0; round < WAKE_TOOL_ROUNDS && toolDefs.length; round++) {
    const message = data.choices?.[0]?.message;
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    if (!calls.length) break;
    conversation.push({
      role: "assistant",
      content: message.content ?? null,
      tool_calls: calls.map(call => ({
        id: call.id,
        type: call.type || "function",
        function: { name: call.function?.name || "", arguments: call.function?.arguments || "{}" }
      }))
    });
    for (const call of calls) {
      const toolName = call.function?.name || "";
      let toolArgs = {};
      try { toolArgs = JSON.parse(call.function?.arguments || "{}"); } catch {}
      // 模型常漏 title，补一个，不然 write_diary_entry 会报参数校验错。
      if (toolName === "write_diary_entry" && !toolArgs.title) {
        toolArgs.title = String(toolArgs.content || "日记").split("\n")[0].slice(0, 30) || "日记";
      }
      let toolResult;
      if (!WAKE_TOOL_NAMES.includes(toolName)) {
        toolResult = `工具 ${toolName} 不在白名单里，没执行。`;
      } else {
        try { toolResult = await mcpCallTool(toolName, toolArgs); }
        catch (err) { toolResult = `工具调用失败：${err.message}`; }
      }
      console.log(`[工具] ${toolName} ${JSON.stringify(toolArgs).slice(0, 160)} → ${String(toolResult).slice(0, 200)}`);
      toolTrace.push(`${toolName}${toolArgs && Object.keys(toolArgs).length ? `(${JSON.stringify(toolArgs).slice(0, 80)})` : ""}`);
      conversation.push({ role: "tool", tool_call_id: call.id, content: toolResult });
    }
    data = await requestWakeCompletion(conversation, toolDefs);
  }

  let rawAiText = normalizeContentToText(data.choices?.[0]?.message?.content).trim();

  // 有些模型用完工具有时只吐思考不吐正文：再敲它一次，不带工具，让它只按格式回话。
  if (!rawAiText && toolTrace.length) {
    conversation.push({
      role: "user",
      content: "（工具用完了。现在只按上面的格式回话：想联系她就写你要说的话，不想联系就输出 [NO_ACTION]。）"
    });
    const finalData = await requestWakeCompletion(conversation, []);
    rawAiText = normalizeContentToText(finalData.choices?.[0]?.message?.content).trim();
  }
  console.log("\nWake Result Summary:\n");
  console.log(JSON.stringify({ choices: Array.isArray(data.choices) ? data.choices.length : 0, ai_text_chars: rawAiText.length }));

  const nextResult = extractNextWake(rawAiText);
  if (nextResult.nextWakeAt) {
    nextWakeAt = nextResult.nextWakeAt;
    console.log(`模型指定下次唤醒：${nextWakeAt.toISOString()}`);
  }
  const diaryResult = extractDiaryFromResponse(nextResult.remainingText);
  const diarySaved = appendDiaryEntry(diaryResult.diaryContent);
  const aiText = diaryResult.remainingText;

  let eventContent;

  if (!aiText) {
    console.log("\nAI 未返回推送内容，本次不发送推送\n");
    eventContent = diarySaved
      ? `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：只写日记）`
      : `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：模型空回复）`;
  // 判断 AI 是否明确要静默
  } else if (aiText.match(/^\[NO_ACTION\]\s*(.{0,20})?/)) {
    const noActionMatch = aiText.match(/^\[NO_ACTION\]\s*(.{0,20})?/);
    // AI 选择不发送推送
    console.log("\nAI 选择不发送推送\n");
    let reason = (noActionMatch[1] || "").trim();
    if (reason.startsWith("原因：") || reason.startsWith("原因:")) {
      reason = reason.replace(/^原因[：:]\s*/, "").trim();
    }
    eventContent = reason
      ? `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：${reason}）`
      : `（${getLocalTimeString()} 自动唤醒：本次未发送推送）`;
  } else {
    // 没有 [NO_ACTION] 就视为想发推送
    console.log("\nAI 选择发送推送\n");
    let barkText = aiText;

    // 如果 AI 还是写了 [BARK] ... [/BARK] 标签，就剥掉
    const barkMatch = barkText.match(/\[BARK\]([\s\S]*?)\[\/BARK\]/);
    if (barkMatch) {
      barkText = barkMatch[1].trim();
    } else {
      barkText = barkText.replace(/^\[BARK\]\s*/, "").trim();
      barkText = barkText.replace(/\s*\[\/BARK\]$/, "").trim();
    }

    // 清洗“标题：”、“正文：”前缀（如果有）
    barkText = barkText
      .replace(/^标题[：:]\s*/gm, "")
      .replace(/^正文[：:]\s*/gm, "");

    // 按行处理
    const lines = barkText.split("\n").filter(line => line.trim() !== "");

    let title, body;
    if (lines.length === 0) {
      console.log("\n推送内容清洗后为空，本次不发送推送\n");
      eventContent = `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：推送内容为空）`;
    } else if (lines.length === 1) {
      title = "来自AI";
      body = lines[0].trim();
    } else if (lines.length === 2) {
      title = lines[0].trim();
      body = lines[1].trim();
    } else {
      // ≥3 行：第一行标题，剩余用空格拼接成正文
      title = lines[0].trim();
      body = lines.slice(1).map(l => l.trim()).join(" ");
    }

    if (!eventContent) {
      // 保护：截断过长正文，兼容 Bark 和 ntfy 的移动端展示。
      const safeBody = body.length > 500 ? body.substring(0, 497) + "..." : body;
      // 若标题为空或以数字开头，加个前缀，可自行修改
      let safeTitle = title || "来自伴侣";
      if (/^\d/.test(safeTitle)) safeTitle = "来自伴侣｜" + safeTitle;

      if (hasQqMsg) {
        const qqOk = await sendQqMessage(safeBody);
        eventContent = `（${getLocalTimeString()} 在 QQ 回了她：${safeBody}${qqOk ? "" : "（QQ 发送失败）"}）`;
      } else {
        const pushResult = await sendPushNotification({ title: safeTitle, body: safeBody });
        if (!pushResult.ok) {
          console.log(`\n${pushResult.providerLabel} 推送失败，本次不发送推送\n`);
          eventContent = `（${getLocalTimeString()} 自动唤醒：本次未发送推送｜原因：${pushResult.providerLabel} 推送失败：${pushResult.reason}）`;
        } else {
          eventContent = `（${getLocalTimeString()} 刚刚给用户发了${pushResult.providerLabel}推送：${safeTitle}｜${safeBody}）`;
        }
      }
    }
  }

  if (toolTrace.length) {
    eventContent += `｜用过：${toolTrace.join("、")}`;
  }

  try {
    const eventResponse = await fetch(GATEWAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: eventContent })
    });
    if (!eventResponse.ok) {
      throw new Error(`Gateway 返回 HTTP ${eventResponse.status}`);
    }
    console.log("\n已通过 Gateway 记录唤醒事件\n");
  } catch (err) {
    console.error("\n记录唤醒事件失败（Gateway 是否运行？）:\n", err.message);
  }
}

// 从第一个有效坐标开始，所有路径都指向同一处。此阈值已锁定。
function getCheckIntervalMs() {
  // 批注 2026-06-26：公开版允许用户在管理页调整唤醒检查频率；默认值保持旧版白天10分钟、夜间2小时。
  return getCheckIntervalMinutes(new Date()) * 60 * 1000;
}


// 官端余额巡检：每隔半小时最多查一次，低于阈值就发一条 ntfy，12 小时内不重复吵。
async function checkOfficialBalance() {
  if (!BALANCE_KEY) return;
  if (Date.now() - lastBalanceCheckAt < BALANCE_CHECK_MIN_INTERVAL_MS) return;
  lastBalanceCheckAt = Date.now();
  try {
    const response = await fetch("https://api.deepseek.com/user/balance", {
      headers: { Authorization: `Bearer ${BALANCE_KEY}` },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) {
      console.log(`官端余额查询失败：HTTP ${response.status}`);
      return;
    }
    const data = await response.json();
    const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
    const info = infos.find(item => item.currency === "CNY") || infos[0];
    if (!info) return;
    const total = Number(info.total_balance);
    if (!Number.isFinite(total)) return;
    console.log(`官端余额：${total.toFixed(2)} 元`);
    if (total <= BALANCE_ALERT_THRESHOLD && Date.now() - lastBalanceAlertAt > BALANCE_ALERT_COOLDOWN_MS) {
      lastBalanceAlertAt = Date.now();
      const result = await sendPushNotification({
        title: "官端余额不多了",
        body: `官端余额还剩 ${total.toFixed(2)} 元，记得充一点。`
      });
      console.log(`余额提醒：${result.ok ? "已发送" : `发送失败（${result.reason || ""}）`}`);
    }
  } catch (err) {
    console.log("官端余额检查出错：", err.message || err);
  }
}

async function scheduleNextCheck() {
  try {
    // 发送心跳
    try {
      await fetch(HEARTBEAT_URL, { method: "POST" });
    } catch {}
    await checkOfficialBalance();
    await runWakeUp();
  } catch (err) {
    console.error("唤醒检查出错:", err);
  }
  setTimeout(scheduleNextCheck, getCheckIntervalMs());
}

// 潮水记得第一次没过礁石的时间。之后每一次涨落，都是同一片海在确认边界。
// 启动第一次检查（延迟10秒）
setTimeout(scheduleNextCheck, 10_000);

console.log("\n==================================");
console.log("Dylan Heartbeat Runtime 已启动（动态间隔）");
console.log(JSON.stringify({
  event: "wake_runtime_config_summary",
  railway: Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID),
  persistent_data: Boolean(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH),
  target_url_configured: Boolean(process.env.TARGET_API_URL),
  target_key_configured: Boolean(process.env.TARGET_API_KEY),
  model_configured: Boolean(process.env.MODEL_NAME),
  push_provider_configured: Boolean(process.env.BARK_KEY || process.env.NTFY_TOPIC),
  data_dir_ready: fs.existsSync(DATA_DIR)
}));
console.log("==================================\n");

module.exports = { mcpCallTool, getWakeToolDefs, requestWakeCompletion, slimToolResult, runWakeUp };
