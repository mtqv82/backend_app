// Chạy importExcel THẬT (controllers/product.ctrl.js) trên database tạm, kể cả đường đi đầy đủ:
// file Excel mẫu đã điền -> readProductRows (frontend) -> importExcel (backend) -> kiểm tra DB.
// node import-test.js <rootDir>   (database tạm: qv_sync_xlsx_tmp, tạo mới rồi xoá khi xong)
const path = require("path");
const assert = require("assert");
const http = require("http");

const ROOT = process.argv[2];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_xlsx_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cfg = require("../lib/test-db").config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => ({ server: { api_port: 0 }, mysql: { ...cfg, database: DB } }),
};
const dbKey = require.resolve(path.join(BACKEND, "config", "db.js"));
require.cache[dbKey] = { id: dbKey, filename: dbKey, loaded: true, exports: fakeDb };

const call = async (fn, body) => {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  await fn({ params: {}, query: {}, body, app: { get: () => null } }, res);
  return res;
};
const one = async (sql, p) => (await pool.query(sql, p))[0][0];
const count = async (t) => (await one(`SELECT COUNT(*) n FROM ${t}`)).n;
let failed = 0;
async function run(name, fn) {
  try { await fn(); console.log("PASS", name); }
  catch (e) { failed++; console.log("FAIL", name, "\n   ", e.message); }
}

