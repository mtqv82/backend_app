// Test đợt 4: HTTPS nội bộ (services/tls.js, https-mux.js, "chỉ HTTPS"), máy trạm tin chứng chỉ (cert-trust.js),
// chống ghi đè phiếu bảo hành, chuông tóm tắt mỗi sáng (hàng sắp hết, sửa quá hẹn, nợ lâu).
// - Database tạm qv_sync_dot4_tmp, chứng chỉ trong thư mục tạm. Không đụng database / lan-config.json / certs / Telegram thật.
// - Giả "máy khác trong LAN" bằng header X-Test-Ip.
// node dot4-run.js <rootDir>
const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");
const https = require("https");
const crypto = require("crypto");

const ROOT = process.argv[2];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_dot4_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null;
const REAL_CERTS = path.join(ROOT, "certs");
const realCertsBefore = fs.existsSync(REAL_CERTS) ? fs.readdirSync(REAL_CERTS).map((f) => f + ":" + fs.statSync(path.join(REAL_CERTS, f)).mtimeMs).join("|") : null;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "qv-dot4-"));

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cfg = require("../lib/test-db").config();
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const SHARED = "chung-abc123def456";
const conf = {
  server: { api_port: 0 },
  mysql: { ...cfg, database: DB },
  auth: { pc_key: SHARED, mobile_pin: "135790" },
  telegram: { token: "", chat_id: "", enabled: false },
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", { query: (...a) => pool.query(...a), getConnection: () => pool.getConnection(), getConfig: () => conf });
const sent = [];
stub("services/telegram.js", {
  send: (t) => sent.push(String(t)),
  sendNow: async (t) => (sent.push(String(t)), true),
  conf: () => ({ ...conf.telegram }),
  ready: () => false,
  status: () => ({ queued: 0 }),
  cut: (t) => t,
  saveConf: () => {},
  setChatSource: () => {},
  call: async () => {
    throw new Error("không gọi Telegram thật trong test");
  },
});

const results = [];
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info).slice(0, 800)}` : ""}`);
}
let PORT;
let CA = null;
/** Gọi máy chủ test: secure = qua https (tin gốc CA), ip = giả máy khác */
function call(method, p, { ip, token, body, headers: extra, secure = false, ca } = {}) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) };
    if (ip) headers["X-Test-Ip"] = ip;
    if (token) headers["X-QV-Auth"] = token;
    Object.assign(headers, extra || {});
    const mod = secure ? https : http;
    const opt = { host: "127.0.0.1", port: PORT, path: p, method, headers, agent: false };
    if (secure) opt.ca = ca === undefined ? CA : ca;
    const rq = mod.request(opt, (res) => {
      let s = "";
      res.on("data", (c) => (s += c));
      res.on("end", () => {
        let d = {};
        try {
          d = s ? JSON.parse(s) : {};
        } catch {
          d = { raw: s };
        }
        resolve({ status: res.statusCode, data: d, headers: res.headers });
      });
    });
    rq.on("error", (e) => resolve({ status: 0, error: e.message, code: e.code }));
    if (data) rq.write(data);
    rq.end();
  });
}
const tok = (c) => `d1.${c.repeat(64)}`;
const A = "192.168.60.11";
const B = "192.168.60.12";
const asA = { ip: A, token: tok("a") };
const asB = { ip: B, token: tok("b") };

