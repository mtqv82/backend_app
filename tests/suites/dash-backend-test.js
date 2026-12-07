// Chạy THẬT controllers/dashboard.ctrl.js + settings.ctrl.js trên database tạm qv_sync_dash_tmp (tạo mới, xoá khi xong).
// node dash-backend-test.js <rootDir>
const path = require("path");
const assert = require("assert");

const ROOT = process.argv[2];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_dash_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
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

const call = async (fn, { query = {}, body } = {}) => {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  await fn({ params: {}, query, body }, res);
  return res;
};
let failed = 0;
async function run(name, fn) {
  try { await fn(); console.log("PASS", name); }
  catch (e) { failed++; console.log("FAIL", name, "\n   ", e.stack.split("\n").slice(0, 3).join("\n    ")); }
}
const p2 = (n) => String(n).padStart(2, "0");
const now = new Date();
const TODAY = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;

(async () => {
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
  const log = console.log; console.log = () => {};
  try { await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true }); }
  finally { console.log = log; }
  pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 5 });
  const dash = require(path.join(BACKEND, "controllers", "dashboard.ctrl.js"));
  const settings = require(path.join(BACKEND, "controllers", "settings.ctrl.js"));
  const q = (sql, p) => pool.query(sql, p);

  // ---------- Dữ liệu mẫu ----------
  await q("INSERT INTO customers (id, name, phone) VALUES (1, 'Anh Ba', '0901')");
  await q(`INSERT INTO products (sku, name, category, stock, cost_price) VALUES
    ('R8', 'RAM 8GB', 'RAM', 10, 400000), ('S1', 'SSD 256', 'SSD', 2, 0),
    ('X1', 'Chuột', '', 0, 50000), ('K9', 'Bàn phím', 'Phím', 3, 100000)`);
  const inv = async (id, at, cid, cname, { discount = 0, vat = 0, total, debt = 0 }, lines = []) => {
    await q(`INSERT INTO invoices (id, customer_id, customer_name, discount, vat_amount, final_total, paid_amount, debt_amount, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${at === "NOW" ? "NOW()" : "?"})`,
      [id, cid, cname, discount, vat, total, total - debt, debt, ...(at === "NOW" ? [] : [at])]);
    for (const [sku, name, qty, price, cost, ret = 0] of lines) {
      await q("INSERT INTO invoice_details (invoice_id, product_sku, product_name, qty, returned_qty, price, cost_price) VALUES (?,?,?,?,?,?,?)",
        [id, sku, name, qty, ret, price, cost]);
    }
  };
  await inv(1, "2026-11-02 10:00:00", 1, "Anh Ba", { total: 900000, debt: 200000 }, [["R8", "RAM 8GB", 2, 450000, 400000]]);
  await inv(2, "2026-11-02 15:00:00", null, "Khách lẻ", { discount: 20000, total: 580000 }, [["S1", "SSD 256", 1, 600000, 0]]);
  // HĐ cũ chưa ghi giá vốn (0) -> lấy giá vốn hiện tại 400k; khách trả 1 cái
  await inv(3, "2026-11-15 09:00:00", null, "Chị Tư", { vat: 80000, total: 1080000, debt: 200000 }, [["R8", "RAM 8GB", 3, 500000, 0, 1]]);
  await inv(4, "2026-10-20 09:00:00", 1, "Anh Ba", { total: 500000 }, [["R8", "RAM 8GB", 1, 500000, 400000]]);
  await inv(5, "2026-11-30 23:59:59", null, "Khách lẻ", { total: 100000 }, [["X1", "Chuột", 1, 100000, 50000]]);
  await inv(6, "2026-12-01 00:00:00", null, "Khách lẻ", { total: 100000 }, [["X1", "Chuột", 1, 100000, 50000]]);
  await inv(7, "2026-09-01 08:00:00", null, "Chị Tư", { total: 50000, debt: 50000 }); // HĐ không có dòng hàng
  await inv(8, "2026-08-01 08:00:00", null, "Anh Năm", { total: 10000, debt: 10000 });
  await inv(9, "NOW", null, "Khách lẻ", { total: 123000 }, [["X1", "Chuột", 1, 123000, 50000]]);
  await q("INSERT INTO debt_payments (invoice_id, customer_id, amount_paid, created_at) VALUES (1, 1, 100000, '2026-11-20 10:00:00'), (4, 1, 7000, '2026-10-05 10:00:00')");
  await q(`INSERT INTO purchase_orders (code, type, partner_name, total_amount, status, created_at) VALUES
    ('PN1', 'PURCHASE', 'NCC A', 3000000, 'COMPLETED', '2026-11-10 10:00:00'),
    ('TM1', 'BUYBACK', 'Khách B', 500000, 'COMPLETED', '2026-11-12 10:00:00'),
    ('PN2', 'PURCHASE', 'NCC A', 1000000, 'CANCELLED', '2026-11-11 10:00:00')`);
  await q(`INSERT INTO warranties (ticket_code, customer_name, customer_phone, product_name, receive_date, return_date, status) VALUES
    ('W1', 'a', '1', 'p', '2026-11-05 09:00:00', NULL, 'Mới tiếp nhận'),
    ('W2', 'a', '1', 'p', '2026-11-06 09:00:00', '2026-11-10 09:00:00', 'Đang sửa chữa'),
    ('W3', 'a', '1', 'p', '2026-11-07 09:00:00', '2026-11-08 09:00:00', 'Đã xong'),
    ('W4', 'a', '1', 'p', '2026-10-01 09:00:00', '2026-11-09 09:00:00', 'Đã trả khách'),
    ('W5', 'a', '1', 'p', '2026-10-15 09:00:00', '2099-01-01 09:00:00', 'Đang gửi hãng'),
    ('W6', 'a', '1', 'p', '2026-12-01 09:00:00', NULL, NULL)`);

  const NOV = { from: "2026-11-01", to: "2026-11-30", prev_from: "2026-10-01", prev_to: "2026-10-31" };
  const todayInRange = TODAY >= "2026-08-01" && TODAY <= "2026-11-30";
  if (todayInRange) console.log("(hôm nay nằm trong khoảng test -> bỏ qua vài kiểm tra)");

  await run("Chỉ số tổng tháng 11: doanh thu, VAT, chiết khấu, giá vốn (HĐ cũ lấy giá vốn hiện tại, trừ hàng trả), lãi, nợ, nhập", async () => {
    const r = await call(dash.getDashboard, { query: NOV });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.current, {
      orders: 4, revenue: 2660000, vat: 80000, discount: 20000, cogs: 1650000, profit: 930000,
      debt: 400000, debtCollected: 100000, items: 6, noCostItems: 1, purchase: 3000000, buyback: 500000,
    });
    assert.deepStrictEqual(
      [r.body.previous.orders, r.body.previous.revenue, r.body.previous.profit, r.body.previous.debtCollected],
      [1, 500000, 100000, 7000]);
    assert.deepStrictEqual(r.body.range, { from: "2026-11-01", to: "2026-11-30", prevFrom: "2026-10-01", prevTo: "2026-10-31", days: 30, today: TODAY });
  });

  await run("Biểu đồ theo ngày: đủ 30 ngày, ngày không bán = 0, 23:59:59 ngày cuối vẫn tính, 00:00 ngày sau thì không", async () => {
    const { body } = await call(dash.getDashboard, { query: NOV });
    assert.strictEqual(body.series.unit, "day");
    assert.strictEqual(body.series.points.length, 30);
    assert.strictEqual(body.series.points[0].key, "2026-11-01");
    const by = Object.fromEntries(body.series.points.map((p) => [p.key, p]));
    assert.deepStrictEqual(by["2026-11-02"], { key: "2026-11-02", orders: 2, revenue: 1480000, profit: 680000 });
    assert.deepStrictEqual(by["2026-11-15"], { key: "2026-11-15", orders: 1, revenue: 1080000, profit: 200000 });
    assert.deepStrictEqual(by["2026-11-30"], { key: "2026-11-30", orders: 1, revenue: 100000, profit: 50000 });
    assert.deepStrictEqual(by["2026-11-03"], { key: "2026-11-03", orders: 0, revenue: 0, profit: 0 });
    assert.strictEqual(body.series.points.reduce((s, p) => s + p.profit, 0), body.current.profit);
  });

  await run("Biểu đồ khoảng dài (> 62 ngày) gom theo tháng, đủ tháng trống; HĐ không có dòng hàng vẫn tính doanh thu", async () => {
    const { body } = await call(dash.getDashboard, { query: { from: "2026-07-15", to: "2026-11-30" } });
    assert.strictEqual(body.series.unit, "month");
    assert.deepStrictEqual(body.series.points.map((p) => p.key), ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    const by = Object.fromEntries(body.series.points.map((p) => [p.key, p]));
    assert.deepStrictEqual(by["2026-07"], { key: "2026-07", orders: 0, revenue: 0, profit: 0 });
    assert.deepStrictEqual(by["2026-09"], { key: "2026-09", orders: 1, revenue: 50000, profit: 50000 });
    assert.deepStrictEqual(by["2026-11"], { key: "2026-11", orders: 4, revenue: 2660000, profit: 930000 });
    assert.strictEqual(body.previous, null);
    // Qua năm
    const y = await call(dash.getDashboard, { query: { from: "2025-11-10", to: "2026-02-03" } });
    assert.deepStrictEqual(y.body.series.points.map((p) => p.key), ["2025-11", "2025-12", "2026-01", "2026-02"]);
  });

  await run("Loại hàng + top sản phẩm (trừ hàng trả, loại trống -> 'Khác')", async () => {
    const { body } = await call(dash.getDashboard, { query: NOV });
    assert.deepStrictEqual(body.categories, [
      { name: "RAM", revenue: 1900000, qty: 4 }, { name: "SSD", revenue: 600000, qty: 1 }, { name: "Khác", revenue: 100000, qty: 1 },
    ]);
    assert.deepStrictEqual(body.topProducts, [
      { sku: "R8", name: "RAM 8GB", qty: 4, revenue: 1900000, profit: 300000, noCost: false },
      { sku: "S1", name: "SSD 256", qty: 1, revenue: 600000, profit: 600000, noCost: true },
      { sku: "X1", name: "Chuột", qty: 1, revenue: 100000, profit: 50000, noCost: false },
    ]);
  });

  await run("Tồn kho: mức báo lấy từ Cài đặt (mặc định 3), hết hàng, giá trị tồn", async () => {
    let { body } = await call(dash.getDashboard, { query: NOV });
    assert.strictEqual(body.stock.threshold, 3);
    assert.deepStrictEqual(body.stock.low.map((p) => [p.sku, p.stock]), [["X1", 0], ["S1", 2], ["K9", 3]]);
    assert.deepStrictEqual([body.stock.lowCount, body.stock.outCount, body.stock.skus, body.stock.units, body.stock.value], [3, 1, 3, 15, 4300000]);
    await q("UPDATE store_settings SET low_stock_limit = 2 WHERE id = 1");
    ({ body } = await call(dash.getDashboard, { query: NOV }));
    assert.deepStrictEqual([body.stock.threshold, body.stock.lowCount], [2, 2]);
    await q("UPDATE store_settings SET low_stock_limit = 3 WHERE id = 1");
  });

  await run("Bảo hành: đang giữ theo trạng thái, quá hẹn (không tính phiếu đã xong), nhận / trả trong kỳ", async () => {
    const { body } = await call(dash.getDashboard, { query: NOV });
    const w = body.warranties;
    assert.strictEqual(w.openTotal, 5);
    assert.deepStrictEqual(Object.fromEntries(w.open.map((s) => [s.status, s.count])),
      { "Mới tiếp nhận": 1, "Đang sửa chữa": 1, "Đã xong": 1, "Đang gửi hãng": 1, "Đang xử lý": 1 });
    assert.deepStrictEqual([w.overdue, w.received, w.returned], [1, 3, 1]);
  });

  await run("Công nợ: tổng mọi thời điểm, gộp khách lẻ theo tên, top theo số nợ", async () => {
    const { body } = await call(dash.getDashboard, { query: NOV });
    assert.deepStrictEqual([body.receivables.total, body.receivables.debtors], [460000, 3]);
    assert.deepStrictEqual(body.receivables.top.map((d) => [d.name, d.debt, d.invoices, d.oldest, d.customerId, d.phone]), [
      ["Chị Tư", 250000, 2, "2026-09-01", null, ""],
      ["Anh Ba", 200000, 1, "2026-11-02", 1, "0901"],
      ["Anh Năm", 10000, 1, "2026-08-01", null, ""],
    ]);
  });

  await run("Hôm nay + HĐ gần đây", async () => {
    const { body } = await call(dash.getDashboard, { query: NOV });
    if (!todayInRange) {
      assert.deepStrictEqual([body.today.orders, body.today.revenue, body.today.profit], [1, 123000, 73000]);
    }
    assert.deepStrictEqual(body.recent.map((r) => r.id), [9, 8, 7, 6, 5, 4]);
    assert.deepStrictEqual(body.recent[5], { id: 4, customer: "Anh Ba", total: 500000, debt: 0, created: "2026-10-20 09:00", items: 1 });
    assert.strictEqual(body.recent[2].items, 0);
  });

  await run("Không truyền ngày -> mặc định từ đầu tháng tới hôm nay", async () => {
    const r = await call(dash.getDashboard, { query: {} });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.range.from, r.body.range.to], [`${TODAY.slice(0, 8)}01`, TODAY]);
    assert.strictEqual(r.body.current.orders >= 1, true);
  });

  await run("Ngày sai -> 400, không chạy truy vấn", async () => {
    for (const query of [
      { from: "2026-11-31", to: "2026-12-01" }, { from: "2026-12-02", to: "2026-12-01" }, { from: "abc", to: "2026-12-01" },
      { from: "2020-01-01", to: "2026-12-01" }, { from: "2026-11-01", to: "2026-11-30", prev_from: "2026-10-01" },
      { from: "2026-11-01", to: "2026-11-30", prev_from: "2026-10-31", prev_to: "2026-10-01" },
    ]) {
      const r = await call(dash.getDashboard, { query });
      assert.strictEqual(r.statusCode, 400, JSON.stringify(query));
      assert.ok(r.body.error);
    }
    const leap = await call(dash.getDashboard, { query: { from: "2028-02-29", to: "2028-03-01" } });
    assert.strictEqual(leap.statusCode, 200);
    assert.deepStrictEqual(leap.body.series.points.map((p) => p.key), ["2028-02-29", "2028-03-01"]);
  });

  // ---------- Cài đặt ----------
  const ALL = {
    name: "  Quốc Vượng PC ", slogan: "Uy tín", address: "12 Lê Lợi", tax_code: "0101", phoneSales: "0901", phoneWarranty: "0902",
    fanpage: "fb.com/qv", facebook: "qv", website: "qv.vn",
    paper_size: "a4", prefix_order: "hdb", prefix_warranty: "bh1", low_stock_limit: "5", footer_note: "Cảm ơn quý khách", warranty_terms: "Điều 1",
  };
  await run("Cài đặt: lưu đủ 15 ô, chuẩn hóa chữ hoa / khổ giấy / số; ô lạ (ngân hàng cũ, id) bị bỏ qua", async () => {
    const r = await call(settings.updateSettings, { body: { ...ALL, bank_id: "VCB", bank_account: "0123", hacker: "x", id: 99 } });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const s = (await call(settings.getSettings)).body;
    assert.deepStrictEqual(
      [s.id, s.name, s.slogan, s.tax_code, s.paper_size, s.prefix_order, s.prefix_warranty, s.low_stock_limit, s.footer_note, s.warranty_terms],
      [1, "Quốc Vượng PC", "Uy tín", "0101", "A4", "HDB", "BH1", 5, "Cảm ơn quý khách", "Điều 1"]);
    assert.ok(!Object.keys(s).some((k) => k.startsWith("bank_")), Object.keys(s).join());
    assert.strictEqual(r.body.settings.prefix_order, "HDB");
    const d = await call(dash.getDashboard, { query: NOV });
    assert.strictEqual(d.body.stock.threshold, 5);
  });

  await run("Cài đặt: chỉ gửi vài ô -> ô khác giữ nguyên; ô số / tiền tố trống -> mặc định", async () => {
    const r = await call(settings.updateSettings, { body: { slogan: "", low_stock_limit: "", prefix_order: "" } });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const s = (await call(settings.getSettings)).body;
    assert.deepStrictEqual([s.name, s.slogan, s.low_stock_limit, s.prefix_order, s.paper_size], ["Quốc Vượng PC", "", 3, "HD", "A4"]);
  });

  await run("Cài đặt: dữ liệu sai -> 400, không lưu gì cả", async () => {
    for (const body of [
      { name: "  " }, { prefix_order: "HĐ" }, { prefix_order: "ABCDEFGHIJK" }, { low_stock_limit: "abc" }, { low_stock_limit: 2.5 },
      { low_stock_limit: -1 }, { paper_size: "A3" }, { paper_size: "K80" }, { tax_code: "x".repeat(51) }, { name: "Mới", slogan: "y".repeat(256) },
    ]) {
      const r = await call(settings.updateSettings, { body });
      assert.strictEqual(r.statusCode, 400, JSON.stringify(body));
      assert.ok(r.body.error && Array.isArray(r.body.errors), JSON.stringify(r.body));
    }
    const s = (await call(settings.getSettings)).body;
    assert.deepStrictEqual([s.name, s.slogan, s.prefix_order, s.low_stock_limit, s.paper_size], ["Quốc Vượng PC", "", "HD", 3, "A4"]);
    const none = await call(settings.updateSettings, { body: { foo: 1 } });
    assert.strictEqual(none.statusCode, 400);
    const noBody = await call(settings.updateSettings, { body: undefined });
    assert.strictEqual(noBody.statusCode, 400);
  });

  await run("Cài đặt: database mới chưa có dòng id = 1 -> tự tạo khi lưu", async () => {
    await q("DELETE FROM store_settings");
    assert.deepStrictEqual((await call(settings.getSettings)).body, {});
    const r = await call(settings.updateSettings, { body: { name: "Shop B" } });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    const s = (await call(settings.getSettings)).body;
    assert.deepStrictEqual([s.id, s.name, s.paper_size, s.prefix_order, s.low_stock_limit], [1, "Shop B", "A5", "HD", 3]);
  });

  await run("Dashboard vẫn chạy khi database cũ chưa có cột low_stock_limit (mặc định 3)", async () => {
    await q("ALTER TABLE store_settings DROP COLUMN low_stock_limit");
    const r = await call(dash.getDashboard, { query: NOV });
    assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.stock.threshold, 3);
    const s = await call(settings.updateSettings, { body: { low_stock_limit: 4 } });
    assert.strictEqual(s.statusCode, 500);
    assert.match(s.body.error, /Khởi động lại máy chủ/);
  });

  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
  await admin.end();
  console.log(failed ? `\n${failed} FAIL` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``); } catch {}
  process.exit(1);
});
