// BÁO LỖI VỀ TELEGRAM (services/telegram.js) — không phải sửa từng chức năng:
// - track(): middleware đặt trước các route /api. Mọi yêu cầu máy chủ trả lỗi (4xx / 5xx) đều được báo,
//   kèm những dòng console.error in ra trong lúc xử lý yêu cầu đó (vd lỗi gốc của MySQL).
// - console.error ngoài yêu cầu (việc nền: dựng video, sao lưu...) cũng được báo.
// - Máy chủ bị sập: ghi lại vào file, lần chạy sau gửi bù.
// Chống spam: cùng 1 lỗi lặp lại trong DEDUPE_MS chỉ gửi 1 tin, hết thời gian gửi thêm 1 tin "lặp N lần".
// Không gửi: mã kết nối, PIN, token, mật khẩu MySQL (xóa khỏi nội dung trước khi gửi), dữ liệu form.
const fs = require("fs");
const os = require("os");
const path = require("path");
const util = require("util");
const { AsyncLocalStorage } = require("async_hooks");
const db = require("../config/db");
const telegram = require("./telegram");

const als = new AsyncLocalStorage();
const DEDUPE_MS = 5 * 60 * 1000;
const CRASH_FILE = path.join(__dirname, "..", "..", "qv-crash.log");
const SKIP_STATUS = new Set([401]); // chưa nhập mã kết nối: không phải lỗi phần mềm

const FEATURES = {
  products: "sản phẩm", categories: "danh mục", brands: "hãng", customers: "khách hàng", checkout: "bán hàng",
  invoices: "hóa đơn", warranties: "bảo hành", settings: "cài đặt", system: "hệ thống", suppliers: "nhà cung cấp",
  purchases: "nhập hàng", debts: "công nợ", dashboard: "tổng quan", quotations: "báo giá", "app-lock": "mật khẩu vào app",
  "cost-lock": "mật khẩu giá vốn", ai: "AI", news: "tin tức", backup: "sao lưu", video: "video", "stock-counts": "kiểm kê",
  services: "dịch vụ", repairs: "sửa chữa", cashbook: "sổ quỹ", telegram: "Telegram", config: "kết nối MySQL",
};
const VERBS = { GET: "Xem", POST: "Thêm / thao tác", PUT: "Sửa", PATCH: "Sửa", DELETE: "Xóa" };

const p2 = (n) => String(n).padStart(2, "0");
const now = () => {
  const d = new Date();
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;
};

function isServerIp(ip = "") {
  const addr = String(ip).replace(/^::ffff:/, "");
  if (addr === "127.0.0.1" || addr === "::1") return true;
  return Object.values(os.networkInterfaces()).flat().some((i) => i && i.address === addr);
}
const machineOf = (ip) => (isServerIp(ip) ? "Máy chủ" : String(ip || "?").replace(/^::ffff:/, ""));

/** Xóa thông tin bí mật khỏi nội dung trước khi gửi ra ngoài */
function scrub(text) {
  const c = db.getConfig();
  let s = String(text);
  for (const secret of [c.auth?.pc_key, c.auth?.mobile_pin, c.telegram?.token, c.mysql?.password, c.password]) {
    if (secret && String(secret).length >= 4) s = s.split(String(secret)).join("***");
  }
  return s.replace(/([?&]qv_auth=)[^&\s]+/g, "$1***");
}

function featureOf(method, apiPath) {
  const seg = apiPath.split("/").filter(Boolean)[0] || "";
  if (method === "POST" && seg === "checkout" && !apiPath.includes("pay-debt")) return "Thanh toán bán hàng";
  return `${VERBS[method] || method} ${FEATURES[seg] || seg}`;
}

// ---------- Gom lỗi lặp ----------
const recent = new Map(); // key -> { count, title }
const history = []; // 30 lỗi gần nhất (lệnh /loi trên Telegram)
function remember(title, text) {
  const lines = scrub(text).split("\n").slice(2, 6).filter(Boolean);
  history.push({ at: new Date(), title, detail: lines.join("\n").slice(0, 400) });
  if (history.length > 30) history.shift();
}
const recentErrors = (n = 10) => history.slice(-n).reverse();
function deliver(key, title, text) {
  const r = recent.get(key);
  if (r) {
    r.count++;
    return;
  }
  recent.set(key, { count: 0, title });
  remember(title, text);
  telegram.send(scrub(text));
  setTimeout(() => {
    const x = recent.get(key);
    recent.delete(key);
    if (x?.count) telegram.send(scrub(`🔁 ${x.title}\nLặp thêm ${x.count} lần trong ${DEDUPE_MS / 60000} phút qua.`));
  }, DEDUPE_MS).unref?.();
}

