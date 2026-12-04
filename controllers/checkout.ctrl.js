const db = require("../config/db");
const { logMovement } = require("../services/stock");

exports.processCheckout = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { customer = {}, totals = {}, cart = [] } = req.body || {};

    if (!Array.isArray(cart) || cart.length === 0) {
      return res
        .status(400)
        .json({ error: "Giỏ hàng trống, không thể thanh toán." });
    }

    const rawName = (customer.cusName || "").trim();
    const cusName = rawName || "Khách lẻ";
    const cusPhone = (customer.cusPhone || "").trim();
    const cusAddress = (customer.cusAddress || "").trim();
    const cusType = (customer.cusType || customer.customerType || "Khách lẻ").trim();

    const subTotal = Number(totals.subTotal) || 0;
    const discount = Number(totals.discount) || 0;
    const vatAmount = Number(totals.vatAmount) || 0;
    const finalTotal = Number(totals.finalTotal) || 0;
    const note = totals.note || "";

    const paymentMethod = (
      totals.paymentMethod ||
      req.body.paymentMethod ||
      "Tiền mặt"
    ).trim();

    const isDebt = paymentMethod.toLowerCase().includes("nợ");
    let debtAmount = 0;
    if (isDebt) {
      const paid = totals.amountPaid !== undefined ? Number(totals.amountPaid) : 0;
      debtAmount = Math.max(0, finalTotal - paid);
    }

    await connection.beginTransaction();

    let customerId = null;

    if (cusPhone) {
      const [existing] = await connection.query(
        `SELECT id FROM customers WHERE phone = ? LIMIT 1`,
        [cusPhone]
      );

      if (existing.length > 0) {
        customerId = existing[0].id;
        await connection.query(
          `UPDATE customers
           SET name = COALESCE(NULLIF(?, ''), name),
               address = COALESCE(NULLIF(?, ''), address),
               type = COALESCE(NULLIF(?, ''), type)
           WHERE id = ?`,
          [rawName, cusAddress, cusType, customerId]
        );
      } else {
        const code =
          "KH" + String(Date.now()).slice(-6) + Math.floor(Math.random() * 10);
        const [cusRes] = await connection.query(
          `INSERT INTO customers (customer_code, name, phone, address, type)
           VALUES (?, ?, ?, ?, ?)`,
          [code, cusName, cusPhone, cusAddress, cusType]
        );
        customerId = cusRes.insertId;
      }
    } else if (cusType !== "Khách lẻ" && rawName) {
      const code =
        "KH" + String(Date.now()).slice(-6) + Math.floor(Math.random() * 10);
      const [cusRes] = await connection.query(
        `INSERT INTO customers (customer_code, name, phone, address, type)
         VALUES (?, ?, NULL, ?, ?)`,
        [code, cusName, cusAddress, cusType]
      );
      customerId = cusRes.insertId;
    } else {
      const [walkIn] = await connection.query(
        `SELECT id FROM customers WHERE customer_code = 'KH-LE' LIMIT 1`
      );

      if (walkIn.length > 0) {
        customerId = walkIn[0].id;
      } else {
        const [cusRes] = await connection.query(
          `INSERT INTO customers (customer_code, name, phone, address, type)
           VALUES ('KH-LE', 'Khách lẻ', NULL, '', 'Khách lẻ')`
        );
        customerId = cusRes.insertId;
      }
    }

    if (!customerId) {
      throw new Error("Không thể khởi tạo ID khách hàng.");
    }

    const [invResult] = await connection.query(
      `INSERT INTO invoices (
        customer_id, customer_name, customer_phone, customer_address,
        sub_total, discount, vat_amount, final_total,
        payment_method, debt_amount, invoice_note, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        customerId,
        cusName,
        cusPhone,
        cusAddress,
        subTotal,
        discount,
        vatAmount,
        finalTotal,
        paymentMethod,
        debtAmount,
        note,
      ]
    );
    const invoiceId = invResult.insertId;

    for (const item of cart) {
      const qty = Number(item.qty) || 0;
      const price = Number(item.price) || 0;
      const warranty = item.warranty || "";
      const serialNote = (item.serial_note || "").trim();

      if (!item.sku || qty <= 0) {
        throw new Error(
          `Dữ liệu sản phẩm không hợp lệ (${item.name || "không tên"}).`
        );
      }

      const [updateProduct] = await connection.query(
        `UPDATE products SET stock = stock - ? WHERE sku = ? AND stock >= ?`,
        [qty, item.sku, qty]
      );

      if (updateProduct.affectedRows === 0) {
        throw new Error(
          `Sản phẩm [${item.sku}] ${item.name} không đủ số lượng tồn kho!`
        );
      }

      // Giá vốn lấy từ kho tại thời điểm bán (không tin giá trị gửi từ giao diện)
      const [[prodCost]] = await connection.query(
        `SELECT cost_price FROM products WHERE sku = ?`,
        [item.sku]
      );
      const cost = Number(prodCost?.cost_price) || 0;

      if (serialNote) {
        const serialArray = serialNote
          .split(/[\n,;]+/)
          .map((s) => s.trim())
          .filter(Boolean);

        if (serialArray.length > 0) {
          const [updateSerials] = await connection.query(
            `UPDATE product_serials
             SET status = 'SOLD', invoice_id = ?
             WHERE product_sku = ? AND status = 'IN_STOCK' AND serial_number IN (?)`,
            [invoiceId, item.sku, serialArray]
          );

          if (updateSerials.affectedRows !== serialArray.length) {
            throw new Error(
              `Một hoặc nhiều Serial của [${item.sku}] không tồn tại hoặc không còn ở trạng thái IN_STOCK.`
            );
          }
        }
      }

      await connection.query(
        `INSERT INTO invoice_details (invoice_id, product_sku, product_name, qty, price, cost_price, warranty, serials)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          invoiceId,
          item.sku,
          item.name,
          qty,
          price,
          cost,
          warranty,
          serialNote,
        ]
      );
      await logMovement(connection, {
        sku: item.sku, change: -qty, type: "SALE", refType: "invoice", refId: invoiceId, note: cusName,
      });
    }

    await connection.commit();
    res.json({
      success: true,
      message: "Thanh toán thành công",
      invoiceId,
      customerId,
      paymentMethod,
      debtAmount,
    });
  } catch (err) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error(err.message);
    res.status(500).json({ error: err.message });
  } finally {
    connection.release();
  }
};
exports.payDebt = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { invoiceId, amountPaid, paymentMethod = "Tiền mặt", note = "" } = req.body || {};

    if (!invoiceId || !amountPaid || Number(amountPaid) <= 0) {
      return res.status(400).json({ error: "Dữ liệu thu nợ không hợp lệ." });
    }

    await connection.beginTransaction();

    // 1. Lấy số nợ hiện tại của hóa đơn
    const [invoices] = await connection.query(
      `SELECT customer_id, debt_amount FROM invoices WHERE id = ? FOR UPDATE`,
      [invoiceId]
    );

    if (invoices.length === 0) {
      throw new Error("Không tìm thấy hóa đơn.");
    }

    const invoice = invoices[0];
    const currentDebt = Number(invoice.debt_amount) || 0;
    const payAmount = Number(amountPaid);

    if (currentDebt <= 0) {
      throw new Error("Hóa đơn này đã trả hết nợ rồi.");
    }
    if (payAmount > currentDebt) {
      throw new Error(`Số tiền thu (${payAmount}) lớn hơn số nợ còn lại (${currentDebt}).`);
    }

    // 2. Ghi lịch sử vào bảng debt_payments
    await connection.query(
      `INSERT INTO debt_payments (invoice_id, customer_id, amount_paid, payment_method, note)
       VALUES (?, ?, ?, ?, ?)`,
      [invoiceId, invoice.customer_id, payAmount, paymentMethod, note]
    );

    // 3. Trừ số nợ trong bảng invoices
    await connection.query(
      `UPDATE invoices SET debt_amount = debt_amount - ? WHERE id = ?`,
      [payAmount, invoiceId]
    );

    await connection.commit();
    res.json({ success: true, message: "Thu nợ thành công!" });
  } catch (err) {
    try {
      await connection.rollback();
    } catch (_) {}
    console.error("Lỗi thu nợ:", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    connection.release();
  }
};