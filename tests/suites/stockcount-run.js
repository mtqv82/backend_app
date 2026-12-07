// Test "Kiểm kê kho" (backend): đồng bộ cấu trúc + API /api/stock-counts.
// Chỉ chạy trên MariaDB RIÊNG của test (tests/run.js tự bật), KHÔNG đụng MySQL thật.
// node stockcount-run.js <rootDir> <backupSqlForSchemaOnly> [--keep]
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const DUMP = process.argv[3] && !process.argv[3].startsWith("--") ? path.resolve(process.argv[3]) : null;
const KEEP = process.argv.includes("--keep");
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_stockcount_tmp";
const REALS = "qv_sync_realschema_tmp";
for (const d of [DB, REALS]) if (!/^qv_sync_\w+_tmp$/.test(d)) throw new Error("chỉ chạy trên database tạm");
const testDb = require("../lib/test-db");
const cfg = testDb.config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));

const results = [];
const check = (name, ok, info) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + (typeof info === "string" ? info : JSON.stringify(info)).slice(0, 1200) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

(async () => {
  let code = 1;
  let admin = null;
  let server = null;
  try {
    const sync = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));
    admin = mysql.createPool({ ...cfg, connectionLimit: 2, multipleStatements: false });
    const [[{ port }]] = await admin.query("SELECT @@port port");
    if (Number(port) !== cfg.port) throw new Error("sai máy chủ test");
    await testDb.verify(admin);

    // ================= A. Cấu trúc database thật (lấy từ file sao lưu, bỏ dữ liệu) =================
    if (DUMP) {
      console.log("--- A. Đồng bộ trên cấu trúc database thật ---");
      await admin.query(`DROP DATABASE IF EXISTS \`${REALS}\``);
      await admin.query(`CREATE DATABASE \`${REALS}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      const sql = fs
        .readFileSync(DUMP, "utf8")
        .split(/\r?\n/)
        .filter((l) => !/^INSERT INTO /.test(l))
        .join("\n");
      const r = spawnSync(
        testDb.bin("mysql.exe"),
        ["--no-defaults", "-h127.0.0.1", `-P${cfg.port}`, "-uroot", "--default-character-set=utf8mb4", REALS],
        { input: sql, encoding: "utf8", windowsHide: true },
      );
      check("Nạp cấu trúc (không dữ liệu) từ file sao lưu", r.status === 0, r.stderr);
      const [t0] = await admin.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [REALS]);
      const [rows0] = await admin.query(`SELECT COUNT(*) n FROM \`${REALS}\`.products`);
      check(`Database cấu trúc thật: ${t0[0].n} bảng, 0 dòng sản phẩm`, t0[0].n >= 10 && rows0[0].n === 0, { t: t0[0].n, rows: rows0[0].n });

      const pv = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      const plan = pv.lines.join("\n").split("\n").filter((l) => /^\s*[+\-!~]\s/.test(l));
      console.log("     Kế hoạch xem trước:\n" + plan.map((l) => "       " + l.trim()).join("\n"));
      const adds = plan.filter((l) => /^\s*\+/.test(l));
      check("Xem trước: tạo bảng stock_counts + stock_count_items", adds.some((l) => /stock_counts\b/.test(l)) && adds.some((l) => /stock_count_items/.test(l)), plan);
      check("Xem trước: không xóa gì (-), không mục cần sửa tay (!)", !plan.some((l) => /^\s*[-!]/.test(l)), plan);
      // dòng store_settings id = 1 chỉ thiếu vì test bỏ hết dữ liệu (database thật đã có dòng này)
      check("Xem trước: chỉ thêm bảng mới (kiểm kê, dịch vụ / phiếu sửa, sổ quỹ) và cột is_service, không đụng bảng khác", adds.every((l) => /stock_count|bảng services|bảng repair_tickets|invoice_details\.is_service|bảng cash_entries|bảng sales_returns/.test(l) || /store_settings: thêm dòng/.test(l)), adds);

      const ap = await capture(() => sync.syncSchema({ apply: true, db: REALS, auto: true, noBackup: true }));
      check(`Bật server (tự đồng bộ): làm ${ap.ret.done} việc, còn ${ap.ret.left}`, ap.ret.done >= 2 && ap.ret.left === 0, ap.lines);
      const pv2 = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      const txt2 = pv2.lines.join("\n");
      check("Sau đồng bộ: đã khớp, không cảnh báo", /đã khớp/.test(txt2) && !/^\s*[!+\-]\s/m.test(txt2), pv2.lines);
      const [fks] = await admin.query(
        "SELECT CONSTRAINT_NAME n, DELETE_RULE d FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = 'stock_count_items' ORDER BY n",
        [REALS],
      );
      check("Khóa ngoại: xóa phiếu xóa dòng (CASCADE), xóa sản phẩm giữ dòng (SET NULL)", JSON.stringify(fks) === JSON.stringify([{ n: "fk_sci_count", d: "CASCADE" }, { n: "fk_sci_product", d: "SET NULL" }]), fks);
      const [coll] = await admin.query(
        "SELECT TABLE_NAME n, TABLE_COLLATION c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('products','categories','stock_movements','stock_counts','stock_count_items')",
        [REALS],
      );
      check("Bảng mới cùng collation với products / categories / stock_movements", new Set(coll.map((x) => x.c)).size === 1, coll);
    }

    // ================= B. Database tạm mới + dữ liệu mẫu =================
    console.log("--- B. API kiểm kê ---");
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const mk = await capture(() => sync.syncSchema({ apply: true, noBackup: true }));
    check("Tạo database tạm mới theo code", mk.ret.left === 0, mk.lines.slice(-8));
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });

    await pool.query("INSERT INTO categories (id, name, prefix) VALUES (1,'CPU','CPU'),(2,'RAM','RAM'),(3,'VGA','VGA')");
    const P = [
      ["CPU-001", "Intel Core i5-12400F", "CPU", "Intel", 5, 2500000],
      ["CPU-002", "AMD Ryzen 5 5600", "CPU", "AMD", 3, 2000000],
      ["RAM-001", "RAM DDR4 16GB", "RAM", "Kingston", 10, 800000],
      ["RAM-002", "RAM DDR4 8GB", "RAM", "Kingston", 0, 400000],
      ["VGA-001", "RTX 4060 8GB", "VGA", "Asus", 2, 7000000],
      ["X-001", "Cáp SATA", null, null, 4, 10000],
      ["Y-001", "Keo tản nhiệt", "Phụ kiện", null, 1, 50000],
    ];
    for (const p of P) {
      await pool.query("INSERT INTO products (sku, name, category, brand, stock, cost_price, retail_price) VALUES (?,?,?,?,?,?,?)", [...p, p[5] * 1.2]);
    }
    const pid = {};
    for (const r of (await pool.query("SELECT id, sku FROM products"))[0]) pid[r.sku] = r.id;
    const move = async (sku, n, type = "SALE") => {
      const [[p]] = await pool.query("SELECT stock FROM products WHERE sku = ?", [sku]);
      const after = p.stock + n;
      await pool.query("UPDATE products SET stock = ? WHERE sku = ?", [after, sku]);
      await pool.query("INSERT INTO stock_movements (product_sku, change_qty, stock_after, type) VALUES (?,?,?,?)", [sku, n, after, type]);
    };
    for (const p of P) await pool.query("INSERT INTO stock_movements (product_sku, change_qty, stock_after, type) VALUES (?,?,?, 'OPENING')", [p[0], p[4], p[4]]);

    const events = [];
    const app = express();
    app.set("io", { emit: (ev, d) => events.push({ ev, ...d }) });
    app.use("/api/stock-counts", express.json({ limit: "5mb" }));
    app.use("/api/stock-counts", require(path.join(BACKEND, "routes", "stock-count.routes.js")));
    server = await new Promise((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    const base = `http://127.0.0.1:${server.address().port}/api/stock-counts`;
    const call = async (method, p, body, client = "test-client") => {
      const res = await fetch(base + p, {
        method,
        headers: { "X-QV-Client": client, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    const itemOf = (c, sku) => c.items.find((it) => it.sku === sku);

    // ---- Lập phiếu ----
    let r = await call("GET", "/scope");
    const sc = r.data.categories?.map((c) => `${c.category}:${c.total}/${c.in_stock}`).join(",");
    check("Loại hàng: theo thứ tự danh mục, loại lạ rồi chưa phân loại cuối", r.status === 200 && sc === "CPU:2/2,RAM:2/1,VGA:1/1,Phụ kiện:1/1,:1/1", sc);
    check("Tên phiếu gợi ý theo tháng, chưa có phiếu mở", /^Kiểm kê tháng \d\d\/\d{4}$/.test(r.data.default_title) && r.data.open.length === 0, r.data);

    r = await call("POST", "/", { title: "  Kiểm kê tháng 12  " });
    const c1 = r.data.id;
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const pre = `KK-${String(d.getFullYear()).slice(-2)}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`;
    check("Lập phiếu tất cả loại, chỉ hàng có tồn: 6 mã, mã phiếu KK-YYMMDD-01", r.status === 200 && r.data.items === 6 && r.data.code === `${pre}01`, r);
    check("Báo máy khác (socket) kèm mã máy gửi", events.some((e) => e.ev === "stock-counts:changed" && e.id === c1 && e.client === "test-client"), events);

    r = await call("POST", "/", { categories: ["CPU", "RAM"], only_in_stock: false });
    const c2 = r.data.id;
    check("Lập phiếu CPU + RAM gồm cả tồn 0: 4 mã, mã -02", r.status === 200 && r.data.items === 4 && r.data.code === `${pre}02`, r);
    r = await call("POST", "/", { categories: [] });
    check("Không chọn loại nào -> 400", r.status === 400, r);
    r = await call("POST", "/", { categories: ["Không có loại này"] });
    check("Loại không có hàng -> 400, báo rõ", r.status === 400 && /Không có sản phẩm/.test(r.data.error), r);
    r = await call("POST", "/", { categories: [""] });
    check("Chọn 'chưa phân loại' -> chỉ mã không có loại", r.status === 200 && r.data.items === 1, r);
    const c3 = r.data.id;
    const [[sc3]] = await pool.query("SELECT product_sku FROM stock_count_items WHERE count_id = ?", [c3]);
    check("  ... đúng mã X-001", sc3?.product_sku === "X-001", sc3);

    // Lập 3 phiếu cùng lúc (3 máy) -> không trùng mã, không lỗi
    const par = await Promise.all([1, 2, 3].map((i) => call("POST", "/", { title: `Song song ${i}`, categories: ["VGA"] })));
    const codes = par.map((x) => x.data.code);
    check("3 máy lập phiếu cùng lúc: đều được, mã không trùng", par.every((x) => x.status === 200) && new Set(codes).size === 3, par.map((x) => [x.status, x.data]));
    for (const x of par) if (x.data.id) await call("DELETE", `/${x.data.id}`);

    // ---- Xem phiếu ----
    r = await call("GET", `/${c1}`);
    let c = r.data;
    check(
      "Phiếu: thứ tự theo danh mục (CPU, RAM, VGA, rồi loại khác)",
      c.items.map((it) => it.sku).join(",") === "CPU-002,CPU-001,RAM-001,VGA-001,X-001,Y-001",
      c.items.map((it) => it.sku),
    );
    check("Số trên app = tồn lúc lập, chưa đếm", c.items.every((it) => it.system_qty === P.find((p) => p[0] === it.sku)[4] && it.counted_qty === null && it.later_change === 0), c.items);
    check("Tên phiếu đã bỏ khoảng trắng, phạm vi = tất cả", c.title === "Kiểm kê tháng 12" && c.scope === null && c.only_in_stock === true && c.status === "OPEN", c);

    // Bán 1 CPU-001 sau lúc lấy số
    await move("CPU-001", -1);
    c = (await call("GET", `/${c1}`)).data;
    let it = itemOf(c, "CPU-001");
    check("Bán sau lúc lấy số: 'sau đó -1', số trên app giữ 5, tồn hiện tại 4", it.later_change === -1 && it.system_qty === 5 && it.current_stock === 4, it);

    // ---- Nhập số thực tế ----
    const id = (sku) => itemOf(c, sku).id;
    r = await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 4 }, { id: id("RAM-001"), counted: "10" }, { id: id("VGA-001"), counted: 3, note: " thừa 1 hộp " }] });
    check("Lưu 3 dòng (số + chuỗi số + ghi chú)", r.status === 200 && r.data.updated === 3 && r.data.items.length === 3, r);
    const v = r.data.items?.find((x) => x.sku === "VGA-001");
    check("  ... trả lại dòng đã lưu: số, ghi chú gọn, giờ đếm", v?.counted_qty === 3 && v?.note === "thừa 1 hộp" && !!v?.counted_at, v);
    let badOk = true;
    for (const bad of ["-1", "1.5", "abc", 1000001, "1e3", " 2 3", true, {}]) {
      r = await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 9 }, { id: id("RAM-001"), counted: bad, row: 12 }] });
      if (!(r.status === 400 && /Dòng 12/.test(r.data.error))) {
        badOk = false;
        check(`Số sai "${JSON.stringify(bad)}" -> 400`, false, r);
      }
    }
    c = (await call("GET", `/${c1}`)).data;
    check("Số sai (-1, 1.5, abc, >1.000.000, 1e3...) -> 400, báo dòng, không lưu dòng nào", badOk && itemOf(c, "CPU-001").counted_qty === 4 && itemOf(c, "RAM-001").counted_qty === 10);
    r = await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 1000000 }] });
    check("1.000.000 vẫn nhận", r.status === 200 && r.data.items[0].counted_qty === 1000000, r);
    const t1 = (await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 4 }] })).data.items[0].counted_at;
    await sleep(1200);
    r = await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 4, note: "đếm lại" }] });
    check("Gửi lại cùng số: giữ giờ đếm cũ", r.data.items[0].counted_at === t1 && r.data.items[0].note === "đếm lại", [t1, r.data.items[0]]);
    r = await call("PUT", `/${c1}/items`, { items: [{ id: id("X-001"), counted: "" }] });
    c = (await call("GET", `/${c1}`)).data;
    check("Để trống = chưa đếm (null, không giờ)", r.status === 200 && itemOf(c, "X-001").counted_qty === null && itemOf(c, "X-001").counted_at === null, itemOf(c, "X-001"));
    r = await call("PUT", `/${c1}/items`, { items: [{ id: id("X-001"), note: "chưa thấy" }] });
    c = (await call("GET", `/${c1}`)).data;
    check("Chỉ ghi chú: không đổi số", itemOf(c, "X-001").note === "chưa thấy" && itemOf(c, "X-001").counted_qty === null);
    r = await call("PUT", `/${c1}/items`, { items: [{ sku: "cpu-002", counted: 3 }] });
    check("Theo mã SKU, không phân biệt hoa thường", r.status === 200 && r.data.updated === 1 && r.data.items[0].sku === "CPU-002", r);
    r = await call("PUT", `/${c1}/items`, { items: [{ sku: "ZZZ-404", counted: 1 }] });
    check("Mã không có trong phiếu (không thêm): bỏ qua, báo unknown", r.status === 200 && r.data.updated === 0 && r.data.unknown[0] === "ZZZ-404", r);
    r = await call("PUT", `/${c1}/items`, { items: [{ id: 999999, counted: 1 }] });
    check("Dòng đã bị máy khác xóa -> 409", r.status === 409, r);
    r = await call("PUT", `/${c1}/items`, { items: [] });
    check("Không có dòng -> 400", r.status === 400, r);
    r = await call("PUT", `/${c1}/items`, { items: [{ id: id("X-001") }] });
    check("Dòng không có số / ghi chú -> 400", r.status === 400, r);

    // Nhập Excel: mã chưa có trong phiếu nhưng có trên app -> thêm (số trên app = lúc lấy số)
    await move("RAM-002", 3, "PURCHASE"); // nhập 3 sau lúc lấy số
    r = await call("PUT", `/${c1}/items`, { items: [{ sku: "RAM-002", counted: 2, row: 7 }, { sku: "NOPE-1", counted: 1, row: 8 }, { sku: "RAM-001", counted: 10 }], add_missing: true });
    check("Nhập Excel: thêm 1 mã, bỏ qua mã không có trên app", r.status === 200 && r.data.added === 1 && r.data.updated === 2 && JSON.stringify(r.data.unknown) === '["NOPE-1"]', r);
    c = (await call("GET", `/${c1}`)).data;
    it = itemOf(c, "RAM-002");
    check("  ... mã thêm: số trên app = tồn lúc lấy số (0), 'sau đó +3'", it?.system_qty === 0 && it?.later_change === 3 && it?.counted_qty === 2, it);
    r = await call("PUT", `/${c1}/items`, { items: [{ sku: "RAM-002", counted: 2 }], add_missing: true });
    const c1b = (await call("GET", `/${c1}`)).data;
    check("  ... nhập lại file: không thêm trùng", r.data.added === 0 && c1b.items.filter((x) => x.sku === "RAM-002").length === 1, r.data);

    // Thêm / bỏ 1 mã
    r = await call("POST", `/${c1}/items`, { product_id: pid["CPU-001"] });
    check("Thêm mã đã có -> 409 kèm dòng", r.status === 409 && r.data.item_id === id("CPU-001"), r);
    r = await call("POST", `/${c2}/items`, { product_id: pid["VGA-001"] });
    check("Thêm mã vào phiếu", r.status === 200 && r.data.item?.sku === "VGA-001" && r.data.item.system_qty === 2, r);
    const vgaInC2 = r.data.item?.id;
    r = await call("POST", `/${c2}/items`, { product_id: 999999 });
    check("Thêm sản phẩm không có -> 404", r.status === 404, r);
    r = await call("DELETE", `/${c2}/items/${vgaInC2}`);
    const r2 = await call("DELETE", `/${c2}/items/${vgaInC2}`);
    check("Bỏ mã khỏi phiếu; bỏ lần 2 -> 404", r.status === 200 && r2.status === 404, [r, r2]);

    // ---- Danh sách ----
    r = await call("GET", "/");
    const L = r.data.find((x) => x.id === c1);
    // CPU-001 5/4 thiếu 1; CPU-002 3/3; RAM-001 10/10; VGA-001 2/3 thừa 1; RAM-002 0/2 thừa 2; X-001, Y-001 chưa đếm
    check(
      "Danh sách: tổng 7, đã đếm 5, khớp 2, thiếu 1 mã (1 cái), thừa 2 mã (3 cái)",
      L && L.total === 7 && L.counted === 5 && L.matched === 2 && L.short_n === 1 && L.short_qty === 1 && L.over_n === 2 && L.over_qty === 3,
      L,
    );
    check("Danh sách: mới nhất trước", r.data[0].id > r.data[r.data.length - 1].id);

    // ---- Đã bù đơn ----
    const listOf = async (cid) => (await call("GET", "/")).data.find((x) => x.id === cid);
    events.length = 0;
    r = await call("POST", `/${c1}/items/${id("CPU-001")}/settle`, { settled: true });
    check("Bù đơn CPU-001 (lệch -1, sau đó -1): 200, settled", r.status === 200 && r.data.item?.settled === true, r);
    check("  ... báo máy khác", events.some((e) => e.ev === "stock-counts:changed" && e.id === c1), events);
    c = (await call("GET", `/${c1}`)).data;
    check("  ... phiếu trả settled = true", itemOf(c, "CPU-001").settled === true && itemOf(c, "RAM-001").settled === false);
    let Ls = await listOf(c1);
    check("  ... danh sách: khớp 2 + 1 bù đơn, hết thiếu, thừa 2 mã (3)", Ls.matched === 2 && Ls.settled_n === 1 && Ls.short_n === 0 && Ls.short_qty === 0 && Ls.over_n === 2 && Ls.over_qty === 3, Ls);
    r = await call("POST", `/${c1}/items/${id("RAM-002")}/settle`, { settled: true });
    Ls = await listOf(c1);
    check("Bù phiếu nhập RAM-002 (thừa 2, sau đó +3 -> tính +2): thừa còn VGA 1 mã (1)", r.status === 200 && Ls.settled_n === 2 && Ls.over_n === 1 && Ls.over_qty === 1, Ls);
    r = await call("POST", `/${c1}/items/${id("VGA-001")}/settle`, { settled: true });
    check("Bù đơn mã không có 'sau đó' -> 400", r.status === 400 && /không có đơn/.test(r.data.error), r);
    r = await call("POST", `/${c1}/items/${id("X-001")}/settle`, { settled: true });
    check("Bù đơn mã chưa đếm -> 400", r.status === 400 && /chưa nhập số/.test(r.data.error), r);
    r = await call("POST", `/${c1}/items/${id("RAM-001")}/settle`, { settled: true });
    check("Bù đơn mã đang khớp -> 400", r.status === 400, r);
    r = await call("POST", `/${c1}/items/999999/settle`, { settled: true });
    check("Bù đơn dòng không có -> 404", r.status === 404, r);
    // Đếm lại CPU-001 = 2: lệch -3, đơn bù -1 -> còn thiếu 2
    await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 2 }] });
    Ls = await listOf(c1);
    check("Đếm lại CPU-001 = 2 (lệch -3, bù -1): thiếu 1 mã 2 cái, bù đơn còn 1", Ls.short_n === 1 && Ls.short_qty === 2 && Ls.settled_n === 1, Ls);
    // Đếm lại CPU-001 = 5 (khớp): bù đơn không làm thành thừa
    await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 5 }] });
    Ls = await listOf(c1);
    check("Đếm lại CPU-001 = 5 (khớp): khớp 3, không thành thừa", Ls.matched === 3 && Ls.over_n === 1 && Ls.short_n === 0 && Ls.settled_n === 1, Ls);
    await call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 4 }] });
    r = await call("POST", `/${c1}/items/${id("RAM-002")}/settle`, { settled: false });
    Ls = await listOf(c1);
    check("Bỏ bù đơn RAM-002: thừa lại 2 mã (3)", r.status === 200 && r.data.item?.settled === false && Ls.over_n === 2 && Ls.over_qty === 3 && Ls.settled_n === 1, Ls);
    await call("POST", `/${c1}/items/${id("RAM-002")}/settle`, { settled: true });
    Ls = await listOf(c1);
    check("Bù lại RAM-002: bù đơn 2", Ls.settled_n === 2 && Ls.over_n === 1, Ls);

    // ---- Chốt (giữ chưa đếm) ----
    r = await call("POST", `/${c1}/finish`, { uncounted: "keep" });
    c = (await call("GET", `/${c1}`)).data;
    check("Chốt phiếu (giữ chưa đếm): DONE, dòng chưa đếm vẫn trống", r.status === 200 && c.status === "DONE" && !!c.done_at && itemOf(c, "Y-001").counted_qty === null, c);
    check("  ... lưu lại 'sau đó' lúc chốt (CPU-001 -1, RAM-002 +3)", itemOf(c, "CPU-001").later_change === -1 && itemOf(c, "RAM-002").later_change === 3);
    await move("CPU-001", -1);
    c = (await call("GET", `/${c1}`)).data;
    check("  ... bán thêm sau khi chốt: phiếu đã chốt không đổi", itemOf(c, "CPU-001").later_change === -1, itemOf(c, "CPU-001"));
    Ls = await listOf(c1);
    check("  ... phiếu đã chốt vẫn giữ 2 mã bù đơn (theo 'sau đó' lúc chốt)", Ls.settled_n === 2 && Ls.short_n === 0 && itemOf(c, "CPU-001").settled === true, Ls);
    r = await call("POST", `/${c1}/items/${id("CPU-001")}/settle`, { settled: false });
    check("  ... phiếu đã chốt: bỏ bù đơn -> 409", r.status === 409, r);
    const locked = await Promise.all([
      call("PUT", `/${c1}/items`, { items: [{ id: id("CPU-001"), counted: 1 }] }),
      call("POST", `/${c1}/items`, { product_id: pid["Y-001"] }),
      call("DELETE", `/${c1}/items/${id("CPU-001")}`),
      call("POST", `/${c1}/resnapshot`),
      call("POST", `/${c1}/finish`, { uncounted: "zero" }),
    ]);
    check("Phiếu đã chốt: sửa số / thêm / bỏ / lấy lại số / chốt lại -> 409", locked.every((x) => x.status === 409), locked.map((x) => x.status));
    r = await call("PUT", `/${c1}`, { title: "Tháng 12 (đã chốt)", note: "ok" });
    c = (await call("GET", `/${c1}`)).data;
    check("Đổi tên phiếu đã chốt được", r.status === 200 && c.title === "Tháng 12 (đã chốt)" && c.note === "ok", c);
    r = await call("PUT", `/${c1}`, { title: "   " });
    check("Tên rỗng -> 400", r.status === 400, r);

    // ---- Mở lại, chốt (coi chưa đếm là 0) ----
    r = await call("POST", `/${c1}/reopen`);
    c = (await call("GET", `/${c1}`)).data;
    check("Mở lại: OPEN, 'sau đó' tính lại (CPU-001 -2)", r.status === 200 && c.status === "OPEN" && !c.done_at && itemOf(c, "CPU-001").later_change === -2, c);
    Ls = await listOf(c1);
    check("  ... mở lại: CPU-001 lệch -1, sau đó -2 -> bù -1 (không quá chỗ lệch), vẫn khớp", Ls.settled_n === 2 && Ls.short_n === 0 && Ls.over_n === 1, Ls);
    r = await call("POST", `/${c1}/reopen`);
    check("Mở lại lần 2 -> 409", r.status === 409, r);
    r = await call("POST", `/${c1}/finish`, { uncounted: "zero" });
    c = (await call("GET", `/${c1}`)).data;
    check("Chốt, coi chưa đếm là 0: X-001, Y-001 = 0 có giờ đếm", itemOf(c, "X-001").counted_qty === 0 && itemOf(c, "Y-001").counted_qty === 0 && !!itemOf(c, "Y-001").counted_at, c.items);

    // ---- Lấy lại số trên app ----
    await move("CPU-002", -2);
    r = await call("GET", `/${c2}`);
    check("Phiếu 2 trước khi lấy lại: CPU-002 số trên app 3, sau đó -2", itemOf(r.data, "CPU-002").system_qty === 3 && itemOf(r.data, "CPU-002").later_change === -2, itemOf(r.data, "CPU-002"));
    const snap0 = r.data.snapshot_at;
    const cpu2 = itemOf(r.data, "CPU-002").id;
    await call("PUT", `/${c2}/items`, { items: [{ id: cpu2, counted: 1 }] });
    r = await call("POST", `/${c2}/items/${cpu2}/settle`, { settled: true });
    check("Phiếu 2: CPU-002 đếm 1 (lệch -2, sau đó -2) -> bù đơn được", r.status === 200 && r.data.item?.settled === true, r);
    await sleep(1100);
    r = await call("POST", `/${c2}/resnapshot`);
    c = (await call("GET", `/${c2}`)).data;
    check("Lấy lại số trên app: bỏ đánh dấu bù đơn", itemOf(c, "CPU-002").settled === false && itemOf(c, "CPU-002").counted_qty === 1, itemOf(c, "CPU-002"));
    check("Lấy lại số trên app: = tồn hiện tại, hết 'sau đó', giờ lấy số mới", r.status === 200 && itemOf(c, "CPU-002").system_qty === 1 && itemOf(c, "CPU-002").later_change === 0 && itemOf(c, "CPU-001").system_qty === 3 && c.snapshot_at !== snap0, c);

    // ---- Sản phẩm bị xóa khỏi app ----
    await pool.query("DELETE FROM stock_movements WHERE product_sku = 'Y-001'");
    await pool.query("DELETE FROM products WHERE sku = 'Y-001'");
    c = (await call("GET", `/${c1}`)).data;
    it = itemOf(c, "Y-001");
    check("Xóa sản phẩm khỏi app: dòng vẫn còn, đánh dấu đã xóa", it && it.deleted === true && it.product_id === null, it);
    // Đổi SKU sau lúc lập phiếu: vẫn tìm được dòng theo mã mới
    await pool.query("UPDATE products SET sku = 'RAM-001-NEW' WHERE sku = 'RAM-001'");
    r = await call("PUT", `/${c2}/items`, { items: [{ sku: "ram-001-new", counted: 9 }] });
    check("Đổi mã SKU sau lúc lập phiếu: nhập theo mã mới vẫn đúng dòng", r.status === 200 && r.data.updated === 1 && r.data.items[0].sku === "RAM-001-NEW", r);
    r = await call("PUT", `/${c2}/items`, { items: [{ sku: "RAM-001", counted: 8 }] });
    check("  ... theo mã cũ cũng được", r.status === 200 && r.data.updated === 1, r);

    // ---- Xóa phiếu ----
    r = await call("DELETE", `/${c2}`);
    const [[left]] = await pool.query("SELECT COUNT(*) n FROM stock_count_items WHERE count_id = ?", [c2]);
    check("Xóa phiếu: xóa luôn các dòng", r.status === 200 && left.n === 0, [r, left]);
    r = await call("GET", `/${c2}`);
    check("Phiếu đã xóa -> 404", r.status === 404, r);
    const bad = await Promise.all([call("GET", "/abc"), call("PUT", "/0/items", { items: [{ id: 1, counted: 1 }] }), call("POST", "/999/finish"), call("DELETE", "/999")]);
    check("Mã phiếu sai / không có -> 404", bad.every((x) => x.status === 404), bad.map((x) => x.status));

    // ---- Tồn kho trên app không bị đổi ----
    const [stk] = await pool.query("SELECT sku, stock FROM products ORDER BY sku");
    check(
      "Kiểm kê không sửa tồn kho trên app",
      stk.map((x) => `${x.sku}:${x.stock}`).join(",") === "CPU-001:3,CPU-002:1,RAM-001-NEW:10,RAM-002:3,VGA-001:2,X-001:4",
      stk,
    );
    const [[mvCount]] = await pool.query("SELECT COUNT(*) n FROM stock_movements WHERE type NOT IN ('OPENING','SALE','PURCHASE')");
    check("  ... không ghi thẻ kho", mvCount.n === 0, mvCount);

    // ---- Phiếu lớn: 3.000 mã ----
    const N = 3000;
    const vals = [];
    for (let i = 0; i < N; i++) vals.push([`BIG-${String(i).padStart(5, "0")}`, `Linh kiện số ${i}`, "RAM", "Test", (i % 7) + 1, 1000 * (i % 50)]);
    for (let i = 0; i < N; i += 1000) await pool.query("INSERT INTO products (sku, name, category, brand, stock, cost_price) VALUES ?", [vals.slice(i, i + 1000)]);
    let t = Date.now();
    r = await call("POST", "/", { categories: ["RAM"] });
    const tCreate = Date.now() - t;
    const big = r.data.id;
    check(`Phiếu ${N + 2} mã: lập trong ${tCreate} ms`, r.status === 200 && r.data.items === N + 2 && tCreate < 5000, r);
    t = Date.now();
    r = await call("GET", `/${big}`);
    const tGet = Date.now() - t;
    check(`  ... mở phiếu trong ${tGet} ms`, r.status === 200 && r.data.items.length === N + 2 && tGet < 3000);
    const rows = vals.map((x, i) => ({ sku: x[0].toLowerCase(), counted: String(x[4] - (i % 10 === 0 ? 1 : 0)), row: i + 5 }));
    t = Date.now();
    r = await call("PUT", `/${big}/items`, { items: rows, add_missing: true });
    const tSave = Date.now() - t;
    check(`  ... nhập file ${N} dòng trong ${tSave} ms`, r.status === 200 && r.data.updated === N && tSave < 15000, { status: r.status, err: r.data.error, updated: r.data.updated });
    r = await call("GET", "/");
    const B = r.data.find((x) => x.id === big);
    check("  ... đếm đúng: 300 mã thiếu", B.counted === N && B.short_n === N / 10 && B.matched === N - N / 10, B);
    r = await call("PUT", `/${big}/items`, { items: Array.from({ length: 10001 }, (_, i) => ({ sku: `S${i}`, counted: 1 })) });
    check("Quá 10.000 dòng -> 400 (không lỗi kích thước)", r.status === 400 && /10000/.test(r.data.error), r);

    // ---- Socket ----
    const kinds = new Set(events.map((e) => e.ev));
    check("Mọi thay đổi chỉ phát 1 loại sự kiện stock-counts:changed", kinds.size === 1 && kinds.has("stock-counts:changed"), [...kinds]);

    code = results.every((x) => x.ok) ? 0 : 1;
  } catch (err) {
    console.error("LỖI TEST:", err);
    code = 1;
  } finally {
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
