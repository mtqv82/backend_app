// KHÔNG GHI ĐÈ ÂM THẦM: 2 máy cùng mở sửa 1 đơn, máy lưu sau bị hỏi lại thay vì xóa mất phần máy trước vừa sửa.
// - Giao diện (src/js/api/config.js) nhớ updated_at của đơn lúc tải, gửi kèm header X-QV-Base khi lưu (PUT /api/<loại>/<id>).
// - updated_at trong database khác X-QV-Base -> 409 { code: "STALE" } kèm máy nào sửa lúc mấy giờ.
//   Người dùng chọn "Vẫn lưu đè" -> gửi lại kèm X-QV-Force-Stale: 1.
// - Không có X-QV-Base (máy chưa cập nhật, gọi từ chỗ khác): làm như cũ.
const db = require("../config/db");

const TABLES = { products: "products", quotations: "quotations", services: "services", repairs: "repair_tickets", cashbook: "cash_entries", warranties: "warranties" };
const RE = /^\/(products|quotations|services|repairs|cashbook|warranties)\/(\d+)\/?$/;
const lastEditor = new Map(); // "loại:id" -> { name, at }
const p2 = (n) => String(n).padStart(2, "0");
const hm = (d) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const sec = (t) => Math.floor(t / 1000);
const who = (req) => req.qvDevice?.name || String(req.socket?.remoteAddress || "?").replace(/^::ffff:/, "");

async function staleGuard(req, res, next) {
  if (req.method !== "PUT") return next();
  const m = req.path.match(RE);
  if (!m) return next();
  const key = `${m[1]}:${m[2]}`;
  // Lưu xong (dù có kiểm tra hay không): nhớ máy vừa sửa để báo cho máy sau
  res.on("finish", () => {
    if (res.statusCode < 400) lastEditor.set(key, { name: who(req), at: new Date() });
    if (lastEditor.size > 2000) lastEditor.delete(lastEditor.keys().next().value);
  });
  const base = Date.parse(req.get("x-qv-base") || "");
  if (!Number.isFinite(base) || req.get("x-qv-force-stale") === "1") return next();
  try {
    const [[row]] = await db.query(`SELECT updated_at FROM ${TABLES[m[1]]} WHERE id = ?`, [Number(m[2])]);
    if (!row?.updated_at) return next(); // không có / chưa từng sửa: để controller xử lý
    const cur = new Date(row.updated_at);
    if (sec(cur.getTime()) === sec(base)) return next();
    const ed = lastEditor.get(key);
    const by = ed && Math.abs(ed.at - cur) < 5000 ? ed.name : null;
    res.locals.qvNoReport = true;
    return res.status(409).json({
      ok: false,
      code: "STALE",
      error: `Đơn này vừa được ${by ? `"${by}"` : "máy khác"} sửa lúc ${hm(cur)}, sau khi bạn mở ra. Lưu bây giờ sẽ ghi đè phần họ vừa sửa.`,
      by,
      updated_at: cur.toISOString(),
    });
  } catch (e) {
    console.warn(`[Ghi đè] Bỏ qua kiểm tra ${key}: ${e.message}`);
    return next();
  }
}

module.exports = { staleGuard, TABLES };