// Các dòng console.error đã in ra (pm2 ghi chúng vào log): services/pm2-log-watch.js không gửi lại lần 2
const printed = new Map(); // dòng -> mốc giờ
function markPrinted(text) {
  const t = Date.now();
  for (const l of String(text).split("\n")) {
    const k = l.trim();
    if (k) printed.set(k, t);
  }
  if (printed.size > 2000) for (const [k, at] of printed) if (t - at > 120000 || printed.size > 2000) printed.delete(k);
}
const wasReported = (line) => printed.has(line);

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

function reportRequest(req, res, store) {
  const status = res.statusCode;
  if (status < 400 || SKIP_STATUS.has(status) || res.locals.qvReplayed || res.locals.qvAuthReject || res.locals.qvNoReport) return;
  if (status < 500 && !telegram.conf().send_4xx) return;
  const apiPath = (req.originalUrl || req.url).split("?")[0].replace(/^\/api/, "");
  const msg = String(store.body?.error || store.body?.message || "").trim();
  const feature = featureOf(req.method, apiPath);
  const head = status >= 500 ? `❌ LỖI MÁY CHỦ – ${feature}` : `⚠️ LỖI – ${feature}`;
  const lines = [
    head,
    `🕒 ${now()}`,
    `💻 Máy: ${req.qvDevice && !req.qvDevice.server ? `${req.qvDevice.name} (${machineOf(req.socket?.remoteAddress)})` : machineOf(req.socket?.remoteAddress)}`,
    `${req.method} /api${apiPath} → ${status}`,
  ];
  if (msg) lines.push(`Báo trên app: ${clip(msg, 600)}`);
  if (store.logs.length) lines.push("", "Chi tiết:", ...store.logs.map((l) => clip(l, 1500)));
  const key = `${status} ${req.method} ${apiPath.replace(/\/\d+(?=\/|$)/g, "/:id")} ${msg}`;
  deliver(key, head, lines.join("\n"));
}

/** Middleware: đặt trước các route /api */
function track(req, res, next) {
  const store = { logs: [], body: null };
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400) store.body = body;
    return json(body);
  };
  res.on("finish", () => {
    try {
      reportRequest(req, res, store);
    } catch {
      /* báo lỗi không được làm hỏng yêu cầu */
    }
  });
  als.run(store, next);
}

// ---------- console.error ----------
let hooked = false;
function hookConsole() {
  if (hooked) return;
  hooked = true;
  const orig = console.error.bind(console);
  console.error = (...args) => {
    orig(...args);
    try {
      const text = util.format(...args);
      markPrinted(text);
      const store = als.getStore();
      if (store) {
        if (store.logs.length < 10) store.logs.push(text);
        return;
      }
      // Lỗi việc nền (không thuộc yêu cầu nào)
      const first = text.split("\n")[0];
      deliver(`bg ${clip(first, 200)}`, `❌ LỖI NỀN – ${clip(first, 120)}`, [`❌ LỖI NỀN (máy chủ)`, `🕒 ${now()}`, "", clip(text, 3000)].join("\n"));
    } catch {
      /* bỏ qua */
    }
  };
}

// ---------- Máy chủ sập ----------
function hookCrash() {
  process.on("uncaughtExceptionMonitor", (err, origin) => {
    try {
      fs.appendFileSync(CRASH_FILE, `[${now()}] ${origin}: ${err?.stack || err}\n\n`, "utf8");
    } catch {
      /* bỏ qua */
    }
  });
}

/** Lần chạy trước bị sập -> gửi bù (chỉ xóa file khi đã có cấu hình Telegram) */
function sendCrashLog() {
  try {
    if (!fs.existsSync(CRASH_FILE) || !telegram.ready()) return;
    const text = fs.readFileSync(CRASH_FILE, "utf8").trim();
    fs.rmSync(CRASH_FILE, { force: true });
    if (text) telegram.send(scrub(`💥 MÁY CHỦ BỊ SẬP (đã chạy lại lúc ${now()})\n\n${clip(text, 3500)}`));
  } catch {
    /* bỏ qua */
  }
}

function init() {
  hookConsole();
  hookCrash();
  sendCrashLog();
}

module.exports = { init, track, scrub, sendCrashLog, recentErrors, wasReported };
