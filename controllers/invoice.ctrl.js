const db = require("../config/db");

exports.getInvoices = async (req, res) => {
  try {
    const { fromDate, toDate, keyword } = req.query;

    let sql = `
      SELECT 
        i.id AS invoice_id,
        i.customer_name,
        i.customer_phone,
        i.customer_address,
        i.sub_total,
        i.discount,
        i.vat_amount,
        i.final_total,
        i.note AS invoice_note,
        i.created_at,
        d.id AS detail_id,
        d.product_sku,
        d.product_name,
        d.qty,
        d.price,
        d.cost_price,
        d.warranty,
        d.serials,
        COALESCE(p.category, 'Linh kiện') AS category
      FROM invoices i
      LEFT JOIN invoice_details d ON i.id = d.invoice_id
      LEFT JOIN products p ON d.product_sku = p.sku
      WHERE 1=1
    `;

    const params = [];

    if (fromDate) {
      sql += ` AND DATE(i.created_at) >= ?`;
      params.push(fromDate);
    }

    if (toDate) {
      sql += ` AND DATE(i.created_at) <= ?`;
      params.push(toDate);
    }

    if (keyword && keyword.trim() !== "") {
      const kw = `%${keyword.trim()}%`;
      sql += ` AND (
        i.customer_name LIKE ? OR 
        i.customer_phone LIKE ? OR 
        d.product_name LIKE ? OR 
        d.product_sku LIKE ? OR 
        d.serials LIKE ? OR
        CAST(i.id AS CHAR) LIKE ?
      )`;
      params.push(kw, kw, kw, kw, kw, kw);
    }

    sql += `ORDER BY i.created_at DESC, i.id DESC, d.id ASC`;

    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    console.error("LỖI LẤY LỊCH SỬ HÓA ĐƠN:", err.message);
    res.status(500).json({ error: err.message });
  }
};

exports.getInvoiceDetailById = async (req, res) => {
  try {
    const sql = `
      SELECT 
        i.*, 
        d.id AS detail_id, d.product_sku, d.product_name, d.qty, d.price, d.cost_price, d.warranty, d.serials, 
        p.category 
      FROM invoices i
      LEFT JOIN invoice_details d ON i.id = d.invoice_id
      LEFT JOIN products p ON d.product_sku = p.sku
      WHERE i.id = ? 
    `;
    const [rows] = await db.query(sql, [req.params.id]);
    res.json(rows);
  } catch (err) {
    console.error("LỖI LẤY CHI TIẾT HÓA ĐƠN THEO ID:", err.message);
    res.status(500).json({ error: "Lỗi kết nối máy chủ khi lấy chi tiết đơn" });
  }
};

exports.getCustomerHistory = async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone || phone.trim() === "" || phone === "null") return res.json([]);

    const sql = `
      SELECT 
        i.id, 
        i.final_total, 
        i.debt_amount, 
        i.created_at,
        i.note,
        d.product_sku,
        d.product_name,
        d.qty,
        d.price,
        d.serials
      FROM invoices i 
      LEFT JOIN invoice_details d ON i.id = d.invoice_id
      WHERE i.customer_phone = ? 
      ORDER BY i.created_at DESC
    `;
    const [rows] = await db.query(sql, [phone]);

    const invoiceMap = {};
    const formattedRows = [];

    rows.forEach((row) => {
      if (!invoiceMap[row.id]) {
        invoiceMap[row.id] = {
          id: row.id,
          final_total: row.final_total,
          debt_amount: row.debt_amount,
          created_at: row.created_at,
          note: row.note,
          items_list: "",
          raw_items: [],
        };
        formattedRows.push(invoiceMap[row.id]);
      }

      if (row.product_sku) {
        let parsedSerials = [];
        if (typeof row.serials === "string") {
          try {
            parsedSerials = JSON.parse(row.serials);
          } catch (e) {
            parsedSerials = [];
          }
        } else if (Array.isArray(row.serials)) {
          parsedSerials = row.serials;
        }

        invoiceMap[row.id].raw_items.push({
          sku: row.product_sku,
          name: row.product_name,
          qty: row.qty,
          price: row.price,
          serials: parsedSerials,
        });
      }
    });

    formattedRows.forEach((inv) => {
      if (inv.raw_items.length > 0) {
        inv.items_list = inv.raw_items
          .map((item) => `- ${item.qty}x ${item.name}`)
          .join("\n");
      }
    });

    res.json(formattedRows);
  } catch (err) {
    console.error("LỖI LẤY LỊCH SỬ:", err.message);
    res.status(500).json({ error: err.message });
  }
};
exports.returnInvoiceItems = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const { invoiceId, itemsToReturn } = req.body;

    if (!itemsToReturn || itemsToReturn.length === 0) {
      throw new Error("Không có sản phẩm nào để trả.");
    }

    let totalRefund = 0;
    const today = new Date().toLocaleDateString("vi-VN");

    for (let item of itemsToReturn) {
      if (item.qty <= 0) throw new Error("Số lượng trả phải lớn hơn 0!");

      const [invDetails] = await conn.query(
        "SELECT qty, price FROM invoice_details WHERE invoice_id = ? AND product_sku = ?",
        [invoiceId, item.sku],
      );

      if (invDetails.length === 0) {
        throw new Error(
          `Sản phẩm ${item.sku} không tồn tại trong hóa đơn này!`,
        );
      }

      const boughtQty = invDetails[0].qty;
      const originalPrice = invDetails[0].price;

      if (item.qty > boughtQty) {
        throw new Error(
          `Số lượng trả (${item.qty}) lớn hơn số lượng đã mua (${boughtQty})!`,
        );
      }

      await conn.query("UPDATE products SET stock = stock + ? WHERE sku = ?", [
        item.qty,
        item.sku,
      ]);

      if (item.serials && item.serials.length > 0) {
        await conn.query(
          "UPDATE product_serials SET status = 'IN_STOCK', invoice_id = NULL WHERE serial_number IN (?) AND product_sku = ?",
          [item.serials, item.sku],
        );
      }

      const remainingQty = boughtQty - item.qty;
      let queryUpdateName = "";

      if (remainingQty === 0) {
        queryUpdateName = `CONCAT('<strike>', product_name, '</strike> <br><span style="color: #e74c3c; font-size: 12px; font-style: italic;">(Đã trả ngày ${today})</span>')`;
      } else {
        queryUpdateName = `CONCAT(product_name, ' <br><span style="color: #e74c3c; font-size: 12px; font-style: italic;">(Đã trả ${item.qty} cái ngày ${today})</span>')`;
      }

      await conn.query(
        `UPDATE invoice_details 
         SET qty = ?, 
             product_name = ${queryUpdateName} 
         WHERE invoice_id = ? AND product_sku = ?`,
        [remainingQty, invoiceId, item.sku],
      );

      totalRefund += originalPrice * item.qty;
    }

    const returnedItemNames = itemsToReturn
      .map((item) => `${item.name} (x${item.qty})`)
      .join(", ");

    await conn.query(
      `
      UPDATE invoices
      SET final_total = final_total - ?,
          note = CONCAT(IFNULL(note, ''), ' | Đã nhận trả: ', ?)
      WHERE id = ?
    `,
      [totalRefund, returnedItemNames, invoiceId],
    );

    await conn.commit();
    res.json({
      success: true,
      message: `Trả hàng thành công! Cần hoàn lại cho khách: ${totalRefund.toLocaleString("vi-VN")} đ`,
    });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message, success: false });
  } finally {
    conn.release();
  }
};
