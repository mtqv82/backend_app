// Test đợt 3: chuông thông báo (services/notify.js + /api/notifications), lệnh Telegram, cảnh báo nghi trùng, đang sửa / ghi đè.
// - Database tạm qv_sync_dot3_tmp (tạo bằng syncSchema, xoá khi xong). Không đụng database / lan-config.json / Telegram thật.
// - Giả "máy khác trong LAN" bằng header X-Test-Ip (auth._setIpResolver), không có thì là chính máy chủ.
// node dot3-run.js <rootDir>
const path = require("path");
const fs = require("fs");
const http = require("http");

const ROOT = process.argv[2];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_dot3_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null;

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cfg = require("../lib/test-db").config();
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const SHARED = "chung-abc123def456";
const conf = {
  server: { api_port: 0 },
  mysql: { ...cfg, database: DB },
  auth: { pc_key: SHARED, mobile_pin: "135790" },
  telegram: { token: "1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", chat_id: "-100", enabled: true, send_4xx: false, commands: true, owners: ["111"] },
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", { query: (...a) => pool.query(...a), getConnection: () => pool.getConnection(), getConfig: () => conf });
const sent = [];
stub("services/telegram.js", {
  send: (t) => sent.push(String(t)),
  sendNow: async (t) => (sent.push(String(t)), true),
  conf: () => ({ ...conf.telegram, owners: (conf.telegram.owners || []).map(String) }),
  ready: () => true,
  status: () => ({ queued: 0 }),
  cut: (t) => t,
  saveConf: (p) => Object.assign(conf.telegram, p),
  setChatSource: () => {},
  call: async () => {
    throw new Error("không gọi Telegram thật trong test");
  },
});

const results = [];
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info).slice(0, 800)}` : ""}`);
}
let PORT;
function call(method, p, { ip, token, body, headers: extra } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) };
    if (ip) headers["X-Test-Ip"] = ip;
    if (token) headers["X-QV-Auth"] = token;
    Object.assign(headers, extra || {});
    const rq = http.request({ host: "127.0.0.1", port: PORT, path: p, method, headers }, (res) => {
      let s = "";
      res.on("data", (c) => (s += c));
      res.on("end", () => {
        let d = {};
        try {
          d = s ? JSON.parse(s) : {};
        } catch {
          d = { raw: s };
        }
        resolve({ status: res.statusCode, data: d });
      });
    });
    rq.on("error", reject);
    if (data) rq.write(data);
    rq.end();
  });
}
const tok = (c) => `d1.${c.repeat(64)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (re) => sent.some((t) => re.test(t));
const emitted = []; // socket giả: [event, data]
const fakeIo = { emit: (ev, d) => emitted.push([ev, d]), sockets: { sockets: new Map() } };

const A = "192.168.50.11";
const B = "192.168.50.12";
const asA = { ip: A, token: tok("a") };
const asB = { ip: B, token: tok("b") };

async function notifyTests() {
  const notify = require(path.join(BACKEND, "services", "notify.js"));
  console.log("--- Chuông thông báo ---");
  sent.length = 0;
  emitted.length = 0;
  const n1 = await notify.notify({ level: "info", type: "test", title: "Hết giấy in bill" });
  check("notify info: lưu database", n1 && n1.id > 0 && n1.level === "info", n1);
  check("notify info: báo mọi máy qua socket (notify:new)", emitted.some(([ev, d]) => ev === "notify:new" && d.id === n1.id), emitted);
  check("notify info: KHÔNG gửi Telegram", !sent.length, sent);
  const n2 = await notify.notify({ level: "critical", type: "test", title: "Mất điện kho", body: "Kiểm tra UPS", by: "Quầy 1" });
  check("notify critical: gửi Telegram kèm tên máy + nội dung", has(/🚨 Mất điện kho[\s\S]*Quầy 1[\s\S]*Kiểm tra UPS/), sent);
  const bad = await notify.notify({ level: "lung-tung", title: "Mức lạ" });
  check("mức không hợp lệ -> info", bad.level === "info", bad);
  check("không có tiêu đề -> bỏ qua", (await notify.notify({ level: "info" })) === null);

  let a = await call("GET", "/api/notifications", asA);
  check("GET danh sách: 3 cái đang chờ, máy A chưa đọc 3", a.status === 200 && a.data.items.length === 3 && a.data.unread === 3, a);
  let r = await call("POST", "/api/notifications/read", { ...asA, body: { ids: [n1.id] } });
  check("A đánh dấu đã đọc 1 cái", r.status === 200 && r.data.marked === 1, r);
  r = await call("POST", "/api/notifications/read", { ...asA, body: { ids: [n1.id, 999999] } });
  check("đọc lại / id không tồn tại: không lỗi, không thêm", r.status === 200 && r.data.marked === 0, r);
  a = await call("GET", "/api/notifications", asA);
  let b = await call("GET", "/api/notifications", asB);
  check("đã đọc tính TỪNG MÁY: A còn 2 chưa đọc, B vẫn 3", a.data.unread === 2 && b.data.unread === 3, { a: a.data.unread, b: b.data.unread });
  check("A thấy read_at cho cái đã đọc", !!a.data.items.find((x) => x.id === n1.id).read_at);

  r = await call("GET", `/api/notifications/${n1.id}/readers`, asB);
  const names = (r.data.read || []).map((x) => x.reader_name);
  const unreadNames = (r.data.unread || []).map((x) => x.reader_name);
  check("Ai đã đọc: có Quầy 1 (A)", r.status === 200 && names.includes("Quầy 1"), r.data);
  check("Ai đã đọc: Quầy 2 (B) + Máy chủ trong danh sách chưa đọc", unreadNames.includes("Quầy 2") && unreadNames.includes("Máy chủ"), r.data);
  r = await call("GET", "/api/notifications/999999/readers", asA);
  check("Ai đã đọc: id không có -> 404", r.status === 404, r);

  emitted.length = 0;
  r = await call("POST", `/api/notifications/${n2.id}/handle`, asB);
  check("B bấm Đã xử lý", r.status === 200 && r.data.item.handled_by === "Quầy 2" && r.data.item.handled_at, r);
  check("Đã xử lý: báo mọi máy (notify:handled)", emitted.some(([ev, d]) => ev === "notify:handled" && d.id === n2.id), emitted);
  a = await call("GET", "/api/notifications", asA);
  check("Đã xử lý là CHUNG: máy A không còn thấy trong 'đang chờ', thấy ở 'đã xử lý'", !a.data.items.some((x) => x.id === n2.id) && a.data.handled.some((x) => x.id === n2.id), a.data);
  check("A: còn 1 chưa đọc (cái đã xử lý không tính)", a.data.unread === 1, a.data.unread);
  r = await call("POST", `/api/notifications/${n2.id}/handle`, asA);
  check("xử lý lần 2: không đổi người xử lý", r.status === 200 && r.data.item.handled_by === "Quầy 2", r);
  r = await call("POST", "/api/notifications/999999/handle", asA);
  check("xử lý id không có -> 404", r.status === 404, r);

  r = await call("POST", "/api/notifications/read", { ...asB, body: { ids: "all" } });
  b = await call("GET", "/api/notifications", asB);
  check("B 'Đọc hết': 0 chưa đọc", r.status === 200 && b.data.unread === 0, b.data);

  sent.length = 0;
  r = await call("POST", "/api/notifications", { ...asA, body: { title: "  Khách quen tới lấy máy  ", level: "warning" } });
  check("gửi thông báo cho mọi máy (warning)", r.status === 200 && r.data.item.title === "Khách quen tới lấy máy" && r.data.item.created_by === "Quầy 1", r);
  check("gửi warning: có Telegram", has(/⚠️ Khách quen tới lấy máy[\s\S]*Quầy 1/), sent);
  a = await call("GET", "/api/notifications", asA);
  b = await call("GET", "/api/notifications", asB);
  const mine = r.data.item.id;
  check("máy gửi coi như đã đọc, máy khác chưa", !!a.data.items.find((x) => x.id === mine).read_at && !b.data.items.find((x) => x.id === mine).read_at);
  r = await call("POST", "/api/notifications", { ...asA, body: { title: "   " } });
  check("gửi thông báo rỗng -> 400", r.status === 400, r);
  r = await call("POST", "/api/notifications", { ...asA, body: { title: "x".repeat(300) } });
  check("tiêu đề quá dài -> 400", r.status === 400, r);
  r = await call("GET", "/api/notifications", {});
  check("máy chủ (không mã) đọc được danh sách", r.status === 200, r);
  r = await call("GET", "/api/notifications", { ip: "192.168.50.99", token: tok("9") });
  check("máy lạ (mã không có): 401", r.status === 401, r);

  console.log("--- Nhắc lại qua Telegram + dọn ---");
  await pool.query("UPDATE thong_bao SET created_at = NOW() - INTERVAL 20 MINUTE WHERE id = ?", [n2.id]); // đã xử lý: không nhắc
  const n3 = await notify.notify({ level: "critical", title: "Két tiền chưa khóa", telegram: false });
  const n4 = await notify.notify({ level: "critical", title: "Vừa mới báo", telegram: false });
  await pool.query("UPDATE thong_bao SET created_at = NOW() - INTERVAL 16 MINUTE WHERE id = ?", [n3.id]);
  sent.length = 0;
  let k = await notify.remindTick();
  check("critical chưa xử lý quá 15 phút: nhắc 1 cái qua Telegram", k === 1 && has(/NHẮC LẠI[\s\S]*Két tiền chưa khóa/), { k, sent });
  check("không nhắc cái mới báo / cái đã xử lý", !has(/Vừa mới báo|Mất điện kho/), sent);
  k = await notify.remindTick();
  check("đã nhắc rồi: không nhắc lần 2", k === 0);
  void n4;
  await pool.query("UPDATE thong_bao SET handled_at = NOW() - INTERVAL 31 DAY WHERE id = ?", [n2.id]);
  await pool.query("UPDATE thong_bao SET created_at = NOW() - INTERVAL 61 DAY WHERE id = ?", [n1.id]);
  const del = await notify.cleanup();
  const [[left]] = await pool.query("SELECT COUNT(*) n FROM thong_bao WHERE id IN (?, ?)", [n1.id, n2.id]);
  const [[orphan]] = await pool.query("SELECT COUNT(*) n FROM thong_bao_da_doc WHERE notice_id IN (?, ?)", [n1.id, n2.id]);
  check("dọn: xóa đã xử lý > 30 ngày + quá 60 ngày (kèm dòng đã đọc)", del === 2 && left.n === 0 && orphan.n === 0, { del, left, orphan });

  console.log("--- Máy mới xin kết nối -> chuông ---");
  emitted.length = 0;
  r = await call("POST", "/api/auth/register", { ip: "192.168.50.13", body: { device_uid: "la-uid-00000003", token: tok("c"), name: "MAY-LA-3" } });
  await sleep(100);
  const [[bell]] = await pool.query("SELECT * FROM thong_bao WHERE type = 'thiet-bi' ORDER BY id DESC LIMIT 1");
  check("máy lạ xin kết nối -> chuông 'warning' + link tới Thiết bị", r.data.status === "pending" && bell && bell.level === "warning" && /MAY-LA-3/.test(bell.title) && bell.link === "page-settings#st-sec-devices", bell);
  check("chuông máy mới: Telegram chỉ gửi 1 tin (không trùng)", sent.filter((t) => /MAY-LA-3/.test(t)).length === 1, sent);
}

// ---------------- Lệnh Telegram ----------------
async function botTests() {
  const bot = require(path.join(BACKEND, "services", "telegram-bot.js"));
  console.log("--- Lệnh Telegram ---");
  const out = []; // các lần gọi API Telegram: { method, body }
  let failPrivate = false;
  let exited = 0;
  const gits = [];
  bot._setDeps({
    call: async (method, body) => {
      if (method === "sendMessage" && failPrivate && body.chat_id === 111) throw new Error("bot was blocked");
      out.push({ method, body });
      return {};
    },
    errors: () => [{ at: new Date(), title: "❌ LỖI MÁY CHỦ – Thêm sản phẩm", detail: "POST /api/products → 500" }],
    backup: () => ({ state: {}, run: async () => ({ file: "qv_test.sql", dir: "D:/SaoLuu" }) }),
    exit: () => exited++,
    underPm2: () => true,
    git: async (dir) => (gits.push(dir), { ok: true, text: "Already up to date." }),
  });
  const now = () => Math.floor(Date.now() / 1000);
  let uid = 1;
  const GROUP = { id: -100, type: "supergroup", title: "Quốc Vượng" };
  const OWNER = { id: 111, first_name: "Chủ" };
  const STAFF = { id: 222, first_name: "Nhân viên" };
  const say = (text, from = STAFF, chat = GROUP) =>
    bot.handleUpdate({ update_id: uid++, message: { message_id: uid, date: now(), text, from, chat } });
  const texts = () => out.filter((x) => x.method === "sendMessage").map((x) => x.body.text);
  const lastTo = () => out.filter((x) => x.method === "sendMessage").pop();
  const clear = () => (out.length = 0);

  await pool.query("INSERT INTO products (sku, name, stock, cost_price, retail_price) VALUES ('RAM16', 'RAM DDR4 16GB Kingston', 7, 650000, 900000), ('SSD1T', 'SSD 1TB Samsung', 0, 1500000, 1990000)");
  await pool.query("INSERT INTO invoices (customer_name, final_total, debt_amount, created_at) VALUES ('Khách lẻ', 1500000, 0, NOW()), ('Anh Nam', 2500000, 500000, NOW())");

  clear();
  await say("/trogiup");
  check("/trogiup: liệt kê lệnh", /\/trangthai[\s\S]*\/doanhthu/.test(texts()[0] || ""), texts());
  clear();
  await say("/trangthai@QuocVuongBot");
  check("/trangthai (có @tênbot): trả lời trong nhóm, có database + thông báo chờ", lastTo()?.body.chat_id === -100 && /Database: ✅[\s\S]*Thông báo chưa xử lý/.test(texts()[0]), texts());
  clear();
  await say("/loi");
  check("/loi: liệt kê lỗi gần nhất", /LỖI GẦN NHẤT[\s\S]*Thêm sản phẩm/.test(texts()[0]), texts());
  clear();
  await say("/may");
  check("/may: có tên các quầy", /Quầy 1[\s\S]*Quầy 2/.test(texts()[0]), texts());
  clear();
  await say("/ton ram 16");
  const ton = texts()[0] || "";
  check("/ton ram 16: thấy sản phẩm + tồn + giá lẻ", /RAM DDR4 16GB Kingston[\s\S]*Tồn: 7[\s\S]*900\.000đ/.test(ton), ton);
  check("/ton: KHÔNG lộ giá vốn", !/650\.000|650000/.test(ton), ton);
  clear();
  await say("/ton xyz-khong-co");
  check("/ton không thấy: báo không tìm thấy", /Không tìm thấy/.test(texts()[0]), texts());
  clear();
  await say("/ton");
  check("/ton không có từ khóa: hướng dẫn", /Gõ: \/ton/.test(texts()[0]), texts());
  clear();
  await say("/ton %' OR 1=1 -- ");
  check("/ton có ký tự lạ: không lỗi SQL", texts().length === 1 && !/Lỗi khi chạy/.test(texts()[0]), texts());

  clear();
  emitted.length = 0;
  await say("/thongbao Chiều nay 3h khách tới lấy máy");
  check("/thongbao: tạo chuông cho mọi máy", /Đã gửi/.test(texts()[0]) && emitted.some(([ev, d]) => ev === "notify:new" && /khách tới lấy máy/.test(d.title) && /Telegram: Nhân viên/.test(d.created_by)), { t: texts(), emitted });

  console.log("--- Quyền ---");
  clear();
  await say("/doanhthu");
  check("nhân viên gõ /doanhthu: bị từ chối", /chỉ chủ cửa hàng/.test(texts()[0]) && !texts().some((t) => /DOANH THU/.test(t)), texts());
  clear();
  await say("/doanhthu", OWNER);
  const priv = out.find((x) => x.method === "sendMessage" && /DOANH THU/.test(x.body.text));
  check("chủ gõ /doanhthu trong nhóm: doanh thu nhắn RIÊNG (không vào nhóm)", priv && priv.body.chat_id === 111 && !out.some((x) => x.body.chat_id === -100 && /DOANH THU/.test(x.body.text)), out);
  check("doanh thu hôm nay đúng: 4.000.000đ (2 đơn, nợ 500.000đ)", /Hôm nay: 4\.000\.000đ \(2 đơn, nợ 500\.000đ\)/.test(priv?.body.text || ""), priv?.body.text);
  check("nhóm được báo 'Đã nhắn riêng'", texts().some((t) => /Đã nhắn riêng/.test(t)), texts());
  clear();
  failPrivate = true;
  await say("/doanhthu", OWNER);
  failPrivate = false;
  check("chưa nhắn riêng được: hướng dẫn bấm Start, không lộ doanh thu", texts().some((t) => /bấm Start/.test(t)) && !texts().some((t) => /DOANH THU/.test(t)), texts());
  clear();
  await say("/doanhthu", OWNER, { id: 111, type: "private", first_name: "Chủ" });
  check("chủ nhắn riêng /doanhthu: trả lời luôn", /DOANH THU/.test(texts()[0]) && lastTo().body.chat_id === 111, texts());

  clear();
  await say("/trangthai", { id: 999 }, { id: -555, type: "group", title: "Nhóm lạ" });
  check("nhóm lạ gõ lệnh: im lặng", out.length === 0, out);
  clear();
  await say("/trangthai", STAFF, { id: 222, type: "private" });
  check("nhân viên nhắn riêng cho bot: im lặng (chỉ nhóm mới dùng được)", out.length === 0, out);
  clear();
  await say("/id", { id: 999 }, { id: -555, type: "group" });
  check("/id: ai cũng xem được ID của mình", /ID Telegram của bạn: 999/.test(texts()[0]), texts());
  clear();
  await bot.handleUpdate({ update_id: uid++, message: { message_id: 1, date: now() - 600, text: "/trangthai", from: STAFF, chat: GROUP } });
  check("tin cũ (gửi lúc máy chủ tắt, > 2 phút): bỏ qua", out.length === 0, out);
  clear();
  await say("/lenhla");
  check("lệnh không có: gợi ý /trogiup", /Không có lệnh \/lenhla/.test(texts()[0]), texts());

  console.log("--- Lệnh cần xác nhận ---");
  clear();
  await say("/khoidonglai");
  check("nhân viên gõ /khoidonglai: từ chối", /chỉ chủ/.test(texts()[0]) && !exited, texts());
  clear();
  await say("/khoidonglai", OWNER);
  const ask = lastTo();
  const kb = ask?.body.reply_markup?.inline_keyboard?.[0] || [];
  check("chủ gõ /khoidonglai: hỏi lại, có nút Xác nhận / Hủy, CHƯA làm gì", /Khởi động lại máy chủ\?/.test(ask?.body.text) && kb.length === 2 && !exited, ask);
  const okData = kb[0]?.callback_data;
  const cb = (data, from, id = "cb" + uid++) =>
    bot.handleUpdate({ update_id: uid++, callback_query: { id, data, from, message: { message_id: 50, chat: GROUP } } });
  clear();
  await cb(okData, STAFF);
  const ans = out.find((x) => x.method === "answerCallbackQuery");
  check("nhân viên bấm Xác nhận hộ: không được", /Chỉ người gõ lệnh/.test(ans?.body.text) && !exited, out);
  clear();
  await cb(okData, OWNER);
  await sleep(1700);
  check("chủ bấm Xác nhận: báo đang khởi động lại + thoát (pm2 tự chạy lại)", texts().some((t) => /Đang khởi động lại/.test(t)) && exited === 1, { texts: texts(), exited });
  check("bấm xong: gỡ nút", out.some((x) => x.method === "editMessageReplyMarkup"), out);
  clear();
  await cb(okData, OWNER);
  check("bấm lại nút cũ: hết hạn, không chạy lần 2", /hết hạn/.test(out.find((x) => x.method === "answerCallbackQuery")?.body.text) && exited === 1, out);

  clear();
  await say("/saoluu", OWNER);
  const noData = lastTo()?.body.reply_markup?.inline_keyboard?.[0]?.[1]?.callback_data;
  clear();
  await cb(noData, OWNER);
  check("bấm Hủy: không sao lưu", texts().some((t) => /Đã hủy/.test(t)) && !texts().some((t) => /Sao lưu xong/.test(t)), texts());
  clear();
  await say("/saoluu", OWNER);
  await cb(lastTo().body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  check("/saoluu xác nhận: chạy sao lưu, báo tên file", texts().some((t) => /Sao lưu xong: qv_test\.sql/.test(t)), texts());

  clear();
  await say("/capnhat", OWNER);
  await cb(lastTo().body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  check("/capnhat: git pull backend + src, không có gì mới thì không khởi động lại", gits.length === 2 && /backend/.test(gits[0]) && /src/.test(gits[1]) && texts().some((t) => /Không cần khởi động lại/.test(t)) && exited === 1, { gits, t: texts() });
  bot._setDeps({ git: async () => ({ ok: true, text: "Updating 1a..2b\nFast-forward" }) });
  clear();
  await say("/capnhat", OWNER);
  await cb(lastTo().body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  await sleep(1700);
  check("/capnhat có bản mới: khởi động lại + nhắc cài lại .exe máy trạm", exited === 2 && texts().some((t) => /cài lại file \.exe/.test(t)), texts());
  bot._setDeps({ underPm2: () => false });
  clear();
  await say("/khoidonglai", OWNER);
  await cb(lastTo().body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  check("không chạy bằng pm2: không tự thoát, báo khởi động lại bằng tay", exited === 2 && texts().some((t) => /không chạy bằng pm2/.test(t)), texts());

  let released = null;
  bot._setDeps({ release: async (o) => ((released = o), { ok: true }) });
  clear();
  await say("/phathanh");
  check("nhân viên gõ /phathanh: từ chối", /chỉ chủ/.test(texts()[0]) && !released, texts());
  clear();
  await say("/phathanh", OWNER);
  const relAsk = lastTo();
  check("chủ gõ /phathanh: hỏi lại, CHƯA chạy", /Phát hành bản mới/.test(relAsk?.body.text) && !released, relAsk);
  await cb(relAsk.body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  check("/phathanh xác nhận: chạy đúng 1 lần, báo sẽ nhắn kết quả", released && String(released.chatId) === String(GROUP.id) && texts().some((t) => /Đã bắt đầu phát hành/.test(t)), { released, t: texts() });
  bot._setDeps({ release: async () => ({ ok: false, text: "Đang có một đợt phát hành chạy rồi" }) });
  clear();
  await say("/phathanh", OWNER);
  await cb(lastTo().body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  check("đang phát hành dở: báo lỗi, không chạy lần 2", texts().some((t) => /Chưa phát hành được: Đang có một đợt/.test(t)), texts());

  console.log("--- /khoiphuc, /quenmk ---");
  const restored = [];
  const passwords = [];
  const items = [
    { file: "qv_moi.sql", at: new Date(), type: "tu-dong", size: 2048 },
    { file: "qv_cu.sql", at: new Date(Date.now() - 86400000), type: "bam-tay", size: 1024 },
  ];
  bot._setDeps({
    backup: () => ({ state: {}, dir: () => "D:/SaoLuu", list: async () => items, restore: async (f) => (restored.push(f), { file: f, before: "qv_truoc.sql", warn: "" }) }),
    appLock: () => ({ resetPassword: (p) => passwords.push(p) }),
  });
  clear();
  await say("/khoiphuc");
  check("nhân viên gõ /khoiphuc: từ chối", /chỉ chủ/.test(texts()[0]), texts());
  clear();
  await say("/quenmk");
  check("nhân viên gõ /quenmk: từ chối, không đổi", /chỉ chủ/.test(texts()[0]) && !passwords.length, texts());
  clear();
  await say("/khoiphuc", OWNER);
  check("/khoiphuc: liệt kê có đánh số", /1\. [\s\S]*2\. /.test(texts()[0]), texts());
  clear();
  await say("/khoiphuc 9", OWNER);
  check("/khoiphuc số sai: báo, không hỏi xác nhận", /Không có số đó/.test(texts()[0]) && !lastTo().body.reply_markup, texts());
  clear();
  await say("/khoiphuc 2", OWNER);
  const askR = lastTo();
  check("/khoiphuc 2: hỏi xác nhận, chưa chạy", /KHÔI PHỤC database/.test(askR.body.text) && !restored.length, askR);
  await cb(askR.body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  check("xác nhận: khôi phục đúng bản số 2, báo file sao lưu trước đó", restored.join() === "qv_cu.sql" && texts().some((t) => /qv_truoc\.sql/.test(t)), { restored, t: texts() });
  clear();
  await say("/quenmk", OWNER);
  await cb(lastTo().body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  const dm = out.find((x) => x.method === "sendMessage" && /Mật khẩu tạm vào app: \d{6}/.test(x.body.text));
  check("/quenmk: mật khẩu tạm nhắn riêng, khớp mật khẩu đã đặt", dm && String(dm.body.chat_id) === "111" && passwords.length === 1 && dm.body.text.includes(passwords[0]), { dm, passwords });
  check("/quenmk: nhóm không thấy mật khẩu", !out.some((x) => x.body.chat_id === -100 && x.body.text?.includes(passwords[0])), out);

  console.log("--- /khoiphucmoinhat, /quaylai ---");
  const ok = async () => cb(lastTo().body.reply_markup.inline_keyboard[0][0].callback_data, OWNER);
  items.unshift({ file: "qv_truoc_kp.sql", at: new Date(Date.now() + 1000), type: "truoc-khoi-phuc", size: 1024 });
  restored.length = 0;
  clear();
  await say("/khoiphuc", OWNER);
  check("/khoiphuc: bản trước khôi phục nằm mục riêng, không đánh số chung", /CÁC BẢN SAO LƯU[\s\S]*1\. .*tự động[\s\S]*TRƯỚC KHÔI PHỤC\n1\. /.test(texts()[0]), texts());
  clear();
  await say("/khoiphucmoinhat", OWNER);
  await ok();
  check("/khoiphucmoinhat: lấy bản thường mới nhất, bỏ qua bản trước khôi phục", restored.join() === "qv_moi.sql", restored);
  restored.length = 0;
  clear();
  await say("/quaylai", OWNER);
  check("/quaylai: hỏi xác nhận trước", /KHÔI PHỤC database/.test(texts()[0]) && !restored.length, texts());
  await ok();
  check("/quaylai: trở về bản lưu trước khôi phục", restored.join() === "qv_truoc_kp.sql", restored);
  clear();
  await say("/quaylai");
  await say("/khoiphucmoinhat");
  check("nhân viên gõ 2 lệnh mới: từ chối", texts().length === 2 && texts().every((t) => /chỉ chủ/.test(t)), texts());
  items.shift();
  clear();
  await say("/quaylai", OWNER);
  check("chưa khôi phục lần nào: /quaylai báo chưa có", /chưa có bản để quay lại/.test(texts()[0]), texts());

  console.log("--- Cài đặt lệnh Telegram ---");
  let r = await call("PUT", "/api/telegram", { ...asA, body: { owners: "222", commands: true } });
  check("máy trạm đổi ID chủ: 403, không đổi", r.status === 403 && conf.telegram.owners.join() === "111", { r, owners: conf.telegram.owners });
  r = await call("PUT", "/api/telegram", { ...asA, body: { send_4xx: true } });
  check("máy trạm vẫn đổi được phần báo lỗi thường", r.status === 200 && conf.telegram.send_4xx === true, r);
  r = await call("PUT", "/api/telegram", { body: { owners: "111, 333 ,111", commands: true } });
  check("máy chủ đổi ID chủ: lưu, bỏ trùng", r.status === 200 && conf.telegram.owners.join() === "111,333", conf.telegram.owners);
  r = await call("PUT", "/api/telegram", { body: { owners: "abc" } });
  check("ID chủ sai dạng: 400", r.status === 400 && /không đúng/.test(r.data.error), r);
  r = await call("GET", "/api/telegram", asA);
  check("GET /telegram: máy trạm biết mình không phải máy chủ + trạng thái bot", r.data.on_server === false && "polling" in (r.data.bot || {}), r.data);
}

// ---------------- Nghi trùng (D2) ----------------
async function dupTests() {
  console.log("--- Nghi trùng ---");
  const FORCE = { "X-QV-Force-Dup": "1" };
  // Hóa đơn: có sẵn 1 hóa đơn Anh Nam, 2 món, 2.500.000đ (vừa tạo ở botTests) -> thêm chi tiết
  const [[inv]] = await pool.query("SELECT id FROM invoices WHERE customer_name = 'Anh Nam'");
  await pool.query("INSERT INTO invoice_details (invoice_id, product_sku, product_name, qty, price) VALUES (?, 'RAM16', 'RAM', 2, 900000), (?, 'SSD1T', 'SSD', 1, 700000)", [inv.id, inv.id]);
  const cart = [{ sku: "SSD1T", qty: 1 }, { sku: "RAM16", qty: 2 }];
  const ck = (body, h) => call("POST", "/api/checkout", { ...asB, body, headers: h });
  let r = await ck({ customer: { cusName: "anh nam " }, totals: { finalTotal: 2500000 }, cart });
  check("hóa đơn giống (cùng khách, cùng món khác thứ tự, cùng tổng) trong 10 phút: 409 DUP_SUSPECT", r.status === 409 && r.data.code === "DUP_SUSPECT" && r.data.can_force && r.data.matches[0].id === inv.id, r);
  check("nghi trùng: có giờ của đơn giống + tên loại", /^\d{2}:\d{2}/.test(r.data.matches[0].at_text) && r.data.kind === "hóa đơn", r.data);
  r = await ck({ customer: { cusName: "Anh Nam" }, totals: { finalTotal: 2500000 }, cart: [{ sku: "RAM16", qty: 1 }, { sku: "SSD1T", qty: 1 }] });
  check("khác số lượng: không cảnh báo", r.status === 200, r);
  r = await ck({ customer: { cusName: "Anh Nam" }, totals: { finalTotal: 2400000 }, cart });
  check("khác tổng tiền: không cảnh báo", r.status === 200, r);
  r = await ck({ customer: { cusName: "Chị Lan" }, totals: { finalTotal: 2500000 }, cart });
  check("khác khách: không cảnh báo", r.status === 200, r);
  await pool.query("UPDATE invoices SET created_at = NOW() - INTERVAL 11 MINUTE WHERE id = ?", [inv.id]);
  r = await call("POST", "/api/checkout", { ...asA, body: { customer: { cusName: "Anh Nam" }, totals: { finalTotal: 2500000 }, cart } }); // máy A: không dính chống bấm đúp của máy B
  check("quá 10 phút: không cảnh báo", r.status === 200, r);
  await pool.query("UPDATE invoices SET created_at = NOW() WHERE id = ?", [inv.id]);
  emitted.length = 0;
  r = await ck({ customer: { cusName: "Anh Nam" }, totals: { finalTotal: 2500000 }, cart }, FORCE);
  await sleep(150);
  check("bấm 'Vẫn tạo' (X-QV-Force-Dup): cho qua", r.status === 200 && r.data.passed, r);
  check("vẫn tạo: chuông báo mọi máy 'Quầy 2 vẫn tạo hóa đơn dù nghi trùng'", emitted.some(([ev, d]) => ev === "notify:new" && /Quầy 2 vẫn tạo hóa đơn/.test(d.title)), emitted);
  sent.length = 0;
  conf.telegram.send_4xx = true;
  await ck({ customer: { cusName: "Anh Nam" }, totals: { finalTotal: 2500000 }, cart });
  await call("POST", "/api/notifications", { ...asA, body: { title: "" } }); // lỗi 4xx thật -> có báo (để chắc test đúng)
  await sleep(80);
  conf.telegram.send_4xx = false;
  check("409 nghi trùng: không báo lỗi Telegram (lỗi 4xx thật vẫn báo)", !sent.some((t) => /checkout/.test(t)) && sent.some((t) => /notifications/.test(t)), sent);

  // Báo giá
  await pool.query("INSERT INTO quotations (code, customer_name, customer_phone, items, total) VALUES ('BG-1', 'Anh Tú', '0901', ?, 1000000)", [JSON.stringify([{ name: "Case", sku: "CASE1", qty: 1, price: 1000000 }])]);
  r = await call("POST", "/api/quotations", { ...asA, body: { customer_name: "Anh Tú", customer_phone: "0901", items: [{ name: "Case", sku: "CASE1", qty: 1, price: 1000000 }] } });
  check("báo giá giống (khách + món + giá) trong 10 phút: 409", r.status === 409 && /BG-1/.test(r.data.matches[0].label), r);
  r = await call("POST", "/api/quotations", { ...asA, body: { customer_name: "Anh Tú", customer_phone: "0901", items: [{ name: "Case", sku: "CASE1", qty: 1, price: 990000 }] } });
  check("báo giá khác giá: không cảnh báo", r.status === 200, r);

  // Sửa chữa
  await pool.query("INSERT INTO repair_tickets (code, customer_name, customer_phone, device, device_serial, issue, status) VALUES ('SC-1', 'Anh Hùng', '0912', 'Laptop Dell 5420', 'SN-DELL-1', 'Không lên', 'REPAIRING'), ('SC-2', 'Chị Mai', '0913', 'PC văn phòng', NULL, 'Chậm', 'RETURNED')");
  r = await call("POST", "/api/repairs", { ...asA, body: { customer_name: "Anh Hùng", customer_phone: "0912", device: "laptop dell 5420", issue: "Hỏng phím" } });
  check("sửa chữa: cùng SĐT + cùng máy đang có phiếu chưa trả: 409", r.status === 409 && /SC-1/.test(r.data.matches[0].label), r);
  r = await call("POST", "/api/repairs", { ...asA, body: { customer_name: "Ai đó", device: "Máy khác", device_serial: "sn-dell-1", issue: "x" } });
  check("sửa chữa: cùng serial đang ở tiệm: 409", r.status === 409, r);
  r = await call("POST", "/api/repairs", { ...asA, body: { customer_name: "Chị Mai", customer_phone: "0913", device: "PC văn phòng", issue: "Lại chậm" } });
  check("sửa chữa: phiếu cũ đã trả máy -> không cảnh báo", r.status === 200, r);

  // Bảo hành
  await pool.query("INSERT INTO warranties (ticket_code, customer_name, customer_phone, product_name, serial_number, status) VALUES ('BH-1', 'A', '01', 'VGA', 'VGA-123', 'Mới tiếp nhận'), ('BH-2', 'B', '02', 'RAM', 'RAM-9', 'Đã trả khách')");
  r = await call("POST", "/api/warranties", { ...asA, body: { serial_number: " vga-123 ", customer_name: "A" } });
  check("bảo hành: serial đang có phiếu chưa trả: 409", r.status === 409 && /BH-1/.test(r.data.matches[0].label), r);
  r = await call("POST", "/api/warranties", { ...asA, body: { serial_number: "RAM-9" } });
  check("bảo hành: phiếu cũ đã trả khách -> không cảnh báo", r.status === 200, r);
  r = await call("POST", "/api/warranties", { ...asA, body: { serial_number: "" } });
  check("bảo hành: không serial -> không cảnh báo", r.status === 200, r);

  // Nhập hàng
  await pool.query("INSERT INTO purchase_orders (code, type, partner_name, total_amount) VALUES ('PN-1', 'PURCHASE', 'Công ty An Phát', 3000000)");
  r = await call("POST", "/api/purchases", { ...asA, body: { type: "PURCHASE", partner: { name: "công ty an phát" }, items: [{ qty: 2, cost_price: 1500000 }] } });
  check("nhập hàng: cùng NCC + cùng tổng trong ngày: 409", r.status === 409 && /PN-1/.test(r.data.matches[0].label), r);
  r = await call("POST", "/api/purchases", { ...asA, body: { type: "BUYBACK", partner: { name: "Công ty An Phát" }, items: [{ qty: 2, cost_price: 1500000 }] } });
  check("thu mua (loại khác): không cảnh báo", r.status === 200, r);

  // Kiểm kê: chặn hẳn
  r = await call("POST", "/api/stock-counts", { ...asA, body: { title: "Kiểm kho" } });
  check("kiểm kê: chưa có phiếu mở -> cho tạo", r.status === 200, r);
  await pool.query("INSERT INTO stock_counts (code, title, status) VALUES ('KK-1', 'Kiểm tháng 12', 'OPEN')");
  r = await call("POST", "/api/stock-counts", { ...asA, body: { title: "Kiểm kho lần 2" } });
  check("kiểm kê: đang có phiếu mở -> 409 DUP_BLOCK, không cho 'vẫn tạo'", r.status === 409 && r.data.code === "DUP_BLOCK" && !r.data.can_force, r);
  r = await call("POST", "/api/stock-counts", { ...asA, body: { title: "Kiểm kho lần 3" }, headers: FORCE });
  check("kiểm kê: gửi kèm Force vẫn bị chặn", r.status === 409, r);

  // Sổ quỹ
  await pool.query("INSERT INTO cash_entries (code, created_at, direction, fund, amount, kind, category, partner, note) VALUES ('PC-1', NOW(), 'OUT', 'CASH', 200000, 'MANUAL', 'Tiền điện', NULL, 'Tháng 12')");
  r = await call("POST", "/api/cashbook", { ...asA, body: { direction: "OUT", amount: 200000, fund: "CASH", category: "tiền điện", note: "tháng 12" } });
  check("sổ quỹ: cùng chi + số tiền + loại + nội dung trong 10 phút: 409", r.status === 409 && /PC-1/.test(r.data.matches[0].label), r);
  r = await call("POST", "/api/cashbook", { ...asA, body: { direction: "OUT", amount: 200000, fund: "CASH", category: "Tiền nước", note: "Tháng 12" } });
  check("sổ quỹ: khác loại -> không cảnh báo", r.status === 200, r);

  // Sản phẩm
  r = await call("POST", "/api/products", { ...asA, body: { sku: "RAM16B", name: "Ram DDR4  16GB - Kingston" } });
  check("sản phẩm: tên gần giống (khác hoa thường, dấu cách, gạch) -> 409", r.status === 409 && /RAM16/.test(r.data.matches[0].label), r);
  r = await call("POST", "/api/products", { ...asA, body: { sku: "RAM32", name: "RAM DDR4 32GB Kingston" } });
  check("sản phẩm khác tên: không cảnh báo", r.status === 200, r);

  // Khách hàng
  await pool.query("INSERT INTO customers (customer_code, name, phone, address) VALUES ('KH1', 'Nguyễn Văn Bình', NULL, 'Ninh Bình'), ('KH2', 'Trần Hà', '0988', 'Hà Nội')");
  r = await call("POST", "/api/customers", { ...asA, body: { name: "nguyễn văn bình", address: "ninh bình" } });
  check("khách: cùng tên + địa chỉ -> 409", r.status === 409 && /KH1/.test(r.data.matches[0].label), r);
  r = await call("POST", "/api/customers", { ...asA, body: { name: "Trần Hà", phone: "0977", address: "Hà Nội" } });
  check("khách: cùng tên + địa chỉ nhưng 2 SĐT khác nhau -> người khác, không cảnh báo", r.status === 200, r);
  r = await call("POST", "/api/customers", { ...asA, body: { name: "Nguyễn Văn Bình", address: "Hà Nam" } });
  check("khách: khác địa chỉ -> không cảnh báo", r.status === 200, r);
}

// ---------------- Không ghi đè âm thầm + đang sửa (D3) ----------------
async function staleTests() {
  console.log("--- Không ghi đè âm thầm ---");
  const [[t]] = await pool.query("SELECT id, updated_at FROM repair_tickets WHERE code = 'SC-1'");
  const base = new Date(t.updated_at).toISOString();
  const put = (who, body, h) => call("PUT", `/api/repairs/${t.id}`, { ...who, body, headers: h });
  let r = await put(asA, { technician: "Tuấn" }, { "X-QV-Base": base });
  check("lưu khi chưa ai sửa (base khớp): cho qua", r.status === 200, r);
  await sleep(1100); // updated_at tính theo giây
  await pool.query("UPDATE repair_tickets SET work_note = 'Quầy 1 ghi' WHERE id = ?", [t.id]);
  r = await put(asB, { technician: "Nam" }, { "X-QV-Base": base });
  check("máy B lưu với bản cũ sau khi máy A đã sửa: 409 STALE", r.status === 409 && r.data.code === "STALE" && r.data.updated_at, r);
  check("STALE: nói rõ máy nào sửa (Quầy 1) — khi biết", /Quầy 1|máy khác/.test(r.data.error), r.data);
  r = await put(asB, { technician: "Nam" }, { "X-QV-Base": r.data.updated_at });
  check("tải lại (base mới) rồi lưu: cho qua", r.status === 200, r);
  await sleep(1100);
  await pool.query("UPDATE repair_tickets SET work_note = 'sửa nữa' WHERE id = ?", [t.id]);
  r = await put(asB, { technician: "Nam" }, { "X-QV-Base": base, "X-QV-Force-Stale": "1" });
  check("chọn 'Vẫn lưu đè' (X-QV-Force-Stale): cho qua", r.status === 200, r);
  r = await put(asB, { technician: "Nam" });
  check("không gửi X-QV-Base (máy chưa cập nhật): như cũ", r.status === 200, r);
  r = await call("PUT", "/api/repairs/999999", { ...asA, body: {}, headers: { "X-QV-Base": base } });
  check("đơn không có: để controller xử lý (không 409)", r.status !== 409, r);
  r = await call("PUT", `/api/repairs/${t.id}/status`, { ...asA, body: {}, headers: { "X-QV-Base": base } });
  check("đường con (/status) không bị kiểm tra", r.status !== 409, r);
  // Máy biết ai sửa trước: A lưu qua API rồi B lưu bản cũ
  await sleep(1100);
  const [[t2]] = await pool.query("SELECT updated_at FROM repair_tickets WHERE id = ?", [t.id]);
  const base2 = new Date(t2.updated_at).toISOString();
  r = await put(asA, { technician: "A sửa" }, { "X-QV-Base": base2 });
  r = await put(asB, { technician: "B sửa" }, { "X-QV-Base": base2 });
  check("STALE nêu đúng tên máy vừa lưu: \"Quầy 1\"", r.status === 409 && r.data.by === "Quầy 1" && /"Quầy 1"/.test(r.data.error), r.data);

  console.log("--- Đang sửa (presence) ---");
  const presence = require(path.join(BACKEND, "services", "presence.js"));
  const roomsOut = []; // [room, event, data]
  let onConn = null;
  const io = { on: (ev, fn) => ev === "connection" && (onConn = fn), to: (room) => ({ emit: (ev, d) => roomsOut.push([room, ev, d]) }) };
  presence.attach(io);
  const mk = (id, name) => {
    const h = {};
    const sock = { id, data: { deviceName: name }, handshake: { address: "1.2.3.4" }, rooms: new Set(), on: (ev, fn) => (h[ev] = fn), join: (r) => sock.rooms.add(r), leave: (r) => sock.rooms.delete(r), fire: (ev, p) => h[ev]?.(p) };
    onConn(sock);
    return sock;
  };
  const s1 = mk("s1", "Quầy 1");
  const s2 = mk("s2", "Quầy 2");
  const last = (key) => roomsOut.filter(([room, ev, d]) => ev === "edit:presence" && d.key === key).pop()?.[2];
  s1.fire("edit:start", { type: "repairs", id: 5 });
  s2.fire("edit:start", { type: "repairs", id: 5 });
  let p = last("repairs:5");
  check("2 máy mở cùng phiếu: báo cả 2 tên cho phòng edit:repairs:5", p && p.editors.map((x) => x.name).join() === "Quầy 1,Quầy 2" && s1.rooms.has("edit:repairs:5"), p);
  s2.fire("edit:start", { type: "quotations", id: 9 });
  check("1 máy mở thêm đơn khác: vẫn giữ phiếu cũ", presence.editorsOf("repairs:5").length === 2 && presence.editorsOf("quotations:9").length === 1);
  s1.fire("edit:stop", { type: "repairs", id: 5 });
  p = last("repairs:5");
  check("đóng form: còn lại Quầy 2", p.editors.length === 1 && p.editors[0].name === "Quầy 2", p);
  s2.fire("disconnect");
  check("mất kết nối: xóa hết", !presence.editorsOf("repairs:5").length && !presence.editorsOf("quotations:9").length);
  s1.fire("edit:start", { type: "hacker", id: "1" });
  s1.fire("edit:start", { type: "repairs", id: "1; DROP" });
  check("loại / id lạ: bỏ qua", !presence.editorsOf("hacker:1").length && s1.data.editKeys.size === 0, [...s1.data.editKeys]);
}

(async () => {
  let server;
  let code = 1;
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const log = console.log;
    console.log = () => {};
    try {
      await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true });
    } finally {
      console.log = log;
    }
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });
    const [[t]] = await pool.query(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema = ? AND table_name IN ('thong_bao', 'thong_bao_da_doc')",
      [DB],
    );
    check("đồng bộ cấu trúc tạo bảng thong_bao + thong_bao_da_doc", t.n === 2);

    const devices = require(path.join(BACKEND, "services", "devices.js"));
    devices._setConfigWriter(() => {});
    devices.setIo(fakeIo);
    require(path.join(BACKEND, "services", "notify.js")).setIo(fakeIo);
    const auth = require(path.join(BACKEND, "middlewares", "auth.js"));
    auth._setIpResolver((req) => req.get("x-test-ip") || "127.0.0.1");
    const app = express();
    app.use(express.json());
    app.use("/api", require(path.join(BACKEND, "services", "error-report.js")).track);
    app.post("/api/auth/register", auth.register);
    app.use("/api", auth.requireApiAuth);
    app.use("/api", require(path.join(BACKEND, "middlewares", "dedupe.js")).dedupe);
    app.use("/api/notifications", require(path.join(BACKEND, "routes", "notify.routes.js")));
    app.use("/api/telegram", require(path.join(BACKEND, "routes", "telegram.routes.js")));
    // Nghi trùng / ghi đè: middleware thật, phía sau là route giả (chỉ báo "đã qua")
    app.use("/api", require(path.join(BACKEND, "middlewares", "dup-guard.js")).dupGuard);
    app.use("/api", require(path.join(BACKEND, "middlewares", "stale-guard.js")).staleGuard);
    app.post(/^\/api\/(checkout|quotations|repairs|warranties|purchases|stock-counts|cashbook|products|customers)\/?$/, (req, res) => res.json({ ok: true, passed: true }));
    app.put(/^\/api\/repairs\/(\d+)(\/status)?$/, async (req, res) => {
      const [r] = await pool.query("UPDATE repair_tickets SET technician = ? WHERE id = ?", [req.body.technician ?? null, req.params[0]]);
      if (!r.affectedRows) return res.status(404).json({ error: "Không tìm thấy" });
      res.json({ ok: true });
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    PORT = server.address().port;
    console.log("Máy chủ test:", PORT);

    // 2 quầy đã duyệt (có mã chung)
    for (const [ip, uid, c, name] of [[A, "quay1-uid-0001", "a", "Quầy 1"], [B, "quay2-uid-0002", "b", "Quầy 2"]]) {
      const r = await call("POST", "/api/auth/register", { ip, body: { device_uid: uid, token: tok(c), name, shared_key: SHARED } });
      if (r.data.status !== "approved") throw new Error(`không duyệt được ${name}: ${JSON.stringify(r)}`);
    }

    await notifyTests();
    await botTests();
    await dupTests();
    await staleTests();

    check("lan-config.json THẬT không bị đổi", (fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null) === realConfigBefore);
    const fail = results.filter((r) => !r.ok).length;
    console.log(`\nĐỢT 3 TỔNG: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
    code = fail ? 1 : 0;
  } catch (e) {
    console.log("LỖI TEST:", e);
  } finally {
    server?.close();
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    console.log("Đã xoá database tạm");
    process.exit(code);
  }
})();
