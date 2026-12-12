// THIẾT BỊ (mỗi máy một mã riêng) — dùng chung, chưa phân quyền: máy nào được duyệt đều dùng đủ chức năng.
// - PC: tự tạo mã riêng ("d1." + 64 ký tự) lần đầu mở app rồi xin kết nối (/api/auth/register).
//     Có mã kết nối chung (pc_key) hoặc gửi từ chính máy chủ -> được duyệt ngay. Không có -> chờ duyệt (Cài đặt → Thiết bị).
// - Điện thoại: nhập PIN -> máy chủ cấp mã riêng (đã duyệt).
// - Chặn / xóa từng máy: máy khác không bị ảnh hưởng. Máy bị chặn bị ngắt socket ngay.
// - Không dùng quá PC_IDLE_DAYS (PC: phải duyệt lại) / MOBILE_IDLE_DAYS (điện thoại: nhập lại PIN).
// - Mã chung (pc_key) dùng trực tiếp như trước (máy chưa cập nhật) khi auth.allow_shared_key còn bật.
// Máy chủ chỉ lưu mã băm (sha256), không lưu mã gốc.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const db = require("../config/db");
const telegram = require("./telegram");
const bell = (o) => require("./notify").notify({ ...o, type: "thiet-bi", link: "page-settings#st-sec-devices", telegram: false });

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const PC_IDLE_DAYS = 60;
const MOBILE_IDLE_DAYS = 30;
const TOUCH_MS = 60 * 1000; // ghi lần dùng cuối tối đa 1 lần / phút / máy
const DAY = 24 * 3600 * 1000;
const TOKEN_RE = /^d1\.[0-9a-f]{64}$/;
const UID_RE = /^[\w-]{8,64}$/;
const SERVER_DEVICE = Object.freeze({ id: 0, name: "Máy chủ", kind: "pc", status: "approved", server: true });

const DDL = `CREATE TABLE IF NOT EXISTS devices (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_uid VARCHAR(64) NOT NULL,
  name VARCHAR(100) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'pc',
  token_hash CHAR(64) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  app_version VARCHAR(20) NULL,
  last_ip VARCHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_at DATETIME NULL,
  last_seen_at DATETIME NULL,
  UNIQUE KEY uq_device_uid (device_uid),
  UNIQUE KEY uq_device_token (token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const sha = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
const newToken = () => `d1.${crypto.randomBytes(32).toString("hex")}`;
const cleanIp = (ip) => String(ip || "").replace(/^::ffff:/, "");
const ms = (d) => (d ? new Date(d).getTime() : 0);
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- Bộ nhớ đệm (bảng nhỏ: đọc hết 1 lần, ghi thì cập nhật luôn) ----------
const byId = new Map();
const byHash = new Map();
let loading = null;
let io = null;
const online = new Map(); // id -> số socket đang mở
const legacy = new Map(); // ip -> { ip, last_seen, version } máy còn dùng mã chung

function put(row) {
  const old = byId.get(row.id);
  if (old && old.token_hash !== row.token_hash) byHash.delete(old.token_hash);
  byId.set(row.id, row);
  byHash.set(row.token_hash, row);
}
function drop(id) {
  const old = byId.get(id);
  if (!old) return;
  byId.delete(id);
  byHash.delete(old.token_hash);
}

async function load() {
  await db.query(DDL);
  const [rows] = await db.query("SELECT * FROM devices");
  byId.clear();
  byHash.clear();
  rows.forEach(put);
}
/** Đọc bảng devices (tạo bảng nếu chưa có) — gọi trước mọi thao tác */
function ready() {
  if (!loading) loading = load().catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}
/** Test: đọc lại từ đầu */
function _reset() {
  loading = null;
  byId.clear();
  byHash.clear();
  online.clear();
  legacy.clear();
  fails.clear();
  blockedAlerts.clear();
}

const setIo = (x) => (io = x);
let changeTimer = null;
function changed() {
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = null;
    io?.emit("devices:changed", {});
  }, 300);
  changeTimer.unref?.();
}

// ---------- Mã chung / cấu hình ----------
const authConf = () => db.getConfig().auth || {};
const allowShared = () => authConf().allow_shared_key !== false;
let writeConfig = () => fs.writeFileSync(CONFIG_PATH, JSON.stringify(db.getConfig(), null, 2), "utf8");
/** Test: ghi cấu hình vào chỗ khác (không đụng lan-config.json thật) */
const _setConfigWriter = (fn) => (writeConfig = fn);
function setAllowShared(on) {
  const config = db.getConfig();
  config.auth = { ...(config.auth || {}), allow_shared_key: !!on };
  writeConfig();
}
// HTTPS (đợt 4): máy nào đang kết nối có mã hóa; bật "chỉ HTTPS" thì máy kết nối thường (trừ chính máy chủ) bị từ chối
const httpsOnly = () => authConf().https_only === true;
function setHttpsOnly(on) {
  const config = db.getConfig();
  config.auth = { ...(config.auth || {}), https_only: !!on };
  writeConfig();
}
const secureById = new Map(); // id thiết bị -> lần gọi gần nhất có mã hóa không
function markSecure(device, ip, secure) {
  if (!device || device.server) return;
  if (device.id) {
    if (secureById.get(device.id) !== secure) {
      secureById.set(device.id, secure);
      changed();
    }
  } else if (device.legacy && legacy.has(ip)) legacy.get(ip).secure = secure;
}

/** Đổi mã kết nối chung / PIN điện thoại (máy đã duyệt không bị ảnh hưởng) */
function rotate(what) {
  const config = db.getConfig();
  config.auth = config.auth || {};
  if (what === "pin") config.auth.mobile_pin = String(crypto.randomInt(100000, 1000000));
  else config.auth.pc_key = crypto.randomBytes(12).toString("hex");
  writeConfig();
  return { pc_key: config.auth.pc_key, mobile_pin: config.auth.mobile_pin };
}
const isSharedKey = (cred) => safeEqual(cred, authConf().pc_key);
const isPin = (pin) => safeEqual(pin, authConf().mobile_pin);
const isOldMobileToken = (cred) =>
  /^[0-9a-f]{64}$/.test(cred) &&
  safeEqual(cred, crypto.createHmac("sha256", String(authConf().pc_key || "")).update(`mobile:${authConf().mobile_pin}`).digest("hex"));

// ---------- Cảnh báo (Telegram + các máy đang mở app) ----------
const p2 = (n) => String(n).padStart(2, "0");
const nowText = () => {
  const d = new Date();
  return `${p2(d.getHours())}:${p2(d.getMinutes())} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;
};
const fails = new Map(); // ip -> { n, since, alerted }
const blockedAlerts = new Map(); // id -> lúc báo gần nhất
const FAIL_LIMIT = 10;
const FAIL_WINDOW = 10 * 60 * 1000;

