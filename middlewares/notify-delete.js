// BÁO TELEGRAM + CHUÔNG KHI CÓ MÁY XÓA DỮ LIỆU (DELETE /api/<loại>/<id> thành công).
// Đọc dòng sắp xóa trước để tin nhắn ghi được tên / mã.
const db = require("../config/db");

const KINDS = {
  products: ["products", "sản phẩm"],
  customers: ["customers", "khách hàng"],
  suppliers: ["suppliers", "nhà cung cấp"],
  quotations: ["quotations", "báo giá"],
  repairs: ["repair_tickets", "phiếu sửa chữa"],
  services: ["services", "dịch vụ"],
  "stock-counts": ["stock_counts", "phiếu kiểm kê"],
  cashbook: ["cash_entries", "phiếu thu chi"],
  warranties: ["warranties", "phiếu bảo hành"],
};
const RE = /^\/([a-z-]+)\/(\d+)\/?$/;

async function notifyDelete(req, res, next) {
  if (req.method !== "DELETE") return next();
  const m = req.path.match(RE);
  const kind = m && KINDS[m[1]];
  if (!kind) return next();
  let row = null;
  try {
    [[row]] = await db.query(`SELECT * FROM ${kind[0]} WHERE id = ?`, [Number(m[2])]);
  } catch {}
  res.on("finish", () => {
    if (res.statusCode >= 400 || res.locals.qvReplayed || !row) return;
    const label = [row.code, row.ticket_code, row.sku, row.name, row.customer_name, row.category, row.amount && `${Number(row.amount).toLocaleString("vi-VN")}đ`]
      .filter(Boolean)
      .join(" · ");
    require("../services/notify").activity(req, { type: "xoa", title: `🗑️ Xóa ${kind[1]}`, body: label || `ID ${m[2]}` });
  });
  next();
}

module.exports = { notifyDelete };