// ---------------- Chứng chỉ ----------------
function tlsTests() {
  console.log("--- Chứng chỉ (services/tls.js) ---");
  const certs = require(path.join(BACKEND, "services", "tls.js"));
  const dir = path.join(TMP, "c1");
  const ips = ["127.0.0.1", "192.168.60.1"];
  const c1 = certs.ensure(dir, { ips });
  check("lần đầu: tạo gốc + chứng chỉ máy chủ", c1.created.join(",") === "ca,server", c1.created);
  const ca = new crypto.X509Certificate(c1.caPem);
  const leaf = new crypto.X509Certificate(fs.readFileSync(path.join(dir, "server.crt")));
  check("gốc là CA tự ký", ca.ca && ca.verify(ca.publicKey));
  check("chứng chỉ máy chủ do gốc ký, không phải CA", leaf.verify(ca.publicKey) && !leaf.ca);
  check("chứng chỉ máy chủ có đủ IP + localhost", ips.every((ip) => leaf.checkIP(ip) === ip) && leaf.checkHost("localhost") === "localhost", leaf.subjectAltName);
  check("vân tay gốc đúng định dạng", /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(c1.caFingerprint) && c1.caFingerprint === ca.fingerprint256);
  check("cert gửi đi = máy chủ + gốc", c1.cert.split("BEGIN CERTIFICATE").length === 3);
  check("khóa gốc không nằm trong phần công khai", !c1.caPem.includes("PRIVATE") && !c1.cert.includes("PRIVATE"));
  const c2 = certs.ensure(dir, { ips });
  check("lần sau: dùng lại (không tạo mới)", c2.created.length === 0 && c2.caFingerprint === c1.caFingerprint);
  const c3 = certs.ensure(dir, { ips: [...ips, "10.9.8.7"] });
  const leaf3 = new crypto.X509Certificate(fs.readFileSync(path.join(dir, "server.crt")));
  check("đổi IP: làm lại chứng chỉ máy chủ, GIỮ gốc", c3.created.join(",") === "server" && c3.caFingerprint === c1.caFingerprint && leaf3.checkIP("10.9.8.7") === "10.9.8.7", c3.created);
  const c4 = certs.ensure(dir, { ips: [...ips, "10.9.8.7"], now: Date.now() + (certs.LEAF_DAYS - 10) * 86400000 });
  check("sắp hết hạn (< 30 ngày): tự gia hạn", c4.created.join(",") === "server", c4.created);
  // Chứng chỉ máy chủ bị thay bằng cái gốc khác ký -> làm lại
  const other = certs.ensure(path.join(TMP, "c2"), { ips });
  fs.copyFileSync(path.join(TMP, "c2", "server.crt"), path.join(dir, "server.crt"));
  fs.copyFileSync(path.join(TMP, "c2", "server.key"), path.join(dir, "server.key"));
  const c5 = certs.ensure(dir, { ips });
  check("chứng chỉ không do gốc này ký: làm lại", c5.created.join(",") === "server" && other.caFingerprint !== c5.caFingerprint);
  check("localIps có 127.0.0.1", certs.localIps().includes("127.0.0.1"), certs.localIps());
}