function alertPending(row) {
  telegram.send(
    `📲 MÁY MỚI XIN KẾT NỐI\n🕒 ${nowText()}\nTên: ${row.name}\nIP: ${row.last_ip || "?"}\n` +
      `Duyệt hoặc chặn: Cài đặt → Thiết bị (trên máy đã duyệt). Không biết máy này thì bấm Chặn.`,
  );
  io?.emit("devices:pending", { name: row.name, ip: row.last_ip });
  bell({ level: "warning", title: `Máy mới xin kết nối: ${row.name}`, body: `IP: ${row.last_ip || "?"}. Duyệt hoặc chặn trong Cài đặt → Thiết bị.` });
}
/** Gửi mã sai / mã không còn hiệu lực: 10 lần trong 10 phút từ 1 IP -> báo (mỗi IP tối đa 1 lần / giờ) */
function countFail(ip) {
  const now = Date.now();
  let f = fails.get(ip);
  if (!f || now - f.since > FAIL_WINDOW) f = { n: 0, since: now, alerted: f?.alerted || 0 };
  f.n++;
  fails.set(ip, f);
  if (f.n >= FAIL_LIMIT && now - f.alerted > 3600 * 1000) {
    f.alerted = now;
    telegram.send(`🚨 CÓ MÁY DÒ MÃ KẾT NỐI\n🕒 ${nowText()}\nIP: ${ip}\n${f.n} lần sai trong ${FAIL_WINDOW / 60000} phút.`);
    bell({ level: "critical", title: `Có máy dò mã kết nối (IP ${ip})`, body: `${f.n} lần sai trong ${FAIL_WINDOW / 60000} phút.` });
  }
}
function alertBlocked(d, ip) {
  const now = Date.now();
  if (now - (blockedAlerts.get(d.id) || 0) < 6 * 3600 * 1000) return;
  blockedAlerts.set(d.id, now);
  telegram.send(`⛔ MÁY ĐÃ BỊ CHẶN VẪN ĐANG THỬ KẾT NỐI\n🕒 ${nowText()}\nTên: ${d.name}\nIP: ${ip}`);
  bell({ level: "warning", title: `Máy đã bị chặn vẫn thử kết nối: ${d.name}`, body: `IP: ${ip}` });
}
/** Điện thoại nhập sai PIN tới mức bị khóa */
function alertPinLocked(ip) {
  telegram.send(`🚨 NHẬP SAI PIN ĐIỆN THOẠI NHIỀU LẦN\n🕒 ${nowText()}\nIP: ${ip}\nĐã khóa 5 phút.`);
  bell({ level: "critical", title: `Nhập sai PIN điện thoại nhiều lần (IP ${ip})`, body: "Đã khóa 5 phút." });
}