(async () => {
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
  const log = console.log; console.log = () => {};
  try { await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true }); }
  finally { console.log = log; }
  pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 5 });
  const product = require(path.join(BACKEND, "controllers", "product.ctrl.js"));

  // Dữ liệu có sẵn
  await pool.query("INSERT INTO suppliers (name) VALUES ('NCC Cũ')");
  await pool.query("INSERT INTO brands (name) VALUES ('Kingston'), ('Gigabyte'), ('Samsung')");
  await pool.query("INSERT INTO categories (name, prefix) VALUES ('RAM', 'RAM')");
  await pool.query(`INSERT INTO products (sku, name, category, brand, supplier_id, item_condition, stock, cost_price, dealer_price, retail_price, warranty, note)
    VALUES ('TST-001', 'SSD cũ tên cũ', 'SSD', 'Samsung', 1, 'Mới 100%', 3, 100000, 120000, 150000, '36 Tháng', 'ghi chú cũ')`);
  const prod = (sku) => one("SELECT p.*, s.name supplier FROM products p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE sku = ?", [sku]);
  const moves = (sku) => pool.query("SELECT change_qty, stock_after, type, note FROM stock_movements WHERE product_sku = ? ORDER BY id", [sku]).then((r) => r[0]);

  await run("SP mới có S/N, bảo hành trống: tồn = số S/N, BH theo tình trạng, tạo NCC mới, ghi thẻ kho", async () => {
    const r = await call(product.importExcel, [
      { row: 3, sku: "EX-AUTO-1", autoSku: true, name: "RAM Kingston 8GB", serial_numbers: ["SN-1", "SN-2", "SN-2"],
        category: "RAM", brand: null, condition: "like new", stock: 9, costPrice: 450000, dealerPrice: "500.000", retailPrice: "550,000đ",
        warranty: null, note: null, supplier: "NCC Mới" },
    ]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const p = await prod("EX-AUTO-1");
    assert.deepStrictEqual(
      [p.stock, p.item_condition, p.warranty, p.brand, p.category, p.supplier, Number(p.cost_price), Number(p.dealer_price), Number(p.retail_price), p.note],
      [2, "Like New 99%", "12 Tháng", "Kingston", "RAM", "NCC Mới", 450000, 500000, 550000, ""]);
    assert.strictEqual(await count("product_serials"), 2);
    assert.deepStrictEqual(await moves("EX-AUTO-1"), [{ change_qty: 2, stock_after: 2, type: "IMPORT", note: "Nhập Excel (sản phẩm mới)" }]);
    assert.match(r.body.message, /1 sản phẩm mới/);
    assert.deepStrictEqual(r.body.skippedSerials, []);
  });

  await run("SKU đã có, chỉ điền tồn + giá vốn: cộng tồn, cập nhật giá vốn, ô trống GIỮ NGUYÊN (trước đây giá về 0)", async () => {
    const r = await call(product.importExcel, [
      { row: 4, sku: "TST-001", autoSku: false, name: "SSD Samsung tên mới", serial_numbers: [], stock: 2, costPrice: "110.000" },
    ]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const p = await prod("TST-001");
    assert.deepStrictEqual(
      [p.name, p.stock, Number(p.cost_price), Number(p.dealer_price), Number(p.retail_price), p.warranty, p.category, p.brand, p.supplier, p.note, p.item_condition],
      ["SSD Samsung tên mới", 5, 110000, 120000, 150000, "36 Tháng", "SSD", "Samsung", "NCC Cũ", "ghi chú cũ", "Mới 100%"]);
    assert.deepStrictEqual(await moves("TST-001"), [{ change_qty: 2, stock_after: 5, type: "IMPORT", note: "Nhập Excel (cộng thêm)" }]);
    assert.match(r.body.message, /1 dòng nhập thêm vào sản phẩm đã có/);
  });

  await run("SKU đã có, điền đủ ô: cập nhật đủ (giá thợ, BH, loại, hãng, NCC, tình trạng, ghi chú)", async () => {
    const r = await call(product.importExcel, [
      { row: 5, sku: "TST-001", name: "SSD Samsung", stock: 0, costPrice: 1, dealerPrice: 2, retailPrice: 3, warranty: 6,
        category: "Ổ cứng", brand: "Samsung Electronics", supplier: "NCC Mới", condition: "Hàng Cũ (2nd)", note: "ghi chú mới" },
    ]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const p = await prod("TST-001");
    assert.deepStrictEqual(
      [p.stock, Number(p.cost_price), Number(p.dealer_price), Number(p.retail_price), p.warranty, p.category, p.brand, p.supplier, p.item_condition, p.note],
      [5, 1, 2, 3, "6 Tháng", "Ổ cứng", "Samsung Electronics", "NCC Mới", "Hàng Cũ (2nd)", "ghi chú mới"]);
    assert.ok(await one("SELECT 1 x FROM categories WHERE name = 'Ổ cứng'"), "loại mới chưa vào bảng categories");
    assert.ok(await one("SELECT 1 x FROM brands WHERE name = 'Samsung Electronics'"));
    assert.strictEqual((await one("SELECT COUNT(*) n FROM suppliers WHERE name = 'NCC Mới'")).n, 1, "NCC bị tạo trùng");
    assert.strictEqual((await moves("TST-001")).length, 1, "tồn +0 không ghi thẻ kho");
  });

  await run("SP mới để trống gần hết: loại Khác, hãng đoán từ tên, 'cũ' -> Hàng Cũ, BH 1 Tháng, giá 0", async () => {
    const r = await call(product.importExcel, [{ row: 6, sku: "TST-MB", name: "Mainboard Gigabyte H61M", stock: "3", condition: "cu" }]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const p = await prod("TST-MB");
    assert.deepStrictEqual(
      [p.category, p.brand, p.item_condition, p.warranty, p.stock, Number(p.cost_price), Number(p.retail_price), p.supplier_id, p.note],
      ["Khác", "Gigabyte", "Hàng Cũ (2nd)", "1 Tháng", 3, 0, 0, null, ""]);
  });

  await run("Giá: số lẻ làm tròn, '1.250.000' / '1,250,000' / '1250000 vnđ' đều = 1250000; BH 0 -> Không BH", async () => {
    const r = await call(product.importExcel, [
      { row: 7, sku: "TST-P1", name: "P1", costPrice: 1250000.4, dealerPrice: "1,250,000", retailPrice: "1250000 vnđ", warranty: "0" },
      { row: 8, sku: "TST-P2", name: "P2", retailPrice: " 1.250.000 ", warranty: "24T" },
    ]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const a = await prod("TST-P1"), b = await prod("TST-P2");
    assert.deepStrictEqual([Number(a.cost_price), Number(a.dealer_price), Number(a.retail_price), a.warranty], [1250000, 1250000, 1250000, "Không BH"]);
    assert.deepStrictEqual([Number(b.retail_price), b.warranty], [1250000, "24T"]);
  });

  await run("Dòng sai -> 400, báo đúng dòng + lý do, KHÔNG nhập dòng nào (kể cả dòng đúng)", async () => {
    const before = [await count("products"), await count("product_serials"), await count("stock_movements"), (await prod("TST-001")).stock];
    const r = await call(product.importExcel, [
      { row: 9, sku: "TST-OK", name: "Dòng đúng", stock: 1 },
      { row: 10, sku: "TST-BAD", name: "Dòng sai", retailPrice: "1.5tr", stock: "2.5", condition: "đẹp keng", warranty: 46000 },
      { row: 11, sku: "TST-001", name: "x", stock: -1, costPrice: -5, category: "x".repeat(51) },
    ]);
    assert.strictEqual(r.statusCode, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /Chưa nhập gì: file có 7 lỗi/);
    assert.deepStrictEqual(r.body.errors, [
      'Dòng 10: Tình trạng "đẹp keng" không rõ, ghi Mới 100% / Like New 99% / Hàng Cũ (2nd)',
      'Dòng 10: Bảo hành "46000" không hợp lệ (VD: 12, 12 Tháng, 1 năm)',
      'Dòng 10: Tồn kho "2.5" không phải số nguyên',
      'Dòng 10: Giá lẻ "1.5tr" không phải số tiền (ghi 1250000 hoặc 1.250.000)',
      "Dòng 11: Loại linh kiện dài quá 50 ký tự",
      'Dòng 11: Tồn kho "-1" không phải số nguyên',
      'Dòng 11: Giá vốn "-5" không phải số tiền (ghi 1250000 hoặc 1.250.000)',
    ]);
    const after = [await count("products"), await count("product_serials"), await count("stock_movements"), (await prod("TST-001")).stock];
    assert.deepStrictEqual(after, before);
  });

  await run("S/N đã có trong máy: bỏ qua + báo lại, tồn chỉ cộng S/N mới; trùng S/N giữa 2 dòng cũng bỏ qua", async () => {
    const r = await call(product.importExcel, [
      { row: 12, sku: "TST-001", name: "SSD Samsung", serial_numbers: ["SN-1", "SN-NEW-1"], stock: 50 },
      { row: 13, sku: "TST-SN", name: "SP serial", serial_numbers: ["SN-NEW-1", "SN-NEW-2"] },
    ]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.skippedSerials, ["SN-1 (dòng 12)", "SN-NEW-1 (dòng 13)"]);
    assert.strictEqual((await prod("TST-001")).stock, 6, "có S/N thì bỏ qua cột tồn kho, chỉ +1");
    assert.strictEqual((await prod("TST-SN")).stock, 1);
    assert.strictEqual((await one("SELECT product_sku FROM product_serials WHERE serial_number = 'SN-1'")).product_sku, "EX-AUTO-1", "S/N cũ bị chuyển sản phẩm");
    assert.deepStrictEqual((await moves("TST-001")).at(-1), { change_qty: 1, stock_after: 6, type: "IMPORT", note: "Nhập Excel (cộng thêm)" });
  });

  await run("SKU tự sinh lỡ trùng: đổi mã khác, không đè sản phẩm có sẵn", async () => {
    const r = await call(product.importExcel, [{ row: 14, sku: "TST-001", autoSku: true, name: "Hàng mới tinh", stock: 1 }]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual((await prod("TST-001")).name, "SSD Samsung");
    assert.strictEqual((await prod("TST-001-2")).name, "Hàng mới tinh");
  });

  await run("Gõ SKU khác hoa/thường: nhập vào đúng sản phẩm, thẻ kho / S/N ghi theo mã gốc", async () => {
    const r = await call(product.importExcel, [{ row: 15, sku: "tst-mb", name: "Mainboard Gigabyte H61M", serial_numbers: ["MB-SN-1"] }]);
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual((await prod("TST-MB")).stock, 4);
    assert.strictEqual((await one("SELECT COUNT(*) n FROM products WHERE sku LIKE 'tst-mb%'")).n, 1);
    assert.strictEqual((await one("SELECT product_sku FROM product_serials WHERE serial_number = 'MB-SN-1'")).product_sku, "TST-MB");
    assert.strictEqual((await one("SELECT COUNT(*) n FROM stock_movements WHERE BINARY product_sku = 'tst-mb'")).n, 0);
  });

  await run("Không dòng nào có tên -> 400; body không phải mảng -> 400", async () => {
    let r = await call(product.importExcel, [{ row: 2, sku: "X", name: "  " }, null, 5]);
    assert.deepStrictEqual([r.statusCode, r.body.error], [400, "Không có dòng nào có Tên sản phẩm để nhập."]);
    r = await call(product.importExcel, { a: 1 });
    assert.strictEqual(r.statusCode, 400);
  });

  // ---------- Đường đi đầy đủ: file mẫu đã điền -> frontend đọc -> backend nhập ----------
  await run("File mẫu thật đã điền (da_dien.xlsx) -> readProductRows -> importExcel", async () => {
    const { pathToFileURL } = require("url");
    globalThis.XLSX = require(path.join(ROOT, "src", "vendor", "xlsx.full.min.js"));
    XLSX.set_fs(require("fs"));
    const T = await import(pathToFileURL(path.join(ROOT, "src", "js", "excel", "product-excel-template.js")).href);
    const { products, skippedRows } = T.readProductRows(XLSX.readFile(path.join(process.env.QV_TEST_SHARED || __dirname, "da_dien.xlsx")));
    assert.deepStrictEqual(skippedRows, [5]);
    const r = await call(product.importExcel, JSON.parse(JSON.stringify(products))); // như gửi qua mạng
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const ram = await one("SELECT p.*, s.name supplier FROM products p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.name = 'RAM Kingston 8GB' AND p.sku LIKE 'EX-%' AND p.sku <> 'EX-AUTO-1'");
    // SN-1, SN-2 đã nhập ở test đầu -> bỏ qua, chỉ SN-3 là mới
    assert.deepStrictEqual(r.body.skippedSerials, ["SN-1 (dòng 3)", "SN-2 (dòng 3)"]);
    assert.deepStrictEqual([ram.stock, ram.supplier, ram.warranty, ram.item_condition, Number(ram.retail_price)], [1, "NCC Mới", "24 Tháng", "Mới 100%", 550000]);
    const ssd = await prod("TST-001");
    assert.deepStrictEqual([ssd.name, ssd.stock, Number(ssd.cost_price), ssd.warranty], ["SSD cũ", 8, 1250000, "12 Tháng"]);
    const num = await prod("12345");
    assert.deepStrictEqual([num.name, num.stock, num.item_condition], ["98765", 1, "Hàng Cũ (2nd)"]);
    assert.ok(await one("SELECT 1 x FROM product_serials WHERE serial_number = '1234567890123' AND product_sku = '12345'"));
  });

  // ---------- Body lớn qua HTTP (express.json mặc định chỉ 100kb) ----------
  await run("HTTP: gửi 1500 dòng (~300KB) tới /api/products/import được, route khác vẫn giới hạn 100kb", async () => {
    const app = express();
    app.use("/api/products/import", express.json({ limit: "20mb" })); // y như server.js
    app.use(express.json());
    app.post("/api/products/import", product.importExcel);
    app.post("/api/other", (req, res) => res.json({ ok: true }));
    const srv = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
    const post = (p, body) => new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(body));
      const req = http.request({ host: "127.0.0.1", port: srv.address().port, path: p, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": data.length } }, (res) => {
        let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
      });
      req.on("error", reject); req.end(data);
    });
    const rows = Array.from({ length: 1500 }, (_, i) => ({ row: i + 3, sku: `BULK-${i}`, autoSku: false, name: `Hàng loạt số ${i} ${"x".repeat(100)}`,
      serial_numbers: [], category: "Bulk", brand: null, supplier: null, condition: null, stock: 1, costPrice: 1000, dealerPrice: null, retailPrice: 2000, warranty: null, note: null }));
    assert.ok(JSON.stringify(rows).length > 250000);
    const r = await post("/api/products/import", rows);
    const big = await post("/api/other", { x: "y".repeat(200000) });
    srv.close();
    assert.strictEqual(r.status, 200, r.body.slice(0, 200));
    assert.strictEqual(await one("SELECT COUNT(*) n FROM products WHERE sku LIKE 'BULK-%'").then((x) => x.n), 1500);
    assert.strictEqual(big.status, 413, "route khác không còn giới hạn 100kb");
  });

  console.log(failed ? `\n${failed} test FAIL` : "\nTất cả PASS");
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
  console.log(`(đã xoá database tạm ${DB})`);
  await admin.end();
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error("LỖI TEST:", e);
  try { await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``); } catch {}
  process.exit(1);
});
