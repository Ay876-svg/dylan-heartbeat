const fs = require("fs");
const path = require("path");

const NTFY = (process.env.NTFY_SERVER_URL || "https://ntfy.sh").replace(/\/+$/, "");
const QQ_IN = process.env.QQ_IN_TOPIC || "ycm_qq_in_7h92kx5w";
const QQ_OUT = process.env.QQ_OUT_TOPIC || "ycm_qq_out_7h92kx5w";
const CURSOR_FILE = path.join(process.env.DATA_DIR || __dirname, "qq_cursor.json");

function readCursor() {
  try { return JSON.parse(fs.readFileSync(CURSOR_FILE, "utf8")); } catch { return { lastTime: 0 }; }
}
function writeCursor(c) {
  try { fs.writeFileSync(CURSOR_FILE, JSON.stringify(c)); } catch {}
}

async function pullQqMessages() {
  const cursor = readCursor();
  try {
    const res = await fetch(`${NTFY}/${QQ_IN}/json?poll=1&since=${Math.max(0, cursor.lastTime)}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return [];
    const text = await res.text();
    const out = [];
    let maxTime = cursor.lastTime;
    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      let ev;
      try { ev = JSON.parse(s); } catch { continue; }
      if (ev.event !== "message") continue;
      if (ev.time <= cursor.lastTime) continue;
      out.push({ time: ev.time, message: ev.message });
      if (ev.time > maxTime) maxTime = ev.time;
    }
    if (maxTime > cursor.lastTime) writeCursor({ lastTime: maxTime });
    return out;
  } catch (e) {
    console.error("拉 QQ 消息失败:", e.message);
    return [];
  }
}

async function sendQqMessage(text) {
  if (!text) return false;
  try {
    const res = await fetch(`${NTFY}/${QQ_OUT}`, { method: "POST", body: text, signal: AbortSignal.timeout(15000) });
    return res.ok;
  } catch (e) {
    console.error("发 QQ 消息失败:", e.message);
    return false;
  }
}

module.exports = { pullQqMessages, sendQqMessage };