// ---------------- Máy trạm tin chứng chỉ ----------------
function trustTests() {
  console.log("--- Máy trạm tin chứng chỉ (services/cert-trust.js) ---");
  const t = require(path.join(BACKEND, "services", "cert-trust.js"));
  check("địa chỉ nội bộ", ["192.168.1.2", "10.0.0.5", "172.20.1.1", "127.0.0.1", "localhost", "MAYCHU"].every(t.isPrivateHost));
  check("địa chỉ ngoài: không đụng", !["8.8.8.8", "google.com", "172.32.0.1", "api.telegram.org"].some(t.isPrivateHost));
  const certs = require(path.join(BACKEND, "services", "tls.js"));
  const ips = ["127.0.0.1"];
  const s1 = certs.ensure(path.join(TMP, "t1"), { ips });
  const s2 = certs.ensure(path.join(TMP, "t2"), { ips });
  const el = (dir) => ({ data: fs.readFileSync(path.join(dir, "server.crt"), "utf8"), issuerCert: { data: fs.readFileSync(path.join(dir, "ca.crt"), "utf8") } });
  const pins = path.join(TMP, "pins.json");
  let d = t.decide({ hostname: "192.168.1.2", certificate: el(path.join(TMP, "t1")), errorCode: -202, pinsFile: pins });
  check("lần đầu: tin + ghi nhớ gốc", d.action === "trust" && d.first && JSON.parse(fs.readFileSync(pins, "utf8"))["192.168.1.2"] === s1.caFingerprint, d);
  d = t.decide({ hostname: "192.168.1.2", certificate: el(path.join(TMP, "t1")), errorCode: -202, pinsFile: pins });
  check("lần sau cùng gốc: tin", d.action === "trust" && !d.first, d);
  d = t.decide({ hostname: "192.168.1.2", certificate: el(path.join(TMP, "t2")), errorCode: -202, pinsFile: pins });
  check("gốc KHÁC lần trước: phải hỏi", d.action === "ask" && d.old === s1.caFingerprint && d.fingerprint === s2.caFingerprint, d);
  d = t.decide({ hostname: "8.8.8.8", certificate: el(path.join(TMP, "t2")), errorCode: -202, pinsFile: pins });
  check("địa chỉ Internet: để Chromium xử lý", d.action === "chromium");
  d = t.decide({ hostname: "192.168.1.2", certificate: {}, errorCode: 0, pinsFile: pins });
  check("Chromium đã tin: để nguyên", d.action === "chromium");
  // Chứng chỉ ghép sai (máy chủ của t1 + gốc của t2) / chỉ có 1 chứng chỉ
  const bad = { data: fs.readFileSync(path.join(TMP, "t1", "server.crt"), "utf8"), issuerCert: { data: s2.caPem } };
  d = t.decide({ hostname: "192.168.1.9", certificate: bad, errorCode: -202, pinsFile: pins });
  check("chữ ký sai: từ chối", d.action === "reject" && d.reason === "bad_signature", d);
  d = t.decide({ hostname: "192.168.1.9", certificate: { data: fs.readFileSync(path.join(TMP, "t1", "server.crt"), "utf8") }, errorCode: -202, pinsFile: pins });
  check("không kèm gốc: từ chối", d.action === "reject", d);
  d = t.decide({ hostname: "192.168.1.9", certificate: el(path.join(TMP, "t1")), errorCode: -202, pinsFile: pins, now: Date.now() + 900 * 86400000 });
  check("hết hạn: từ chối", d.action === "reject" && d.reason === "expired", d);
  check("không ghim máy bị từ chối", !JSON.parse(fs.readFileSync(pins, "utf8"))["192.168.1.9"]);
  t.pin(pins, "192.168.1.2", s2.caFingerprint);
  d = t.decide({ hostname: "192.168.1.2", certificate: el(path.join(TMP, "t2")), errorCode: -202, pinsFile: pins });
  check("người dùng chọn tin gốc mới: lần sau không hỏi", d.action === "trust", d);

  // install(): mô phỏng session Electron, hỏi 1 lần / phiên
  return (async () => {
    let proc;
    const sess = { setCertificateVerifyProc: (f) => (proc = f) };
    let asked = 0;
    const pins2 = path.join(TMP, "pins2.json");
    fs.writeFileSync(pins2, JSON.stringify({ "192.168.1.2": "AA:BB" }));
    t.install(sess, { pinsFile: pins2, askUser: async () => (asked++, false) });
    const run = (req) => new Promise((r) => proc(req, r));
    const req = { hostname: "192.168.1.2", certificate: el(path.join(TMP, "t1")), errorCode: -202 };
    const [r1, r2] = await Promise.all([run(req), run(req)]);
    check("install: gốc đổi + người dùng chọn Không -> chặn (-2), chỉ hỏi 1 lần", r1 === -2 && r2 === -2 && asked === 1, { r1, r2, asked });
    check("install: hỏi lại trong phiên -> không hỏi nữa", (await run(req)) === -2 && asked === 1);
    check("install: Chromium đã tin -> -3", (await run({ ...req, errorCode: 0 })) === -3);
    check("install: chọn Không thì không đổi ghim", JSON.parse(fs.readFileSync(pins2, "utf8"))["192.168.1.2"] === "AA:BB");
    let proc2;
    t.install({ setCertificateVerifyProc: (f) => (proc2 = f) }, { pinsFile: pins2, askUser: async () => true });
    const r3 = await new Promise((r) => proc2(req, r));
    check("install: chọn Tin -> cho qua (0) + ghim gốc mới", r3 === 0 && JSON.parse(fs.readFileSync(pins2, "utf8"))["192.168.1.2"] === s1.caFingerprint);
  })();
}

