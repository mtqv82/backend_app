// Mã in trên phiếu. Tiền tố đặt ở trang Cài đặt (store_settings.prefix_order / prefix_warranty).
//   Hóa đơn:       HD-000128   (tiền tố + số hóa đơn đủ 6 chữ số, xem invoiceCode ở src/js/utils/utils.js)
//   Phiếu bảo hành: BH051226-4821 (tiền tố + ngày ddmmyy + số ngẫu nhiên)
const db = require("../config/db");

const DEFAULT_PREFIX = { order: "HD", warranty: "BH" };
const PREFIX_RE = /^[A-Z0-9]{1,10}$/;

const cleanPrefix = (value, fallback) => {
  const s = String(value ?? "").trim().toUpperCase();
  return PREFIX_RE.test(s) ? s : fallback;
};

/** Tiền tố đang dùng; database cũ chưa có cột tiền tố thì dùng mặc định HD / BH */
async function getPrefixes() {
  try {
    const [[row]] = await db.query("SELECT prefix_order, prefix_warranty FROM store_settings WHERE id = 1");
    return {
      order: cleanPrefix(row?.prefix_order, DEFAULT_PREFIX.order),
      warranty: cleanPrefix(row?.prefix_warranty, DEFAULT_PREFIX.warranty),
    };
  } catch {
    return { ...DEFAULT_PREFIX };
  }
}

/**
 * Số hóa đơn từ mã khách đọc / gõ: "HD-000128", "hd000128", "#128", "128" -> 128.
 * Nhận tiền tố đang dùng và HD (mã in trước khi đổi tiền tố). Không phải mã hóa đơn -> 0.
 */
function invoiceIdFromCode(text, prefix = DEFAULT_PREFIX.order) {
  let s = String(text ?? "").trim().toUpperCase().replace(/^#/, "");
  for (const p of new Set([cleanPrefix(prefix, DEFAULT_PREFIX.order), DEFAULT_PREFIX.order])) {
    const rest = s.startsWith(p) ? s.slice(p.length) : "";
    if (/^-?\d+$/.test(rest)) {
      s = rest.replace(/^-/, "");
      break;
    }
  }
  // Tối đa 7 chữ số: dãy dài hơn là SĐT / serial, không phải số hóa đơn
  return /^\d{1,7}$/.test(s) ? Number(s) : 0;
}

module.exports = { DEFAULT_PREFIX, getPrefixes, invoiceIdFromCode };
