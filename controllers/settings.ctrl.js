const db = require("../config/db");

// Các ô trang Cài đặt được lưu (cột trong bảng store_settings, dòng id = 1).
// Mỗi ô: max = số ký tự tối đa, hoặc kiểu riêng (paper / prefix / int).
const FIELDS = {
  name: { max: 255, label: "Tên cửa hàng" },
  slogan: { max: 255, label: "Slogan" },
  address: { max: 255, label: "Địa chỉ" },
  tax_code: { max: 50, label: "Mã số thuế" },
  phoneSales: { max: 255, label: "SĐT kinh doanh" },
  phoneWarranty: { max: 255, label: "SĐT bảo hành" },
  fanpage: { max: 255, label: "Fanpage" },
  facebook: { max: 255, label: "Facebook" },
  website: { max: 255, label: "Website" },
  paper_size: { type: "paper", label: "Khổ giấy in hóa đơn" },
  prefix_order: { type: "prefix", label: "Tiền tố hóa đơn", fallback: "HD" },
  prefix_warranty: { type: "prefix", label: "Tiền tố phiếu bảo hành", fallback: "BH" },
  low_stock_limit: { type: "int", min: 0, max: 1000, label: "Mức cảnh báo tồn kho", fallback: 3 },
  footer_note: { max: 255, label: "Lời cảm ơn" },
  warranty_terms: { max: 5000, label: "Điều khoản bảo hành" },
};
const PAPER_SIZES = ["A5", "A4"];

/** Kiểm tra + chuẩn hóa 1 ô. Trả về { value } hoặc { error } */
function readField(key, raw) {
  const f = FIELDS[key];
  if (f.type === "int") {
    const n = Number(String(raw ?? "").trim() === "" ? f.fallback : raw);
    if (!Number.isInteger(n) || n < f.min || n > f.max) {
      return { error: `${f.label} phải là số nguyên từ ${f.min} đến ${f.max}` };
    }
    return { value: n };
  }
  let s = String(raw ?? "").trim();
  if (f.type === "paper") {
    s = s.toUpperCase() || "A5";
    return PAPER_SIZES.includes(s) ? { value: s } : { error: `${f.label} chỉ nhận ${PAPER_SIZES.join(", ")}` };
  }
  if (f.type === "prefix") {
    s = s.toUpperCase() || f.fallback;
    return /^[A-Z0-9]{1,10}$/.test(s)
      ? { value: s }
      : { error: `${f.label} chỉ gồm chữ không dấu và số, tối đa 10 ký tự` };
  }
  if (s.length > f.max) return { error: `${f.label} dài quá ${f.max} ký tự` };
  return { value: s };
}

exports.getSettings = async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM store_settings WHERE id = 1");
    res.json(rows[0] || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Chỉ cập nhật các ô có gửi lên (ô không gửi giữ nguyên)
exports.updateSettings = async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const sets = [];
    const values = [];
    const errors = [];
    for (const key of Object.keys(FIELDS)) {
      if (!(key in body)) continue;
      const r = readField(key, body[key]);
      if (r.error) errors.push(r.error);
      else {
        sets.push(`\`${key}\` = ?`);
        values.push(r.value);
      }
    }
    if ("name" in body && !String(body.name ?? "").trim()) errors.unshift("Chưa nhập tên cửa hàng");
    if (errors.length) return res.status(400).json({ error: errors.join(". "), errors });
    if (!sets.length) return res.status(400).json({ error: "Không có thông tin nào để lưu" });

    // Database mới chưa có dòng cấu hình -> tạo rồi mới cập nhật
    await db.query("INSERT IGNORE INTO store_settings (id) VALUES (1)");
    await db.query(`UPDATE store_settings SET ${sets.join(", ")} WHERE id = 1`, values);
    const [[saved]] = await db.query("SELECT * FROM store_settings WHERE id = 1");
    res.json({ success: true, message: "Đã lưu cấu hình", settings: saved });
  } catch (err) {
    // Database chưa có cột mới (chưa đồng bộ cấu trúc) -> nói rõ cách sửa
    if (err.code === "ER_BAD_FIELD_ERROR") {
      return res.status(500).json({
        error: `Database thiếu cột (${err.sqlMessage}). Khởi động lại máy chủ để tự cập nhật cấu trúc database.`,
      });
    }
    res.status(500).json({ error: err.message });
  }
};
