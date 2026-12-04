// Đọc thời hạn bảo hành dạng chữ: "24 Tháng", "12T", "1 năm", "7 ngày", "Không BH"
// Trả về { months, days } hoặc null nếu không bảo hành / không đọc được
function parseWarrantyTerm(text) {
  const s = String(text || "")
    .toLowerCase()
    .normalize("NFC")
    .trim();
  if (!s || /không|ko\b|khong|none|^0/.test(s)) return null;
  const m = s.match(/(\d+(?:[.,]\d+)?)\s*(ngày|ngay|năm|nam|tháng|thang|th|n|y|t|m|d)?/);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  if (!n) return null;
  const unit = m[2] || "t";
  if (/^(năm|nam|n|y)$/.test(unit)) return { months: Math.round(n * 12), days: 0 };
  if (/^(ngày|ngay|d)$/.test(unit)) return { months: 0, days: Math.round(n) };
  return { months: Math.round(n), days: 0 };
}

/** Ngày hết hạn = ngày bán + thời hạn */
function warrantyExpiry(saleDate, text) {
  const term = parseWarrantyTerm(text);
  if (!term) return null;
  const d = new Date(saleDate);
  if (isNaN(d)) return null;
  const e = new Date(d);
  if (term.months) e.setMonth(e.getMonth() + term.months);
  if (term.days) e.setDate(e.getDate() + term.days);
  e.setHours(23, 59, 59, 0);
  return e;
}

module.exports = { parseWarrantyTerm, warrantyExpiry };
