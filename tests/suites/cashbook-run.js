// Test "Sổ quỹ thu chi" (backend): đồng bộ cấu trúc + API /api/cashbook + tiền tự vào sổ từ bán hàng, thu nợ,
// trả hàng, nhập hàng / thu mua, hủy phiếu nhập + lãi lỗ (hàng trả tính vào NGÀY TRẢ).
// Chỉ chạy trên MariaDB RIÊNG của test (tests/run.js tự bật), KHÔNG đụng MySQL thật.
// node cashbook-run.js <rootDir> [backupSqlForSchemaOnly] [--keep]
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const DUMP = process.argv[3] && !process.argv[3].startsWith("--") ? path.resolve(process.argv[3]) : null;
const KEEP = process.argv.includes("--keep");
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_cashbook_tmp";
const REALS = "qv_sync_cbreal_tmp";
for (const d of [DB, REALS]) if (!/^qv_sync_\w+_tmp$/.test(d)) throw new Error("chỉ chạy trên database tạm");
const testDb = require("../lib/test-db");
const cfg = testDb.config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));

const results = [];
const check = (name, ok, info) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + (typeof info === "string" ? info : JSON.stringify(info)).slice(0, 1500) : ""}`);
};
async function capture(fn) {
  const lines = [];
  const log = console.log;
  const warn = console.warn;
  console.log = (...a) => lines.push(a.join(" "));
  console.warn = (...a) => lines.push(a.join(" "));
  try {
    return { ret: await fn(), lines };
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

let pool = null;
const fakeConfig = { server: { api_port: 0 }, mysql: { ...cfg, database: DB } };
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => fakeConfig,
  updateConfig: () => {
    throw new Error("test không được gọi updateConfig");
  },
};
const key = require.resolve(path.join(BACKEND, "config", "db.js"));
require.cache[key] = { id: key, filename: key, loaded: true, exports: fakeDb };

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayOffset = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return ymd(d);
};
const TODAY = ymd(new Date());
const YESTERDAY = dayOffset(-1);
const TOMORROW = dayOffset(1);
const code6 = (day) => day.slice(2).replace(/-/g, "");

(async () => {
  let code = 1;
  let admin = null;
  let server = null;
  const origErr = console.error;
  console.error = () => {}; // controller in lỗi mong đợi (400 / 409)
  try {
    const sync = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));
    admin = mysql.createPool({ ...cfg, connectionLimit: 2 });
    const [[{ port }]] = await admin.query("SELECT @@port port");
    if (Number(port) !== cfg.port) throw new Error("sai máy chủ test");
    await testDb.verify(admin);

    // ================= A. Cấu trúc database thật (lấy từ file sao lưu, bỏ dữ liệu) =================
    if (DUMP) {
      console.log("--- A. Đồng bộ trên cấu trúc database thật ---");
      await admin.query(`DROP DATABASE IF EXISTS \`${REALS}\``);
      await admin.query(`CREATE DATABASE \`${REALS}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      const sql = testDb.structureOnly(fs.readFileSync(DUMP, "utf8"));
      const r = spawnSync(testDb.bin("mysql.exe"), ["--no-defaults", "-h127.0.0.1", `-P${cfg.port}`, "-uroot", "--default-character-set=utf8mb4", REALS], {
        input: sql,
        encoding: "utf8",
        windowsHide: true,
      });
      check("Nạp cấu trúc (không dữ liệu) từ file sao lưu", r.status === 0, r.stderr);
      const pv = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      const plan = pv.lines.join("\n").split("\n").filter((l) => /^\s*[+\-!~]\s/.test(l));
      const adds = plan.filter((l) => /^\s*\+/.test(l));
      const [[had]] = await admin.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'cash_entries'", [REALS]);
      check(
        "Xem trước: tạo bảng cash_entries + sales_returns (hoặc file sao lưu đã có sẵn)",
        had.n > 0 || (adds.some((l) => /bảng cash_entries/.test(l)) && adds.some((l) => /bảng sales_returns/.test(l))),
        plan,
      );
      check("Xem trước: không xóa gì (-), không mục cần sửa tay (!)", !plan.some((l) => /^\s*[-!]/.test(l)), plan);
      const ap = await capture(() => sync.syncSchema({ apply: true, db: REALS, auto: true, noBackup: true }));
      check(`Bật server (tự đồng bộ): làm ${ap.ret.done} việc, còn ${ap.ret.left}`, ap.ret.left === 0, ap.lines);
      const pv2 = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      const txt2 = pv2.lines.join("\n");
      check("Sau đồng bộ: đã khớp", /đã khớp/.test(txt2) && !/^\s*[!+\-]\s/m.test(txt2), pv2.lines);
      const [fks] = await admin.query(
        "SELECT CONSTRAINT_NAME n, DELETE_RULE d FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = 'sales_returns'",
        [REALS],
      );
      check("Khóa ngoại: xóa hóa đơn xóa các lần trả của nó (CASCADE)", JSON.stringify(fks) === JSON.stringify([{ n: "fk_sr_invoice", d: "CASCADE" }]), fks);
      const [coll] = await admin.query(
        "SELECT TABLE_NAME n, TABLE_COLLATION c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('invoices','cash_entries','sales_returns')",
        [REALS],
      );
      check("Bảng mới cùng collation với invoices", coll.length === 3 && new Set(coll.map((x) => x.c)).size === 1, coll);
    }

    // ================= B. Database tạm mới + dữ liệu mẫu =================
    console.log("--- B. Sổ quỹ ---");
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const mk = await capture(() => sync.syncSchema({ apply: true, noBackup: true }));
    check("Tạo database tạm mới theo code (có cash_entries, sales_returns)", mk.ret.left === 0, mk.lines.slice(-8));
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });

    await pool.query("INSERT INTO categories (id, name, prefix) VALUES (1,'CPU','CPU'),(2,'RAM','RAM'),(3,'Laptop','LAP')");
    await pool.query(
      `INSERT INTO products (sku, name, category, brand, stock, cost_price, retail_price) VALUES
       ('CPU-001','Intel Core i5-12400F','CPU','Intel',5,2500000,3000000),
       ('RAM-001','RAM DDR4 8GB','RAM','Kingston',10,400000,500000),
       ('NOCOST-001','Cáp chưa nhập giá vốn','Phụ kiện',NULL,3,0,100000)`,
    );
    await pool.query("INSERT INTO customers (customer_code, name, phone, type) VALUES ('KH000001','Anh Tuấn','0912345678','Khách lẻ'),('KH-LE','Khách lẻ',NULL,'Khách lẻ')");
    const [[tuan]] = await pool.query("SELECT id FROM customers WHERE customer_code = 'KH000001'");

    const events = [];
    const app = express();
    app.set("io", { emit: (ev, d) => events.push({ ev, ...d }) });
    app.use(express.json());
    app.use("/api/checkout", require(path.join(BACKEND, "routes", "checkout.route.js")));
    app.use("/api/invoices", require(path.join(BACKEND, "routes", "invoice.route.js")));
    app.use("/api/debts", require(path.join(BACKEND, "routes", "debt.routes.js")));
    app.use("/api/purchases", require(path.join(BACKEND, "routes", "purchase.routes.js")));
    app.use("/api/suppliers", require(path.join(BACKEND, "routes", "supplier.routes.js")));
    app.use("/api/cashbook", require(path.join(BACKEND, "routes", "cashbook.routes.js")));
    server = await new Promise((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const call = async (method, p, body) => {
      const res = await fetch(base + p, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    const book = (q = {}) => call("GET", `/cashbook?${new URLSearchParams({ from: TODAY, to: TODAY, ...q })}`);
    const report = (from, to = from) => call("GET", `/cashbook/report?from=${from}&to=${to}`);
    const bal = async () => (await book()).data.balances;
    const entriesOf = async (where, p = []) => (await pool.query(`SELECT * FROM cash_entries WHERE ${where} ORDER BY id`, p))[0];
    const cbEvents = () => events.filter((x) => x.ev === "cashbook:changed").length;
    const sell = (items, paymentMethod = "Tiền mặt", customer = {}, amountPaid) => {
      const total = items.reduce((s, [, q, p]) => s + q * p, 0);
      return call("POST", "/checkout", {
        customer,
        cart: items.map(([sku, qty, price]) => ({ sku, name: sku, qty, price, warranty: "" })),
        totals: { subTotal: total, discount: 0, vatAmount: 0, finalTotal: total, paymentMethod, ...(amountPaid !== undefined ? { amountPaid } : {}) },
      });
    };

    // ---------------- Sổ trống + kiểm tra khoảng ngày ----------------
    let r = await book();
    check(
      "Sổ trống: số dư 0, chưa kiểm quỹ, không dòng nào",
      r.status === 200 && r.data.balances.total === 0 && r.data.entries.length === 0 && r.data.last_count.CASH === null && r.data.last_count.BANK === null && r.data.period.count === 0,
      r,
    );
    let ok = true;
    for (const q of ["", `from=${TODAY}`, `from=${TODAY}&to=${YESTERDAY}`, "from=2026-02-30&to=2026-03-01", "from=2015-01-01&to=2021-12-31", "from=abc&to=xyz"]) {
      const x = await call("GET", `/cashbook?${q}`);
      const y = await call("GET", `/cashbook/report?${q}`);
      if (x.status !== 400 || y.status !== 400) {
        ok = false;
        check(`Khoảng ngày sai "${q}" -> 400`, false, [x, y]);
      }
    }
    check("Khoảng ngày thiếu / ngược / ngày không có thật / quá 5 năm -> 400 (sổ + lãi lỗ)", ok);

    // ---------------- Kiểm quỹ lần đầu = số dư đầu ----------------
    r = await call("POST", "/cashbook/count", { fund: "CASH", actual: "5.000.000", note: "đầu kỳ" });
    check(
      "Kiểm quỹ tiền mặt lần đầu: sổ 0, thực 5.000.000 -> ghi thu chênh lệch 5.000.000",
      r.status === 200 && r.data.book === 0 && r.data.diff === 5000000 && r.data.entry?.kind === "ADJUST" && r.data.entry.direction === "IN" && r.data.entry.amount === 5000000 && r.data.balances.CASH === 5000000,
      r,
    );
    r = await call("POST", "/cashbook/count", { fund: "BANK", actual: 0 });
    check(
      "Kiểm quỹ ngân hàng khớp sổ (0 = 0): vẫn ghi 1 dòng 0 đ 'Khớp sổ' để biết lần kiểm gần nhất",
      r.status === 200 && r.data.diff === 0 && r.data.entry?.amount === 0 && /Khớp sổ/.test(r.data.entry.note) && r.data.balances.BANK === 0,
      r,
    );
    r = await book();
    check("Thẻ quỹ: có giờ kiểm lần cuối cả 2 quỹ", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(r.data.last_count.CASH || "") && !!r.data.last_count.BANK, r.data.last_count);
    ok = true;
    for (const body of [{ fund: "USD", actual: 1 }, { fund: "CASH" }, { fund: "CASH", actual: "" }, { fund: "CASH", actual: "abc" }, { fund: "CASH", actual: 1e13 }]) {
      const x = await call("POST", "/cashbook/count", body);
      if (x.status !== 400) {
        ok = false;
        check(`Kiểm quỹ sai ${JSON.stringify(body)} -> 400`, false, x);
      }
    }
    check("Kiểm quỹ: quỹ lạ / thiếu số / chữ / quá lớn -> 400", ok);

    // ---------------- Bán hàng tự vào sổ ----------------
    let ev0 = cbEvents();
    r = await sell([["CPU-001", 1, 3000000]]);
    const inv1 = r.data.invoiceId;
    let e = await entriesOf("kind = 'SALE' AND ref_id = ?", [inv1]);
    check(
      "Bán tiền mặt 3.000.000: thu vào quỹ tiền mặt, mã PT-ngày-.., theo HĐ, người nộp Khách lẻ",
      r.status === 200 && e.length === 1 && e[0].direction === "IN" && e[0].fund === "CASH" && Number(e[0].amount) === 3000000 && e[0].ref_code === `HĐ #${inv1}` &&
        e[0].partner === "Khách lẻ" && e[0].category === "Bán hàng" && Number(e[0].pnl) === 0 && new RegExp(`^PT-${code6(TODAY)}-\\d{2,}$`).test(e[0].code),
      [r, e],
    );
    check("  ... báo máy khác: cashbook:changed", cbEvents() === ev0 + 1, events.slice(-3));
    r = await sell([["RAM-001", 1, 500000]], "Chuyển khoản NH (QR)");
    const inv2 = r.data.invoiceId;
    e = await entriesOf("kind = 'SALE' AND ref_id = ?", [inv2]);
    check("Bán chuyển khoản QR: vào quỹ ngân hàng", e.length === 1 && e[0].fund === "BANK" && Number(e[0].amount) === 500000, e);
    const inv2Entry = e[0];
    r = await sell([["RAM-001", 1, 500000]], "Nợ / Trả chậm", { cusName: "Anh Tuấn", cusPhone: "0912345678" }, 200000);
    const inv3 = r.data.invoiceId;
    e = await entriesOf("kind = 'SALE' AND ref_id = ?", [inv3]);
    check("Bán ghi nợ, khách trả trước 200.000: chỉ 200.000 vào quỹ tiền mặt", r.status === 200 && e.length === 1 && Number(e[0].amount) === 200000 && e[0].fund === "CASH" && e[0].partner === "Anh Tuấn", [r, e]);
    ev0 = cbEvents();
    r = await sell([["RAM-001", 1, 500000]], "Nợ / Trả chậm", { cusName: "Anh Tuấn", cusPhone: "0912345678" }, 0);
    const inv4 = r.data.invoiceId;
    e = await entriesOf("ref_type = 'invoice' AND ref_id = ?", [inv4]);
    check("Bán nợ hết (khách chưa trả đồng nào): không ghi sổ, không báo", r.status === 200 && e.length === 0 && cbEvents() === ev0, [r, e]);

    // ---------------- Thu nợ ----------------
    r = await call("POST", "/debts/pay", { customer_id: tuan.id, amount: 300000, payment_method: "Chuyển khoản" });
    e = await entriesOf("kind = 'DEBT'");
    check(
      "Thu nợ 300.000 chuyển khoản: thu vào ngân hàng, ghi mã phiếu thu nợ, tên khách",
      r.status === 200 && e.length === 1 && e[0].fund === "BANK" && Number(e[0].amount) === 300000 && e[0].ref_code === r.data.receipt.receipt_code && e[0].partner === "Anh Tuấn" && e[0].category === "Thu nợ khách",
      [r, e],
    );
    r = await call("POST", "/debts/pay", { customer_id: tuan.id, amount: 99999999 });
    check("Thu nợ quá số nợ: lỗi, không ghi sổ", r.status === 400 && (await entriesOf("kind = 'DEBT'")).length === 1, r);

    // ---------------- Đổi cách thanh toán (ghi nhầm) ----------------
    r = await call("PUT", `/invoices/${inv1}/field`, { field: "payment_method", value: "Chuyển khoản NH (QR)" });
    e = await entriesOf("kind = 'SALE' AND ref_id = ?", [inv1]);
    let [[pm]] = await pool.query("SELECT payment_method FROM invoices WHERE id = ?", [inv1]);
    check("Đổi HĐ tiền mặt sang chuyển khoản: HĐ đổi + phiếu thu trong sổ chuyển sang quỹ ngân hàng", r.status === 200 && pm.payment_method === "Chuyển khoản NH (QR)" && e.length === 1 && e[0].fund === "BANK", [r.data, pm, e]);
    r = await call("PUT", `/invoices/${inv1}/field`, { field: "payment_method", value: "Tiền mặt" });
    e = await entriesOf("kind = 'SALE' AND ref_id = ?", [inv1]);
    check("  ... đổi lại tiền mặt: phiếu thu về quỹ tiền mặt", r.status === 200 && e.length === 1 && e[0].fund === "CASH", [r.data, e]);
    const money = async (id) => (await pool.query("SELECT payment_method, final_total, paid_amount, debt_amount FROM invoices WHERE id = ?", [id]))[0][0];
    const saleOf = (id) => entriesOf("ref_type = 'invoice' AND kind = 'SALE' AND ref_id = ?", [id]);
    r = await call("PUT", `/invoices/${inv4}/field`, { field: "payment_method", value: "Tiền mặt" });
    let m = await money(inv4);
    e = await saleOf(inv4);
    check("Đơn ghi nợ -> tiền mặt: hết nợ, sổ quỹ thêm phiếu thu đủ tiền", r.status === 200 && Number(m.debt_amount) === 0 && Number(m.paid_amount) === Number(m.final_total) && e.length === 1 && e[0].fund === "CASH" && Number(e[0].amount) === Number(m.final_total), [r.data, m, e]);
    r = await call("PUT", `/invoices/${inv4}/field`, { field: "payment_method", value: "Nợ / Trả chậm", paid: "100.000" });
    m = await money(inv4);
    e = await saleOf(inv4);
    check("  ... đổi lại ghi nợ, trả trước 100.000: nợ phần còn lại, phiếu thu còn 100.000", r.status === 200 && Number(m.paid_amount) === 100000 && Number(m.debt_amount) === Number(m.final_total) - 100000 && e.length === 1 && Number(e[0].amount) === 100000, [r.data, m, e]);
    r = await call("PUT", `/invoices/${inv4}/field`, { field: "payment_method", value: "Nợ / Trả chậm", paid: 0 });
    check("  ... ghi nợ không trả trước: bỏ phiếu thu", r.status === 200 && (await saleOf(inv4)).length === 0 && Number((await money(inv4)).debt_amount) === Number(m.final_total), r.data);
    r = await call("PUT", `/invoices/${inv4}/field`, { field: "payment_method", value: "Nợ / Trả chậm", paid: 999999999 });
    check("  ... trả trước >= tổng: từ chối", r.status === 500 && /nhỏ hơn/.test(r.data.error), r);
    r = await call("PUT", `/invoices/${inv1}/field`, { field: "payment_method", value: "Bitcoin" });
    check("  ... cách thanh toán lạ: từ chối", r.status === 500 && /không hợp lệ/.test(r.data.error), r);

    // ---------------- Trả hàng ----------------
    r = await call("POST", "/invoices/return", { invoiceId: inv1, itemsToReturn: [{ sku: "CPU-001", name: "Intel Core i5-12400F", qty: 1 }] });
    e = await entriesOf("kind = 'REFUND' AND ref_id = ?", [inv1]);
    let [sr] = await pool.query("SELECT * FROM sales_returns WHERE invoice_id = ?", [inv1]);
    check(
      "Trả hàng HĐ trả tiền mặt: chi hoàn 3.000.000 khỏi quỹ tiền mặt hôm nay",
      r.status === 200 && e.length === 1 && e[0].direction === "OUT" && e[0].fund === "CASH" && Number(e[0].amount) === 3000000 && ymd(e[0].created_at) === TODAY && /^Trả: /.test(e[0].note),
      [r, e],
    );
    check(
      "  ... ghi lần trả (sales_returns): giá trị 3.000.000, giá vốn 2.500.000, hoàn tiền 3.000.000",
      sr.length === 1 && Number(sr[0].amount) === 3000000 && Number(sr[0].cost) === 2500000 && Number(sr[0].cash_back) === 3000000 && Number(sr[0].debt_reduced) === 0,
      sr,
    );
    r = await call("POST", "/invoices/return", { invoiceId: inv4, itemsToReturn: [{ sku: "RAM-001", name: "RAM DDR4 8GB", qty: 1 }] });
    e = await entriesOf("kind = 'REFUND' AND ref_id = ?", [inv4]);
    [sr] = await pool.query("SELECT * FROM sales_returns WHERE invoice_id = ?", [inv4]);
    check(
      "Trả hàng HĐ còn nợ: trừ vào nợ, không chi tiền (không dòng hoàn tiền), vẫn ghi lần trả",
      r.status === 200 && e.length === 0 && sr.length === 1 && Number(sr[0].debt_reduced) === 500000 && Number(sr[0].cash_back) === 0 && Number(sr[0].cost) === 400000,
      [r, e, sr],
    );
    r = await sell([["NOCOST-001", 1, 100000]]);
    const inv6 = r.data.invoiceId;

    // ---------------- Nhập hàng / thu mua / hủy phiếu ----------------
    r = await call("POST", "/purchases", {
      type: "PURCHASE",
      partner: { name: "NCC Test" },
      items: [{ sku: "CPU-001", qty: 2, cost_price: 2400000 }],
      paid_amount: 1000000,
      payment_method: "Tiền mặt",
    });
    const po1 = r.data;
    e = await entriesOf("kind = 'PURCHASE'");
    check(
      "Nhập hàng 4.800.000, trả trước 1.000.000 tiền mặt: chi 1.000.000 (phần nợ NCC chưa ra quỹ)",
      r.status === 200 && e.length === 1 && Number(e[0].amount) === 1000000 && e[0].fund === "CASH" && e[0].ref_code === po1.code && e[0].partner === "NCC Test" && e[0].category === "Nhập hàng",
      [r, e],
    );
    ev0 = cbEvents();
    r = await call("POST", "/purchases", { type: "PURCHASE", partner: { name: "NCC Test" }, items: [{ sku: "RAM-001", qty: 1, cost_price: 400000 }], paid_amount: 0 });
    check("Nhập hàng chưa trả đồng nào: không ghi sổ, không báo", r.status === 200 && (await entriesOf("kind = 'PURCHASE'")).length === 1 && cbEvents() === ev0, r);
    r = await call("POST", "/purchases", {
      type: "BUYBACK",
      partner: { name: "Anh Bán Máy", phone: "0900000001" },
      items: [{ name: "Laptop cũ Dell", category: "Laptop", qty: 1, cost_price: 200000 }],
    });
    e = await entriesOf("kind = 'BUYBACK'");
    check("Thu mua đồ cũ 200.000 (mặc định trả hết, tiền mặt): chi 200.000", r.status === 200 && e.length === 1 && Number(e[0].amount) === 200000 && e[0].fund === "CASH" && e[0].category === "Thu mua đồ cũ", [r, e]);
    r = await call("POST", `/purchases/${po1.id}/cancel`);
    e = await entriesOf("kind = 'PURCHASE_CANCEL'");
    check(
      "Hủy phiếu nhập đã trả 1.000.000: thu lại 1.000.000 vào đúng quỹ đã trả",
      r.status === 200 && e.length === 1 && e[0].direction === "IN" && Number(e[0].amount) === 1000000 && e[0].fund === "CASH" && e[0].category === "Hủy phiếu nhập" && e[0].note === `Hủy ${po1.code}`,
      [r, e],
    );
    let b = await bal();
    check("Số dư sau bán / thu nợ / trả hàng / nhập / hủy: tiền mặt 5.100.000, ngân hàng 800.000", b.CASH === 5100000 && b.BANK === 800000 && b.total === 5900000, b);

    // ---------------- Sửa phiếu nhập (tồn kho, giá vốn, serial, sổ quỹ, nhật ký) ----------------
    const prodOf = async (sku) => (await pool.query("SELECT stock, cost_price FROM products WHERE sku = ?", [sku]))[0][0];
    const before = await prodOf("CPU-001");
    r = await call("POST", "/purchases", { type: "PURCHASE", partner: { name: "NCC Sửa" }, items: [{ sku: "CPU-001", qty: 2, cost_price: 2000000 }] });
    const pid = r.data.id;
    let line = (await call("GET", `/purchases/${pid}`)).data.items[0];
    r = await call("PUT", `/purchases/${pid}`, { edit_count: 0, payment_method: "Chuyển khoản", items: [{ id: line.id, qty: 3, cost_price: 2100000 }] });
    let po = (await call("GET", `/purchases/${pid}`)).data;
    let prod = await prodOf("CPU-001");
    e = await entriesOf("ref_type = 'purchase' AND ref_id = ?", [pid]);
    const avg = Math.round((before.stock * Number(before.cost_price) + 3 * 2100000) / (before.stock + 3));
    check("Sửa SL 2→3, giá: tồn kho và giá vốn theo", r.status === 200 && prod.stock === before.stock + 3 && Math.abs(Number(prod.cost_price) - avg) <= 1, [r, before, prod, avg]);
    check("Sửa phiếu: tổng tiền + sổ quỹ đổi theo (1 dòng, ngân hàng)", Number(po.total_amount) === 6300000 && Number(po.paid_amount) === 6300000 && e.length === 1 && Number(e[0].amount) === 6300000 && e[0].fund === "BANK", [po, e]);
    check("Nhật ký: có IP, máy, nội dung", po.edits.length === 1 && po.edits[0].ip === "127.0.0.1" && po.edits[0].device_name && /số lượng: 2 → 3/.test(po.edits[0].changes), po.edits);
    r = await call("PUT", `/purchases/${pid}`, { edit_count: 0, note: "cũ" });
    check("Máy mở phiếu cũ không ghi đè được", r.status === 400, r);
    r = await call("PUT", `/purchases/${pid}`, { items: [{ id: line.id, serials: "SN-A, SN-B" }] });
    let sn = (await pool.query("SELECT serial_number FROM product_serials WHERE po_id = ?", [pid]))[0];
    prod = await prodOf("CPU-001");
    check("Thêm serial: số lượng = số serial", r.status === 200 && sn.length === 2 && prod.stock === before.stock + 2, [r, sn, prod]);
    r = await call("PUT", `/purchases/${pid}`, { items: [{ id: line.id, remove: true }] });
    check("Không cho bỏ hết món", r.status === 400, r);
    r = await call("PUT", `/purchases/${pid}`, {});
    check("Không đổi gì: không thêm nhật ký", r.data.unchanged === true, r);
    r = await call("POST", `/purchases/${pid}/cancel`);
    prod = await prodOf("CPU-001");
    check("Sửa xong vẫn hủy được, tồn kho về như cũ", r.status === 200 && prod.stock === before.stock, [r, prod]);
    await pool.query("UPDATE products SET cost_price = ? WHERE sku = 'CPU-001'", [before.cost_price]);
    await pool.query("DELETE FROM cash_entries WHERE ref_type = 'purchase' AND ref_id = ?", [pid]);

    // ---------------- Sửa phiếu: đổi sang sản phẩm khác / đổi tên ----------------
    const cpu0 = await prodOf("CPU-001");
    const ram0 = await prodOf("RAM-001");
    r = await call("POST", "/purchases", { type: "PURCHASE", partner: { name: "NCC Đổi" }, items: [{ sku: "CPU-001", serials: "SW-1, SW-2", cost_price: 2000000 }] });
    const swapId = r.data.id;
    line = (await call("GET", `/purchases/${swapId}`)).data.items[0];
    r = await call("PUT", `/purchases/${swapId}`, { items: [{ id: line.id, sku: "RAM-001", name: "tên gõ dở" }] });
    let swapped = (await call("GET", `/purchases/${swapId}`)).data;
    let cpu = await prodOf("CPU-001");
    let ram = await prodOf("RAM-001");
    sn = (await pool.query("SELECT product_sku FROM product_serials WHERE po_id = ?", [swapId]))[0];
    check(
      "Đổi món sang sản phẩm khác: tồn kho, serial, dòng phiếu đi theo",
      r.status === 200 && cpu.stock === cpu0.stock && ram.stock === ram0.stock + 2 && sn.length === 2 && sn.every((x) => x.product_sku === "RAM-001") && swapped.items[0].product_sku === "RAM-001" && swapped.items[0].product_name !== "tên gõ dở" && /Đổi món/.test(swapped.edits[0].changes),
      [r, cpu0, cpu, ram0, ram, sn, swapped],
    );
    r = await call("PUT", `/purchases/${swapId}`, { items: [{ id: line.id, sku: "KHONG-CO" }] });
    check("Đổi sang mã không có: từ chối", r.status === 400, r);
    const oldName = swapped.items[0].product_name;
    r = await call("PUT", `/purchases/${swapId}`, { items: [{ id: line.id, name: "RAM tên mới" }] });
    const [[renamed]] = await pool.query("SELECT name FROM products WHERE sku = 'RAM-001'");
    check("Đổi tên món có sẵn trong kho: tên sản phẩm đổi theo", r.status === 200 && renamed.name === "RAM tên mới", [r, renamed]);
    r = await call("POST", `/purchases/${swapId}/cancel`);
    ram = await prodOf("RAM-001");
    check("Đổi món xong vẫn hủy được", r.status === 200 && ram.stock === ram0.stock, [r, ram]);
    await pool.query("UPDATE products SET name = ?, cost_price = ? WHERE sku = 'RAM-001'", [oldName, ram0.cost_price]);
    await pool.query("UPDATE products SET cost_price = ? WHERE sku = 'CPU-001'", [cpu0.cost_price]);
    await pool.query("DELETE FROM cash_entries WHERE ref_type = 'purchase' AND ref_id = ?", [swapId]);

    // ---------------- Sửa giá / số lượng / chiết khấu đơn đã bán: sổ quỹ đi theo ----------------
    {
      const snap = async (inv) => {
        const [[i]] = await pool.query("SELECT final_total, paid_amount, debt_amount FROM invoices WHERE id = ?", [inv]);
        const rows = await entriesOf("ref_type = 'invoice' AND ref_id = ? AND kind = 'SALE'", [inv]);
        return { total: Number(i.final_total), paid: Number(i.paid_amount), debt: Number(i.debt_amount), book: rows.reduce((s, x) => s + Number(x.amount), 0), rows: rows.length };
      };
      const edit = (id, field, value) => call("PUT", `/invoices/${id}/field`, { field, value });
      const same = (s, total, paid, debt, book) => s.total === total && s.paid === paid && s.debt === debt && s.book === book;

      const sv = (await sell([["NOCOST-001", 1, 100000]])).data.invoiceId;
      const [[svLine]] = await pool.query("SELECT id FROM invoice_details WHERE invoice_id = ?", [sv]);
      r = await edit(svLine.id, "price", "150.000");
      let s = await snap(sv);
      check("Tăng giá đơn trả đủ: không thành nợ, sổ quỹ tăng theo", r.status === 200 && same(s, 150000, 150000, 0, 150000) && s.rows === 1, [r, s]);
      r = await edit(sv, "discount", "30.000");
      s = await snap(sv);
      check("Thêm chiết khấu: sổ quỹ giảm theo", r.status === 200 && same(s, 120000, 120000, 0, 120000), [r, s]);

      const dv = (await sell([["NOCOST-001", 1, 500000]], "Nợ / Trả chậm", { cusName: "Khách Sửa", cusPhone: "0933333333" }, 200000)).data.invoiceId;
      const [[dvLine]] = await pool.query("SELECT id FROM invoice_details WHERE invoice_id = ?", [dv]);
      r = await edit(dvLine.id, "price", "600000");
      s = await snap(dv);
      check("Đơn ghi nợ tăng giá: phần chênh vào nợ, sổ quỹ giữ nguyên", r.status === 200 && same(s, 600000, 200000, 400000, 200000), [r, s]);
      r = await edit(dvLine.id, "price", "100000");
      s = await snap(dv);
      check("Đơn ghi nợ: không cho tổng thấp hơn số đã trả", r.status !== 200 && same(s, 600000, 200000, 400000, 200000), [r, s]);

      await pool.query("UPDATE invoice_details SET serials = 'SN-X' WHERE id = ?", [svLine.id]);
      r = await edit(svLine.id, "qty", "2");
      check("Dòng có Serial: không cho đổi số lượng", r.status !== 200 && /Serial/.test(r.data.error), r);

      for (const id of [sv, dv]) {
        await pool.query("DELETE FROM cash_entries WHERE ref_type = 'invoice' AND ref_id = ?", [id]);
        await pool.query("DELETE FROM invoice_details WHERE invoice_id = ?", [id]);
        await pool.query("DELETE FROM invoices WHERE id = ?", [id]);
      }
    }

    // ---------------- Trả nợ nhà cung cấp ----------------
    r = await call("POST", "/purchases", { type: "PURCHASE", partner: { name: "NCC Nợ" }, items: [{ sku: "CPU-001", qty: 1, cost_price: 1000000 }], paid_amount: 200000 });
    const debtPo = r.data.id;
    const poOf = async () => (await call("GET", `/purchases/${debtPo}`)).data;
    const supplierId = (await poOf()).supplier_id;
    r = await call("POST", `/purchases/${debtPo}/pay`, { amount: 900000 });
    check("Trả quá số nợ: từ chối", r.status === 400, r);
    r = await call("POST", `/purchases/${debtPo}/pay`, { amount: 300000, payment_method: "Chuyển khoản" });
    let dp = await poOf();
    e = await entriesOf("kind = 'SUPPLIER_DEBT'");
    check("Trả 300.000: nợ còn 500.000, chi ngân hàng", r.status === 200 && Number(dp.debt_amount) === 500000 && Number(dp.paid_amount) === 500000 && e.length === 1 && e[0].fund === "BANK" && e[0].direction === "OUT" && dp.payments.length === 1, [r, dp, e]);
    r = await call("POST", `/suppliers/${supplierId}/pay`, { amount: 100000 });
    check("Trả theo NCC", r.status === 200 && Number((await poOf()).debt_amount) === 400000, r);
    r = await call("PUT", `/purchases/${debtPo}`, { paid_amount: 100000 });
    check("Sửa phiếu: không cho đã trả nhỏ hơn tiền đã trả nợ", r.status === 400, r);
    r = await call("PUT", `/purchases/${debtPo}`, { paid_amount: 700000 });
    e = await entriesOf("ref_type = 'purchase' AND ref_id = ? AND direction = 'OUT'", [debtPo]);
    check("Sửa đã trả 700.000: tổng chi trong sổ đúng 700.000, lần trả nợ giữ nguyên", r.status === 200 && e.reduce((s, x) => s + Number(x.amount), 0) === 700000 && e.length === 3, [r, e]);
    r = await call("POST", `/purchases/${debtPo}/cancel`);
    e = await entriesOf("ref_type = 'purchase' AND ref_id = ?", [debtPo]);
    const net = {};
    e.forEach((x) => (net[x.fund] = (net[x.fund] || 0) + (x.direction === "IN" ? 1 : -1) * Number(x.amount)));
    check("Hủy phiếu đã trả nhiều lần: hoàn đúng từng quỹ", r.status === 200 && net.CASH === 0 && net.BANK === 0, [r, net, e]);
    await pool.query("DELETE FROM cash_entries WHERE ref_type = 'purchase' AND ref_id = ?", [debtPo]);

    // ---------------- Phiếu thu / chi tự nhập ----------------
    r = await call("POST", "/cashbook", { direction: "OUT", amount: 1200000, fund: "CASH", category: "  Tiền   điện ", partner: "Điện lực", note: "tháng 11" });
    const elec = r.data.entry;
    check(
      "Phiếu chi tiền điện: mã PC-ngày-.., loại gọn khoảng trắng, mặc định tính vào lãi lỗ",
      r.status === 200 && new RegExp(`^PC-${code6(TODAY)}-\\d{2,}$`).test(elec?.code) && elec.category === "Tiền điện" && elec.pnl === true && elec.kind === "MANUAL" && elec.auto === false,
      r,
    );
    r = await call("POST", "/cashbook", { direction: "OUT", amount: 500000, fund: "CASH", category: "Chủ rút tiền" });
    check("Phiếu chi 'Chủ rút tiền': mặc định KHÔNG tính lãi lỗ", r.status === 200 && r.data.entry.pnl === false, r);
    r = await call("POST", "/cashbook", { direction: "IN", amount: 100000, fund: "BANK", category: "Thu khác", partner: "Bán thùng carton" });
    check("Phiếu thu khác 100.000 vào ngân hàng: mã PT, tính lãi lỗ", r.status === 200 && /^PT-/.test(r.data.entry.code) && r.data.entry.pnl === true && r.data.entry.fund === "BANK", r);
    r = await call("POST", "/cashbook", { direction: "OUT", amount: "2.000.000", fund: "CASH", category: "Lương nhân viên", date: YESTERDAY });
    const salary = r.data.entry;
    check(
      "Phiếu chi lương ghi ngày hôm qua, số '2.000.000': mã theo ngày hôm qua",
      r.status === 200 && salary.amount === 2000000 && salary.date === YESTERDAY && new RegExp(`^PC-${code6(YESTERDAY)}-01$`).test(salary.code),
      r,
    );
    ok = true;
    for (const body of [
      {},
      { direction: "OUT", amount: 0, fund: "CASH", category: "x" },
      { direction: "OUT", amount: "abc", fund: "CASH", category: "x" },
      { direction: "OUT", amount: -5, fund: "CASH", category: "x" },
      { direction: "OUT", amount: 1.5, fund: "CASH", category: "x" },
      { direction: "OUT", amount: 1e13, fund: "CASH", category: "x" },
      { direction: "OUT", amount: 1000, fund: "USD", category: "x" },
      { direction: "OUT", amount: 1000, fund: "CASH", category: "   " },
      { direction: "OUT", amount: 1000, fund: "CASH", category: "x", date: TOMORROW },
      { direction: "OUT", amount: 1000, fund: "CASH", category: "x", date: "2026-02-30" },
      { direction: "OUT", amount: 1000, fund: "CASH", category: "x", date: "1999-12-31" },
      { direction: "SIDEWAYS", amount: 1000, fund: "CASH", category: "x" },
    ]) {
      const x = await call("POST", "/cashbook", body);
      if (x.status !== 400) {
        ok = false;
        check(`Phiếu sai ${JSON.stringify(body)} -> 400`, false, x);
      }
    }
    check("Phiếu sai (thiếu thu/chi, số 0 / chữ / âm / lẻ / quá lớn, quỹ lạ, loại trống, ngày tới / không có thật / quá cũ) -> 400", ok);
    const nManual = (await entriesOf("kind = 'MANUAL'")).length;
    check("  ... không ghi dòng nào khi sai", nManual === 4, nManual);

    // Sửa / xóa
    r = await call("PUT", `/cashbook/${elec.id}`, { amount: 1300000, note: "tháng 11 (sửa)" });
    check(
      "Sửa phiếu chi: số tiền + ghi chú, giữ loại / ngày giờ / mã",
      r.status === 200 && r.data.entry.amount === 1300000 && r.data.entry.note === "tháng 11 (sửa)" && r.data.entry.code === elec.code && r.data.entry.time === elec.time,
      r,
    );
    r = await call("PUT", `/cashbook/${elec.id}`, { amount: 0 });
    check("Sửa số tiền 0 -> 400", r.status === 400, r);
    r = await call("PUT", `/cashbook/${inv2Entry.id}`, { amount: 1 });
    check("Dòng phần mềm tự ghi: không sửa số tiền (409)", r.status === 409, r);
    r = await call("PUT", `/cashbook/${inv2Entry.id}`, { fund: "CASH", note: "khách đưa tiền mặt" });
    check("Dòng tự ghi: đổi quỹ + ghi chú được (khách trả cách khác lúc bán)", r.status === 200 && r.data.entry.fund === "CASH" && r.data.entry.note === "khách đưa tiền mặt" && r.data.entry.amount === 500000, r);
    r = await call("DELETE", `/cashbook/${inv2Entry.id}`);
    check("Dòng tự ghi: không xóa ở sổ quỹ (409)", r.status === 409, r);
    r = await call("PUT", `/cashbook/999999`, { note: "x" });
    check("Sửa phiếu không có -> 404", r.status === 404, r);

    // ---------------- Chuyển quỹ ----------------
    r = await call("POST", "/cashbook/transfer", { from: "CASH", amount: 1000000, note: "nộp tiền" });
    const tcodes = r.data.codes || [];
    const legs = await entriesOf("kind = 'TRANSFER'");
    check(
      "Chuyển 1.000.000 tiền mặt -> ngân hàng: 2 dòng (chi tiền mặt, thu ngân hàng) cùng mã gốc, không tính lãi lỗ",
      r.status === 200 && legs.length === 2 && legs[0].direction === "OUT" && legs[0].fund === "CASH" && legs[1].direction === "IN" && legs[1].fund === "BANK" &&
        legs.every((x) => x.ref_code === tcodes[0] && Number(x.pnl) === 0 && /Tiền mặt → Ngân hàng: nộp tiền/.test(x.note)),
      [r, legs],
    );
    r = await call("PUT", `/cashbook/${legs[0].id}`, { note: "x" });
    check("Sửa dòng chuyển quỹ -> 409 (xóa rồi làm lại)", r.status === 409, r);
    r = await call("DELETE", `/cashbook/${legs[1].id}`);
    check("Xóa 1 dòng chuyển quỹ: xóa cả 2 dòng", r.status === 200 && r.data.deleted === 2 && (await entriesOf("kind = 'TRANSFER'")).length === 0, r);
    r = await call("POST", "/cashbook/transfer", { from: "BANK", amount: "400.000" });
    check("Rút 400.000 ngân hàng về tiền mặt: ngân hàng 0, tiền mặt 2.200.000", r.status === 200 && r.data.balances.BANK === 0 && r.data.balances.CASH === 2200000, r);
    ok = true;
    for (const body of [{ from: "X", amount: 1 }, { from: "CASH", amount: 0 }, { from: "CASH", amount: 1000, date: TOMORROW }]) {
      const x = await call("POST", "/cashbook/transfer", body);
      if (x.status !== 400) {
        ok = false;
        check(`Chuyển quỹ sai ${JSON.stringify(body)} -> 400`, false, x);
      }
    }
    check("Chuyển quỹ sai (quỹ lạ / số 0 / ngày tới) -> 400", ok);

    // ---------------- Nhiều máy ghi cùng lúc ----------------
    const par = await Promise.all([1, 2, 3, 4, 5].map((i) => call("POST", "/cashbook", { direction: "IN", amount: 1000 * i, fund: "CASH", category: "Test song song", pnl: false })));
    const pc = par.map((x) => x.data.entry?.code);
    check("5 phiếu thu ghi cùng lúc: đều được, mã không trùng", par.every((x) => x.status === 200) && new Set(pc).size === 5, par.map((x) => [x.status, x.data]));
    for (const x of par) await call("DELETE", `/cashbook/${x.data.entry.id}`);
    r = await call("DELETE", `/cashbook/${par[0].data.entry.id}`);
    check("Xóa lần 2 -> 404", r.status === 404, r);

    // ---------------- Kiểm quỹ thiếu tiền ----------------
    b = await bal();
    check("Số dư trước kiểm quỹ: tiền mặt 2.200.000, ngân hàng 0", b.CASH === 2200000 && b.BANK === 0, b);
    r = await call("POST", "/cashbook/count", { fund: "CASH", actual: 2150000, note: "cuối ngày" });
    check(
      "Kiểm quỹ thiếu 50.000: ghi chi chênh lệch 50.000, số dư = tiền đếm được",
      r.status === 200 && r.data.diff === -50000 && r.data.entry.direction === "OUT" && r.data.entry.amount === 50000 && /cuối ngày/.test(r.data.entry.note) && r.data.balances.CASH === 2150000,
      r,
    );
    r = await call("PUT", `/cashbook/${r.data.entry.id}`, { note: "x" });
    check("Sửa dòng kiểm quỹ -> 409", r.status === 409, r);

    // ---------------- Trả hàng của ngày hôm qua: tính vào HÔM NAY ----------------
    // Phiếu nhập ở trên đổi giá vốn bình quân CPU (hủy phiếu không trả lại giá cũ): đặt lại 2.500.000 cho dễ tính
    await pool.query("UPDATE products SET cost_price = 2500000 WHERE sku = 'CPU-001'");
    r = await sell([["CPU-001", 1, 3000000]]);
    const inv5 = r.data.invoiceId;
    await pool.query("UPDATE invoices SET created_at = ? WHERE id = ?", [`${YESTERDAY} 10:00:00`, inv5]);
    await pool.query("UPDATE cash_entries SET created_at = ? WHERE kind = 'SALE' AND ref_id = ?", [`${YESTERDAY} 10:00:00`, inv5]);
    const yBefore = (await report(YESTERDAY)).data;
    check(
      "Lãi lỗ hôm qua (trước khi trả): doanh thu 3.000.000, giá vốn 2.500.000, lương 2.000.000 -> lỗ 1.500.000",
      yBefore.sales?.gross === 3000000 && yBefore.cogs === 2500000 && yBefore.gross_profit === 500000 && yBefore.expense_total === 2000000 && yBefore.net_profit === -1500000,
      yBefore,
    );
    r = await call("POST", "/invoices/return", { invoiceId: inv5, itemsToReturn: [{ sku: "CPU-001", name: "Intel Core i5-12400F", qty: 1 }] });
    const yAfter = (await report(YESTERDAY)).data;
    check(
      "Khách trả hôm nay hàng mua hôm qua: lãi lỗ HÔM QUA giữ nguyên (doanh thu, giá vốn, lãi)",
      r.status === 200 && JSON.stringify([yAfter.sales, yAfter.returns, yAfter.cogs, yAfter.net_profit]) === JSON.stringify([yBefore.sales, yBefore.returns, yBefore.cogs, yBefore.net_profit]),
      [yBefore, yAfter],
    );
    e = await entriesOf("kind = 'REFUND' AND ref_id = ?", [inv5]);
    check("  ... tiền hoàn 3.000.000 ghi vào sổ HÔM NAY", e.length === 1 && ymd(e[0].created_at) === TODAY && Number(e[0].amount) === 3000000, e);

    // ---------------- Lãi lỗ hôm nay ----------------
    const t = (await report(TODAY)).data;
    check("Doanh thu bán hôm nay = giá trị lúc bán (cộng lại hàng trả sau đó): 4.600.000 trên 5 hóa đơn", t.sales.gross === 4600000 && t.sales.invoices === 5 && t.sales.vat === 0, t.sales);
    check(
      "Hàng trả hôm nay (cả hàng mua hôm qua): 3 lần, 6.500.000, giá vốn 5.400.000, hoàn tiền 6.000.000",
      t.returns.count === 3 && t.returns.amount === 6500000 && t.returns.cost === 5400000 && t.returns.cash_back === 6000000,
      t.returns,
    );
    check(
      "Giá vốn / lãi gộp hôm nay: -1.700.000 / -200.000 (bán được 300.000 lãi, trả hàng hôm qua bớt 500.000)",
      t.net_revenue === -1900000 && t.cogs === -1700000 && t.gross_profit === -200000,
      t,
    );
    check(
      "Chi phí chỉ gồm phiếu có tích lãi lỗ: tiền điện 1.300.000 (không có chủ rút tiền, kiểm quỹ, nhập hàng)",
      t.expense_total === 1300000 && JSON.stringify(t.expenses) === JSON.stringify([{ category: "Tiền điện", amount: 1300000, count: 1 }]),
      t.expenses,
    );
    check("Thu nhập khác 100.000; lãi ròng = -200.000 - 1.300.000 + 100.000 = -1.400.000", t.other_income_total === 100000 && t.net_profit === -1400000, t);
    check("Báo 1 dòng hàng bán chưa có giá vốn", t.no_cost_items === 1, t.no_cost_items);
    const cin = Object.fromEntries(t.cash_in.map((x) => [x.category, x.amount]));
    const cout = Object.fromEntries(t.cash_out.map((x) => [x.category, x.amount]));
    check(
      "Tiền vào theo loại (không tính chuyển quỹ)",
      cin["Bán hàng"] === 3800000 && cin["Thu nợ khách"] === 300000 && cin["Hủy phiếu nhập"] === 1000000 && cin["Thu khác"] === 100000 && cin["Kiểm quỹ"] === 5000000 && !("Chuyển quỹ" in cin),
      t.cash_in,
    );
    check(
      "Tiền ra theo loại",
      cout["Hoàn tiền trả hàng"] === 6000000 && cout["Nhập hàng"] === 1000000 && cout["Thu mua đồ cũ"] === 200000 && cout["Tiền điện"] === 1300000 && cout["Chủ rút tiền"] === 500000 && cout["Kiểm quỹ"] === 50000 && !("Chuyển quỹ" in cout),
      t.cash_out,
    );

    // ---------------- Sổ hôm nay: tồn đầu, tồn sau từng dòng, lọc ----------------
    r = await book();
    const d = r.data;
    check("Số dư cuối: tiền mặt 2.150.000, ngân hàng 0", d.balances.CASH === 2150000 && d.balances.BANK === 0 && d.balances.total === 2150000, d.balances);
    check("Tồn đầu hôm nay = các dòng trước hôm nay (lương -2.000.000, bán hôm qua +3.000.000) = 1.000.000", d.period.opening === 1000000, d.period);
    check("Tồn cuối kỳ (đến hôm nay) = số dư hiện tại", d.period.closing === d.balances.total, d.period);
    let run = d.period.opening;
    let runOk = true;
    for (const x of [...d.entries].reverse()) {
      run += x.direction === "IN" ? x.amount : -x.amount;
      if (x.balance !== run) runOk = false;
    }
    check("Tồn sau từng dòng cộng dồn đúng, dòng mới nhất ở trên", runOk && d.entries[0].balance === d.period.closing && d.entries[0].id > d.entries[d.entries.length - 1].id, d.entries.slice(0, 3));
    const trIn = d.entries.filter((x) => x.kind === "TRANSFER" && x.direction === "IN").reduce((s, x) => s + x.amount, 0);
    const sumIn = d.entries.filter((x) => x.direction === "IN" && x.kind !== "TRANSFER").reduce((s, x) => s + x.amount, 0);
    check("Cả 2 quỹ: tổng thu không tính chuyển quỹ", d.period.in === sumIn && trIn === 400000, [d.period, sumIn, trIn]);
    r = await book({ fund: "CASH" });
    check(
      "Chỉ quỹ tiền mặt: mọi dòng tiền mặt, tồn cuối 2.150.000, chuyển quỹ tính vào thu",
      r.data.entries.every((x) => x.fund === "CASH") && r.data.period.closing === 2150000 && r.data.entries.some((x) => x.kind === "TRANSFER" && x.direction === "IN"),
      r.data.period,
    );
    r = await book({ fund: "BANK", from: YESTERDAY });
    check("Chỉ ngân hàng, từ hôm qua: tồn đầu 0, tồn cuối 0", r.data.period.opening === 0 && r.data.period.closing === 0 && r.data.entries.every((x) => x.fund === "BANK"), r.data.period);
    r = await book({ dir: "OUT" });
    check(
      "Lọc chỉ chi: chỉ dòng chi, tổng chi khớp, đếm cả kỳ không đổi",
      r.data.entries.length > 0 && r.data.entries.every((x) => x.direction === "OUT") && r.data.filtered.out === r.data.entries.reduce((s, x) => s + x.amount, 0) && r.data.filtered.in === 0 && r.data.period.count === d.period.count,
      r.data.filtered,
    );
    r = await book({ q: "DIEN LUC" });
    check("Tìm không dấu 'DIEN LUC' -> phiếu tiền điện", r.data.entries.length === 1 && r.data.entries[0].id === elec.id, r.data.entries);
    r = await book({ q: `#${inv6}` });
    check("Tìm theo số hóa đơn '#id'", r.data.entries.some((x) => x.ref_id === inv6), r.data.entries);
    r = await book({ from: YESTERDAY, to: YESTERDAY });
    check("Hôm qua: phiếu lương + bán hàng dời về hôm qua", r.data.entries.length === 2 && r.data.entries.some((x) => x.id === salary.id), r.data.entries);
    check(
      "Danh sách loại tự nhập (gợi ý ô Loại): Tiền điện / Chủ rút tiền / Lương nhân viên (chi), Thu khác (thu)",
      ["Tiền điện", "Chủ rút tiền", "Lương nhân viên"].every((c) => d.categories.some((x) => x.direction === "OUT" && x.category === c)) && d.categories.some((x) => x.direction === "IN" && x.category === "Thu khác"),
      d.categories,
    );

    // ---------------- Xóa dòng kiểm quỹ -> lần kiểm gần nhất ----------------
    const bankCount = (await entriesOf("kind = 'ADJUST' AND fund = 'BANK'"))[0];
    r = await call("DELETE", `/cashbook/${bankCount.id}`);
    check("Xóa dòng kiểm quỹ ngân hàng duy nhất -> thẻ quỹ 'chưa kiểm'", r.status === 200 && (await book()).data.last_count.BANK === null, r);

    // ---------------- Xóa hóa đơn -> xóa các lần trả (khóa ngoại) ----------------
    await pool.query("DELETE FROM invoices WHERE id = ?", [inv4]);
    const [[left]] = await pool.query("SELECT COUNT(*) n FROM sales_returns WHERE invoice_id = ?", [inv4]);
    check("Xóa hóa đơn: các lần trả của nó cũng xóa (CASCADE)", Number(left.n) === 0, left);

    const kinds = [...new Set(events.map((x) => x.ev))].sort();
    check("Chỉ phát sự kiện cashbook:changed", JSON.stringify(kinds) === JSON.stringify(["cashbook:changed"]), kinds);

    code = results.every((x) => x.ok) ? 0 : 1;
  } catch (err) {
    console.log("LỖI TEST:", err);
    code = 1;
  } finally {
    console.error = origErr;
    if (server) server.close();
    try {
      if (pool) await pool.end();
    } catch {}
    if (admin) {
      if (!KEEP) {
        await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``).catch(() => {});
        await admin.query(`DROP DATABASE IF EXISTS \`${REALS}\``).catch(() => {});
      }
      await admin.end().catch(() => {});
    }
    const pass = results.filter((x) => x.ok).length;
    console.log(`\n=== ${pass}/${results.length} PASS ===`);
    process.exit(code);
  }
})();