// ---------- Xác thực mỗi yêu cầu ----------
function touch(d, ip, version) {
  const now = Date.now();
  const v = version ? String(version).slice(0, 20) : null;
  if (now - ms(d.last_seen_at) < TOUCH_MS && d.last_ip === ip && (!v || v === d.app_version)) return;
  d.last_seen_at = new Date(now);
  d.last_ip = ip;
  if (v) d.app_version = v;
  db.query("UPDATE devices SET last_seen_at = NOW(), last_ip = ?, app_version = COALESCE(?, app_version) WHERE id = ?", [ip, v, d.id]).catch(() => {});
}

function expired(d) {
  const last = Math.max(ms(d.last_seen_at), ms(d.approved_at), ms(d.created_at));
  return Date.now() - last > (d.kind === "mobile" ? MOBILE_IDLE_DAYS : PC_IDLE_DAYS) * DAY;
}

/**
 * -> { role: "pc"|"mobile", device } khi được phép
 *  | { code: "NO_CRED"|"UNKNOWN"|"PENDING"|"BLOCKED"|"SHARED_OFF" }
 */
async function resolve(ip, cred, { local = false, version = null } = {}) {
  ip = cleanIp(ip);
  if (local) return { role: "pc", device: SERVER_DEVICE };
  cred = String(cred || "");
  if (TOKEN_RE.test(cred)) {
    await ready();
    const d = byHash.get(sha(cred));
    // Mã đúng dạng của app nhưng máy đã bị xóa: không tính là dò mã (app tự xin kết nối lại)
    if (!d) return { code: "UNKNOWN" };
    if (d.status === "blocked") {
      alertBlocked(d, ip);
      return { code: "BLOCKED", device: d };
    }
    if (d.status === "approved" && expired(d)) {
      if (d.kind === "mobile") {
        await remove(d.id);
        return { code: "UNKNOWN" };
      }
      d.status = "pending";
      await db.query("UPDATE devices SET status = 'pending' WHERE id = ?", [d.id]);
      changed();
    }
    if (d.status !== "approved") return { code: "PENDING", device: d };
    touch(d, ip, version);
    return { role: d.kind === "mobile" ? "mobile" : "pc", device: d };
  }
  if (cred && isSharedKey(cred)) {
    if (!allowShared()) return { code: "SHARED_OFF" };
    const had = legacy.has(ip);
    legacy.set(ip, { ip, last_seen: new Date(), version: version ? String(version).slice(0, 20) : legacy.get(ip)?.version || null });
    if (!had) changed();
    return { role: "pc", device: { id: null, name: `Máy dùng mã chung (${ip})`, kind: "pc", legacy: true } };
  }
  if (!cred) return { code: "NO_CRED" };
  // Mã điện thoại kiểu cũ (trước khi có mã riêng): bắt nhập lại PIN, không tính là dò mã
  if (isOldMobileToken(cred)) return { code: "UNKNOWN" };
  countFail(ip);
  return { code: "UNKNOWN" };
}

// ---------- Đăng ký / đăng nhập ----------
function cleanName(name, fallback) {
  const n = String(name || "").replace(/\s+/g, " ").trim().slice(0, 60);
  return n || fallback;
}
const findUid = (uid) => [...byId.values()].find((d) => d.device_uid === uid);

/**
 * PC xin kết nối bằng mã tự tạo. -> { status: "approved"|"pending"|"blocked", id, name }
 * auto: gửi từ chính máy chủ hoặc kèm đúng mã chung -> duyệt ngay
 */