// ---------------- Máy chủ http + https chung cổng ----------------
async function muxTests() {
  console.log("--- HTTP + HTTPS chung 1 cổng ---");
  let r = await call("GET", "/api/whoami");
  check("http: chạy như cũ, không mã hóa", r.status === 200 && r.data.enc === false, r);
  r = await call("GET", "/api/whoami", { secure: true });
  check("https (tin gốc): chạy, có mã hóa", r.status === 200 && r.data.enc === true, r);
  check("https: địa chỉ máy gọi vẫn đúng (127.0.0.1)", /127\.0\.0\.1$/.test(r.data.addr || ""), r.data);
  r = await call("GET", "/api/whoami", { secure: true, ca: null });
  check("https (chưa tin gốc): bị từ chối kiểu chứng chỉ tự ký", r.status === 0 && /SELF_SIGNED|self.signed|UNABLE/i.test(`${r.code} ${r.error}`), r);
  r = await call("GET", "/api/whoami");
  check("sau kết nối hỏng: máy chủ vẫn chạy", r.status === 200, r);
  r = await call("GET", "/ca.crt", { ip: A });
  check("/ca.crt: công khai, tải về được, không có khóa", r.status === 200 && /BEGIN CERTIFICATE/.test(r.data.raw || "") && !/PRIVATE/.test(r.data.raw || "") && /attachment/.test(r.headers["content-disposition"] || ""), r.status);
  // Nhiều yêu cầu cùng lúc trộn http / https
  const many = await Promise.all(Array.from({ length: 20 }, (_, i) => call("GET", "/api/whoami", { secure: i % 2 === 0 })));
  check("20 yêu cầu trộn http/https cùng lúc đều đúng", many.every((x, i) => x.status === 200 && x.data.enc === (i % 2 === 0)), many.map((x) => x.status));
}

