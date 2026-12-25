// MẬT KHẨU VÀO APP (khóa màn hình quản lý, tránh khách tự mở xem giá)
// Lưu dạng băm scrypt trong lan-config.json, mục "app_lock": { salt, hash, idle_minutes }.
// Quên mật khẩu: trên máy chủ xóa mục "app_lock" trong lan-config.json rồi khởi động lại server
// -> lần mở app tiếp theo sẽ cho đặt mật khẩu mới.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const db = require("../config/db");

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const DEFAULT_IDLE = 10;

function lockConf() {
  return db.getConfig().app_lock || null;
}

function saveLockConf(conf) {
  const config = db.getConfig();
  config.app_lock = conf;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

const hashOf = (password, salt) => crypto.scryptSync(String(password), salt, 32).toString("hex");

function verify(password) {
  const c = lockConf();
  if (!c?.hash || !c?.salt) return false;
  const a = Buffer.from(hashOf(password, c.salt), "hex");
  const b = Buffer.from(c.hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setPassword(password, idle) {
  const salt = crypto.randomBytes(16).toString("hex");
  const old = lockConf() || {};
  saveLockConf({ salt, hash: hashOf(password, salt), idle_minutes: idle ?? old.idle_minutes ?? DEFAULT_IDLE });
}

/** Đặt mật khẩu mới không cần mật khẩu cũ — chỉ cho lệnh /quenmk của chủ cửa hàng (services/telegram-bot.js) */
exports.resetPassword = (password) => {
  setPassword(password);
  failures.clear(); // đang bị khóa vì nhập sai thì mở luôn
};

const validPass = (p) => typeof p === "string" && p.length >= 4 && p.length <= 64;
const clampIdle = (v) => Math.min(Math.max(Math.round(Number(v) || 0), 0), 240);

// ---- Chống dò: 5 lần sai / IP -> khóa 5 phút ----
const failures = new Map();
const MAX_FAIL = 5;
const LOCK_MS = 5 * 60 * 1000;
function blocked(ip) {
  const r = failures.get(ip);
  if (r && r.count >= MAX_FAIL && Date.now() - r.at < LOCK_MS) return Math.ceil((LOCK_MS - (Date.now() - r.at)) / 60000);
  return 0;
}
function fail(ip) {
  const r = failures.get(ip);
  const count = r && Date.now() - r.at < LOCK_MS ? r.count + 1 : 1;
  failures.set(ip, { count, at: Date.now() });
  return MAX_FAIL - count;
}

exports.status = (req, res) => {
  const c = lockConf();
  res.json({ has_password: !!c?.hash, idle_minutes: c?.idle_minutes ?? DEFAULT_IDLE });
};

/** Đặt mật khẩu lần đầu (chỉ khi chưa có) */
exports.setup = (req, res) => {
  if (lockConf()?.hash) return res.status(409).json({ error: "Đã có mật khẩu. Dùng mục Đổi mật khẩu trong Cài đặt." });
  const { password } = req.body || {};
  if (!validPass(password)) return res.status(400).json({ error: "Mật khẩu cần từ 4 đến 64 ký tự." });
  try {
    setPassword(password, DEFAULT_IDLE);
    res.json({ ok: true, message: "Đã đặt mật khẩu vào app" });
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};

exports.unlock = (req, res) => {
  const ip = req.socket.remoteAddress;
  const wait = blocked(ip);
  if (wait) return res.status(429).json({ error: `Sai quá nhiều lần. Thử lại sau ${wait} phút.` });
  if (!lockConf()?.hash) return res.json({ ok: true });
  if (verify(req.body?.password)) {
    failures.delete(ip);
    return res.json({ ok: true });
  }
  const left = fail(ip);
  res.status(403).json({ error: left > 0 ? `Sai mật khẩu. Còn ${left} lần thử.` : "Sai mật khẩu. Đã khóa 5 phút." });
};

/** Đổi mật khẩu và/hoặc thời gian tự khóa: cần mật khẩu hiện tại */
exports.change = (req, res) => {
  const ip = req.socket.remoteAddress;
  const wait = blocked(ip);
  if (wait) return res.status(429).json({ error: `Sai quá nhiều lần. Thử lại sau ${wait} phút.` });
  const { password, new_password, idle_minutes } = req.body || {};
  if (!verify(password)) {
    fail(ip);
    return res.status(403).json({ error: "Mật khẩu hiện tại không đúng." });
  }
  failures.delete(ip);
  try {
    if (new_password !== undefined && new_password !== "") {
      if (!validPass(new_password)) return res.status(400).json({ error: "Mật khẩu mới cần từ 4 đến 64 ký tự." });
      setPassword(new_password, idle_minutes !== undefined ? clampIdle(idle_minutes) : undefined);
    } else if (idle_minutes !== undefined) {
      saveLockConf({ ...lockConf(), idle_minutes: clampIdle(idle_minutes) });
    }
    res.json({ ok: true, message: "Đã lưu cài đặt mật khẩu", idle_minutes: lockConf().idle_minutes });
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};