async function register({ uid, token, name, ip, ua, version, local = false, sharedKey = "" }) {
  if (!UID_RE.test(String(uid || ""))) throw Object.assign(new Error("Mã máy không hợp lệ."), { status: 400 });
  if (!TOKEN_RE.test(String(token || ""))) throw Object.assign(new Error("Mã kết nối của máy không hợp lệ."), { status: 400 });
  await ready();
  ip = cleanIp(ip);
  const auto = local || (sharedKey && isSharedKey(sharedKey));
  const hash = sha(token);
  const other = byHash.get(hash);
  if (other && other.device_uid !== uid) throw Object.assign(new Error("Mã kết nối đã được máy khác dùng."), { status: 409 });
  let d = findUid(uid);
  const v = version ? String(version).slice(0, 20) : null;
  if (d) {
    if (d.status === "blocked") return { status: "blocked", id: d.id, name: d.name };
    const sameToken = d.token_hash === hash;
    const stale = d.status === "approved" && expired(d); // lâu không dùng: phải duyệt lại
    const next = auto ? "approved" : sameToken && !stale ? d.status : "pending";
    const wasPending = d.status === "pending";
    if (!sameToken || next !== d.status || stale) {
      await db.query(
        `UPDATE devices SET token_hash = ?, status = ?, approved_at = IF(? = 'approved', NOW(), approved_at),
           last_seen_at = NOW(), last_ip = ?, app_version = COALESCE(?, app_version) WHERE id = ?`,
        [hash, next, next, ip, v, d.id],
      );
      const [[row]] = await db.query("SELECT * FROM devices WHERE id = ?", [d.id]);
      put(row);
      d = row;
      changed();
      if (next === "pending" && (!sameToken || !wasPending)) alertPending(d);
    }
    return { status: d.status, id: d.id, name: d.name };
  }
  const status = auto ? "approved" : "pending";
  const [r] = await db.query(
    `INSERT INTO devices (device_uid, name, kind, token_hash, status, app_version, last_ip, user_agent, approved_at, last_seen_at)
     VALUES (?, ?, 'pc', ?, ?, ?, ?, ?, ${auto ? "NOW()" : "NULL"}, NOW())`,
    [uid, cleanName(name, local ? "Máy chủ" : `Máy ${ip}`), hash, status, v, ip, String(ua || "").slice(0, 255)],
  );
  const [[row]] = await db.query("SELECT * FROM devices WHERE id = ?", [r.insertId]);
  put(row);
  changed();
  if (status === "pending") alertPending(row);
  return { status, id: row.id, name: row.name };
}

function phoneName(ua) {
  const s = String(ua || "");
  if (/iPhone/i.test(s)) return "iPhone";
  if (/iPad/i.test(s)) return "iPad";
  const m = s.match(/Android[^;)]*;\s*([^;)]+?)(?:\sBuild|\))/i);
  if (m && !/^(K|wv|Linux)$/i.test(m[1].trim())) return m[1].trim().slice(0, 40);
  if (/Android/i.test(s)) return "Điện thoại Android";
  return "Điện thoại";
}

/** Điện thoại nhập đúng PIN -> cấp mã riêng (đã duyệt). uid: mã máy điện thoại tự tạo (đăng nhập lại thì thay mã cũ) */
async function loginMobile({ uid, ip, ua }) {
  await ready();
  ip = cleanIp(ip);
  const token = newToken();
  const hash = sha(token);
  const d = UID_RE.test(String(uid || "")) ? findUid(uid) : null;
  if (d && d.status === "blocked") throw Object.assign(new Error("Điện thoại này đã bị chặn."), { status: 403 });
  let id;
  if (d && d.kind === "mobile") {
    await db.query("UPDATE devices SET token_hash = ?, status = 'approved', approved_at = NOW(), last_seen_at = NOW(), last_ip = ? WHERE id = ?", [hash, ip, d.id]);
    id = d.id;
  } else {
    const [r] = await db.query(
      `INSERT INTO devices (device_uid, name, kind, token_hash, status, last_ip, user_agent, approved_at, last_seen_at)
       VALUES (?, ?, 'mobile', ?, 'approved', ?, ?, NOW(), NOW())`,
      [UID_RE.test(String(uid || "")) && !d ? uid : `m-${crypto.randomBytes(8).toString("hex")}`, phoneName(ua), hash, ip, String(ua || "").slice(0, 255)],
    );
    id = r.insertId;
  }
  const [[row]] = await db.query("SELECT * FROM devices WHERE id = ?", [id]);
  put(row);
  changed();
  return { token, id, name: row.name };
}

