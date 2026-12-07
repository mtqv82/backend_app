// Test giao diện "Sổ quỹ thu chi": máy chủ test (MariaDB RIÊNG do tests/run.js tự bật, database tạm) + Electron mở src/index.html.
// KHÔNG đụng MySQL thật, lan-config.json thật, thư mục backups / uploads thật. Xuất Excel được thay bằng bản ghi lại (không ghi file).
// node cashbook-ui-run.js <rootDir> <outDir>
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const OUT = path.resolve(process.argv[3]);
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_cbui_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const testDb = require("../lib/test-db");
const cfg = testDb.config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
fs.mkdirSync(OUT, { recursive: true });
const BK = path.join(OUT, "bk");
fs.mkdirSync(BK, { recursive: true });

const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null;
const snapDir = (dir) => {
  const out = [];
  const walk = (d, rel) => {
    let items = [];
    try {
      items = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.isDirectory()) walk(path.join(d, it.name), r);
      else out.push(`${r}:${fs.statSync(path.join(d, it.name)).size}`);
    }
  };
  walk(dir, "");
  return out.sort().join("|");
};
const realBackupsBefore = snapDir(path.join(ROOT, "backups"));
const realUploadsBefore = snapDir(path.join(ROOT, "uploads"));

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cors = require(path.join(ROOT, "node_modules", "cors"));
const { Server: IoServer } = require(path.join(ROOT, "node_modules", "socket.io"));

