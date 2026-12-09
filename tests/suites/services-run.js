// Test "Sửa chữa & Dịch vụ" (backend): đồng bộ cấu trúc + API /api/services, /api/repairs, thanh toán có dịch vụ,
// trả hàng dòng dịch vụ, báo cáo, Tổng quan.
// Chỉ chạy trên MariaDB RIÊNG của test (tests/run.js tự bật), KHÔNG đụng MySQL thật.
// node services-run.js <rootDir> <backupSqlForSchemaOnly> [--keep]
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const DUMP = process.argv[3] && !process.argv[3].startsWith("--") ? path.resolve(process.argv[3]) : null;
const KEEP = process.argv.includes("--keep");
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_services_tmp";
const REALS = "qv_sync_svcreal_tmp";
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

(async () => {
  let code = 1;
  let admin = null;
  let server = null;
  const origErr = console.error;
  console.error = () => {}; // controller in lỗi 500 ra console: test tự kiểm tra
  try {
    const sync = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));
    admin = mysql.createPool({ ...cfg, connectionLimit: 2, multipleStatements: false });
    const [[{ port }]] = await admin.query("SELECT @@port port");
    if (Number(port) !== cfg.port) throw new Error("sai máy chủ test");
    await testDb.verify(admin);

    // ================= A. Cấu trúc database thật (từ file sao lưu, bỏ dữ liệu) =================
    if (DUMP) {
      console.log("--- A. Đồng bộ trên cấu trúc database thật ---");
      await admin.query(`DROP DATABASE IF EXISTS \`${REALS}\``);
      await admin.query(`CREATE DATABASE \`${REALS}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      const sql = fs.readFileSync(DUMP, "utf8").split(/\r?\n/).filter((l) => !/^INSERT INTO /.test(l)).join("\n");
      const r = spawnSync(testDb.bin("mysql.exe"), ["--no-defaults", "-h127.0.0.1", `-P${cfg.port}`, "-uroot", "--default-character-set=utf8mb4", REALS], {
        input: sql,
        encoding: "utf8",
        windowsHide: true,
      });
      check("Nạp cấu trúc (không dữ liệu) từ file sao lưu", r.status === 0, r.stderr);
      // 1 hóa đơn cũ có sẵn để xem cột mới is_service điền 0
      await admin.query(`INSERT INTO \`${REALS}\`.invoices (id, customer_name, final_total) VALUES (1, 'Cũ', 100000)`);
      await admin.query(`INSERT INTO \`${REALS}\`.invoice_details (invoice_id, product_sku, product_name, qty, price) VALUES (1, 'CPU-001', 'CPU cũ', 1, 100000)`);

      // Bản sao lưu mới nhất có thể đã có sẵn bảng / cột của tính năng (database thật đã đồng bộ trước đó)
      const [have] = await admin.query(
        `SELECT TABLE_NAME t, COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?
         AND ((TABLE_NAME IN ('services','repair_tickets') AND COLUMN_NAME = 'id') OR (TABLE_NAME = 'invoice_details' AND COLUMN_NAME = 'is_service'))`,
        [REALS],
      );
      const had = new Set(have.map((x) => x.t));
      const pv = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      const plan = pv.lines.join("\n").split("\n").filter((l) => /^\s*[+\-!~]\s/.test(l));
      console.log("     Kế hoạch xem trước:\n" + plan.map((l) => "       " + l.trim()).join("\n"));
      const adds = plan.filter((l) => /^\s*\+/.test(l));
      check(
        "Xem trước: tạo bảng services + repair_tickets, thêm cột invoice_details.is_service (hoặc bản sao lưu đã có sẵn)",
        (had.has("services") || adds.some((l) => /\bservices\b/.test(l))) &&
          (had.has("repair_tickets") || adds.some((l) => /repair_tickets/.test(l))) &&
          (had.has("invoice_details") || adds.some((l) => /is_service/.test(l))),
        { plan, had: [...had] },
      );
      check("Xem trước: không xóa gì (-), không mục cần sửa tay (!)", !plan.some((l) => /^\s*[-!]/.test(l)), plan);
      check(
        "Xem trước: chỉ thêm bảng / cột mới của tính năng (kiểm kê, dịch vụ, sửa chữa, sổ quỹ) + nới customers.phone",
        adds.every((l) => /stock_count|services|repair_tickets|is_service|cash_entries|sales_returns|bảng video_|video_\w+\.\w+ |store_settings: thêm dòng|customers\.phone: cho phép để trống/.test(l)),
        adds,
      );
      const ap = await capture(() => sync.syncSchema({ apply: true, db: REALS, auto: true, noBackup: true }));
      check(`Bật server (tự đồng bộ): làm ${ap.ret.done} việc, còn ${ap.ret.left}`, ap.ret.done >= 3 && ap.ret.left === 0, ap.lines);
      const pv2 = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      const txt2 = pv2.lines.join("\n");
      check("Sau đồng bộ: đã khớp, không cảnh báo", /đã khớp/.test(txt2) && !/^\s*[!+\-]\s/m.test(txt2), pv2.lines);
      const [[old]] = await admin.query(`SELECT is_service FROM \`${REALS}\`.invoice_details WHERE invoice_id = 1`);
      check("Dòng hóa đơn cũ: is_service = 0 (vẫn là hàng kho)", old && old.is_service === 0, old);
      const [fks] = await admin.query(
        "SELECT CONSTRAINT_NAME n, DELETE_RULE d, REFERENCED_TABLE_NAME t FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = 'repair_tickets' ORDER BY n",
        [REALS],
      );
      check(
        "Khóa ngoại phiếu sửa: xóa khách / hóa đơn thì giữ phiếu (SET NULL)",
        JSON.stringify(fks) === JSON.stringify([{ n: "fk_repair_customer", d: "SET NULL", t: "customers" }, { n: "fk_repair_invoice", d: "SET NULL", t: "invoices" }]),
        fks,
      );
      const [coll] = await admin.query(
        "SELECT TABLE_NAME n, TABLE_COLLATION c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('invoices','invoice_details','customers','services','repair_tickets')",
        [REALS],
      );
      check("Bảng mới cùng collation với invoices / customers", coll.length === 5 && new Set(coll.map((x) => x.c)).size === 1, coll);
    }

    // ================= B. Database tạm mới + dữ liệu mẫu =================
    console.log("--- B. API dịch vụ / phiếu sửa / thanh toán ---");
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const mk = await capture(() => sync.syncSchema({ apply: true, noBackup: true }));
    check("Tạo database tạm mới theo code", mk.ret.left === 0, mk.lines.slice(-8));
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });

    await pool.query("INSERT INTO categories (id, name, prefix) VALUES (1,'CPU','CPU'),(2,'RAM','RAM')");
    await pool.query(
      "INSERT INTO products (sku, name, category, brand, stock, cost_price, retail_price) VALUES ('CPU-001','Intel Core i5-12400F','CPU','Intel',5,2500000,3000000),('RAM-001','RAM DDR4 8GB','RAM','Kingston',3,400000,500000)",
    );
    await pool.query("INSERT INTO customers (customer_code, name, phone, type) VALUES ('KH000001','Anh Tuấn','0912345678','Khách lẻ'),('KH-LE','Khách lẻ',NULL,'Khách lẻ')");
    const [[tuan]] = await pool.query("SELECT id FROM customers WHERE customer_code = 'KH000001'");

    const events = [];
    const app = express();
    app.set("io", { emit: (ev, d) => events.push({ ev, ...d }) });
    app.use(express.json());
    app.use("/api/services", require(path.join(BACKEND, "routes", "service.routes.js")));
    app.use("/api/repairs", require(path.join(BACKEND, "routes", "repair.routes.js")));
    app.use("/api/checkout", require(path.join(BACKEND, "routes", "checkout.route.js")));
    app.use("/api/invoices", require(path.join(BACKEND, "routes", "invoice.route.js")));
    app.use("/api/dashboard", require(path.join(BACKEND, "routes", "dashboard.routes.js")));
    server = await new Promise((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const call = async (method, p, body, client = "test-client") => {
      const res = await fetch(base + p, {
        method,
        headers: { "X-QV-Client": client, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    const stockOf = async (sku) => (await pool.query("SELECT stock FROM products WHERE sku = ?", [sku]))[0][0].stock;
    const count = async (sql, p = []) => Number((await pool.query(sql, p))[0][0].n);

    // ---------------- Danh sách dịch vụ ----------------
    let r = await call("GET", "/services");
    check("Chưa có dịch vụ: danh sách rỗng", r.status === 200 && Array.isArray(r.data) && r.data.length === 0, r);
    r = await call("POST", "/services", { name: "  Cài   Windows ", retail_price: "150.000", dealer_price: 100000, warranty: " 1 Tháng " });
    const win = r.data.service;
    check(
      "Thêm dịch vụ: mã DV-001, tên gọn, giá '150.000' -> 150000, chi phí 0, đang làm",
      r.status === 200 && win?.code === "DV-001" && win.name === "Cài Windows" && win.retail_price === 150000 && win.dealer_price === 100000 && win.cost_price === 0 && win.warranty === "1 Tháng" && win.active === true && win.used === 0,
      r,
    );
    check("  ... báo máy khác: services:changed", events.some((e) => e.ev === "services:changed"), events);
    r = await call("POST", "/services", { name: "Vệ sinh laptop + tra keo", retail_price: 250000, cost_price: 30000 });
    const vs = r.data.service;
    check("Dịch vụ thứ 2: DV-002, chi phí 30.000", r.status === 200 && vs?.code === "DV-002" && vs.cost_price === 30000, r);
    r = await call("POST", "/services", { name: "Cài Windows", retail_price: 1 });
    check("Trùng tên -> 409", r.status === 409 && /Đã có dịch vụ/.test(r.data.error), r);
    let badOk = true;
    for (const body of [{ name: "  " }, { name: "X", retail_price: "abc" }, { name: "X", retail_price: "-5" }, { name: "X", cost_price: 1e13 }, { name: "X", dealer_price: 1.5 }]) {
      r = await call("POST", "/services", body);
      if (r.status !== 400) {
        badOk = false;
        check(`Dữ liệu sai ${JSON.stringify(body)} -> 400`, false, r);
      }
    }
    check("Tên trống / giá chữ / giá âm / quá lớn / số lẻ -> 400", badOk);
    const par = await Promise.all([1, 2, 3].map((i) => call("POST", "/services", { name: `Song song ${i}`, retail_price: i * 1000 })));
    const pcodes = par.map((x) => x.data.service?.code);
    check("3 máy thêm cùng lúc: đều được, mã không trùng", par.every((x) => x.status === 200) && new Set(pcodes).size === 3, par.map((x) => [x.status, x.data]));
    for (const x of par) await call("DELETE", `/services/${x.data.service.id}`);
    r = await call("DELETE", `/services/${par[0].data.service.id}`);
    check("Xóa lần 2 -> 404", r.status === 404, r);

    r = await call("PUT", `/services/${win.id}`, { retail_price: 200000 });
    check("Sửa giá (chỉ gửi trường cần sửa): giữ tên, giá thợ", r.status === 200 && r.data.service.retail_price === 200000 && r.data.service.name === "Cài Windows" && r.data.service.dealer_price === 100000, r);
    r = await call("PUT", `/services/${win.id}`, { name: "vệ sinh laptop + tra keo" });
    check("Đổi tên trùng dịch vụ khác -> 409", r.status === 409, r);
    r = await call("PUT", `/services/${win.id}`, {});
    check("Không gửi gì -> 400", r.status === 400, r);
    r = await call("PUT", `/services/999999`, { note: "x" });
    check("Sửa dịch vụ không có -> 404", r.status === 404, r);
    await call("POST", "/services", { name: "Cứu dữ liệu", retail_price: 500000 });
    r = await call("PUT", `/services/${(await call("GET", "/services")).data.find((s) => s.name === "Cứu dữ liệu").id}`, { active: false });
    check("Ngừng làm: active = false", r.status === 200 && r.data.service.active === false, r);
    const act = (await call("GET", "/services")).data.map((s) => s.name);
    const all = (await call("GET", "/services?all=1")).data.map((s) => s.name);
    check("Danh sách thường ẩn dịch vụ ngừng làm, ?all=1 có đủ (ngừng làm xếp cuối)", !act.includes("Cứu dữ liệu") && all[all.length - 1] === "Cứu dữ liệu" && all.length === 3, { act, all });

    // ---------------- Phiếu nhận máy sửa ----------------
    const d0 = new Date();
    const today = ymd(d0);
    const yesterday = ymd(new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() - 1));
    const tomorrow = ymd(new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + 1));
    const pre = `SC-${String(d0.getFullYear()).slice(-2)}${pad(d0.getMonth() + 1)}${pad(d0.getDate())}-`;
    r = await call("POST", "/repairs", { customer_name: "Anh Tuấn", device: "Dell 5490", issue: "  " });
    check("Thiếu lỗi khách báo -> 400 báo rõ", r.status === 400 && /lỗi khách báo/i.test(r.data.error), r);
    r = await call("POST", "/repairs", { customer_name: "", device: "Dell", issue: "x" });
    check("Thiếu tên khách -> 400", r.status === 400 && /tên khách/i.test(r.data.error), r);
    for (const bad of ["06/12/2026", "2026-02-30", "2026-13-01"]) {
      r = await call("POST", "/repairs", { customer_name: "A", device: "B", issue: "C", promised_at: bad });
      check(`Hẹn trả "${bad}" -> 400 (không lỗi 500)`, r.status === 400 && /Ngày hẹn/.test(r.data.error), r);
    }
    r = await call("POST", "/repairs", { customer_name: "A", device: "B", issue: "C", estimate: "abc" });
    check("Báo giá chữ -> 400", r.status === 400, r);

    r = await call("POST", "/repairs", {
      customer_name: " Anh Tuấn ",
      customer_phone: "0912.345.678",
      device: "Laptop Dell Latitude 5490",
      device_serial: "7XK2Q12",
      accessories: "sạc",
      condition_note: "trầy vỏ",
      issue: "Nóng, tự tắt; vệ sinh + tra keo",
      estimate: "300.000",
      promised_at: yesterday,
      technician: "Hùng",
      status: "DONE", // phiếu mới luôn "Đã nhận máy"
    });
    const t1 = r.data.ticket;
    check(
      "Nhận máy: mã SC-YYMMDD-01, Đã nhận máy, báo giá 300000, khớp khách quen theo SĐT (bỏ dấu chấm)",
      r.status === 200 && t1?.code === `${pre}01` && t1.status === "RECEIVED" && t1.estimate === 300000 && t1.customer_id === tuan.id && t1.customer_name === "Anh Tuấn" && t1.promised_at === yesterday,
      r,
    );
    check("  ... báo máy khác: repairs:changed kèm mã máy gửi", events.some((e) => e.ev === "repairs:changed" && e.id === t1?.id && e.client === "test-client"), events.slice(-3));
    r = await call("POST", "/repairs", { customer_name: "Chị Lan", customer_phone: "0988000111", device: "PC văn phòng", issue: "Cài lại Win", promised_at: tomorrow });
    const t2 = r.data.ticket;
    check("Phiếu 2: mã -02, khách mới chưa có hồ sơ (customer_id null)", r.status === 200 && t2.code === `${pre}02` && t2.customer_id === null, r);
    const parR = await Promise.all([1, 2, 3].map((i) => call("POST", "/repairs", { customer_name: `K${i}`, device: "Máy", issue: "Lỗi" })));
    check("3 máy nhận cùng lúc: mã không trùng", parR.every((x) => x.status === 200) && new Set(parR.map((x) => x.data.ticket.code)).size === 3, parR.map((x) => [x.status, x.data]));

    r = await call("GET", "/repairs");
    check(
      "Danh sách mặc định = máy đang ở tiệm: 5 phiếu, quá hẹn 1 (phiếu 1)",
      r.status === 200 && r.data.items.length === 5 && r.data.counts.open === 5 && r.data.counts.late === 1 && r.data.counts.RECEIVED === 5,
      r.data.counts,
    );
    r = await call("GET", "/repairs?status=late");
    check("Lọc quá hẹn: chỉ phiếu 1", r.data.items.length === 1 && r.data.items[0].id === t1.id, r.data.items.map((x) => x.code));
    r = await call("GET", `/repairs?status=all&q=${encodeURIComponent("Latitude")}`);
    check("Tìm theo tên máy", r.data.items.length === 1 && r.data.items[0].id === t1.id, r.data.items.map((x) => x.code));
    r = await call("GET", `/repairs?status=all&q=7XK2`);
    check("Tìm theo serial", r.data.items.length === 1 && r.data.items[0].id === t1.id, r.data.items.map((x) => x.code));

    for (const x of parR.slice(1)) await call("DELETE", `/repairs/${x.data.ticket.id}`);
    r = await call("DELETE", `/repairs/${parR[1].data.ticket.id}`);
    check("Xóa phiếu đã xóa -> 404", r.status === 404, r);

    r = await call("PUT", `/repairs/${t1.id}`, { status: "REPAIRING", work_note: "Đang vệ sinh" });
    check("Đang sửa: lưu ghi chú, chưa có giờ sửa xong", r.status === 200 && r.data.ticket.status === "REPAIRING" && r.data.ticket.work_note === "Đang vệ sinh" && !r.data.ticket.done_at, r);
    r = await call("PUT", `/repairs/${t1.id}`, { status: "DONE" });
    check("Sửa xong: có giờ sửa xong, không còn tính quá hẹn", r.status === 200 && r.data.ticket.status === "DONE" && !!r.data.ticket.done_at, r);
    r = await call("GET", "/repairs");
    check("  ... đếm: quá hẹn 0, sửa xong 1", r.data.counts.late === 0 && r.data.counts.DONE === 1 && r.data.items[0].id === t1.id, r.data.counts);
    r = await call("PUT", `/repairs/${t1.id}`, { status: "XYZ" });
    check("Trạng thái lạ -> 400", r.status === 400, r);
    r = await call("PUT", `/repairs/${t1.id}`, { device: " " });
    check("Xóa trống tên máy khi sửa -> 400", r.status === 400, r);
    r = await call("PUT", `/repairs/${t1.id}`, { customer_phone: "" });
    check("Bỏ SĐT -> bỏ liên kết khách quen", r.status === 200 && r.data.ticket.customer_id === null && r.data.ticket.customer_phone === "", r);
    r = await call("PUT", `/repairs/${t1.id}`, { customer_phone: "0912 345 678" });
    check("Nhập lại SĐT có dấu cách -> khớp lại khách quen", r.status === 200 && r.data.ticket.customer_id === tuan.id, r);
    r = await call("GET", `/repairs/${t1.id}`);
    check("Xem 1 phiếu: đủ trường", r.status === 200 && r.data.code === t1.code && r.data.accessories === "sạc" && r.data.technician === "Hùng" && r.data.invoice_id === null, r);
    r = await call("GET", `/repairs/999999`);
    check("Phiếu không có -> 404", r.status === 404, r);

    // ---------------- Thanh toán có dịch vụ + gắn phiếu sửa ----------------
    const cart1 = [
      { sku: "DV-002", name: "Vệ sinh laptop + tra keo", price: 250000, qty: 1, is_service: true, serial_note: "keo MX4", warranty: "" },
      { sku: "DV-KHAC", name: "Thay bản lề", price: 200000, qty: 1, is_service: true },
      { sku: "DV-KHAC", name: "Hàn chân sạc", price: 150000, qty: 1, is_service: true },
      { sku: "RAM-001", name: "RAM DDR4 8GB", price: 500000, qty: 1 },
    ];
    const total1 = 1100000;
    const totals = (t) => ({ subTotal: t, discount: 0, vatAmount: 0, finalTotal: t, paymentMethod: "Tiền mặt", amountPaid: t });
    r = await call("POST", "/checkout", { customer: { cusName: "Anh Tuấn", cusPhone: "0912345678" }, totals: totals(total1), cart: cart1, repair_ticket_id: t1.id });
    const inv1 = r.data.invoiceId;
    check("Thanh toán 3 dịch vụ + 1 RAM cho phiếu 1: thành công, trả mã phiếu", r.status === 200 && r.data.success && r.data.repairCode === t1.code, r);
    const [lines1] = await pool.query("SELECT id, product_sku, product_name, qty, price, cost_price, is_service, serials FROM invoice_details WHERE invoice_id = ? ORDER BY id", [inv1]);
    check(
      "Dòng hóa đơn: 3 dòng dịch vụ (is_service=1, chi phí lấy từ danh sách), 1 dòng hàng",
      lines1.length === 4 &&
        lines1.filter((l) => l.is_service).length === 3 &&
        Number(lines1.find((l) => l.product_sku === "DV-002").cost_price) === 30000 &&
        Number(lines1.find((l) => l.product_name === "Thay bản lề").cost_price) === 0 &&
        lines1.find((l) => l.product_sku === "DV-002").serials === "keo MX4" &&
        lines1.find((l) => l.product_sku === "RAM-001").is_service === 0 &&
        Number(lines1.find((l) => l.product_sku === "RAM-001").cost_price) === 400000,
      lines1,
    );
    check("Kho: chỉ RAM trừ 1 (3 -> 2), dịch vụ không trừ kho", (await stockOf("RAM-001")) === 2 && (await stockOf("CPU-001")) === 5);
    const mv = await count("SELECT COUNT(*) n FROM stock_movements WHERE ref_id = ? AND ref_type = 'invoice'", [inv1]);
    const mvSvc = await count("SELECT COUNT(*) n FROM stock_movements WHERE product_sku LIKE 'DV-%'");
    check("Thẻ kho: 1 dòng bán RAM, không có dòng dịch vụ", mv === 1 && mvSvc === 0, { mv, mvSvc });
    r = await call("GET", `/repairs/${t1.id}`);
    check(
      "Phiếu 1 tự chuyển Đã trả máy, gắn hóa đơn, tổng tiền HĐ",
      r.data.status === "RETURNED" && r.data.invoice_id === inv1 && r.data.invoice_total === total1 && !!r.data.returned_at && !!r.data.done_at,
      r.data,
    );
    check("  ... báo máy khác phiếu đã đổi", events.some((e) => e.ev === "repairs:changed" && e.id === t1.id && e.client === ""), events.slice(-3));
    r = await call("PUT", `/repairs/${t1.id}`, { status: "DONE" });
    check("Phiếu đã tính tiền: không đổi trạng thái được (409)", r.status === 409 && /hóa đơn #/.test(r.data.error), r);
    r = await call("PUT", `/repairs/${t1.id}`, { work_note: "Đã thay keo MX4, vệ sinh quạt" });
    check("  ... vẫn sửa ghi chú được", r.status === 200 && r.data.ticket.work_note === "Đã thay keo MX4, vệ sinh quạt" && r.data.ticket.status === "RETURNED", r);
    r = await call("DELETE", `/repairs/${t1.id}`);
    check("Phiếu đã tính tiền: không xóa được (409)", r.status === 409, r);

    // Lỗi -> hủy cả hóa đơn
    const ramStock = await stockOf("RAM-001");
    const cnt = async () => [await count("SELECT COUNT(*) n FROM invoices"), await count("SELECT COUNT(*) n FROM invoice_details"), await stockOf("RAM-001")];
    const before = await cnt();
    r = await call("POST", "/checkout", { customer: {}, totals: totals(600000), cart: [{ sku: "RAM-001", name: "RAM", price: 500000, qty: 1 }, { sku: "DV-999", name: "Không có", price: 100000, qty: 1, is_service: true }] });
    check("Dịch vụ không còn trong danh sách -> lỗi, không lưu gì, không trừ kho", r.status === 500 && /không còn trong danh sách/.test(r.data.error) && JSON.stringify(await cnt()) === JSON.stringify(before), [r, before, await cnt()]);
    r = await call("POST", "/checkout", { customer: {}, totals: totals(600000), cart: [{ sku: "RAM-001", name: "RAM", price: 500000, qty: 1 }], repair_ticket_id: t1.id });
    check("Tính tiền lần 2 cho phiếu đã tính -> lỗi, hủy hóa đơn, kho giữ nguyên", r.status === 500 && /đã tính tiền/.test(r.data.error) && JSON.stringify(await cnt()) === JSON.stringify(before), r);
    r = await call("POST", "/checkout", { customer: {}, totals: totals(100000), cart: [{ sku: "DV-KHAC", name: "  ", price: 100000, qty: 1, is_service: true }] });
    check("Dịch vụ tự nhập không có tên -> lỗi", r.status === 500 && /cần có tên/.test(r.data.error) && JSON.stringify(await cnt()) === JSON.stringify(before), r);
    r = await call("POST", "/checkout", { customer: {}, totals: totals(100000), cart: [{ sku: "DV-001", name: "Cài Windows", price: 100000, qty: 1 }] });
    check("Mã dịch vụ gửi như hàng kho (thiếu is_service) -> lỗi không đủ tồn, không lưu", r.status === 500 && JSON.stringify(await cnt()) === JSON.stringify(before), r);
    r = await call("POST", "/checkout", { customer: {}, totals: totals(100000), cart: [{ sku: "DV-001", name: "Cài Windows", price: 100000, qty: 1, is_service: true }], repair_ticket_id: 999999 });
    check("Phiếu sửa không có -> lỗi, hủy hóa đơn", r.status === 500 && /Không tìm thấy phiếu sửa/.test(r.data.error) && JSON.stringify(await cnt()) === JSON.stringify(before), r);
    check("  ... tồn RAM không đổi sau các lần lỗi", (await stockOf("RAM-001")) === ramStock);

    // Phiếu 2: trả máy không thu tiền rồi mở lại, rồi tính tiền
    r = await call("PUT", `/repairs/${t2.id}`, { status: "RETURNED" });
    check("Trả máy không thu tiền: Đã trả máy, có giờ trả, không có hóa đơn", r.status === 200 && r.data.ticket.status === "RETURNED" && !!r.data.ticket.returned_at && !r.data.ticket.invoice_id, r);
    r = await call("POST", "/checkout", { customer: {}, totals: totals(100000), cart: [{ sku: "DV-001", name: "Cài Windows", price: 100000, qty: 1, is_service: true }], repair_ticket_id: t2.id });
    check("Tính tiền phiếu đã trả máy -> lỗi", r.status === 500 && /đã trả máy/.test(r.data.error), r);
    r = await call("PUT", `/repairs/${t2.id}`, { status: "DONE" });
    check("Mở lại phiếu: Sửa xong, bỏ giờ trả", r.status === 200 && r.data.ticket.status === "DONE" && !r.data.ticket.returned_at && !!r.data.ticket.done_at, r);
    r = await call("POST", "/checkout", {
      customer: { cusName: "Chị Lan", cusPhone: "0988000111", cusType: "Khách thợ" },
      totals: totals(100000),
      cart: [{ sku: "DV-001", name: "Cài Windows", price: 100000, qty: 1, is_service: true }],
      repair_ticket_id: t2.id,
    });
    const inv2 = r.data.invoiceId;
    check("Tính tiền phiếu 2 (chỉ dịch vụ, giá thợ 100.000)", r.status === 200 && r.data.repairCode === t2.code, r);

    // ---------------- Báo cáo doanh thu dịch vụ ----------------
    r = await call("GET", `/services/report?from=${today}&to=${today}`);
    let s = r.data.summary;
    check(
      "Báo cáo hôm nay: doanh thu DV 700.000, chi phí 30.000, lãi 670.000, 4 lượt / 2 HĐ, tổng DT cửa hàng 1.200.000",
      r.status === 200 && s.revenue === 700000 && s.cost === 30000 && s.profit === 670000 && s.qty === 4 && s.invoices === 2 && s.all_revenue === 1200000,
      s,
    );
    check("  ... máy nhận 3 (2 phiếu + 1 phiếu song song còn lại), trả 2", s.repairs_received === 3 && s.repairs_returned === 2, s);
    const by = r.data.by_service;
    check(
      "Theo dịch vụ: DV tự nhập tách theo tên, có cờ custom; xếp theo doanh thu",
      by.length === 4 &&
        by[0].code === "DV-002" && by[0].revenue === 250000 && by[0].profit === 220000 &&
        by.filter((x) => x.custom).map((x) => x.name).sort().join(",") === "Hàn chân sạc,Thay bản lề" &&
        by.find((x) => x.code === "DV-001").revenue === 100000,
      by,
    );
    check("Các lần làm: 4 dòng, mới nhất trước, có tên khách", r.data.recent.length === 4 && r.data.recent[0].invoice_id === inv2 && r.data.recent[0].customer === "Chị Lan", r.data.recent);
    r = await call("GET", `/services/report?from=${tomorrow}&to=${today}`);
    check("Báo cáo khoảng ngày ngược -> 400", r.status === 400, r);
    r = await call("GET", `/services/report?from=2026-02-30&to=${today}`);
    check("Báo cáo ngày sai -> 400", r.status === 400, r);
    r = await call("GET", "/services");
    check("Danh sách dịch vụ: số lần đã làm + ngày gần nhất", r.data.find((x) => x.code === "DV-002").used === 1 && r.data.find((x) => x.code === "DV-002").last_used === today && r.data.find((x) => x.code === "DV-001").used === 1, r.data);

    // ---------------- Tổng quan ----------------
    r = await call("GET", `/dashboard?from=${today}&to=${today}`);
    const cat = (r.data.categories || []).find((c) => c.name === "Dịch vụ");
    check("Tổng quan: nhóm 'Dịch vụ' = 700.000 / 4 lượt, RAM riêng", r.status === 200 && cat?.revenue === 700000 && cat?.qty === 4 && r.data.categories.some((c) => c.name === "RAM"), r.data.categories);
    check(
      "Tổng quan: giá vốn = RAM 400.000 + chi phí DV 30.000; dịch vụ chi phí 0 không bị báo 'thiếu giá vốn'",
      r.data.current.cogs === 430000 && r.data.current.noCostItems === 0 && r.data.current.revenue === 1200000,
      r.data.current,
    );

    // ---------------- Trả hàng dòng dịch vụ ----------------
    const bl = lines1.find((l) => l.product_name === "Thay bản lề");
    const hc = lines1.find((l) => l.product_name === "Hàn chân sạc");
    r = await call("POST", "/invoices/return", { invoiceId: inv1, itemsToReturn: [{ detail_id: bl.id, sku: "DV-KHAC", name: "Thay bản lề", qty: 1, price: 200000 }] });
    check("Trả dòng dịch vụ 'Thay bản lề' (theo detail_id): hoàn 200.000", r.status === 200 && r.data.success && r.data.refund === 200000, r);
    const [after1] = await pool.query("SELECT product_name, qty, returned_qty FROM invoice_details WHERE id IN (?, ?) ORDER BY id", [bl.id, hc.id]);
    const blA = after1.find((x) => x.product_name === "Thay bản lề");
    const hcA = after1.find((x) => x.product_name === "Hàn chân sạc");
    check(
      "  ... chỉ đúng dòng đó (qty 0, đã trả 1); dòng 'Hàn chân sạc' cùng mã DV-KHAC giữ nguyên",
      blA.qty === 0 && blA.returned_qty === 1 && hcA.qty === 1 && hcA.returned_qty === 0,
      after1,
    );
    check("  ... không cộng kho, không ghi thẻ kho", (await stockOf("RAM-001")) === ramStock && (await count("SELECT COUNT(*) n FROM stock_movements WHERE type = 'RETURN'")) === 0);
    r = await call("POST", "/invoices/return", { invoiceId: inv1, itemsToReturn: [{ sku: "RAM-001", name: "RAM", qty: 1, price: 500000, serials: [] }] });
    check(
      "Trả RAM kiểu app cũ (không detail_id): vẫn được, cộng kho 1",
      r.status === 200 && (await stockOf("RAM-001")) === ramStock + 1 && (await count("SELECT COUNT(*) n FROM stock_movements WHERE type = 'RETURN'")) === 1,
      r,
    );
    r = await call("POST", "/invoices/return", { invoiceId: inv2, itemsToReturn: [{ detail_id: bl.id, sku: "DV-KHAC", name: "Sai HĐ", qty: 1, price: 1 }] });
    check("detail_id của hóa đơn khác -> lỗi, không đụng dữ liệu", r.status === 500 && /không tồn tại/.test(r.data.error), r);
    const [[i1]] = await pool.query("SELECT final_total, sub_total FROM invoices WHERE id = ?", [inv1]);
    check("Hóa đơn 1 sau trả: tổng 400.000 (giữ vệ sinh + hàn chân sạc)", Number(i1.final_total) === 400000 && Number(i1.sub_total) === 400000, i1);
    r = await call("GET", `/services/report?from=${today}&to=${today}`);
    s = r.data.summary;
    check("Báo cáo sau trả: doanh thu DV 500.000, 3 lượt; 'Thay bản lề' biến mất", s.revenue === 500000 && s.qty === 3 && !r.data.by_service.some((x) => x.name === "Thay bản lề"), r.data);
    r = await call("GET", `/invoices/history?customerId=${tuan.id}`);
    const raw = (r.data || []).find((x) => x.id === inv1)?.raw_items || [];
    check("Lịch sử khách: dòng hóa đơn có detail_id + is_service (để trả đúng dòng)", raw.length === 4 && raw.every((x) => x.detail_id) && raw.filter((x) => x.is_service).length === 3, raw);
    r = await call("GET", "/invoices");
    const invRows = (r.data || []).filter((x) => x.invoice_id === inv1 || x.id === inv1);
    const svcRows = invRows.filter((x) => x.is_service);
    check(
      "Danh sách hóa đơn: dòng dịch vụ có is_service + nhóm 'Dịch vụ', RAM giữ nhóm RAM",
      r.status === 200 && svcRows.length === 3 && svcRows.every((x) => x.category === "Dịch vụ") && invRows.find((x) => x.product_sku === "RAM-001")?.category === "RAM",
      invRows.map((x) => [x.product_sku, x.is_service, x.category]),
    );
    r = await call("GET", `/invoices/${inv1}`);
    check("In lại hóa đơn: dòng có is_service (in ghi chú dịch vụ không kèm 'S/N:')", r.status === 200 && r.data.filter((x) => x.is_service).length === 3 && r.data.find((x) => x.product_sku === "DV-002")?.serials === "keo MX4", r.data);
    const dvLine = lines1.find((l) => l.product_sku === "DV-002");
    const catsBefore = JSON.stringify((await pool.query("SELECT sku, category FROM products ORDER BY sku"))[0]);
    r = await call("PUT", `/invoices/${dvLine.id}/field`, { field: "category", value: "Linh tinh" });
    check(
      "Đổi danh mục dòng dịch vụ -> lỗi rõ, không đụng bảng sản phẩm",
      r.status === 500 && /Dịch vụ/.test(r.data.error) && JSON.stringify((await pool.query("SELECT sku, category FROM products ORDER BY sku"))[0]) === catsBefore,
      r,
    );
    const ramLine = lines1.find((l) => l.product_sku === "RAM-001");
    r = await call("PUT", `/invoices/${ramLine.id}/field`, { field: "category", value: "RAM Laptop" });
    const ramCat = (await pool.query("SELECT category FROM products WHERE sku = 'RAM-001'"))[0][0].category;
    check("Đổi danh mục dòng hàng vẫn như cũ (sửa nhóm của sản phẩm)", r.status === 200 && ramCat === "RAM Laptop", [r, ramCat]);
    await pool.query("UPDATE products SET category = 'RAM' WHERE sku = 'RAM-001'");

    // ---------------- Sự kiện ----------------
    const kinds = [...new Set(events.map((e) => e.ev))].sort();
    // cashbook:changed: thanh toán ghi tiền vào sổ quỹ (controllers/cashbook.ctrl.js)
    check(
      "Chỉ phát 3 loại sự kiện: repairs:changed, services:changed, cashbook:changed",
      JSON.stringify(kinds) === JSON.stringify(["cashbook:changed", "repairs:changed", "services:changed"]),
      kinds,
    );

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
