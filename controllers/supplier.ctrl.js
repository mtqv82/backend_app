const db = require("../config/db");

// Danh sách NCC kèm tổng nhập / còn nợ (chỉ tính phiếu chưa hủy)
exports.getSuppliers = async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT s.*,
        COUNT(po.id) AS po_count,
        COALESCE(SUM(po.total_amount), 0) AS total_purchased,
        COALESCE(SUM(po.debt_amount), 0) AS total_debt,
        MAX(po.created_at) AS last_purchase_at
      FROM suppliers s
      LEFT JOIN purchase_orders po ON po.supplier_id = s.id AND po.status = 'COMPLETED'
      GROUP BY s.id
      ORDER BY s.name`);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.addSupplier = async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return res.status(400).json({ error: "Chưa nhập tên nhà cung cấp." });
    const [r] = await db.query(
      "INSERT INTO suppliers (name, phone, address, note) VALUES (?, ?, ?, ?)",
      [name, String(req.body.phone || "").trim() || null, req.body.address || null, req.body.note || null],
    );
    res.json({ id: r.insertId, message: "Đã thêm nhà cung cấp" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(400).json({ error: "Tên nhà cung cấp này đã có." });
    res.status(500).json({ error: err.message });
  }
};

exports.updateSupplierField = async (req, res) => {
  try {
    const { field, value } = req.body;
    if (!["name", "phone", "address", "note"].includes(field)) {
      return res.status(400).json({ error: "Cột không hợp lệ!" });
    }
    const v = String(value ?? "").trim();
    if (field === "name" && !v) return res.status(400).json({ error: "Tên không được để trống." });
    await db.query(`UPDATE suppliers SET ${field} = ? WHERE id = ?`, [v || null, req.params.id]);
    res.json({ message: "Đã cập nhật" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(400).json({ error: "Tên nhà cung cấp này đã có." });
    res.status(500).json({ error: err.message });
  }
};

exports.deleteSupplier = async (req, res) => {
  try {
    await db.query("DELETE FROM suppliers WHERE id = ?", [req.params.id]);
    res.json({ message: "Đã xóa nhà cung cấp" });
  } catch (err) {
    if (err.code === "ER_ROW_IS_REFERENCED_2" || err.errno === 1451) {
      return res.status(400).json({ error: "Nhà cung cấp đã có phiếu nhập, không thể xóa (để giữ lịch sử)." });
    }
    res.status(500).json({ error: err.message });
  }
};
