// Test "giá vốn làm mờ + mật khẩu xem giá vốn" trong Electron (ẩn), nối vào máy chủ test riêng.
// - Database tạm qv_sync_cost_tmp (tạo bằng syncSchema, xoá khi xong). Không đụng database / máy chủ thật.
// - controllers/cost-lock.ctrl.js THẬT nhưng nạp với fs + db giả: chỉ ghi file giả trong thư mục test, KHÔNG ghi lan-config.json thật.
// node cost-run.js <rootDir> <outDir>
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = process.argv[2];
const OUT = process.argv[3];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_cost_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
fs.mkdirSync(OUT, { recursive: true });
const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.readFileSync(REAL_CONFIG, "utf8");

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cors = require(path.join(ROOT, "node_modules", "cors"));
const cfg = require("../lib/test-db").config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => ({ server: { api_port: 0 }, mysql: { ...cfg, database: DB } }),
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", fakeDb);
stub("middlewares/upload.js", { single: () => (req, res, next) => next(), array: () => (req, res, next) => next() });

// cost-lock.ctrl.js thật, mỗi lần gọi là 1 bản riêng (cấu hình + bộ đếm sai riêng)
function loadCostCtrl(name) {
  const src = fs.readFileSync(path.join(BACKEND, "controllers", "cost-lock.ctrl.js"), "utf8");
  const conf = { server: { api_port: 3456 }, mysql: { host: "x", database: "keep_me" }, app_lock: { salt: "s", hash: "h" } };
  const writes = [];
  const fakeFile = path.join(OUT, `fake-lan-config-${name}.json`);
  const fakeFs = {
    writeFileSync: (p, data) => {
      writes.push({ path: p, data: String(data) });
      fs.writeFileSync(fakeFile, data);
    },
  };
  const fakeDir = path.join(OUT, "fake", "backend", "controllers");
  const req = (id) => (id === "fs" ? fakeFs : id === "../config/db" ? { getConfig: () => conf } : require(id));
  const m = { exports: {} };
  new Function("require", "module", "exports", "__dirname", "__filename", src)(req, m, m.exports, fakeDir, path.join(fakeDir, "cost-lock.ctrl.js"));
  return { ctrl: m.exports, conf, writes };
}
function costRouter(ctrl) {
  const r = express.Router();
  r.get("/status", ctrl.status);
  r.post("/setup", ctrl.setup);
  r.post("/unlock", ctrl.unlock);
  r.post("/change", ctrl.change);
  return r;
}
// Kiểm tra file routes thật khai báo đúng 4 đường dẫn
{
  const routesSrc = fs.readFileSync(path.join(BACKEND, "routes", "cost-lock.routes.js"), "utf8");
  for (const s of ['get("/status", ctrl.status)', 'post("/setup", ctrl.setup)', 'post("/unlock", ctrl.unlock)', 'post("/change", ctrl.change)'])
    if (!routesSrc.includes(s)) throw new Error("routes thiếu " + s);
  const serverSrc = fs.readFileSync(path.join(BACKEND, "server.js"), "utf8");
  if (!serverSrc.includes('app.use("/api/cost-lock", costLockRoutes)')) throw new Error("server.js chưa gắn /api/cost-lock");
}

const results = [];
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info)}` : ""}`);
}
function call(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const rq = http.request(
      { host: "127.0.0.1", port, path: p, method, headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {} },
      (res) => {
        let s = "";
        res.on("data", (c) => (s += c));
        res.on("end", () => resolve({ status: res.statusCode, data: s ? JSON.parse(s) : {} }));
      },
    );
    rq.on("error", reject);
    if (data) rq.write(data);
    rq.end();
  });
}

