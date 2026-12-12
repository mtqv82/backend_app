// Xác thực truy cập API & Socket.IO
//
// - Chính máy chủ (127.0.0.1 hoặc IP của máy chủ): luôn được phép, không cần mã.
// - PC khác trong LAN: gửi header X-QV-Auth = pc_key (xem trong Cài đặt trên máy chủ).
// - Điện thoại: đăng nhập bằng mobile_pin -> nhận token, chỉ dùng được API bảo hành.
//
// Mã được lưu trong lan-config.json (mục "auth"), tự sinh nếu chưa có.

const crypto = require("crypto");
const os = require("os");
const fs = require("fs");
const path = require("path");
const db = require("../config/db");

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const HEADER = "x-qv-auth";

function ensureAuthConfig() {
  const config = db.getConfig();
  let changed = false;
  config.auth = config.auth || {};
  if (!config.auth.pc_key) {
    config.auth.pc_key = crypto.randomBytes(12).toString("hex");
    changed = true;
  }
  if (!config.auth.mobile_pin) {
    config.auth.mobile_pin = String(crypto.randomInt(100000, 1000000));
    changed = true;
  }
  if (changed) {
    try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
      console.log("[Auth] Đã tạo mã kết nối PC & PIN mobile mới trong lan-config.json");
    } catch (err) {
      console.error("[Auth] Không ghi được lan-config.json:", err.message);
    }
  }
  return config.auth;
}

const auth = ensureAuthConfig();

const mobileToken = () =>
  crypto.createHmac("sha256", auth.pc_key).update(`mobile:${auth.mobile_pin}`).digest("hex");

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Request đến từ chính máy chủ: 127.0.0.1 hoặc bất kỳ IP nào của máy chủ
// (vd. máy chủ tự gọi http://192.168.1.186:3456). Đọc lại mỗi lần vì IP có thể đổi.
function isLoopback(ip = "") {
  const addr = String(ip).replace(/^::ffff:/, "");
  if (addr === "127.0.0.1" || addr === "::1") return true;
  return Object.values(os.networkInterfaces())
    .flat()
    .some((i) => i && i.address === addr);
}

/** "pc" | "mobile" | null */
function resolveRole(ip, credential) {
  if (isLoopback(ip)) return "pc";
  if (safeEqual(credential, auth.pc_key)) return "pc";
  if (safeEqual(credential, mobileToken())) return "mobile";
  return null;
}

// Điện thoại chỉ được: xem phiếu BH, sửa nội dung phiếu, tải ảnh.
function mobileAllowed(method, apiPath) {
  if (!apiPath.startsWith("/warranties")) return false;
  if (method === "GET") return true;
  if (method === "PUT" && /^\/warranties\/[^/]+\/?$/.test(apiPath)) return true;
  if (method === "POST" && apiPath === "/warranties/upload-image") return true;
  return false;
}

// ---- Chống dò PIN: 5 lần sai / IP -> khóa 5 phút ----
const failures = new Map();
const MAX_FAIL = 5;
const LOCK_MS = 5 * 60 * 1000;

function mobileLogin(req, res) {
  const ip = req.socket.remoteAddress;
  const rec = failures.get(ip);
  if (rec && rec.count >= MAX_FAIL && Date.now() - rec.at < LOCK_MS) {
    return res.status(429).json({ ok: false, error: "Sai quá nhiều lần, thử lại sau 5 phút." });
  }
  if (safeEqual(req.body?.pin, auth.mobile_pin)) {
    failures.delete(ip);
    return res.json({ ok: true, token: mobileToken() });
  }
  const count = rec && Date.now() - rec.at < LOCK_MS ? rec.count + 1 : 1;
  failures.set(ip, { count, at: Date.now() });
  return res.status(401).json({ ok: false, error: "Mã PIN không đúng." });
}

/** Mount tại /api (sau route đăng nhập). */
// Thẻ <video>/<img>/link tải không gửi được header -> riêng xem/tải file video nhận mã qua ?qv_auth=
// (gồm bản xem trước từng cảnh + bản nháp của video làm theo mẫu)
const MEDIA_GET = /^\/video\/(?:(?:file|preview|thumb|frame)\/|projects\/\d+\/(?:slots\/\d+\/preview|draft)$)/;

function requireApiAuth(req, res, next) {
  const cred = req.get(HEADER) || (req.method === "GET" && MEDIA_GET.test(req.path) ? String(req.query.qv_auth || "") : "");
  const role = resolveRole(req.socket.remoteAddress, cred);
  if (role === "pc") return next();
  if (role === "mobile" && mobileAllowed(req.method, req.path)) return next();
  return res
    .status(role ? 403 : 401)
    .json({ ok: false, error: role ? "Không có quyền." : "Chưa xác thực. Nhập mã kết nối trong Cài đặt." });
}

/** Ảnh trong /uploads: thẻ <img> không gửi được header -> nhận mã qua ?qv_auth= (hoặc header).
 *  Điện thoại chỉ xem được ảnh bảo hành. Chính máy chủ không cần mã. */
function requireUploadAuth(req, res, next) {
  const cred = req.get(HEADER) || String(req.query.qv_auth || "");
  const role = resolveRole(req.socket.remoteAddress, cred);
  if (role === "pc") return next();
  if (role === "mobile" && req.path.startsWith("/warranties/")) return next();
  return res.status(role ? 403 : 401).send(role ? "Không có quyền." : "Chưa xác thực.");
}

/** Thông tin mã — chỉ trả cho chính máy chủ để admin xem/chia sẻ. */
function authInfo(req, res) {
  if (!isLoopback(req.socket.remoteAddress)) {
    return res.status(403).json({ ok: false, error: "Chỉ xem được trên máy chủ." });
  }
  res.json({ ok: true, pc_key: auth.pc_key, mobile_pin: auth.mobile_pin });
}

function socketAuth(socket, next) {
  const ip = socket.handshake.address;
  const cred = socket.handshake.auth?.key || socket.handshake.headers[HEADER];
  if (resolveRole(ip, cred)) return next();
  next(new Error("unauthorized"));
}

module.exports = { mobileLogin, requireApiAuth, requireUploadAuth, authInfo, socketAuth, isLoopback };
