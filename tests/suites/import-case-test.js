// Nhập Excel: loại / hãng gõ khác hoa thường -> dùng đúng tên đang có. Database tạm qv_sync_case_tmp (xoá khi xong).
const path = require("path");
const ROOT = process.argv[2];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_case_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const cfg = require("../lib/test-db").config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const fakeDb = { query: (...a) => pool.query(...a), getConnection: () => pool.getConnection(), getConfig: () => ({ server: { api_port: 0 }, mysql: { ...cfg, database: DB } }) };
const dbKey = require.resolve(path.join(BACKEND, "config", "db.js"));
require.cache[dbKey] = { id: dbKey, filename: dbKey, loaded: true, exports: fakeDb };
const call = async (fn, body) => {
  const res = { statusCode: 200 };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  await fn({ params: {}, query: {}, body, app: { get: () => null } }, res);
  return res;
};
let fail = 0;
const check = (name, ok, info) => { if (!ok) fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "\n      " + JSON.stringify(info)}`); };
(async () => {
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const log = console.log; console.log = () => {};
    try { await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true }); } finally { console.log = log; }
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 5 });
    await pool.query("INSERT IGNORE INTO categories (name, prefix) VALUES ('RAM','RAM'), ('Khác','KHAC'), ('Màn hình','MH')");
    await pool.query("INSERT IGNORE INTO brands (name) VALUES ('Kingston'), ('ASUS')");
    await pool.query("INSERT INTO products (sku, name, category, brand, stock) VALUES ('OLD-1', 'Ram cũ có sẵn', 'RAM', 'Kingston', 1)");
    const product = require(path.join(BACKEND, "controllers", "product.ctrl.js"));
    const res = await call(product.importExcel, [
      { row: 2, sku: "EX-1", autoSku: true, name: "Ram 4gb ddr3 Cũ", category: "Ram", brand: "kingston", stock: 60, retailPrice: 150000 },
      { row: 3, sku: "EX-2", autoSku: true, name: "Màn LG 24", category: "man hinh", brand: "asus", stock: 2 },
      { row: 4, sku: "EX-3", autoSku: true, name: "Tai nghe A", category: "Tai Nghe", brand: "Havit", stock: 1 },
      { row: 5, sku: "EX-4", autoSku: true, name: "Tai nghe B", category: "tai nghe", brand: "HAVIT", stock: 1 },
      { row: 6, sku: "OLD-1", name: "Ram cũ có sẵn", category: "ram", brand: "KINGSTON", stock: 2 },
    ]);
    check("Nhập thành công", res.statusCode === 200, res.body);
    const [rows] = await pool.query("SELECT sku, category, brand, stock FROM products ORDER BY sku");
    const by = Object.fromEntries(rows.map((r) => [r.sku, r]));
    check("'Ram' -> 'RAM', 'kingston' -> 'Kingston'", by["EX-1"]?.category === "RAM" && by["EX-1"]?.brand === "Kingston", by["EX-1"]);
    check("'man hinh' (không dấu) -> 'Màn hình', 'asus' -> 'ASUS'", by["EX-2"]?.category === "Màn hình" && by["EX-2"]?.brand === "ASUS", by["EX-2"]);
    check("Loại / hãng mới gõ 2 kiểu trong cùng file -> dùng chung tên đầu tiên", by["EX-3"]?.category === "Tai Nghe" && by["EX-4"]?.category === "Tai Nghe" && by["EX-4"]?.brand === "Havit", [by["EX-3"], by["EX-4"]]);
    check("SKU đã có, gõ 'ram' -> giữ 'RAM', cộng tồn kho", by["OLD-1"]?.category === "RAM" && by["OLD-1"]?.brand === "Kingston" && by["OLD-1"]?.stock === 3, by["OLD-1"]);
    const [cats] = await pool.query("SELECT name FROM categories ORDER BY name");
    check("Danh mục không sinh thêm tên trùng", cats.map((c) => c.name).join("|") === "Khác|Màn hình|RAM|Tai Nghe", cats.map((c) => c.name));
    const [[{ n }]] = await pool.query("SELECT COUNT(*) n FROM products WHERE BINARY category NOT IN (SELECT BINARY name FROM categories)");
    check("Mọi sản phẩm ghi đúng tên loại trong danh mục", Number(n) === 0, n);
  } catch (e) {
    check("Không lỗi khi chạy test", false, e.stack);
  } finally {
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    console.log(`\n${fail ? fail + " FAIL" : "ALL PASS"} — đã xoá ${DB}`);
    process.exit(fail ? 1 : 0);
  }
})();
