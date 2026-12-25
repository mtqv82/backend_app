// CHỐNG GỬI 2 LẦN (bấm đúp nút Lưu, mạng chậm bấm lại...) — làm ở máy chủ nên máy chưa cập nhật giao diện cũng được bảo vệ.
// Cùng 1 máy gửi lại ĐÚNG yêu cầu đó (cùng đường dẫn + cùng nội dung) khi:
//   - yêu cầu trước còn đang chạy  -> chờ nó xong rồi trả về đúng kết quả đó
//   - yêu cầu trước vừa thành công trong WINDOW_MS -> trả lại kết quả cũ, không tạo thêm đơn
// Yêu cầu trước bị lỗi thì lần sau chạy lại bình thường.
// Chỉ áp dụng cho các thao tác TẠO / XÓA đơn trong danh sách dưới (sửa 1 ô gửi lại 2 lần vẫn ra cùng kết quả nên không cần).
const crypto = require("crypto");

const WINDOW_MS = 10 * 1000;

const POST_PATHS = [
  /^\/products\/?$/, /^\/products\/import\/?$/, /^\/customers\/?$/, /^\/suppliers\/?$/,
  /^\/checkout\/?$/, /^\/checkout\/pay-debt\/?$/, /^\/debts\/pay\/?$/, /^\/invoices\/return\/?$/,
  /^\/purchases\/?$/, /^\/(purchases|suppliers)\/\d+\/pay\/?$/, /^\/purchases\/\d+\/cancel\/?$/, /^\/quotations\/?$/, /^\/repairs\/?$/, /^\/services\/?$/,
  /^\/stock-counts\/?$/, /^\/cashbook\/?$/, /^\/cashbook\/transfer\/?$/, /^\/cashbook\/count\/?$/,
  /^\/warranties\/?$/, /^\/video\/templates\/?$/, /^\/video\/templates\/\d+\/copy\/?$/, /^\/video\/projects\/?$/,
  /^\/notifications\/?$/,
];
const DELETE_PATHS = [
  /^\/(products|customers|suppliers|quotations|repairs|services|stock-counts|cashbook|warranties)\/\d+\/?$/,
  /^\/video\/(templates|projects)\/\d+\/?$/,
];

const entries = new Map(); // key -> { wait: Promise, done: { status, body } | null, timer }

function applies(req) {
  if (!req.is("application/json") && req.method === "POST") return false; // tải file (multipart) không dùng
  const list = req.method === "POST" ? POST_PATHS : req.method === "DELETE" ? DELETE_PATHS : null;
  return !!list && list.some((re) => re.test(req.path));
}

function keyOf(req) {
  const who = req.get("x-qv-auth") || String(req.socket?.remoteAddress || "");
  const body = crypto.createHash("sha1").update(JSON.stringify(req.body ?? {})).digest("hex");
  return `${who}|${req.method}|${req.path}|${body}`;
}

function replay(res, done) {
  res.locals.qvReplayed = true;
  res.set("X-QV-Replayed", "1");
  res.status(done.status).json(done.body);
}

async function dedupe(req, res, next) {
  if (!applies(req)) return next();
  const key = keyOf(req);
  const prev = entries.get(key);
  if (prev) {
    if (!prev.done) await prev.wait;
    if (prev.done?.body !== undefined) return replay(res, prev.done);
    return next(); // không bắt được kết quả lần trước -> chạy bình thường
  }

  let settle;
  const entry = { wait: new Promise((r) => (settle = r)), done: null, timer: null };
  entries.set(key, entry);

  let body;
  const json = res.json.bind(res);
  res.json = (b) => {
    body = b;
    return json(b);
  };
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    entry.done = { status: res.statusCode, body };
    settle();
    // Lỗi -> bỏ ngay để lần gửi sau chạy lại; thành công -> giữ WINDOW_MS
    if (res.statusCode >= 400 || body === undefined) entries.delete(key);
    else {
      entry.timer = setTimeout(() => entries.get(key) === entry && entries.delete(key), WINDOW_MS);
      entry.timer.unref?.();
    }
  };
  res.on("finish", finish);
  res.on("close", finish);
  next();
}

module.exports = { dedupe, WINDOW_MS };