// ---------------- Thiết bị: 🔒 / http, "chỉ HTTPS" ----------------
async function httpsOnlyTests() {
  console.log("--- Thiết bị + chỉ HTTPS ---");
  const devices = require(path.join(BACKEND, "services", "devices.js"));
  await call("GET", "/api/notifications", asA); // A dùng http
  await call("GET", "/api/notifications", { ...asB, secure: true }); // B dùng https
  let r = await call("GET", "/api/devices", { ...asA, secure: true });
  const byName = Object.fromEntries((r.data.devices || []).map((d) => [d.name, d]));
  check("danh sách: A (lần gần nhất http->https vừa gọi) = mã hóa, B = mã hóa", byName["Quầy 1"]?.secure === true && byName["Quầy 2"]?.secure === true, r.data.devices);
  await call("GET", "/api/notifications", asA);
  r = await call("GET", "/api/devices", asB);
  check("A quay lại http: hiện http", (r.data.devices || []).find((d) => d.name === "Quầy 1")?.secure === false, r.data.devices);
  check("danh sách có thông tin HTTPS (bật, vân tay, IP)", r.data.https?.enabled === true && /:/.test(r.data.https.fingerprint) && r.data.https.ips.includes("127.0.0.1"), r.data.https);
  check("secure_now: máy gọi qua http -> false", r.data.secure_now === false);
  r = await call("GET", "/api/devices", { ...asB, secure: true });
  check("secure_now: máy gọi qua https -> true", r.data.secure_now === true);
  check("chưa bật chỉ HTTPS", r.data.https_only === false);

  r = await call("PUT", "/api/devices/settings", { ...asA, secure: true, body: { https_only: true } });
  check("máy khác không bật được 'chỉ HTTPS' (403)", r.status === 403 && !devices.httpsOnly(), r);
  const mux = require(path.join(BACKEND, "services", "https-mux.js"));
  mux.state.enabled = false;
  r = await call("PUT", "/api/devices/settings", { body: { https_only: true } });
  check("máy chủ chưa chạy HTTPS: không cho bật (400)", r.status === 400 && !devices.httpsOnly(), r);
  mux.state.enabled = true;
  r = await call("PUT", "/api/devices/settings", { body: { https_only: true } });
  check("máy chủ bật 'chỉ HTTPS'", r.status === 200 && r.data.https_only === true && devices.httpsOnly(), r);

  r = await call("GET", "/api/notifications", asA);
  check("chỉ HTTPS: máy khác gọi API qua http -> 403 HTTPS_REQUIRED", r.status === 403 && r.data.code === "HTTPS_REQUIRED", r);
  r = await call("GET", "/api/notifications", { ...asA, secure: true });
  check("chỉ HTTPS: máy khác qua https -> được", r.status === 200, r);
  r = await call("GET", "/api/notifications");
  check("chỉ HTTPS: chính máy chủ qua http -> vẫn được", r.status === 200, r);
  r = await call("GET", "/mobile.html?x=1", { ip: A, headers: { Host: "192.168.1.2:3456" } });
  check("chỉ HTTPS: mở trang qua http -> chuyển sang https cùng địa chỉ", r.status === 301 && r.headers.location === "https://192.168.1.2:3456/mobile.html?x=1", r.headers);
  r = await call("GET", "/ca.crt", { ip: A });
  check("chỉ HTTPS: /ca.crt vẫn tải qua http được (điện thoại chưa tin https)", r.status === 200, r.status);
  r = await call("GET", "/uploads/x.jpg", { ip: A });
  check("chỉ HTTPS: ảnh /uploads qua http -> 403", r.status === 403, r.status);
  r = await call("GET", "/api/auth/info");
  check("auth/info (máy chủ) có https_only", r.data.https_only === true, r.data);

  const sock = (address, secure) => ({ handshake: { address, secure, auth: { key: tok("a") }, headers: {} } });
  const auth = require(path.join(BACKEND, "middlewares", "auth.js"));
  const sockRes = (s) => new Promise((res) => auth.socketAuth(s, (e) => res(e ? e.message : "ok")));
  check("chỉ HTTPS: socket http từ máy khác bị từ chối", (await sockRes(sock(A, false))) === "https_required");
  check("chỉ HTTPS: socket https từ máy khác được", (await sockRes({ ...sock(A, true), join() {}, data: {}, on() {}, emit() {} })) === "ok");

  r = await call("PUT", "/api/devices/settings", { body: { https_only: false } });
  r = await call("GET", "/api/notifications", asA);
  check("tắt 'chỉ HTTPS': http từ máy khác lại được", r.status === 200 && !devices.httpsOnly(), r);
  mux.state.enabled = false;
  devices.setHttpsOnly(true);
  r = await call("GET", "/api/notifications", asA);
  check("an toàn: đã bật chỉ HTTPS nhưng máy chủ mất HTTPS -> không khóa cả cửa hàng", r.status === 200, r);
  devices.setHttpsOnly(false);
  mux.state.enabled = true;
}

