// Test giao diện "Kiểm kê kho": máy chủ test (MariaDB RIÊNG do tests/run.js tự bật, database tạm) + Electron mở src/index.html.
// KHÔNG đụng MySQL thật, lan-config.json thật, thư mục backups / uploads thật.
// node stockcount-ui-run.js <rootDir> <outDir>
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const OUT = path.resolve(process.argv[3]);
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_kkui_tmp";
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

    // ---- Dữ liệu mẫu (cửa hàng linh kiện) ----
    await pool.query("UPDATE store_settings SET name = 'Máy tính Quốc Vượng (test)', address = '12 Đường Thử, Hà Nội', phoneSales = '0900 000 000' WHERE id = 1");
    await pool.query("INSERT INTO categories (id, name, prefix) VALUES (1,'CPU','CPU'),(2,'Mainboard','MB'),(3,'RAM','RAM'),(4,'SSD','SSD'),(5,'VGA','VGA')");
    const P = [
      ["CPU-001", "Intel Core i5-12400F (Box)", "CPU", "Intel", 6, 2650000],
      ["CPU-002", "AMD Ryzen 5 5600 (Tray)", "CPU", "AMD", 4, 2050000],
      ["CPU-003", "Intel Core i3-12100F", "CPU", "Intel", 3, 1750000],
      ["MB-001", "ASUS PRIME B760M-K D4", "Mainboard", "ASUS", 5, 2300000],
      ["MB-002", "GIGABYTE B550M AORUS ELITE", "Mainboard", "Gigabyte", 2, 2450000],
      ["MB-003", "MSI H610M-E DDR4", "Mainboard", "MSI", 0, 1450000],
      ["RAM-001", "Kingston Fury Beast 16GB DDR4 3200", "RAM", "Kingston", 12, 780000],
      ["RAM-002", "Kingston Fury Beast 8GB DDR4 3200", "RAM", "Kingston", 9, 420000],
      ["RAM-003", "Corsair Vengeance 32GB (2x16) DDR5 5600", "RAM", "Corsair", 2, 2850000],
      ["SSD-001", "Samsung 980 500GB NVMe", "SSD", "Samsung", 7, 950000],
      ["SSD-002", "Kingston NV2 1TB NVMe", "SSD", "Kingston", 5, 1250000],
      ["SSD-003", "WD Blue SN580 2TB", "SSD", "WD", 0, 2950000],
      ["VGA-001", "ASUS Dual RTX 4060 8GB", "VGA", "ASUS", 3, 7350000],
      ["VGA-002", "GIGABYTE RX 7600 Gaming OC 8GB", "VGA", "Gigabyte", 1, 6250000],
      ["VGA-009", "MSI GT 1030 2GB", "VGA", "MSI", 0, 1650000],
      ["PK-001", "Keo tản nhiệt Arctic MX-4 4g", null, "Arctic", 15, 120000],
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
    // Giả "bán hàng" sau lúc lấy số: đổi tồn + ghi thẻ kho
    app.post("/t/move", async (req, res) => {
      const { sku, n } = req.body;
      const [[p]] = await pool.query("SELECT stock FROM products WHERE sku = ?", [sku]);
      await pool.query("UPDATE products SET stock = ? WHERE sku = ?", [p.stock + n, sku]);
      await pool.query("INSERT INTO stock_movements (product_sku, change_qty, stock_after, type) VALUES (?,?,?, 'SALE')", [sku, n, p.stock + n]);
      res.json({ ok: true });
    });
    app.get("/t/stock", async (req, res) => res.json((await pool.query("SELECT sku, stock FROM products ORDER BY sku"))[0]));
    // Serial mẫu cho phần quét serial / cân bằng kho
    app.post("/t/serials", async (req, res) => {
      const { sku, serials, status = "IN_STOCK" } = req.body;
      for (const s of serials) await pool.query("INSERT INTO product_serials (product_sku, serial_number, status) VALUES (?,?,?)", [sku, s, status]);
      res.json({ ok: true });
    });
    app.get("/t/serials", async (req, res) =>
      res.json((await pool.query("SELECT product_sku AS sku, serial_number AS serial, status FROM product_serials ORDER BY id"))[0]));
    const R = (f) => require(path.join(BACKEND, "routes", f));
    for (const [p, f] of [
      ["products", "product.routes"], ["categories", "category.routes"], ["brands", "brand.routes"], ["customers", "customer.routes"],
      ["checkout", "checkout.route"], ["invoices", "invoice.route"], ["warranties", "warranty.route"], ["settings", "settings.routes"],
      ["system", "system.routes"], ["suppliers", "supplier.routes"], ["purchases", "purchase.routes"], ["debts", "debt.routes"],
      ["dashboard", "dashboard.routes"], ["quotations", "quotation.routes"], ["backup", "backup.routes"], ["stock-counts", "stock-count.routes"],
    ]) app.use(`/api/${p}`, R(f));
    const httpServer = http.createServer(app);
    io = new IoServer(httpServer, { cors: { origin: "*" } });
    app.set("io", io);
    server = await new Promise((r) => httpServer.listen(0, "127.0.0.1", () => r(httpServer)));
    const stockBefore = (await pool.query("SELECT sku, stock FROM products ORDER BY sku"))[0];
    console.log("--- Giao diện (Electron) ---", `http://127.0.0.1:${server.address().port}`);

    const electron = require(path.join(ROOT, "node_modules", "electron"));
    const uiCode = await new Promise((resolve) => {
      const child = spawn(electron, [path.join(__dirname, "stockcount-electron.js")], {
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

    // Kiểm kê chỉ sửa tồn kho khi "Cân bằng kho"; giao diện cân bằng rồi hoàn tác -> như cũ (ngoài 1 lần giả bán hàng CPU-001 -1)
    const stockAfter = (await pool.query("SELECT sku, stock FROM products ORDER BY sku"))[0];
    const expect = stockBefore.map((x) => `${x.sku}:${x.sku === "CPU-001" ? x.stock - 1 : x.stock}`).join(",");
    check("Tồn kho trên app như cũ (cân bằng kho rồi hoàn tác)", stockAfter.map((x) => `${x.sku}:${x.stock}`).join(",") === expect, { stockAfter, expect });
    const [stm] = await pool.query("SELECT product_sku AS sku, SUM(change_qty) AS n, COUNT(*) AS c FROM stock_movements WHERE type = 'STOCKTAKE' GROUP BY product_sku ORDER BY product_sku");
    check("Thẻ kho: VGA-001, VGA-009 mỗi mã 2 dòng 'Kiểm kê' (cân bằng + hoàn tác), cộng lại 0", stm.length === 2 && stm.every((m) => Number(m.n) === 0 && Number(m.c) === 2) && stm.map((m) => m.sku).join(",") === "VGA-001,VGA-009", stm);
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
