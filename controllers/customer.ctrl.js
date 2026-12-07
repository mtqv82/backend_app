const db = require("../config/db");

exports.getCustomers = async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT
        c.*,
        COUNT(i.id) AS order_count,
        COALESCE(SUM(i.final_total), 0) AS total_spent,
        COALESCE(SUM(i.debt_amount), 0) AS total_debt,
        MAX(i.created_at) AS last_order_at
      FROM customers c
      LEFT JOIN invoices i ON i.customer_id = c.id
      GROUP BY c.id
      ORDER BY c.id DESC
    `);
    res.json(rows);
  } catch (err) {
    console.error("LỖI LẤY DANH SÁCH KHÁCH HÀNG:", err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.updateCustomerField = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { id } = req.params; // Lấy ID của khách hàng
    const { field, value } = req.body;

    // 1. Chặn bảo mật: Chỉ cho phép cập nhật đúng các cột này
    const allowedFields = ["name", "phone", "address", "type", "note"];
    if (!allowedFields.includes(field)) {
      return res.status(400).json({ error: "Trường dữ liệu không được phép chỉnh sửa!" });
    }

    // Hồ sơ chung "Khách lẻ" (KH-LE) gắn với mọi hóa đơn khách vãng lai: sửa ở đây sẽ ghi đè
    // tên/SĐT/địa chỉ lên TẤT CẢ các hóa đơn đó (bước đồng bộ bên dưới) -> không cho sửa.
    const [[cus]] = await connection.query("SELECT customer_code FROM customers WHERE id = ?", [id]);
    if (!cus) {
      return res.status(404).json({ error: "Không tìm thấy khách hàng." });
    }
    if (cus.customer_code === "KH-LE") {
      return res.status(400).json({
        error: "Đây là hồ sơ chung cho khách vãng lai, không sửa được. Muốn sửa tên/SĐT thì sửa trên từng hóa đơn.",
      });
    }

    await connection.beginTransaction();

    // 2. Xử lý đặc biệt cho Số điện thoại (chống lỗi Duplicate NULL/rỗng như lúc thanh toán)
    let finalValue = value;
    if (field === "phone" && String(value ?? "").trim() === "") {
      finalValue = null;
    }

    // 3. Cập nhật thông tin trong bảng Danh bạ Khách hàng (customers)
    await connection.query(
      `UPDATE customers SET ${field} = ? WHERE id = ?`,
      [finalValue, id]
    );

    // 4. ĐỒNG BỘ SANG BẢNG HÓA ĐƠN (invoices)
    // Bản đồ ánh xạ: Tên cột ở bảng customers -> Tên cột tương ứng ở bảng invoices
    const syncFields = {
      "name": "customer_name",
      "phone": "customer_phone",
      "address": "customer_address"
    };

    if (syncFields[field]) {
      const invoiceColumnName = syncFields[field];

      await connection.query(
        `UPDATE invoices SET ${invoiceColumnName} = ? WHERE customer_id = ?`,
        [finalValue, id]
      );
    }

    await connection.commit();
    res.json({ success: true, message: "Cập nhật và đồng bộ lịch sử thành công!" });

  } catch (err) {
    await connection.rollback();
    console.error("LỖI CẬP NHẬT KHÁCH HÀNG:", err.message);

    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ error: "Số điện thoại này đã được sử dụng cho một khách hàng khác!" });
    }

    res.status(500).json({ error: err.message });
  } finally {
    connection.release();
  }
};
exports.deleteCustomer = async (req, res) => {
  try {
    await db.query("DELETE FROM customers WHERE id=?", [req.params.id]);
    res.json({ message: "Đã xóa khách hàng" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.addCustomer = async (req, res) => {
  try {
    const { customer_code, name, phone, type, address, note } = req.body;

    let code = customer_code;
    if (!code || code.trim() === "") {
      code = "KH" + Math.floor(Date.now() % 100000);
    }

    // Không có SĐT thì để NULL (UNIQUE cho phép nhiều NULL, còn chuỗi rỗng thì khách thứ 2 bị báo trùng)
    const cleanPhone = String(phone ?? "").trim() || null;
    const [result] = await db.query(
      `INSERT INTO customers (customer_code, name, phone, type, address, note) VALUES (?, ?, ?, ?, ?, ?)`,
      [code, name, cleanPhone, type || "Khách lẻ", address, note],
    );
    res.json({ id: result.insertId, message: "Đã thêm khách hàng" });
  } catch (err) {
    console.error("LỖI THÊM KHÁCH HÀNG:", err.message);
    if (err.code === "ER_DUP_ENTRY") {
      if (err.message.includes("phone"))
        return res.status(400).json({ error: "Số điện thoại này đã tồn tại!" });
      if (err.message.includes("customer_code"))
        return res.status(400).json({ error: "Mã khách hàng này đã tồn tại!" });
    }
    res.status(500).json({ error: err.message });
  }
};
