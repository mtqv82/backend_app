// Xác thực truy cập API & Socket.IO
//
// - Chính máy chủ (127.0.0.1 hoặc IP của máy chủ): luôn được phép, không cần mã.
// - PC khác trong LAN: mỗi máy một mã riêng (services/devices.js), gửi trong header X-QV-Auth.
//     Máy mới: tự tạo mã rồi xin kết nối (POST /api/auth/register). Kèm mã kết nối chung (pc_key) -> duyệt ngay,
//     không có -> chờ duyệt trong Cài đặt → Thiết bị.
//     Máy chưa cập nhật vẫn dùng được mã chung trực tiếp khi auth.allow_shared_key còn bật.
// - Điện thoại: nhập mobile_pin -> máy chủ cấp mã riêng, chỉ dùng được phần bảo hành.
// Yêu cầu bị từ chối: 401 { code: NO_CRED | UNKNOWN | SHARED_OFF } / 403 { code: DEVICE_PENDING | DEVICE_BLOCKED }
//
// Mã chung + PIN lưu trong lan-config.json (mục "auth"), tự sinh nếu chưa có.

const crypto = require("crypto");
const os = require("os");
const fs = require("fs");
const path = require("path");
const db = require("../config/db");
const devices = require("../services/devices");

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const HEADER = "x-qv-auth";
const VERSION_HEADER = "x-qv-version";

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

ensureAuthConfig();

// Request đến từ chính máy chủ: 127.0.0.1 hoặc bất kỳ IP nào của máy chủ
// (vd. máy chủ tự gọi http://192.168.1.186:3456). Đọc lại mỗi lần vì IP có thể đổi.
function isLoopback(ip = "") {
  const addr = String(ip).replace(/^::ffff:/, "");
  if (addr === "127.0.0.1" || addr === "::1") return true;
  return Object.values(os.networkInterfaces())
    .flat()
    .some((i) => i && i.address === addr);
}

// IP của yêu cầu (test thay được để giả máy khác trong LAN)
let ipOf = (req) => req.socket?.remoteAddress || "";
const _setIpResolver = (fn) => (ipOf = fn);
/** Yêu cầu gửi từ chính máy chủ */
const isLocalReq = (req) => isLoopback(ipOf(req));

// Điện thoại chỉ được: xem phiếu BH, sửa nội dung phiếu, tải ảnh; xem phiếu sửa chữa + thêm ảnh cho phiếu sửa.
function mobileAllowed(method, apiPath) {
  if (apiPath.startsWith("/repairs")) {
    if (method === "GET") return /^\/repairs(\/\d+)?\/?$/.test(apiPath);
    return method === "POST" && /^\/repairs\/\d+\/images\/?$/.test(apiPath);
  }
  if (!apiPath.startsWith("/warranties")) return false;
  if (method === "GET") return true;
  if (method === "PUT" && /^\/warranties\/[^/]+\/?$/.test(apiPath)) return true;
  if (method === "POST" && apiPath === "/warranties/upload-image") return true;
  return false;
}

const REJECT = {
  NO_CRED: [401, "Chưa xác thực. Nhập mã kết nối trong Cài đặt."],
  UNKNOWN: [401, "Mã của máy này không còn hiệu lực. Mở lại phần mềm để xin kết nối lại."],
  SHARED_OFF: [401, "Mã kết nối chung không còn dùng trực tiếp. Cập nhật phần mềm máy này để xin kết nối."],
  PENDING: [403, "Máy này đang chờ duyệt. Duyệt trong Cài đặt → Thiết bị trên máy đã kết nối."],
  BLOCKED: [403, "Máy này đã bị chặn."],
};
const CODE = { PENDING: "DEVICE_PENDING", BLOCKED: "DEVICE_BLOCKED" };

async function who(req, cred) {
  const ip = ipOf(req);
  return devices.resolve(ip, cred, { local: isLoopback(ip), version: req.get?.(VERSION_HEADER) });
}

function reject(res, code, json = true) {
  const [status, error] = REJECT[code] || REJECT.UNKNOWN;
  res.locals.qvAuthReject = true; // không báo Telegram (máy chờ duyệt hỏi lại liên tục)
  return json ? res.status(status).json({ ok: false, code: CODE[code] || code, error }) : res.status(status).send(error);
}

// ---- Chống dò PIN: 5 lần sai / IP -> khóa 5 phút ----
const failures = new Map();
const MAX_FAIL = 5;
const LOCK_MS = 5 * 60 * 1000;

