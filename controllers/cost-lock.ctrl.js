// MẬT KHẨU XEM GIÁ VỐN (riêng với mật khẩu vào app: nhân viên biết mật khẩu vào app vẫn không xem được giá vốn)
// Lưu dạng băm scrypt trong lan-config.json, mục "cost_lock": { salt, hash, reveal_minutes }
// (cùng cách với app-lock.ctrl.js). Giá vốn trên màn hình bị làm mờ, nhập đúng mật khẩu thì hiện trong reveal_minutes phút.
// Quên mật khẩu: trên máy chủ xóa mục "cost_lock" trong lan-config.json rồi khởi động lại server -> đặt mật khẩu mới.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const db = require("../config/db");

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const DEFAULT_REVEAL = 2;
const REVEAL_CHOICES = [1, 2, 5, 10, 30];

const lockConf = () => db.getConfig().cost_lock || null;

function saveLockConf(conf) {
  const config = db.getConfig();
  config.cost_lock = conf;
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

const validPass = (p) => typeof p === "string" && p.length >= 4 && p.length <= 64;
const cleanReveal = (v) => (REVEAL_CHOICES.includes(Number(v)) ? Number(v) : undefined);
const revealOf = (c) => cleanReveal(c?.reveal_minutes) ?? DEFAULT_REVEAL;

function setPassword(password, reveal) {
  const salt = crypto.randomBytes(16).toString("hex");
  saveLockConf({ salt, hash: hashOf(password, salt), reveal_minutes: reveal ?? revealOf(lockConf()) });
}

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
const tooMany = (res, wait) => res.status(429).json({ error: `Sai quá nhiều lần. Thử lại sau ${wait} phút.` });
const writeFailed = (res, err) => res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });

exports.status = (req, res) => {
  const c = lockConf();
  res.json({ has_password: !!c?.hash, reveal_minutes: revealOf(c) });
};

/** Đặt mật khẩu lần đầu (chỉ khi chưa có) */
exports.setup = (req, res) => {
  if (lockConf()?.hash) return res.status(409).json({ error: "Đã có mật khẩu xem giá vốn. Đổi trong Cài đặt." });
  const { password, reveal_minutes } = req.body || {};
  if (!validPass(password)) return res.status(400).json({ error: "Mật khẩu cần từ 4 đến 64 ký tự." });
  try {
    setPassword(password, cleanReveal(reveal_minutes));
    res.json({ ok: true, reveal_minutes: revealOf(lockConf()) });
  } catch (err) {
    writeFailed(res, err);
  }
};

exports.unlock = (req, res) => {
  const ip = req.socket.remoteAddress;
  const wait = blocked(ip);
  if (wait) return tooMany(res, wait);
  if (!lockConf()?.hash) return res.status(409).json({ error: "Chưa đặt mật khẩu xem giá vốn.", need_setup: true });
  if (verify(req.body?.password)) {
    failures.delete(ip);
    return res.json({ ok: true, reveal_minutes: revealOf(lockConf()) });
  }
  const left = fail(ip);
  res.status(403).json({ error: left > 0 ? `Sai mật khẩu. Còn ${left} lần thử.` : "Sai mật khẩu. Đã khóa 5 phút." });
};

/** Đổi mật khẩu và/hoặc thời gian hiện: cần mật khẩu hiện tại */
exports.change = (req, res) => {
  const ip = req.socket.remoteAddress;
  const wait = blocked(ip);
  if (wait) return tooMany(res, wait);
  const { password, new_password, reveal_minutes } = req.body || {};
  if (!lockConf()?.hash) return res.status(409).json({ error: "Chưa đặt mật khẩu xem giá vốn.", need_setup: true });
  if (!verify(password)) {
    fail(ip);
    return res.status(403).json({ error: "Mật khẩu hiện tại không đúng." });
  }
  failures.delete(ip);
  try {
    const reveal = cleanReveal(reveal_minutes);
    if (new_password !== undefined && new_password !== "") {
      if (!validPass(new_password)) return res.status(400).json({ error: "Mật khẩu mới cần từ 4 đến 64 ký tự." });
      setPassword(new_password, reveal);
    } else if (reveal !== undefined) {
      saveLockConf({ ...lockConf(), reveal_minutes: reveal });
    }
    res.json({ ok: true, reveal_minutes: revealOf(lockConf()) });
  } catch (err) {
    writeFailed(res, err);
  }
};
