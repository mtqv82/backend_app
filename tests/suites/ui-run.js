// Test giao diện THẬT: Dashboard + Cài đặt trong Electron (ẩn), nối vào máy chủ test riêng.
// - Database tạm qv_sync_ui_tmp (tạo bằng syncSchema, xoá khi xong). Không đụng database / máy chủ thật.
// - Máy chủ test: các route thật của backend, cổng ngẫu nhiên, không có middleware xác thực (không ghi lan-config).
// node ui-run.js <rootDir> <outDir>
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const ROOT = process.argv[2];
const OUT = process.argv[3];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_ui_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
fs.mkdirSync(OUT, { recursive: true });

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

// ---------- Dữ liệu mẫu (ngẫu nhiên có hạt giống -> lần nào chạy cũng giống nhau) ----------
let seed = 20261205;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

async function seedData(q) {
  await q(`UPDATE store_settings SET name='MÁY TÍNH QUỐC VƯỢNG', slogan='PC Gaming • Đồ họa • Linh kiện', address='156 Ngô Tất Tố, P. Thiên Trường, Ninh Bình',
    phoneSales='0943.17.13.19', phoneWarranty='0904.115.222', fanpage='quocvuongpcnd', website='maytinhquocvuong.com',
    low_stock_limit=3,
    warranty_terms='- Thời hạn nhận và trả bảo hành: Vào buổi chiều các ngày trong tuần và chủ nhật trừ Lễ Tết\n- Khách hàng kiểm tra hàng hóa trước khi xuất ra khỏi kho, hàng hóa xuất ra khỏi kho miễn đổi lại.\n- Hàng chỉ được bảo hành khi có phiếu bảo hành và tem bảo hành còn nguyên vẹn, không rách nát.\n- Không bảo hành trong trường hợp chập, cháy, nổ, lỗi do người sử dụng, phần mềm, virus, dán đè tem khách lên tem cửa hàng' WHERE id=1`);
  const customers = ["Anh Ba", "Chị Tư", "Anh Năm Thợ", "Cô Sáu", "Anh Bảy", "Chú Tám"];
  for (const [i, n] of customers.entries()) await q("INSERT INTO customers (id, customer_code, name, phone) VALUES (?, ?, ?, ?)", [i + 1, `KH0${i + 1}`, n, `09010000${i}`]);
  const P = [
    ["CPU-1", "CPU Intel Core i5-12400F", "CPU", 6, 2450000, 2750000],
    ["CPU-2", "CPU AMD Ryzen 5 5600", "CPU", 2, 2300000, 2590000],
    ["RAM-1", "RAM Kingston Fury 16GB DDR4 3200", "RAM", 14, 820000, 950000],
    ["RAM-2", "RAM Corsair Vengeance 32GB DDR5", "RAM", 3, 2150000, 2490000],
    ["SSD-1", "SSD Samsung 980 500GB NVMe", "SSD", 9, 890000, 1050000],
    ["SSD-2", "SSD Kingston NV2 1TB", "SSD", 0, 1250000, 1450000],
    ["VGA-1", "VGA Gigabyte RTX 4060 8GB", "VGA", 2, 7350000, 8190000],
    ["VGA-2", "VGA ASUS RX 7600 8GB", "VGA", 1, 6400000, 7090000],
    ["MAIN-1", "Mainboard MSI B760M-A WiFi", "Mainboard", 5, 2900000, 3290000],
    ["PSU-1", "Nguồn Corsair CV650 650W", "Nguồn", 7, 1050000, 1250000],
    ["CASE-1", "Case Xigmatek Gaming X 3FX", "Case", 4, 520000, 690000],
    ["MON-1", "Màn hình LG 24MP60G 24 inch IPS", "Màn hình", 3, 2350000, 2690000],
    ["MOU-1", "Chuột Logitech G102 Lightsync", "Chuột", 25, 330000, 450000],
    ["KEY-1", "Bàn phím cơ E-Dra EK387", "Bàn phím", 0, 520000, 690000],
    ["HEAD-1", "Tai nghe HyperX Cloud Stinger", "Tai nghe", 8, 0, 790000], // chưa có giá vốn
    ["SV-1", "Công cài Win + phần mềm", "", 999, 0, 150000],
  ];
  for (const [sku, name, cat, stock, cost, price] of P) {
    await q("INSERT INTO products (sku, name, category, stock, cost_price, retail_price) VALUES (?,?,?,?,?,?)", [sku, name, cat, stock, cost, price]);
  }
  // Hóa đơn 70 ngày gần nhất
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let invId = 1;
  for (let back = 70; back >= 0; back--) {
    const day = new Date(today);
    day.setDate(day.getDate() - back);
    const n = back === 0 ? 3 : Math.floor(rnd() * 5) + (day.getDay() === 0 ? 2 : 0);
    for (let k = 0; k < n; k++) {
      const lines = [];
      const count = 1 + Math.floor(rnd() * 3);
      for (let l = 0; l < count; l++) {
        const p = pick(P);
        const qty = p[2] === "RAM" || p[2] === "Chuột" ? 1 + Math.floor(rnd() * 2) : 1;
        const ret = rnd() < 0.04 ? 1 : 0;
        lines.push({ sku: p[0], name: p[1], qty, ret: Math.min(ret, qty), price: p[5], cost: rnd() < 0.15 ? 0 : p[4] });
      }
      const sub = lines.reduce((s, x) => s + (x.qty - x.ret) * x.price, 0);
      const discount = rnd() < 0.25 ? Math.round((sub * 0.02) / 1000) * 1000 : 0;
      const vat = rnd() < 0.15 ? Math.round(((sub - discount) * 0.015) / 1000) * 1000 : 0;
      const total = sub - discount + vat;
      const cid = rnd() < 0.5 ? 1 + Math.floor(rnd() * customers.length) : null;
      const debt = cid && rnd() < 0.25 ? Math.round((total * 0.4) / 1000) * 1000 : 0;
      const hh = 8 + Math.floor(rnd() * 11);
      const at = `${ymd(day)} ${pad(back === 0 ? Math.min(hh, Math.max(new Date().getHours() - 1, 0)) : hh)}:${pad(Math.floor(rnd() * 60))}:00`;
      await q(
        `INSERT INTO invoices (id, customer_id, customer_name, sub_total, discount, vat_amount, final_total, paid_amount, debt_amount, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [invId, cid, cid ? customers[cid - 1] : "Khách lẻ", sub, discount, vat, total, total - debt, debt, at],
      );
      for (const x of lines) {
        await q("INSERT INTO invoice_details (invoice_id, product_sku, product_name, qty, returned_qty, price, cost_price, warranty) VALUES (?,?,?,?,?,?,?,?)",
          [invId, x.sku, x.name, x.qty, x.ret, x.price, x.cost, "36 Tháng"]);
      }
      if (debt && rnd() < 0.3) {
        await q("INSERT INTO debt_payments (receipt_code, invoice_id, customer_id, amount_paid, created_at) VALUES (?,?,?,?,?)",
          [`PT${invId}`, invId, cid, Math.round(debt / 2), at]);
      }
      invId++;
    }
  }
  const d = (back) => {
    const x = new Date(today);
    x.setDate(x.getDate() - back);
    return `${ymd(x)} 10:00:00`;
  };
  await q(`INSERT INTO purchase_orders (code, type, partner_name, total_amount, status, created_at) VALUES
    ('PN1', 'PURCHASE', 'NCC Phong Vũ', 24500000, 'COMPLETED', ?), ('PN2', 'PURCHASE', 'NCC Ánh Sáng', 11800000, 'COMPLETED', ?),
    ('TM1', 'BUYBACK', 'Khách bán máy cũ', 3200000, 'COMPLETED', ?)`, [d(3), d(20), d(2)]);
  await q(`INSERT INTO warranties (ticket_code, customer_name, customer_phone, product_name, receive_date, return_date, status) VALUES
    ('BH1', 'Anh Ba', '0901', 'VGA RTX 3060', ?, ?, 'Đang gửi hãng'),
    ('BH2', 'Chị Tư', '0902', 'Laptop Dell', ?, ?, 'Đang sửa chữa'),
    ('BH3', 'Cô Sáu', '0903', 'Màn hình LG', ?, NULL, 'Mới tiếp nhận'),
    ('BH4', 'Anh Bảy', '0904', 'SSD Samsung', ?, ?, 'Đã xong'),
    ('BH5', 'Chú Tám', '0905', 'Nguồn 650W', ?, ?, 'Đang xử lý'),
    ('BH6', 'Anh Ba', '0901', 'RAM 16GB', ?, ?, 'Đã trả khách')`,
    [d(12), d(5), d(9), d(1), d(1), d(4), d(2), d(6), d(-3), d(15), d(8)]);
  return invId - 1;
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
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8, dateStrings: false });
    const q = (sql, p) => pool.query(sql, p);
    const nInv = await seedData(q);
    console.log(`Đã tạo ${nInv} hóa đơn mẫu`);

    const app = express();
    app.use(cors());
    app.use(express.json());
    app.get("/api/auth/info", (req, res) => res.json({ ok: true, pc_key: "TEST-KEY-1234", mobile_pin: "246810" }));
    const R = (f) => require(path.join(BACKEND, "routes", f));
    for (const [p, f] of [
      ["products", "product.routes"], ["categories", "category.routes"], ["brands", "brand.routes"], ["customers", "customer.routes"],
      ["checkout", "checkout.route"], ["invoices", "invoice.route"], ["warranties", "warranty.route"], ["settings", "settings.routes"],
      ["system", "system.routes"], ["suppliers", "supplier.routes"], ["purchases", "purchase.routes"], ["debts", "debt.routes"],
      ["dashboard", "dashboard.routes"],
    ]) app.use(`/api/${p}`, R(f));
    app.get("/api/app-lock/status", (req, res) => res.json({ has_password: true, idle_minutes: 0 })); // màn hình khóa app: coi như đã mở
    app.post("/api/app-lock/unlock", (req, res) => res.json({ ok: true }));
    app.set("io", { emit() {}, engine: { clientsCount: 0 } });
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = server.address().port;
    console.log("Máy chủ test:", port);

    const electron = require(path.join(ROOT, "node_modules", "electron"));
    code = await new Promise((resolve) => {
      const child = spawn(electron, [path.join(__dirname, "ui-electron.js")], {
        env: { ...process.env, QV_PORT: String(port), QV_OUT: OUT, QV_SRC: path.join(ROOT, "src"), ELECTRON_ENABLE_LOGGING: "0" },
        stdio: ["ignore", "inherit", "inherit"],
      });
      const timer = setTimeout(() => child.kill(), 240000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c ?? 1);
      });
    });

    // Kiểm tra database sau khi lưu Cài đặt trên giao diện
    const [[s]] = await q("SELECT * FROM store_settings WHERE id = 1");
    fs.writeFileSync(path.join(OUT, "settings-after.json"), JSON.stringify(s, null, 2));
    const want = { prefix_order: "HD1", prefix_warranty: "BHQV", paper_size: "A5", tax_code: "0601234567",
      footer_note: "Cảm ơn quý khách đã tin tưởng Quốc Vượng PC!", low_stock_limit: 5 };
    const bad = Object.entries(want).filter(([k, v]) => s[k] !== v);
    const bankCols = Object.keys(s).filter((k) => k.startsWith("bank_"));
    console.log(!bad.length && !bankCols.length
      ? "DB SAU TEST: PASS (đủ ô đã lưu, không còn cột ngân hàng)"
      : `DB SAU TEST: FAIL ${JSON.stringify({ bad, bankCols })}`);
  } catch (e) {
    console.error(e);
  } finally {
    server?.close();
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    console.log("Đã xoá database tạm");
    process.exit(code);
  }
})();
