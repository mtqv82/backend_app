// GỬI LOG CỦA PM2 LÊN TELEGRAM NGAY KHI CÓ DÒNG MỚI.
// Chỉ chạy khi máy chủ chạy bằng pm2. Theo dõi 2 file trong ~/.pm2/logs: <tên app>-error.log và <tên app>-out.log.
// - Dòng mới xuất hiện -> chờ ~2 giây gom lại thành 1 tin rồi gửi (tránh dội hàng chục tin cho một lỗi nhiều dòng).
// - Dòng do console.error của chính app in ra đã được services/error-report.js báo (có chống lặp) -> không gửi lần 2.
// - Cấu hình lan-config.json, mục "telegram": pm2_logs (mặc định bật), pm2_out (mặc định bật; tắt để chỉ gửi log lỗi).
// - Khi mới khởi động chỉ đọc từ cuối file, không gửi lại log cũ.
const fs = require("fs");
const os = require("os");
const path = require("path");
const telegram = require("./telegram");
const errorReport = require("./error-report");

const POLL_MS = 2000;
const MAX_CHUNK = 256 * 1024; // mỗi lần đọc tối đa 256 KB (log phình to bất thường thì bỏ phần đầu)
const MAX_LINES = 60; // mỗi tin tối đa số dòng
const MAX_TEXT = 3500;

const watchers = [];
let timer = null;

function logDir() {
  return path.join(process.env.PM2_HOME || path.join(os.homedir(), ".pm2"), "logs");
}

// Bỏ tiền tố pm2 ("0|qv-backe | ") và mốc giờ ISO để so với dòng console.error đã báo
function norm(line) {
  return String(line)
    .replace(/^\d+\|[^|]*\|\s?/, "")
    .replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}:?\d{2}|Z)?:?\s*/, "")
    .trim();
}

function makeWatcher(file, label) {
  let offset = 0;
  try {
    offset = fs.statSync(file).size;
  } catch {
    offset = 0;
  }
  return { file, label, offset, rest: "", lines: [], lastAt: 0 };
}

function readNew(w) {
  let st;
  try {
    st = fs.statSync(w.file);
  } catch {
    return; // file chưa có
  }
  if (st.size < w.offset) {
    w.offset = 0; // pm2 xoay / xóa log
    w.rest = "";
  }
  if (st.size === w.offset) return;
  const start = Math.max(w.offset, st.size - MAX_CHUNK);
  const len = st.size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(w.file, "r");
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  w.offset = st.size;
  const parts = (w.rest + buf.toString("utf8")).split(/\r?\n/);
  w.rest = parts.pop() || "";
  for (const line of parts) {
    if (!line.trim()) continue;
    if (errorReport.wasReported(norm(line))) continue;
    w.lines.push(line);
  }
  if (w.lines.length) w.lastAt = Date.now();
}

function flush(w) {
  if (!w.lines.length || Date.now() - w.lastAt < POLL_MS) return; // đợi dòng cuối ổn định rồi mới gửi
  const lines = w.lines.splice(0);
  const shown = lines.slice(-MAX_LINES);
  let body = shown.join("\n");
  if (body.length > MAX_TEXT) body = `…${body.slice(-MAX_TEXT)}`;
  const skipped = lines.length - shown.length;
  const head = `📜 ${w.label}${skipped > 0 ? ` (bỏ ${skipped} dòng cũ hơn)` : ""}`;
  telegram.send(errorReport.scrub(`${head}\n🕒 ${new Date().toLocaleTimeString("vi-VN")}\n${body}`));
}

function tick() {
  const c = telegram.conf();
  if (!telegram.ready() || c.pm2_logs === false) {
    // Đang tắt: bỏ qua dòng mới để lúc bật lại không gửi dồn log cũ
    for (const w of watchers) {
      try {
        w.offset = fs.statSync(w.file).size;
      } catch {}
      w.lines = [];
    }
    return;
  }
  for (const w of watchers) {
    if (w.label === "LOG" && c.pm2_out === false) continue;
    try {
      readNew(w);
      flush(w);
    } catch {
      /* theo dõi log không được làm hỏng máy chủ */
    }
  }
}

function start() {
  if (timer || process.env.pm_id === undefined) return;
  const name = process.env.name || "qv-backend";
  const dir = logDir();
  watchers.push(makeWatcher(path.join(dir, `${name}-error.log`), "LOG LỖI"));
  watchers.push(makeWatcher(path.join(dir, `${name}-out.log`), "LOG"));
  timer = setInterval(tick, POLL_MS);
  timer.unref?.();
}

module.exports = { start, norm };
