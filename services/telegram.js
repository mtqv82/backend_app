// Gửi tin nhắn Telegram (bot của cửa hàng) — dùng cho báo lỗi (services/error-report.js).
// Cấu hình trong lan-config.json, mục "telegram": { token, chat_id, enabled, send_4xx, commands, owners }
// - commands: cho ra lệnh từ Telegram (services/telegram-bot.js). owners: ID Telegram của chủ cửa hàng.
// - token: lấy từ @BotFather. chat_id: nhóm / người nhận (tìm tự động bằng detectChats()).
// - Mất mạng internet: tin được giữ lại (tối đa MAX_QUEUE) và gửi bù mỗi RETRY_MS.
const fs = require("fs");
const path = require("path");
const db = require("../config/db");

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const API = "https://api.telegram.org";
const MAX_LEN = 4000; // Telegram cho tối đa 4096 ký tự / tin
const MAX_QUEUE = 100;
const RETRY_MS = 60 * 1000;

const queue = []; // tin chưa gửi được: { text, tries }
let timer = null;
let sending = false;
let lastError = "";

function conf() {
  const c = db.getConfig().telegram || {};
  return {
    token: String(c.token || ""),
    chat_id: String(c.chat_id || ""),
    enabled: c.enabled !== false,
    send_4xx: c.send_4xx !== false,
    commands: c.commands === true,
    pm2_logs: c.pm2_logs !== false,
    pm2_out: c.pm2_out !== false,
    owners: Array.isArray(c.owners) ? c.owners.map(String).filter((x) => /^\d{3,20}$/.test(x)) : [],
  };
}

/** Đã đủ token + nơi nhận và đang bật */
const ready = () => {
  const c = conf();
  return !!(c.enabled && c.token && c.chat_id);
};

function saveConf(patch) {
  const config = db.getConfig();
  config.telegram = { ...conf(), ...patch };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
  return conf();
}

/** Token che bớt để hiện trên giao diện: 123456:AB…yz */
function maskToken(t) {
  if (!t) return "";
  const [id, secret = ""] = t.split(":");
  return `${id}:${secret.slice(0, 2)}…${secret.slice(-2)}`;
}

async function call(method, body, token = conf().token, timeoutMs = 15000) {
  if (!token) throw new Error("Chưa nhập token bot Telegram.");
  let res;
  try {
    res = await fetch(`${API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw Object.assign(new Error("Không kết nối được Telegram (máy chủ mất mạng internet?)."), { offline: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    const msg = data.description || `Telegram báo lỗi ${res.status}`;
    if (res.status === 401 || res.status === 404) throw new Error("Token bot không đúng.");
    if (res.status === 409) throw Object.assign(new Error(msg), { conflict: true });
    if (/chat not found/i.test(msg)) throw new Error("Không tìm thấy nhóm / người nhận (chat ID sai hoặc bot chưa được thêm vào nhóm).");
    throw new Error(msg);
  }
  return data.result;
}

const cut = (text) => (text.length > MAX_LEN ? `${text.slice(0, MAX_LEN - 20)}\n…(cắt bớt)` : text);

async function sendNow(text, c = conf()) {
  await call("sendMessage", { chat_id: c.chat_id, text: cut(text), disable_web_page_preview: true }, c.token);
}

function schedule() {
  if (timer || !queue.length) return;
  timer = setTimeout(() => {
    timer = null;
    flush();
  }, RETRY_MS);
  timer.unref?.();
}

async function flush() {
  if (sending) return;
  sending = true;
  try {
    while (queue.length && ready()) {
      try {
        await sendNow(queue[0].text);
        queue.shift();
        lastError = "";
      } catch (e) {
        lastError = e.message;
        // Lỗi không phải do mất mạng (token sai, chat sai...) -> bỏ tin này, tránh kẹt hàng đợi mãi
        if (!e.offline || ++queue[0].tries > 60) queue.shift();
        if (e.offline) break;
      }
    }
  } finally {
    sending = false;
    schedule();
  }
}

/** Gửi nền, không bao giờ ném lỗi ra ngoài (báo lỗi không được làm hỏng việc chính) */
function send(text) {
  if (!ready()) return;
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push({ text: String(text), tries: 0 });
  flush();
}

// Bot đang nhận lệnh (telegram-bot.js) thì nó giữ getUpdates: lấy danh sách nhóm từ bot, không gọi chồng
let chatSource = null;
const setChatSource = (fn) => (chatSource = fn);

/** Danh sách nhóm / người vừa nhắn cho bot (để chọn chat ID khỏi tra tay) */
async function detectChats(token = conf().token) {
  if (chatSource && token === conf().token) {
    const list = chatSource();
    if (list) return list;
  }
  const updates = await call("getUpdates", { allowed_updates: ["message", "my_chat_member"] }, token);
  const chats = new Map();
  for (const u of updates || []) {
    const chat = u.message?.chat || u.my_chat_member?.chat;
    if (!chat) continue;
    const name = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || String(chat.id);
    chats.set(String(chat.id), { id: String(chat.id), name, type: chat.type });
  }
  return [...chats.values()];
}

/** Kiểm tra token, trả tên bot */
async function botInfo(token) {
  const me = await call("getMe", {}, token);
  return { username: me.username, name: me.first_name };
}

const status = () => ({ ...conf(), token: maskToken(conf().token), has_token: !!conf().token, queued: queue.length, last_error: lastError });

module.exports = { send, sendNow, detectChats, botInfo, saveConf, conf, ready, status, call, cut, setChatSource };
