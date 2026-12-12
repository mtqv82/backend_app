// PHIÊN BẢN GIAO DIỆN: dấu vân tay nội dung thư mục src (js, components, css, html; bỏ vendor).
// Máy chủ tính trên ../src của nó = bản mới nhất. App Electron mỗi máy tính trên src của máy đó (main.js) rồi gửi kèm
// mỗi yêu cầu (X-QV-Version) -> Cài đặt → Thiết bị biết máy nào chưa cập nhật. Không phụ thuộc git, chạy được cả bản .exe.
// Bỏ \r trước khi tính: cùng code nhưng khác kiểu xuống dòng (CRLF / LF) vẫn ra cùng phiên bản.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DIRS = ["js", "components", "css"];
const EXT = /\.(js|mjs|html|css)$/i;

function walk(dir, base, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = path.posix.join(base, e.name);
    if (e.isDirectory()) walk(full, rel, out);
    else if (EXT.test(e.name)) out.push([rel, full]);
  }
}

const cache = new Map();

/** Dấu vân tay 10 ký tự của thư mục giao diện; "" nếu không đọc được */
function computeVersion(srcDir) {
  if (cache.has(srcDir)) return cache.get(srcDir);
  const files = [];
  for (const d of DIRS) walk(path.join(srcDir, d), d, files);
  try {
    for (const f of fs.readdirSync(srcDir)) if (/\.html$/i.test(f)) files.push([f, path.join(srcDir, f)]);
  } catch {
    /* không có thư mục */
  }
  if (!files.length) return "";
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const h = crypto.createHash("sha1");
  for (const [rel, full] of files) {
    try {
      h.update(rel).update("\0").update(fs.readFileSync(full, "utf8").replace(/\r/g, "")).update("\0");
    } catch {
      /* bỏ qua file lỗi */
    }
  }
  const v = h.digest("hex").slice(0, 10);
  cache.set(srcDir, v);
  return v;
}

/** Bản giao diện máy chủ đang có (= mới nhất). Tính lại mỗi phút (git pull giao diện không cần khởi động lại máy chủ) */
const SERVER_SRC = path.join(__dirname, "..", "..", "src");
let serverAt = 0;
function serverVersion() {
  if (Date.now() - serverAt > 60 * 1000) {
    cache.delete(SERVER_SRC);
    serverAt = Date.now();
  }
  return computeVersion(SERVER_SRC);
}
const clear = () => cache.clear();

module.exports = { computeVersion, serverVersion, clear };