// ---------------- Chống ghi đè phiếu bảo hành ----------------
async function warrantyTests() {
  console.log("--- Chống ghi đè: phiếu bảo hành ---");
  const [[col]] = await pool.query(
    "SELECT COUNT(*) n FROM information_schema.columns WHERE table_schema = ? AND table_name = 'warranties' AND column_name = 'updated_at'",
    [DB],
  );
  check("đồng bộ cấu trúc thêm warranties.updated_at", col.n === 1);
  const [ins] = await pool.query(
    "INSERT INTO warranties (ticket_code, customer_name, customer_phone, product_name, image_urls) VALUES ('BH-T1', 'Khách', '0900000000', 'SSD', '[]')",
  );
  const id = ins.insertId;
  await pool.query("UPDATE warranties SET updated_at = NOW() - INTERVAL 1 HOUR WHERE id = ?", [id]);
  let r = await call("GET", `/api/warranties/${id}`, asA);
  const base = r.data.updated_at || r.data.data?.updated_at;
  check("GET phiếu bảo hành trả updated_at", !!base, r.data);

  r = await call("PUT", `/api/warranties/${id}`, { ...asB, body: { note: "B sửa" }, headers: { "X-QV-Base": base } });
  check("B lưu (đúng bản): được", r.status === 200, r);
  r = await call("PUT", `/api/warranties/${id}`, { ...asA, body: { note: "A sửa" }, headers: { "X-QV-Base": base } });
  check("A lưu bản cũ: 409 STALE, có tên Quầy 2", r.status === 409 && r.data.code === "STALE" && r.data.by === "Quầy 2", r);
  const [[w]] = await pool.query("SELECT note, updated_at FROM warranties WHERE id = ?", [id]);
  check("phần B sửa còn nguyên", w.note === "B sửa", w);
  r = await call("PUT", `/api/warranties/${id}`, { ...asA, body: { note: "A đè" }, headers: { "X-QV-Force-Stale": "1" } });
  check("A chọn 'Vẫn lưu đè': được", r.status === 200, r);
  r = await call("PUT", `/api/warranties/${id}/status`, { ...asA, body: { status: "Đã trả khách" } });
  check("đổi trạng thái (/status) không bị kiểm tra", r.status === 200, r);

  // Thêm ảnh không tính là sửa đơn
  await pool.query("UPDATE warranties SET updated_at = NOW() - INTERVAL 2 HOUR WHERE id = ?", [id]);
  const [[before]] = await pool.query("SELECT updated_at FROM warranties WHERE id = ?", [id]);
  const ctrl = require(path.join(BACKEND, "controllers", "warranty.ctrl.js"));
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { this.body = d; return this; } };
  await ctrl.uploadImage({ body: { ticket_code: "BH-T1" }, file: { filename: "a.jpg", path: path.join(TMP, "a.jpg") }, app: { get: () => null } }, res);
  const [[after]] = await pool.query("SELECT updated_at, image_urls FROM warranties WHERE id = ?", [id]);
  check("thêm ảnh: ảnh được lưu", res.statusCode < 400 && String(after.image_urls).includes("a.jpg"), { res: res.body, img: after.image_urls });
  check("thêm ảnh: KHÔNG đổi updated_at (máy đang sửa không bị báo ghi đè)", +new Date(after.updated_at) === +new Date(before.updated_at), { before: before.updated_at, after: after.updated_at });
}

