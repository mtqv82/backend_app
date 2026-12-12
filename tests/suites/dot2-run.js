// Test đợt 2: mỗi máy một mã riêng (services/devices.js + middlewares/auth.js + /api/devices), phiên bản giao diện,
// cảnh báo Telegram (giả) khi có máy lạ / dò mã / máy bị chặn / sai PIN.
// - Database tạm qv_sync_dot2_tmp (tạo bằng syncSchema, xoá khi xong). Không đụng database / lan-config.json / Telegram thật.
// - Giả "máy khác trong LAN" bằng header X-Test-Ip (auth._setIpResolver), không có thì là chính máy chủ.
// node dot2-run.js <rootDir>
const path = require("path");
const fs = require("fs");
const http = require("http");

const ROOT = process.argv[2];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_dot2_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null;

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cfg = require("../lib/test-db").config();
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const SHARED = "chung-abc123def456";
const PIN = "135790";
const conf = {
  server: { api_port: 0 },
  mysql: { ...cfg, database: DB },
  auth: { pc_key: SHARED, mobile_pin: PIN },
  telegram: { token: "1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", chat_id: "-100", enabled: true, send_4xx: true },
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", { query: (...a) => pool.query(...a), getConnection: () => pool.getConnection(), getConfig: () => conf });
const sent = [];
stub("services/telegram.js", { send: (t) => sent.push(String(t)), conf: () => ({ ...conf.telegram }), ready: () => true });

const results = [];
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info).slice(0, 800)}` : ""}`);
}
let PORT;
function call(method, p, { ip, token, body, version } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) };
    if (ip) headers["X-Test-Ip"] = ip;
    if (token) headers["X-QV-Auth"] = token;
    if (version) headers["X-QV-Version"] = version;
    const rq = http.request({ host: "127.0.0.1", port: PORT, path: p, method, headers }, (res) => {
      let s = "";
      res.on("data", (c) => (s += c));
      res.on("end", () => {
        let d = {};
        try {
          d = s ? JSON.parse(s) : {};
        } catch {
          d = { raw: s };
        }
        resolve({ status: res.statusCode, data: d });
      });
    });
    rq.on("error", reject);
    if (data) rq.write(data);
    rq.end();
  });
}
const tok = (c) => `d1.${c.repeat(64)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (re) => sent.some((t) => re.test(t));

async function run(devices) {
  const A = "192.168.50.11"; // quầy 1: máy cũ có mã chung
  const B = "192.168.50.12"; // máy lạ, chưa có mã chung
  const reg = (ip, uid, token, extra = {}) => call("POST", "/api/auth/register", { ip, body: { device_uid: uid, token, name: extra.name, shared_key: extra.shared } });

  console.log("--- Xin kết nối ---");
  let r = await reg(undefined, "server-uid-0001", tok("0"), { name: "PC-CHU" });
  check("máy chủ xin kết nối: duyệt ngay", r.status === 200 && r.data.status === "approved", r);
  r = await reg(A, "quay1-uid-0001", tok("a"), { name: "QUAY-1", shared: SHARED });
  check("máy cũ có mã chung: tự đổi sang mã riêng, duyệt ngay", r.status === 200 && r.data.status === "approved" && r.data.name === "QUAY-1", r);
  const quay1 = r.data.id;
  r = await call("GET", "/api/products", { ip: A, token: tok("a"), version: "abc1234567" });
  check("mã riêng đã duyệt: dùng được API", r.status === 200, r);

  sent.length = 0;
  r = await reg(B, "la-uid-00000001", tok("b"), { name: "MAY-LA" });
  check("máy không có mã chung: chờ duyệt", r.status === 200 && r.data.status === "pending", r);
  const la = r.data.id;
  check("Telegram: báo 'MÁY MỚI XIN KẾT NỐI' kèm tên + IP", has(/MÁY MỚI XIN KẾT NỐI[\s\S]*MAY-LA[\s\S]*192\.168\.50\.12/), sent);
  r = await call("GET", "/api/products", { ip: B, token: tok("b") });
  check("máy chờ duyệt: 403 DEVICE_PENDING", r.status === 403 && r.data.code === "DEVICE_PENDING", r);
  r = await call("GET", "/api/auth/me", { ip: B, token: tok("b") });
  check("/auth/me: máy chờ duyệt biết mình đang chờ", r.data.status === "pending" && r.data.name === "MAY-LA", r);
  await sleep(30);
  check("máy chờ duyệt hỏi lại: không báo lỗi Telegram", !has(/LỖI/), sent);
  r = await reg(B, "la-uid-00000001", tok("b"));
  check("xin lại (cùng mã) khi đang chờ: vẫn chờ, không báo Telegram lần 2", r.data.status === "pending" && sent.filter((t) => /MÁY MỚI/.test(t)).length === 1, sent);

  console.log("--- Danh sách + duyệt ---");
  r = await call("GET", "/api/devices", { ip: A, token: tok("a") });
  const row = (id) => r.data.devices.find((d) => d.id === id);
  check("danh sách: máy chờ duyệt đứng đầu", r.status === 200 && r.data.devices[0].id === la, r.data.devices);
  check("danh sách: ghi phiên bản máy gửi lên + bản mới nhất của máy chủ", row(quay1).app_version === "abc1234567" && /^[0-9a-f]{10}$/.test(r.data.latest_version), { row: row(quay1), latest: r.data.latest_version });
  check("danh sách: biết máy đang xem (me)", r.data.me === quay1, r.data.me);
  check("máy khác (không phải máy chủ) không thấy phần mã chung", r.data.on_server === false, r.data.on_server);
  r = await call("PUT", `/api/devices/${la}`, { ip: A, token: tok("a"), body: { status: "approved", name: "Quầy 2" } });
  check("duyệt + đặt tên 'Quầy 2'", r.status === 200 && r.data.device.status === "approved" && r.data.device.name === "Quầy 2", r);
  r = await call("GET", "/api/products", { ip: B, token: tok("b") });
  check("sau khi duyệt: máy đó dùng được", r.status === 200, r);
  r = await call("PUT", `/api/devices/${la}`, { ip: B, token: tok("b"), body: { status: "approved" } }); // máy chờ duyệt không tự duyệt được: đã duyệt rồi nên chỉ kiểm tra không lỗi
  check("đổi trạng thái hợp lệ không lỗi", r.status === 200, r);

  console.log("--- Chặn / xóa ---");
  r = await call("PUT", `/api/devices/${quay1}`, { ip: A, token: tok("a"), body: { status: "blocked" } });
  check("không tự chặn máy đang dùng (400)", r.status === 400 && /tự chặn/.test(r.data.error), r);
  r = await call("DELETE", `/api/devices/${quay1}`, { ip: A, token: tok("a") });
  check("không tự xóa máy đang dùng (400)", r.status === 400, r);

  // socket giả: chặn máy -> ngắt ngay
  const kicked = [];
  const fakeSockets = new Map([["s1", { data: {}, on() {}, disconnect: () => kicked.push("s1") }], ["s2", { data: {}, on() {}, disconnect: () => kicked.push("s2") }]]);
  const emits = [];
  devices.setIo({ emit: (ev, d) => emits.push([ev, d]), sockets: { sockets: fakeSockets } });
  devices.attach(fakeSockets.get("s1"), { id: la });
  devices.attach(fakeSockets.get("s2"), { id: quay1 });
  r = await call("GET", "/api/devices", { ip: A, token: tok("a") });
  check("máy có socket đang mở: hiện 'đang mở app'", r.data.devices.find((d) => d.id === la).online === true, r.data.devices);

  sent.length = 0;
  r = await call("PUT", `/api/devices/${la}`, { ip: A, token: tok("a"), body: { status: "blocked" } });
  check("chặn máy khác: được", r.status === 200 && r.data.device.status === "blocked", r);
  check("chặn: ngắt socket của đúng máy đó, máy khác giữ nguyên", kicked.join() === "s1", kicked);
  r = await call("GET", "/api/products", { ip: B, token: tok("b") });
  check("máy bị chặn: 403 DEVICE_BLOCKED", r.status === 403 && r.data.code === "DEVICE_BLOCKED", r);
  await call("GET", "/api/products", { ip: B, token: tok("b") });
  check("Telegram: báo máy bị chặn vẫn thử kết nối (1 lần, không lặp)", sent.filter((t) => /BỊ CHẶN VẪN/.test(t)).length === 1, sent);
  r = await reg(B, "la-uid-00000001", tok("c"), { shared: SHARED });
  check("máy bị chặn xin lại bằng mã mới + mã chung: vẫn bị chặn", r.data.status === "blocked", r);
  r = await call("GET", "/api/products", { ip: B, token: tok("c") });
  check("mã mới của máy bị chặn không dùng được", r.status === 401 || r.status === 403, r);
  r = await call("PUT", `/api/devices/${la}`, { ip: A, token: tok("a"), body: { status: "approved" } });
  r = await call("GET", "/api/products", { ip: B, token: tok("b") });
  check("bỏ chặn: dùng lại được", r.status === 200, r);

  r = await call("DELETE", `/api/devices/${la}`, { ip: A, token: tok("a") });
  check("xóa máy: được", r.status === 200, r);
  r = await call("GET", "/api/products", { ip: B, token: tok("b") });
  check("máy đã xóa: 401 UNKNOWN (app tự xin kết nối lại)", r.status === 401 && r.data.code === "UNKNOWN", r);
  r = await reg(B, "la-uid-00000001", tok("b"));
  check("máy đã xóa xin lại: phải chờ duyệt", r.data.status === "pending", r);
  r = await reg(B, "la-uid-00000001", tok("b"), { shared: SHARED });
  check("máy chờ duyệt nhập mã chung: duyệt ngay", r.data.status === "approved", r);

  console.log("--- Mã chung (máy chưa cập nhật) ---");
  const C = "192.168.50.13";
  r = await call("GET", "/api/products", { ip: C, token: SHARED, version: "old0000001" });
  check("máy chưa cập nhật dùng mã chung: vẫn được (đang cho phép)", r.status === 200, r);
  r = await call("GET", "/api/devices", { ip: A, token: tok("a") });
  check("danh sách 'máy còn dùng mã chung' có IP máy đó", r.data.legacy.some((x) => x.ip === C), r.data.legacy);
  r = await call("PUT", "/api/devices/settings", { ip: A, token: tok("a"), body: { allow_shared_key: false } });
  check("tắt mã chung từ máy khác: 403 (chỉ trên máy chủ)", r.status === 403, r);
  r = await call("PUT", "/api/devices/settings", { body: { allow_shared_key: false } });
  check("tắt mã chung trên máy chủ: được, ghi cấu hình (giả)", r.status === 200 && conf.auth.allow_shared_key === false && writes.length === 1, { r, writes: writes.length });
  r = await call("GET", "/api/products", { ip: C, token: SHARED });
  check("tắt rồi: mã chung dùng trực tiếp bị từ chối (SHARED_OFF)", r.status === 401 && r.data.code === "SHARED_OFF", r);
  r = await reg(C, "quay3-uid-0001", tok("d"), { name: "QUAY-3", shared: SHARED });
  check("tắt rồi: vẫn dùng mã chung để xin kết nối được (duyệt ngay)", r.data.status === "approved", r);

  r = await call("GET", "/api/auth/info");
  const oldKey = r.data.pc_key;
  r = await call("POST", "/api/devices/rotate", { ip: A, token: tok("a"), body: { what: "key" } });
  check("đổi mã chung từ máy khác: 403", r.status === 403, r);
  r = await call("POST", "/api/devices/rotate", { body: { what: "key" } });
  check("đổi mã chung trên máy chủ: mã mới khác mã cũ", r.status === 200 && r.data.pc_key && r.data.pc_key !== oldKey, r);
  r = await reg("192.168.50.14", "quay4-uid-0001", tok("e"), { shared: oldKey });
  check("mã chung cũ: không còn được duyệt ngay (chờ duyệt)", r.data.status === "pending", r);
  r = await call("GET", "/api/products", { ip: A, token: tok("a") });
  check("đổi mã chung: máy đã duyệt không bị ảnh hưởng", r.status === 200, r);
  conf.auth.allow_shared_key = true;

  console.log("--- Điện thoại ---");
  const P = "192.168.50.20";
  const login = (pin, uid = "phone-uid-0001") =>
    new Promise((resolve) => {
      const data = JSON.stringify({ pin, device_uid: uid });
      const rq = http.request(
        { host: "127.0.0.1", port: PORT, path: "/api/auth/mobile-login", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), "X-Test-Ip": P, "User-Agent": "Mozilla/5.0 (Linux; Android 13; SM-A546E Build/TP1A)" } },
        (res) => {
          let s = "";
          res.on("data", (c) => (s += c));
          res.on("end", () => resolve({ status: res.statusCode, data: JSON.parse(s || "{}") }));
        },
      );
      rq.write(data);
      rq.end();
    });
  r = await login(PIN);
  check("điện thoại nhập đúng PIN: nhận mã riêng, tên lấy từ máy (SM-A546E)", r.status === 200 && devices.TOKEN_RE.test(r.data.token) && r.data.name === "SM-A546E", r);
  const phoneTok = r.data.token;
  r = await call("GET", "/api/warranties", { ip: P, token: phoneTok });
  check("điện thoại: xem được bảo hành", r.status === 200, r);
  r = await call("GET", "/api/products", { ip: P, token: phoneTok });
  check("điện thoại: không vào được phần khác (403)", r.status === 403, r);
  r = await login(PIN);
  const [[cnt]] = await pool.query("SELECT COUNT(*) n FROM devices WHERE kind = 'mobile'");
  check("đăng nhập lại cùng điện thoại: thay mã, không thành máy mới", cnt.n === 1 && r.data.token !== phoneTok, cnt);
  const phoneTok2 = r.data.token;
  r = await call("GET", "/api/warranties", { ip: P, token: phoneTok });
  check("mã cũ của điện thoại hết hiệu lực sau khi đăng nhập lại", r.status === 401, r);
  sent.length = 0;
  for (let i = 0; i < 5; i++) r = await login("000000", "phone-uid-0002");
  r = await login(PIN, "phone-uid-0002");
  check("sai PIN 5 lần: khóa (429) + báo Telegram", r.status === 429 && has(/SAI PIN/), { r, sent });

  console.log("--- Dò mã ---");
  sent.length = 0;
  const crypto = require("crypto");
  const oldPhone = crypto.createHmac("sha256", conf.auth.pc_key).update(`mobile:${conf.auth.mobile_pin}`).digest("hex");
  for (let i = 0; i < 12; i++) await call("GET", "/api/warranties", { ip: "192.168.50.30", token: oldPhone });
  for (let i = 0; i < 12; i++) await call("GET", "/api/products", { ip: "192.168.50.31", token: tok("f") });
  check("mã điện thoại kiểu cũ / máy đã xóa: không báo dò mã", !has(/DÒ MÃ/), sent);
  for (let i = 0; i < 10; i++) await call("GET", "/api/products", { ip: "192.168.50.66", token: `doan-${i}` });
  check("10 lần sai mã từ 1 IP: báo 'CÓ MÁY DÒ MÃ' 1 lần", sent.filter((t) => /DÒ MÃ[\s\S]*192\.168\.50\.66/.test(t)).length === 1, sent);

  console.log("--- Hết hạn khi lâu không dùng ---");
  await pool.query("UPDATE devices SET last_seen_at = NOW() - INTERVAL 61 DAY, approved_at = NOW() - INTERVAL 61 DAY, created_at = NOW() - INTERVAL 61 DAY WHERE device_uid = 'quay3-uid-0001'");
  await pool.query("UPDATE devices SET last_seen_at = NOW() - INTERVAL 31 DAY, approved_at = NOW() - INTERVAL 31 DAY, created_at = NOW() - INTERVAL 31 DAY WHERE kind = 'mobile'");
  devices._reset();
  r = await call("GET", "/api/products", { ip: C, token: tok("d") });
  check("PC không dùng 61 ngày: phải duyệt lại (403 DEVICE_PENDING)", r.status === 403 && r.data.code === "DEVICE_PENDING", r);
  r = await reg(C, "quay3-uid-0001", tok("d"));
  check("PC hết hạn xin lại (không mã chung): vẫn chờ duyệt, không tự mở lại", r.data.status === "pending", r);
  r = await call("GET", "/api/warranties", { ip: P, token: phoneTok2 });
  const [[mob]] = await pool.query("SELECT COUNT(*) n FROM devices WHERE kind = 'mobile'");
  check("điện thoại không dùng 31 ngày: hết hạn (401), xóa khỏi danh sách -> nhập lại PIN", r.status === 401 && mob.n === 0, { r, mob });
}

const writes = [];

(async () => {
  let server;
  let code = 1;
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const log = console.log;
    console.log = () => {};
    try {
      await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true });
    } finally {
      console.log = log;
    }
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });
    const [[t]] = await pool.query("SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema = ? AND table_name = 'devices'", [DB]);
    check("đồng bộ cấu trúc tạo bảng devices", t.n === 1);

    const devices = require(path.join(BACKEND, "services", "devices.js"));
    devices._setConfigWriter(() => writes.push(JSON.stringify(conf)));
    const auth = require(path.join(BACKEND, "middlewares", "auth.js"));
    auth._setIpResolver((req) => req.get("x-test-ip") || "127.0.0.1");
    const report = require(path.join(BACKEND, "services", "error-report.js"));
    report.init();
    const app = express();
    app.use(express.json());
    app.use("/api", report.track);
    app.post("/api/auth/mobile-login", auth.mobileLogin);
    app.post("/api/auth/register", auth.register);
    app.get("/api/auth/me", auth.me);
    app.get("/api/auth/info", auth.authInfo);
    app.use("/api", auth.requireApiAuth);
    app.get("/api/products", (req, res) => res.json([]));
    app.get("/api/warranties", (req, res) => res.json([]));
    app.use("/api/devices", require(path.join(BACKEND, "routes", "devices.routes.js")));
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    PORT = server.address().port;
    console.log("Máy chủ test:", PORT);

    await run(devices);

    // Phiên bản giao diện: cùng code khác kiểu xuống dòng -> cùng phiên bản; sửa 1 chữ -> khác
    const os = require("os");
    const { computeVersion } = require(path.join(BACKEND, "services", "app-version.js"));
    const mk = (name, text) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), `qv-ver-${name}-`));
      fs.mkdirSync(path.join(d, "js"));
      fs.writeFileSync(path.join(d, "js", "a.js"), text);
      fs.writeFileSync(path.join(d, "index.html"), "<html>\n</html>\n");
      return d;
    };
    const v1 = computeVersion(mk("lf", "let a = 1;\nlet b = 2;\n"));
    const v2 = computeVersion(mk("crlf", "let a = 1;\r\nlet b = 2;\r\n"));
    const v3 = computeVersion(mk("doi", "let a = 1;\nlet b = 3;\n"));
    check("phiên bản: CRLF / LF cùng code -> giống nhau", v1 && v1 === v2, { v1, v2 });
    check("phiên bản: sửa code -> khác", v1 !== v3, { v1, v3 });
    check("phiên bản src thật tính được (10 ký tự)", /^[0-9a-f]{10}$/.test(computeVersion(path.join(ROOT, "src"))));

    check("lan-config.json THẬT không bị đổi", (fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null) === realConfigBefore);
    const fail = results.filter((r) => !r.ok).length;
    console.log(`\nMÁY CHỦ + TỔNG: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
    code = fail ? 1 : 0;
  } catch (e) {
    console.log("LỖI TEST:", e);
  } finally {
    server?.close();
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    console.log("Đã xoá database tạm");
    process.exit(code);
  }
})();