// ---------- Quản lý (Cài đặt → Thiết bị) ----------
function view(d) {
  return {
    id: d.id,
    name: d.name,
    kind: d.kind,
    status: d.status,
    app_version: d.app_version,
    last_ip: d.last_ip,
    created_at: d.created_at,
    approved_at: d.approved_at,
    last_seen_at: d.last_seen_at,
    online: (online.get(d.id) || 0) > 0,
    secure: secureById.has(d.id) ? secureById.get(d.id) : null, // null = chưa thấy kết nối từ lúc máy chủ chạy
    expires_in_days:
      d.status === "approved"
        ? Math.max(0, Math.ceil(((d.kind === "mobile" ? MOBILE_IDLE_DAYS : PC_IDLE_DAYS) * DAY - (Date.now() - Math.max(ms(d.last_seen_at), ms(d.approved_at), ms(d.created_at)))) / DAY))
        : null,
  };
}
async function list() {
  await ready();
  const order = { pending: 0, approved: 1, blocked: 2 };
  const devices = [...byId.values()]
    .map(view)
    .sort((a, b) => order[a.status] - order[b.status] || b.online - a.online || ms(b.last_seen_at) - ms(a.last_seen_at));
  const legacyList = [...legacy.values()]
    .filter((x) => Date.now() - ms(x.last_seen) < 7 * DAY)
    .sort((a, b) => ms(b.last_seen) - ms(a.last_seen));
  return { devices, legacy: legacyList, allow_shared_key: allowShared(), https_only: httpsOnly() };
}

function notFound() {
  return Object.assign(new Error("Không tìm thấy thiết bị."), { status: 404 });
}
async function update(id, { name, status }, actor) {
  await ready();
  const d = byId.get(Number(id));
  if (!d) throw notFound();
  const sets = [];
  const vals = [];
  if (name !== undefined) {
    const n = cleanName(name, "");
    if (!n) throw Object.assign(new Error("Tên máy không được để trống."), { status: 400 });
    sets.push("name = ?");
    vals.push(n);
  }
  if (status !== undefined) {
    if (!["approved", "blocked"].includes(status)) throw Object.assign(new Error("Trạng thái không hợp lệ."), { status: 400 });
    if (status === "blocked" && actor?.id === d.id) throw Object.assign(new Error("Không tự chặn máy đang dùng."), { status: 400 });
    sets.push("status = ?");
    vals.push(status);
    if (status === "approved") sets.push("approved_at = NOW()", "last_seen_at = NOW()");
  }
  if (!sets.length) return view(d);
  await db.query(`UPDATE devices SET ${sets.join(", ")} WHERE id = ?`, [...vals, d.id]);
  const [[row]] = await db.query("SELECT * FROM devices WHERE id = ?", [d.id]);
  put(row);
  if (status === "blocked") kick(d.id);
  changed();
  return view(row);
}
/** Xóa hẳn: mã của máy hết hiệu lực (PC mở lại app sẽ phải xin duyệt lại) */
async function remove(id, actor) {
  await ready();
  const d = byId.get(Number(id));
  if (!d) throw notFound();
  if (actor?.id === d.id) throw Object.assign(new Error("Không tự xóa máy đang dùng."), { status: 400 });
  await db.query("DELETE FROM devices WHERE id = ?", [d.id]);
  drop(d.id);
  kick(d.id);
  changed();
}

// ---------- Socket ----------
function attach(socket, device) {
  socket.data.deviceId = device?.id ?? null;
  socket.data.deviceName = device?.name || null; // "Quầy 1 đang sửa đơn này" (services/presence.js)
  if (!device?.id) return;
  online.set(device.id, (online.get(device.id) || 0) + 1);
  changed();
  socket.on("disconnect", () => {
    const n = (online.get(device.id) || 1) - 1;
    if (n > 0) online.set(device.id, n);
    else online.delete(device.id);
    changed();
  });
}
function kick(id) {
  if (!io) return;
  for (const s of io.sockets.sockets.values()) if (s.data?.deviceId === id) s.disconnect(true);
}

module.exports = {
  ready, resolve, register, loginMobile, list, update, remove, attach, setIo, rotate, setAllowShared, allowShared,
  httpsOnly, setHttpsOnly, markSecure,
  isSharedKey, isPin, alertPinLocked, sha, TOKEN_RE, SERVER_DEVICE, PC_IDLE_DAYS, MOBILE_IDLE_DAYS, _reset, _setConfigWriter,
};