// ---------------- Chuông tóm tắt mỗi sáng ----------------
async function digestTests() {
  console.log("--- Chuông tóm tắt mỗi sáng ---");
  const notify = require(path.join(BACKEND, "services", "notify.js"));
  const at = (h) => { const d = new Date(); d.setHours(h, 5, 0, 0); return d; };
  check("trước 8h: không gửi", (await notify.digestTick(at(7))).length === 0);
  let s = await notify.digestTick(at(9));
  check("không có gì đáng báo: không gửi", s.length === 0, s);

  await pool.query("UPDATE store_settings SET low_stock_limit = 3 WHERE id = 1").catch(() => {});
  const [[st]] = await pool.query("SELECT COUNT(*) n FROM store_settings WHERE id = 1");
  if (!st.n) await pool.query("INSERT INTO store_settings (id, low_stock_limit) VALUES (1, 3)");
  await pool.query(
    `INSERT INTO products (sku, name, stock) VALUES ('T-L1', 'Chuột test', 2), ('T-L2', 'Phím test', 1),
     ('T-OK', 'RAM test', 50), ('T-OUT', 'Hết test', 0)`,
  );
  await pool.query(
    `INSERT INTO repair_tickets (code, customer_name, device, issue, promised_at, status) VALUES
     ('SC-T-1', 'Anh Nam', 'Laptop Dell', 'Không lên', CURDATE() - INTERVAL 2 DAY, 'REPAIRING'),
     ('SC-T-2', 'Chị Lan', 'PC', 'Treo', CURDATE() - INTERVAL 1 DAY, 'DONE'),
     ('SC-T-3', 'Anh Bình', 'Máy in', 'Kẹt giấy', CURDATE() + INTERVAL 1 DAY, 'RECEIVED')`,
  );
  const [c] = await pool.query("INSERT INTO customers (customer_code, name, phone) VALUES ('KH-T1', 'Khách nợ lâu', '0911111111')");
  await pool.query("INSERT INTO invoices (customer_id, final_total, paid_amount, debt_amount, created_at) VALUES (?, 500000, 0, 500000, NOW() - INTERVAL 40 DAY), (?, 300000, 0, 300000, NOW() - INTERVAL 2 DAY)", [c.insertId, c.insertId]);

  s = await notify.digestTick(at(9));
  check("sau 8h: gửi đủ 3 loại", ["ton-kho", "sua-qua-hen", "cong-no"].every((x) => s.includes(x)), s);
  const [rows] = await pool.query("SELECT type, level, title, body, link FROM thong_bao WHERE type IN ('ton-kho','sua-qua-hen','cong-no')");
  const by = Object.fromEntries(rows.map((x) => [x.type, x]));
  check("hàng sắp hết: 2 món (bỏ món hết hẳn / còn nhiều)", /^2 sản phẩm/.test(by["ton-kho"]?.title) && /Chuột test/.test(by["ton-kho"].body) && !/RAM test|Hết test/.test(by["ton-kho"].body), by["ton-kho"]);
  check("sửa quá hẹn: 1 phiếu đang sửa (bỏ phiếu đã xong / chưa tới hẹn)", /^1 phiếu/.test(by["sua-qua-hen"]?.title) && /SC-T-1/.test(by["sua-qua-hen"].body), by["sua-qua-hen"]);
  check("nợ quá 30 ngày: chỉ tính hóa đơn cũ (500.000đ)", /^1 khách/.test(by["cong-no"]?.title) && /500\.000/.test(by["cong-no"].title) && !/800\.000/.test(by["cong-no"].title), by["cong-no"]);
  check("có link mở đúng trang", by["ton-kho"]?.link === "page-inventory" && by["sua-qua-hen"]?.link === "page-services" && by["cong-no"]?.link === "page-customers");
  check("tóm tắt không gửi Telegram", !sent.some((t) => /sắp hết|quá ngày hẹn|nợ quá/.test(t)), sent);
  s = await notify.digestTick(at(10));
  check("trong ngày chạy lại: không gửi trùng", s.length === 0, s);
  // 2 máy chạy cùng lúc (cùng database): chỉ 1 máy gửi
  await pool.query("DELETE FROM thong_bao WHERE type IN ('ton-kho','sua-qua-hen','cong-no')");
  const both = await Promise.all([notify.digestTick(at(9)), notify.digestTick(at(9)), notify.digestTick(at(9))]);
  const [[cnt]] = await pool.query("SELECT COUNT(*) n FROM thong_bao WHERE type IN ('ton-kho','sua-qua-hen','cong-no')");
  check("3 máy chạy cùng lúc: mỗi loại chỉ 1 thông báo", Number(cnt.n) === 3, { both, n: cnt.n });
  await pool.query("UPDATE store_settings SET low_stock_limit = 0 WHERE id = 1");
  await pool.query("DELETE FROM thong_bao WHERE type = 'ton-kho'");
  s = await notify.digestTick(at(9));
  check("mức cảnh báo tồn kho = 0 (tắt): không báo hàng sắp hết", !s.includes("ton-kho"), s);
}