async function mobileLogin(req, res) {
  const ip = String(ipOf(req)).replace(/^::ffff:/, "");
  const rec = failures.get(ip);
  if (rec && rec.count >= MAX_FAIL && Date.now() - rec.at < LOCK_MS) {
    return res.status(429).json({ ok: false, error: "Sai quá nhiều lần, thử lại sau 5 phút." });
  }
  if (devices.isPin(req.body?.pin)) {
    failures.delete(ip);
    try {
      const r = await devices.loginMobile({ uid: req.body?.device_uid, ip, ua: req.get("user-agent") });
      return res.json({ ok: true, token: r.token, name: r.name });
    } catch (e) {
      return res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  }
  const count = rec && Date.now() - rec.at < LOCK_MS ? rec.count + 1 : 1;
  failures.set(ip, { count, at: Date.now() });
  if (count === MAX_FAIL) devices.alertPinLocked(ip);
  return res.status(401).json({ ok: false, error: "Mã PIN không đúng." });
}

// ---- Xin kết nối (PC): chống gửi dồn dập 30 lần / 10 phút / IP ----
const regHits = new Map();
async function register(req, res) {
  const ip = String(ipOf(req)).replace(/^::ffff:/, "");
  const now = Date.now();
  const h = regHits.get(ip);
  const hit = h && now - h.at < 10 * 60 * 1000 ? { at: h.at, n: h.n + 1 } : { at: now, n: 1 };
  regHits.set(ip, hit);
  if (hit.n > 30) return res.status(429).json({ ok: false, error: "Xin kết nối quá nhiều lần, thử lại sau." });
  try {
    const b = req.body || {};
    const r = await devices.register({
      uid: b.device_uid,
      token: b.token,
      name: b.name,
      ip,
      ua: req.get("user-agent"),
      version: req.get(VERSION_HEADER),
      local: isLoopback(ip),
      sharedKey: b.shared_key,
    });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
}

/** Máy đang dùng mã nào, trạng thái gì (máy chờ duyệt hỏi lại để biết khi nào được vào) */
async function me(req, res) {
  try {
    const r = await who(req, req.get(HEADER));
    if (r.role) return res.json({ ok: true, status: "approved", role: r.role, name: r.device?.name, server: !!r.device?.server, legacy: !!r.device?.legacy });
    res.locals.qvAuthReject = true;
    const status = r.code === "PENDING" ? "pending" : r.code === "BLOCKED" ? "blocked" : "none";
    res.json({ ok: true, status, code: r.code, name: r.device?.name || null });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
}

/** Mount tại /api (sau route đăng nhập). */
// Thẻ <video>/<img>/link tải không gửi được header -> riêng xem/tải file video nhận mã qua ?qv_auth=
// (gồm bản xem trước từng cảnh + bản nháp của video làm theo mẫu)
const MEDIA_GET = /^\/video\/(?:(?:file|preview|thumb|frame|subs\/fontfile)\/|projects\/\d+\/(?:slots\/\d+\/preview|draft)$)/;

async function requireApiAuth(req, res, next) {
  try {
    const cred = req.get(HEADER) || (req.method === "GET" && MEDIA_GET.test(req.path) ? String(req.query.qv_auth || "") : "");
    const r = await who(req, cred);
    if (r.role) {
      req.qvDevice = r.device;
      devices.markSecure(r.device, ipOf(req), !!req.socket?.encrypted);
      if (r.role === "pc") return next();
      if (r.role === "mobile" && mobileAllowed(req.method, req.path)) return next();
      return res.status(403).json({ ok: false, error: "Không có quyền." });
    }
    return reject(res, r.code);
  } catch (e) {
    next(e);
  }
}

/** Ảnh trong /uploads: thẻ <img> không gửi được header -> nhận mã qua ?qv_auth= (hoặc header).
 *  Điện thoại chỉ xem được ảnh bảo hành. Chính máy chủ không cần mã. */
async function requireUploadAuth(req, res, next) {
  try {
    const r = await who(req, req.get(HEADER) || String(req.query.qv_auth || ""));
    if (r.role === "pc") return next();
    if (r.role === "mobile" && (req.path.startsWith("/warranties/") || req.path.startsWith("/repairs/"))) return next();
    if (r.role) return res.status(403).send("Không có quyền.");
    return reject(res, r.code, false);
  } catch (e) {
    next(e);
  }
}

/** Thông tin mã — chỉ trả cho chính máy chủ để admin xem/chia sẻ. */
function authInfo(req, res) {
  if (!isLoopback(ipOf(req))) {
    // Máy trạm hỏi để biết mình có phải máy chủ không (trang Cài đặt): từ chối là đúng, không báo lỗi lên Telegram
    res.locals.qvNoReport = true;
    return res.status(403).json({ ok: false, error: "Chỉ xem được trên máy chủ." });
  }
  const a = db.getConfig().auth || {};
  res.json({ ok: true, pc_key: a.pc_key, mobile_pin: a.mobile_pin, allow_shared_key: devices.allowShared(), https_only: devices.httpsOnly() });
}

async function socketAuth(socket, next) {
  try {
    const ip = socket.handshake.address;
    if (devices.httpsOnly() && !socket.handshake.secure && !isLoopback(ip)) return next(new Error("https_required"));
    const cred = socket.handshake.auth?.key || socket.handshake.headers[HEADER];
    const r = await devices.resolve(ip, cred, { local: isLoopback(ip), version: socket.handshake.auth?.v });
    if (!r.role) return next(new Error("unauthorized"));
    devices.attach(socket, r.device);
    next();
  } catch {
    next(new Error("unauthorized"));
  }
}

/**
 * Bật "chỉ HTTPS": kết nối thường từ máy khác bị từ chối (chính máy chủ vẫn được).
 * API -> 403 HTTPS_REQUIRED; mở trang -> chuyển sang https:// cùng địa chỉ.
 */
function requireHttps(req, res, next) {
  if (!devices.httpsOnly() || req.socket?.encrypted || isLoopback(ipOf(req))) return next();
  if (req.path === "/ca.crt") return next(); // điện thoại tải chứng chỉ qua http trước khi tin được https
  if (!require("../services/https-mux").state.enabled) return next(); // máy chủ không có HTTPS: không chặn (tránh khóa cả cửa hàng)
  if (req.path.startsWith("/api") || req.path.startsWith("/uploads") || req.path.startsWith("/socket.io")) {
    res.locals.qvAuthReject = true;
    return res.status(403).json({ ok: false, code: "HTTPS_REQUIRED", error: "Máy chủ chỉ nhận kết nối mã hóa (HTTPS). Cập nhật phần mềm máy này." });
  }
  if (req.method === "GET" && req.get("host")) return res.redirect(301, `https://${req.get("host")}${req.originalUrl}`);
  return res.status(403).send("Cần kết nối HTTPS.");
}

module.exports = { requireHttps, mobileLogin, register, me, requireApiAuth, requireUploadAuth, authInfo, socketAuth, isLoopback, isLocalReq, _setIpResolver };