const results = [];
const check = (name, ok, info) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + JSON.stringify(info).slice(0, 900) : ""}`);
};
const quiet = async (fn) => {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
  }
};

let pool = null;
const fakeConfig = { server: { api_port: 0 }, mysql: { ...cfg, database: DB }, backup: { dir: "", enabled: false, time: "22:00" } };
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => fakeConfig,
  updateConfig: () => {
    throw new Error("test không được gọi updateConfig");
  },
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", fakeDb);
stub("middlewares/upload.js", { single: () => (req, res, next) => next(), array: () => (req, res, next) => next() });

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

(async () => {
  let code = 1;
  let admin = null;
  let server = null;
  let io = null;
  try {
    admin = mysql.createPool({ ...cfg, connectionLimit: 2 });
    const [[{ port }]] = await admin.query("SELECT @@port port");
    if (Number(port) !== cfg.port) throw new Error("sai máy chủ test");
    await testDb.verify(admin);
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const sync = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));
    const mk = await quiet(() => sync.syncSchema({ apply: true, noBackup: true }));
    check("Database tạm cho giao diện", mk.left === 0, mk);
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });

    // ---- Dữ liệu mẫu (cửa hàng linh kiện), sổ quỹ trống ----
    await pool.query("UPDATE store_settings SET name = 'Máy tính Quốc Vượng (test)', address = '12 Đường Thử, Hà Nội', phoneSales = '0900 000 000' WHERE id = 1");
    await pool.query("INSERT INTO customers (customer_code, name, phone, address, type) VALUES ('KH000001','Anh Tuấn','0912345678','Ninh Bình','Khách lẻ'),('KH-LE','Khách lẻ',NULL,'','Khách lẻ')");
    await pool.query("INSERT INTO categories (id, name, prefix) VALUES (1,'CPU','CPU'),(2,'RAM','RAM'),(3,'VGA','VGA')");
    const P = [
      ["CPU-001", "Intel Core i5-12400F (Box)", "CPU", "Intel", 6, 2650000],
      ["RAM-001", "Kingston Fury Beast 16GB DDR4 3200", "RAM", "Kingston", 12, 780000],
      ["VGA-001", "ASUS Dual RTX 4060 8GB", "VGA", "ASUS", 3, 7350000],
    ];
    for (const p of P) {
      await pool.query("INSERT INTO products (sku, name, category, brand, stock, cost_price, retail_price) VALUES (?,?,?,?,?,?,?)", [...p, Math.round(p[5] * 1.15)]);
      await pool.query("INSERT INTO stock_movements (product_sku, change_qty, stock_after, type) VALUES (?,?,?, 'OPENING')", [p[0], p[4], p[4]]);
    }

    // ---- Máy chủ test ----
    const svc = require(path.join(BACKEND, "services", "backup.js"));
    svc.CONFIG_PATH = path.join(BK, "lan-config.json");
    svc.UPLOADS = path.join(BK, "uploads");
    svc.DEFAULT_DIR = path.join(BK, "backups");
    const app = express();
    app.use(cors());
    app.use("/api/stock-counts", express.json({ limit: "5mb" }));
    app.use(express.json());
    app.get("/api/app-lock/status", (req, res) => res.json({ has_password: true, idle_minutes: 0 }));
    app.post("/api/app-lock/unlock", (req, res) => res.json({ ok: true }));
    app.get("/api/auth/info", (req, res) => res.json({ ok: true, pc_key: "TEST-KEY-1234", mobile_pin: "246810" }));
    app.get("/api/cost-lock/status", (req, res) => res.json({ has_password: true, reveal_minutes: 2 }));
    // Dời hóa đơn (và dòng sổ quỹ của nó) về hôm qua 15:00: giả "bán hôm qua, hôm nay khách mang trả"
    app.post("/t/backdate", async (req, res) => {
      const inv = Number(req.body.inv);
      const d = new Date();
      d.setDate(d.getDate() - 1);
      const when = `${ymd(d)} 15:00:00`;
      await pool.query("UPDATE invoices SET created_at = ? WHERE id = ?", [when, inv]);
      await pool.query("UPDATE cash_entries SET created_at = ? WHERE ref_type = 'invoice' AND ref_id = ? AND kind = 'SALE'", [when, inv]);
      res.json({ ok: true, when });
    });
    app.get("/t/entries", async (req, res) =>
      res.json((await pool.query("SELECT id, code, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') t, direction, fund, amount, kind, category, pnl, partner, note, ref_code FROM cash_entries ORDER BY id"))[0]),
    );
    const R = (f) => require(path.join(BACKEND, "routes", f));
    for (const [p, f] of [
      ["products", "product.routes"], ["categories", "category.routes"], ["brands", "brand.routes"], ["customers", "customer.routes"],
      ["checkout", "checkout.route"], ["invoices", "invoice.route"], ["warranties", "warranty.route"], ["settings", "settings.routes"],
      ["system", "system.routes"], ["suppliers", "supplier.routes"], ["purchases", "purchase.routes"], ["debts", "debt.routes"],
      ["dashboard", "dashboard.routes"], ["quotations", "quotation.routes"], ["backup", "backup.routes"], ["stock-counts", "stock-count.routes"],
      ["services", "service.routes"], ["repairs", "repair.routes"], ["cashbook", "cashbook.routes"],
    ]) app.use(`/api/${p}`, R(f));
    const httpServer = http.createServer(app);
    io = new IoServer(httpServer, { cors: { origin: "*" } });
    app.set("io", io);
    server = await new Promise((r) => httpServer.listen(0, "127.0.0.1", () => r(httpServer)));
    console.log("--- Giao diện (Electron) ---", `http://127.0.0.1:${server.address().port}`);

    const electron = require(path.join(ROOT, "node_modules", "electron"));
    const uiCode = await new Promise((resolve) => {
      const child = spawn(electron, [path.join(__dirname, "cashbook-electron.js")], {
        env: { ...process.env, QV_PORT: String(server.address().port), QV_OUT: OUT, QV_SRC: path.join(ROOT, "src"), ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
        stdio: ["ignore", "inherit", "inherit"],
      });
      const timer = setTimeout(() => child.kill(), 420000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c ?? 1);
      });
    });
    check("Giao diện: tất cả PASS", uiCode === 0, uiCode);

    // ---- Sau giao diện: database đúng như đã thao tác ----
    const [rows] = await pool.query("SELECT kind, direction, fund, amount, category, pnl FROM cash_entries ORDER BY id");
    const sum = (f) => rows.filter((x) => x.fund === f).reduce((s, x) => s + (x.direction === "IN" ? 1 : -1) * Number(x.amount), 0);
    check("Số dư cuối trong database: tiền mặt 3.150.000, ngân hàng 2.000.000", sum("CASH") === 3150000 && sum("BANK") === 2000000, { cash: sum("CASH"), bank: sum("BANK") });
    check("Lần chuyển quỹ đã xóa không để lại dòng nào (còn đúng 2 dòng của lần chuyển kia)", rows.filter((x) => x.kind === "TRANSFER").length === 2, rows.filter((x) => x.kind === "TRANSFER"));
    check(
      "Phiếu 'Chủ rút tiền' tự bỏ tích lãi lỗ, 'Tiền điện' / 'Thu khác' tính lãi lỗ",
      rows.some((x) => x.category === "Chủ rút tiền" && !Number(x.pnl)) && rows.some((x) => x.category === "Tiền điện" && Number(x.pnl) && Number(x.amount) === 1300000) &&
        rows.some((x) => x.category === "Thu khác" && Number(x.pnl) && x.fund === "BANK"),
      rows.filter((x) => x.kind === "MANUAL"),
    );
    if (realConfigBefore !== null) check("lan-config.json THẬT không bị đổi", fs.readFileSync(REAL_CONFIG, "utf8") === realConfigBefore);
    check("Thư mục backups / uploads THẬT không bị đụng", snapDir(path.join(ROOT, "backups")) === realBackupsBefore && snapDir(path.join(ROOT, "uploads")) === realUploadsBefore);
    code = results.every((x) => x.ok) ? 0 : 1;
  } catch (err) {
    console.error("LỖI TEST:", err);
  } finally {
    io?.close();
    server?.close();
    server?.closeAllConnections?.();
    await pool?.end().catch(() => {});
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``).catch(() => {});
      await admin.end().catch(() => {});
    }
    console.log(`\nMÁY CHỦ + TỔNG: ${results.filter((x) => x.ok).length}/${results.length} PASS`);
    process.exit(code);
  }
})();