(async () => {
  let server;
  let code = 1;
  try {
    tlsTests();
    await trustTests();

    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const log = console.log;
    console.log = () => {};
    try {
      await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true });
    } finally {
      console.log = log;
    }
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });

    const devices = require(path.join(BACKEND, "services", "devices.js"));
    devices._setConfigWriter(() => {});
    const fakeIo = { emit: () => {}, sockets: { sockets: new Map() } };
    devices.setIo(fakeIo);
    require(path.join(BACKEND, "services", "notify.js")).setIo(fakeIo);
    const auth = require(path.join(BACKEND, "middlewares", "auth.js"));
    auth._setIpResolver((req) => req.get("x-test-ip") || "127.0.0.1");
    const app = express();
    app.use(auth.requireHttps);
    app.get("/ca.crt", (req, res) => {
      const s = require(path.join(BACKEND, "services", "https-mux.js")).state;
      if (!s.caPem) return res.status(404).send("Máy chủ chưa bật HTTPS.");
      res.type("application/x-x509-ca-cert").set("Content-Disposition", 'attachment; filename="QuocVuongPC-goc.crt"').send(s.caPem);
    });
    app.get("/mobile.html", (req, res) => res.send("trang"));
    app.use("/uploads", auth.requireUploadAuth, (req, res) => res.status(404).end());
    app.use(express.json());
    app.post("/api/auth/register", auth.register);
    app.get("/api/auth/info", auth.authInfo);
    app.use("/api", auth.requireApiAuth);
    app.get("/api/whoami", (req, res) => res.json({ enc: !!req.socket.encrypted, addr: req.socket.remoteAddress }));
    app.use("/api", require(path.join(BACKEND, "middlewares", "stale-guard.js")).staleGuard);
    app.use("/api/notifications", require(path.join(BACKEND, "routes", "notify.routes.js")));
    app.use("/api/devices", require(path.join(BACKEND, "routes", "devices.routes.js")));
    app.put("/api/warranties/:id/status", require(path.join(BACKEND, "controllers", "warranty.ctrl.js")).updateWarrantyStatus);
    app.get("/api/warranties/:id", require(path.join(BACKEND, "controllers", "warranty.ctrl.js")).getWarrantyById);
    app.put("/api/warranties/:id", require(path.join(BACKEND, "controllers", "warranty.ctrl.js")).updateWarranty);

    const httpServer = http.createServer(app);
    const mux = require(path.join(BACKEND, "services", "https-mux.js"));
    const listener = mux.create(httpServer, { dir: path.join(TMP, "server-certs") });
    check("https-mux: tạo được máy chủ ghép", !!listener && mux.state.enabled, mux.state.error);
    CA = mux.state.caPem;
    server = await new Promise((resolve) => listener.listen(0, "127.0.0.1", () => resolve(listener)));
    PORT = server.address().port;
    console.log("Máy chủ test:", PORT);

    for (const [ip, uid, c, name] of [[A, "quay1-uid-0001", "a", "Quầy 1"], [B, "quay2-uid-0002", "b", "Quầy 2"]]) {
      const r = await call("POST", "/api/auth/register", { ip, body: { device_uid: uid, token: tok(c), name, shared_key: SHARED } });
      if (r.data.status !== "approved") throw new Error(`không duyệt được ${name}: ${JSON.stringify(r)}`);
    }

    await muxTests();
    await httpsOnlyTests();
    await warrantyTests();
    await digestTests();

    check("lan-config.json THẬT không bị đổi", (fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null) === realConfigBefore);
    check("thư mục certs THẬT không bị đổi",
      (fs.existsSync(REAL_CERTS) ? fs.readdirSync(REAL_CERTS).map((f) => f + ":" + fs.statSync(path.join(REAL_CERTS, f)).mtimeMs).join("|") : null) === realCertsBefore);
    const fail = results.filter((r) => !r.ok).length;
    console.log(`\nĐỢT 4 TỔNG: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
    code = fail ? 1 : 0;
  } catch (e) {
    console.log("LỖI TEST:", e);
  } finally {
    server?.close();
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``).catch(() => {});
    await admin.end();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log("Đã xoá database tạm + chứng chỉ tạm");
    process.exit(code);
  }
})();