async function apiTests(port, B) {
  console.log("--- API /t/cost-lock (bản riêng) ---");
  const c = (m, p, b) => call(port, m, `/t/cost-lock${p}`, b);
  let r = await c("GET", "/status");
  check("status khi chưa đặt: has_password=false, hiện 2 phút", r.status === 200 && r.data.has_password === false && r.data.reveal_minutes === 2, r);
  r = await c("POST", "/unlock", { password: "1234" });
  check("unlock khi chưa đặt -> 409 need_setup", r.status === 409 && r.data.need_setup === true, r);
  r = await c("POST", "/change", { password: "1234", new_password: "abcd" });
  check("change khi chưa đặt -> 409", r.status === 409 && r.data.need_setup === true, r);
  r = await c("POST", "/setup", { password: "123" });
  check("setup mật khẩu 3 ký tự -> 400", r.status === 400, r);
  r = await c("POST", "/setup", { password: 12345 });
  check("setup mật khẩu không phải chuỗi -> 400", r.status === 400, r);
  check("chưa ghi file khi lỗi", B.writes.length === 0, B.writes.length);
  r = await c("POST", "/setup", { password: "1234", reveal_minutes: 5 });
  check("setup đúng -> ok, hiện 5 phút", r.status === 200 && r.data.ok && r.data.reveal_minutes === 5, r);
  const w = B.writes[B.writes.length - 1];
  check("ghi vào đúng đường dẫn .../lan-config.json (giả)", w && path.basename(w.path) === "lan-config.json" && !w.path.startsWith(ROOT), w?.path);
  const saved = JSON.parse(w.data);
  check("file lưu salt + hash, không có mật khẩu gốc", saved.cost_lock?.salt && /^[0-9a-f]{64}$/.test(saved.cost_lock.hash) && !w.data.includes('"1234"'), saved.cost_lock);
  check("giữ nguyên các mục khác của lan-config (mysql, app_lock, server)", saved.mysql?.database === "keep_me" && saved.app_lock?.hash === "h" && saved.server?.api_port === 3456);
  r = await c("POST", "/setup", { password: "9999" });
  check("setup lần 2 -> 409 (không ghi đè)", r.status === 409, r);
  r = await c("GET", "/status");
  check("status sau khi đặt: has_password=true, 5 phút", r.data.has_password === true && r.data.reveal_minutes === 5, r);
  r = await c("POST", "/unlock", { password: "0000" });
  check("unlock sai -> 403 'Còn 4 lần thử'", r.status === 403 && /Còn 4 lần/.test(r.data.error), r);
  r = await c("POST", "/unlock", {});
  check("unlock thiếu mật khẩu -> 403", r.status === 403, r);
  r = await c("POST", "/unlock", { password: "1234" });
  check("unlock đúng -> ok + reveal_minutes", r.status === 200 && r.data.ok && r.data.reveal_minutes === 5, r);
  r = await c("POST", "/unlock", { password: "0000" });
  check("unlock đúng xong thì bộ đếm sai về lại (Còn 4 lần)", r.status === 403 && /Còn 4 lần/.test(r.data.error), r);
  r = await c("POST", "/change", { password: "0000", reveal_minutes: 10 });
  check("change sai mật khẩu hiện tại -> 403", r.status === 403, r);
  const hashBefore = B.conf.cost_lock.hash;
  r = await c("POST", "/change", { password: "1234", new_password: "12" });
  check("change mật khẩu mới quá ngắn -> 400", r.status === 400 && B.conf.cost_lock.hash === hashBefore, r);
  r = await c("POST", "/change", { password: "1234", reveal_minutes: 10 });
  check("change chỉ đổi thời gian hiện -> 10 phút, mật khẩu giữ nguyên", r.status === 200 && r.data.reveal_minutes === 10 && B.conf.cost_lock.hash === hashBefore, r);
  r = await c("POST", "/change", { password: "1234", reveal_minutes: 7 });
  check("thời gian không hợp lệ (7) -> bỏ qua, vẫn 10", r.status === 200 && r.data.reveal_minutes === 10, r);
  r = await c("POST", "/change", { password: "1234", new_password: "abcd" });
  check("đổi mật khẩu -> ok, giữ thời gian 10 phút", r.status === 200 && r.data.reveal_minutes === 10 && B.conf.cost_lock.hash !== hashBefore, r);
  r = await c("POST", "/unlock", { password: "1234" });
  check("mật khẩu cũ không còn dùng được", r.status === 403, r);
  r = await c("POST", "/unlock", { password: "abcd" });
  check("mật khẩu mới dùng được", r.status === 200 && r.data.ok, r);
  // Chống dò: 5 lần sai -> khóa
  let last;
  for (let i = 0; i < 5; i++) last = await c("POST", "/unlock", { password: "x" + i });
  check("sai lần thứ 5 -> 'Đã khóa 5 phút'", last.status === 403 && /Đã khóa 5 phút/.test(last.data.error), last);
  r = await c("POST", "/unlock", { password: "abcd" });
  check("đang bị khóa: nhập đúng vẫn 429", r.status === 429 && /5 phút/.test(r.data.error), r);
  r = await c("POST", "/change", { password: "abcd", reveal_minutes: 1 });
  check("đang bị khóa: đổi trong Cài đặt cũng 429", r.status === 429, r);
}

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
    const P = [
      ["CPU-1", "CPU Intel Core i5-12400F", "CPU", 6, 2450000, 2750000],
      ["RAM-1", "RAM Kingston Fury 16GB DDR4 3200", "RAM", 14, 820000, 950000],
      ["SSD-1", "SSD Samsung 980 500GB NVMe", "SSD", 9, 890000, 1050000],
      ["VGA-1", "VGA Gigabyte RTX 4060 8GB", "VGA", 2, 7350000, 8190000],
      ["MOU-1", "Chuột Logitech G102 Lightsync", "Chuột", 25, 330000, 450000],
      ["HEAD-1", "Tai nghe HyperX Cloud Stinger", "Tai nghe", 8, 0, 790000],
    ];
    for (const [sku, name, cat, stock, cost, price] of P)
      await pool.query("INSERT INTO products (sku, name, category, stock, cost_price, retail_price) VALUES (?,?,?,?,?,?)", [sku, name, cat, stock, cost, price]);

    const A = loadCostCtrl("ui"); // bản dùng cho giao diện
    const B = loadCostCtrl("api"); // bản riêng để thử API (bộ đếm sai riêng)
    const app = express();
    app.use(cors());
    app.use(express.json());
    app.get("/api/app-lock/status", (req, res) => res.json({ has_password: true, idle_minutes: 0 }));
    app.post("/api/app-lock/unlock", (req, res) => res.json({ ok: true }));
    app.get("/api/auth/info", (req, res) => res.json({ ok: true, pc_key: "TEST-KEY-1234", mobile_pin: "246810" }));
    app.use("/api/cost-lock", costRouter(A.ctrl));
    app.use("/t/cost-lock", costRouter(B.ctrl));
    const R = (f) => require(path.join(BACKEND, "routes", f));
    for (const [p, f] of [
      ["products", "product.routes"], ["categories", "category.routes"], ["brands", "brand.routes"], ["customers", "customer.routes"],
      ["checkout", "checkout.route"], ["invoices", "invoice.route"], ["warranties", "warranty.route"], ["settings", "settings.routes"],
      ["system", "system.routes"], ["suppliers", "supplier.routes"], ["purchases", "purchase.routes"], ["debts", "debt.routes"],
      ["dashboard", "dashboard.routes"], ["quotations", "quotation.routes"],
    ]) app.use(`/api/${p}`, R(f));
    app.set("io", { emit() {}, engine: { clientsCount: 0 } });
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = server.address().port;
    console.log("Máy chủ test:", port);

    await apiTests(port, B);

    console.log("--- Giao diện (Electron) ---");
    const electron = require(path.join(ROOT, "node_modules", "electron"));
    const uiCode = await new Promise((resolve) => {
      const child = spawn(electron, [path.join(__dirname, "cost-electron.js")], {
        env: { ...process.env, QV_PORT: String(port), QV_OUT: OUT, QV_SRC: path.join(ROOT, "src"), ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
        stdio: ["ignore", "inherit", "inherit"],
      });
      const timer = setTimeout(() => child.kill(), 360000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c ?? 1);
      });
    });
    check("Giao diện: tất cả PASS", uiCode === 0, uiCode);
    check("Giao diện đã đặt + đổi mật khẩu qua máy chủ (file giả)", A.conf.cost_lock?.hash && A.writes.length >= 3, A.writes.length);
    check("lan-config.json THẬT không bị đổi", fs.readFileSync(REAL_CONFIG, "utf8") === realConfigBefore);
    const fail = results.filter((r) => !r.ok).length;
    console.log(`\nMÁY CHỦ + TỔNG: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
    code = fail ? 1 : 0;
  } catch (e) {
    console.error(e);
  } finally {
    server?.close();
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    for (const f of fs.readdirSync(OUT)) if (f.startsWith("fake-lan-config")) fs.rmSync(path.join(OUT, f));
    console.log("Đã xoá database tạm + file cấu hình giả");
    process.exit(code);
  }
})();
