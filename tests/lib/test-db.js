// MariaDB RIÊNG của test: tests/run.js tự bật (thư mục dữ liệu tạm, cổng trống) rồi báo cổng qua QV_DB_PORT.
// Mọi bộ test lấy cấu hình database ở đây. KHÔNG BAO GIỜ trỏ vào MySQL thật của cửa hàng.
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..", "..");
// Thư mục chương trình MariaDB / MySQL (mysqld, mysql_install_db, mysql, mysqladmin, mysqldump)
const BIN = process.env.QV_MYSQL_BIN || "C:/xampp/mysql/bin";
const bin = (exe) => path.join(BIN, exe);

/** Cổng MySQL thật (lan-config.json), để không bao giờ chạy test trên đó */
function realPort() {
  try {
    return Number(JSON.parse(fs.readFileSync(path.join(ROOT, "lan-config.json"), "utf8"))?.mysql?.port) || 3306;
  } catch {
    return 3306;
  }
}

/** { host, port, user, password } của MariaDB test. Không có / trùng MySQL thật -> dừng luôn */
function config() {
  const port = Number(process.env.QV_DB_PORT);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("Thiếu QV_DB_PORT. Chạy test bằng lệnh: node backend/tests/run.js (tự bật MariaDB riêng)");
  }
  if (port === 3306 || port === realPort()) throw new Error(`Cổng ${port} là MySQL thật, test không chạy trên đó`);
  return { host: "127.0.0.1", port, user: "root", password: "" };
}

/** Kiểm tra đúng máy chủ test (cổng + thư mục dữ liệu tạm) trước khi tạo / xóa database */
async function verify(conn) {
  const cfg = config();
  const [[r]] = await conn.query("SELECT @@port port, @@datadir dir");
  if (Number(r.port) !== cfg.port) throw new Error(`Sai máy chủ test (cổng ${r.port})`);
  const want = process.env.QV_DB_DATADIR;
  const norm = (p) => path.resolve(String(p || "")).toLowerCase();
  if (want && norm(r.dir) !== norm(want)) throw new Error(`Sai máy chủ test (dữ liệu ở ${r.dir})`);
}

/**
 * Bỏ dữ liệu khỏi file sao lưu .sql, chỉ giữ cấu trúc bảng. Lệnh INSERT có thể nằm trên nhiều dòng
 * (mỗi dòng 1 hàng dữ liệu, kết thúc bằng dấu ;), nên bỏ từ dòng "INSERT INTO" tới dòng kết thúc bằng ";".
 */
function structureOnly(sql) {
  const out = [];
  let skipping = false;
  for (const line of String(sql).split(/\r?\n/)) {
    if (skipping || /^INSERT INTO /.test(line)) {
      skipping = !/;\s*$/.test(line);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

module.exports = { ROOT, BIN, bin, config, verify, structureOnly };
