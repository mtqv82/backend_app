// Test: invoiceIdFromCode + script đồng bộ (bỏ cột ngân hàng, khổ giấy A4 cũ -> A5 một lần).
// Chỉ dùng database tạm qv_sync_paper_tmp (xoá khi xong). Không đụng database thật.
const path = require("path");
const BACKEND = process.argv[2];
const mysql = require(path.join(BACKEND, "..", "node_modules", "mysql2", "promise"));
// config/db giả trỏ vào MariaDB test (đồng bộ cấu trúc đọc cấu hình ở đó)
const testCfg = require("../lib/test-db").config();
const FAKE_CONFIG = { server: { api_port: 0 }, mysql: { ...testCfg, database: "qv_sync_paper_tmp" } };
const dbKey = require.resolve(path.join(BACKEND, "config", "db.js"));
require.cache[dbKey] = {
  id: dbKey, filename: dbKey, loaded: true,
  exports: {
    getConfig: () => FAKE_CONFIG,
    query: () => { throw new Error("test không dùng pool chung"); },
    getConnection: () => { throw new Error("test không dùng pool chung"); },
    updateConfig: () => { throw new Error("test không được gọi updateConfig"); },
  },
};
const getConfig = () => FAKE_CONFIG;
const { invoiceIdFromCode } = require(path.join(BACKEND, "services", "doc-codes"));
const { syncSchema } = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));

const DB = "qv_sync_paper_tmp";
let pass = 0, fail = 0;
const check = (name, ok, info = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${JSON.stringify(info)}`}`);
};

(async () => {
  // ---- Đọc mã hóa đơn ----
  const cases = [
    ["HD-000128", "HD", 128], ["hd000128", "HD", 128], ["#128", "HD", 128], ["128", "HD", 128], [" HD-12 ", "HD", 12],
    ["HD1-000128", "HD1", 128], ["HD-000128", "HD1", 128], ["HD1000128", "HD1", 128],
    ["0909123456", "HD", 0], ["SN123456", "HD", 0], ["HD-", "HD", 0], ["", "HD", 0], ["HDX-12", "HD", 0], ["BH051226-4821", "HD", 0],
  ];
  const wrong = cases.filter(([q, p, want]) => invoiceIdFromCode(q, p) !== want).map(([q, p, want]) => ({ q, p, want, got: invoiceIdFromCode(q, p) }));
  check(`invoiceIdFromCode: ${cases.length} trường hợp`, !wrong.length, wrong);

  const cfg = getConfig().mysql;
  const admin = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password });
  const cols = async () => {
    const [r] = await admin.query(
      "SELECT COLUMN_NAME n, COLUMN_DEFAULT d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'store_settings'", [DB]);
    return Object.fromEntries(r.map((x) => [x.n, x.d]));
  };
  const quiet = async (fn) => {
    const log = console.log;
    const out = [];
    console.log = (...a) => out.push(a.join(" "));
    try {
      return { r: await fn(), out: out.join("\n") };
    } finally {
      console.log = log;
    }
  };
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await quiet(() => syncSchema({ apply: true, db: DB, noBackup: true }));
    const fresh = await cols();
    check("Database mới: không có cột ngân hàng, paper_size mặc định A5",
      !("bank_id" in fresh) && String(fresh.paper_size).replace(/'/g, "") === "A5", fresh);

    // Giả lập database thật hiện tại: có 3 cột ngân hàng (trống), paper_size mặc định A4 và đang là A4
    await admin.query(`ALTER TABLE \`${DB}\`.store_settings ADD bank_id VARCHAR(20) NULL, ADD bank_account VARCHAR(50) NULL, ADD bank_owner VARCHAR(100) NULL,
      ALTER COLUMN paper_size SET DEFAULT 'A4'`);
    await admin.query(`UPDATE \`${DB}\`.store_settings SET paper_size = 'A4'`);
    const run1 = await quiet(() => syncSchema({ apply: true, db: DB, noBackup: true, auto: true }));
    const after1 = await cols();
    const [[row1]] = await admin.query(`SELECT paper_size FROM \`${DB}\`.store_settings WHERE id = 1`);
    check("Khởi động máy chủ (tự đồng bộ): xoá 3 cột ngân hàng trống, khổ giấy A4 cũ -> A5, mặc định cột -> A5",
      !["bank_id", "bank_account", "bank_owner"].some((c) => c in after1) && row1.paper_size === "A5" && String(after1.paper_size).replace(/'/g, "") === "A5",
      { done: run1.r, after1, row1, out: run1.out });

    // Người dùng chọn A4 sau đó -> lần khởi động sau giữ nguyên, không còn việc gì
    await admin.query(`UPDATE \`${DB}\`.store_settings SET paper_size = 'A4'`);
    const run2 = await quiet(() => syncSchema({ apply: true, db: DB, noBackup: true, auto: true }));
    const [[row2]] = await admin.query(`SELECT paper_size FROM \`${DB}\`.store_settings WHERE id = 1`);
    check("Lần khởi động sau: đã khớp, giữ lựa chọn A4 của người dùng", row2.paper_size === "A4" && /đã khớp/.test(run2.out), { row2, out: run2.out });

    // Máy khác còn số tài khoản trong cột ngân hàng: tự đồng bộ chỉ cảnh báo, không tự xoá dữ liệu
    await admin.query(`ALTER TABLE \`${DB}\`.store_settings ADD bank_account VARCHAR(50) NULL`);
    await admin.query(`UPDATE \`${DB}\`.store_settings SET bank_account = '0123456789'`);
    const run3 = await quiet(() => syncSchema({ apply: true, db: DB, noBackup: true, auto: true }));
    check("Cột ngân hàng còn dữ liệu: khởi động máy chủ chỉ cảnh báo, không xoá", "bank_account" in (await cols()) && /bank_account/.test(run3.out), run3.out);
    await quiet(() => syncSchema({ apply: true, db: DB, noBackup: true }));
    check("Chạy tay --apply thì mới xoá cột đó", !("bank_account" in (await cols())));
  } catch (e) {
    check("Không lỗi khi chạy test", false, e.stack);
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    console.log(`\n${fail ? `${fail} FAIL` : "ALL PASS"} (${pass + fail}) — đã xoá ${DB}`);
    process.exit(fail ? 1 : 0);
  }
})();
