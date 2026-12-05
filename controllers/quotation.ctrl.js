// BÁO GIÁ / CẤU HÌNH BUILD PC
const db = require("../config/db");

const toInt = (v) => Math.max(0, Math.round(Number(v) || 0));

/** Làm sạch danh sách món + tính tiền phía máy chủ (không tin số client gửi) */
function normalize(body) {
  const items = (Array.isArray(body.items) ? body.items : [])
    .map((it) => ({
      slot: String(it.slot || "other").slice(0, 30),
      product_id: it.product_id ? Number(it.product_id) : null,
      sku: it.sku ? String(it.sku).slice(0, 50) : null,
      name: String(it.name || "").trim().slice(0, 255),
      category: it.category ? String(it.category).slice(0, 50) : null,
      warranty: it.warranty ? String(it.warranty).slice(0, 100) : "",
      qty: Math.max(1, Math.round(Number(it.qty) || 1)),
      price: toInt(it.price),
      cost: toInt(it.cost),
      custom: !it.product_id,
    }))
    .filter((it) => it.name);

  const subtotal = items.reduce((s, it) => s + it.qty * it.price, 0);
  const costTotal = items.reduce((s, it) => s + it.qty * it.cost, 0);
  const discount = Math.min(toInt(body.discount), subtotal);
  const vat = Math.min(Math.max(Number(body.vat_percent) || 0, 0), 100);
  const total = Math.round((subtotal - discount) * (1 + vat / 100));

  return {
    title: String(body.title || "").trim().slice(0, 255) || null,
    customer_id: body.customer_id ? Number(body.customer_id) : null,
    customer_name: String(body.customer_name || "").trim().slice(0, 150) || null,
    customer_phone: String(body.customer_phone || "").trim().slice(0, 20) || null,
    price_mode: body.price_mode === "dealer" ? "dealer" : "retail",
    items,
    subtotal,
    discount,
    vat_percent: vat,
    total,
    cost_total: costTotal,
    note: String(body.note || "").trim() || null,
    status: ["Mới", "Đã gửi khách", "Đã chốt", "Hủy"].includes(body.status) ? body.status : "Mới",
  };
}

function parseRow(r) {
  let items = [];
  try {
    items = JSON.parse(r.items || "[]");
  } catch {}
  return { ...r, items };
}

async function nextCode(conn) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const prefix = `BG-${String(d.getFullYear()).slice(-2)}${p(d.getMonth() + 1)}${p(d.getDate())}-`;
  const [[row]] = await conn.query(
    "SELECT code FROM quotations WHERE code LIKE ? ORDER BY code DESC LIMIT 1",
    [prefix + "%"],
  );
  const n = row ? Number(row.code.slice(prefix.length)) + 1 : 1;
  return prefix + String(n).padStart(3, "0");
}

exports.list = async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const where = [];
    const params = [];
    if (q) {
      where.push("(code LIKE ? OR title LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ?)");
      params.push(...Array(4).fill(`%${q}%`));
    }
    if (req.query.status) {
      where.push("status = ?");
      params.push(req.query.status);
    }
    const [rows] = await db.query(
      `SELECT id, code, title, customer_id, customer_name, customer_phone, price_mode, subtotal, discount,
              vat_percent, total, cost_total, note, status, created_at, updated_at,
              JSON_LENGTH(items) AS item_count
       FROM quotations ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY created_at DESC LIMIT 300`,
      params,
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.get = async (req, res) => {
  try {
    const [[row]] = await db.query("SELECT * FROM quotations WHERE id = ?", [req.params.id]);
    if (!row) return res.status(404).json({ error: "Không tìm thấy báo giá" });
    res.json(parseRow(row));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.create = async (req, res) => {
  const data = normalize(req.body);
  if (!data.items.length) return res.status(400).json({ error: "Báo giá chưa có món nào" });
  // Thử lại nếu 2 máy cùng lấy 1 mã
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const code = await nextCode(db);
      const [r] = await db.query(
        `INSERT INTO quotations (code, title, customer_id, customer_name, customer_phone, price_mode, items,
           subtotal, discount, vat_percent, total, cost_total, note, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [code, data.title, data.customer_id, data.customer_name, data.customer_phone, data.price_mode,
          JSON.stringify(data.items), data.subtotal, data.discount, data.vat_percent, data.total,
          data.cost_total, data.note, data.status],
      );
      const [[row]] = await db.query("SELECT * FROM quotations WHERE id = ?", [r.insertId]);
      return res.json({ message: `Đã lưu báo giá ${code}`, data: parseRow(row) });
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY" && attempt < 2) continue;
      return res.status(500).json({ error: err.message });
    }
  }
};

exports.update = async (req, res) => {
  try {
    const [[old]] = await db.query("SELECT id FROM quotations WHERE id = ?", [req.params.id]);
    if (!old) return res.status(404).json({ error: "Không tìm thấy báo giá" });

    // Chỉ đổi trạng thái
    if (req.body.items === undefined && req.body.status !== undefined) {
      const st = ["Mới", "Đã gửi khách", "Đã chốt", "Hủy"].includes(req.body.status) ? req.body.status : "Mới";
      await db.query("UPDATE quotations SET status = ? WHERE id = ?", [st, req.params.id]);
    } else {
      const data = normalize(req.body);
      if (!data.items.length) return res.status(400).json({ error: "Báo giá chưa có món nào" });
      await db.query(
        `UPDATE quotations SET title=?, customer_id=?, customer_name=?, customer_phone=?, price_mode=?, items=?,
           subtotal=?, discount=?, vat_percent=?, total=?, cost_total=?, note=?, status=? WHERE id=?`,
        [data.title, data.customer_id, data.customer_name, data.customer_phone, data.price_mode,
          JSON.stringify(data.items), data.subtotal, data.discount, data.vat_percent, data.total,
          data.cost_total, data.note, data.status, req.params.id],
      );
    }
    const [[row]] = await db.query("SELECT * FROM quotations WHERE id = ?", [req.params.id]);
    res.json({ message: `Đã cập nhật ${row.code}`, data: parseRow(row) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.remove = async (req, res) => {
  try {
    const [r] = await db.query("DELETE FROM quotations WHERE id = ?", [req.params.id]);
    if (!r.affectedRows) return res.status(404).json({ error: "Không tìm thấy báo giá" });
    res.json({ message: "Đã xóa báo giá" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
