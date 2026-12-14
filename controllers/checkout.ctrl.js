const db = require("../config/db");
const { logMovement } = require("../services/stock");
const { CUSTOM_CODE } = require("./service.ctrl");
const { attachInvoice } = require("./repair.ctrl");
const cashbook = require("./cashbook.ctrl");
const crypto = require("crypto");

/**
 * Tạo khách mới với mã KH + 7 số ngẫu nhiên. Mã cũ lấy theo giờ + 1 số ngẫu nhiên nên 2 máy thanh toán khách mới
 * cùng lúc có thể ra trùng mã -> lỗi 500 "Duplicate entry ... customer_code". Trùng thì thử mã khác (trong transaction
 * của InnoDB, câu INSERT lỗi không làm hỏng cả giao dịch).
 */
async function insertCustomer(conn, name, phone, address, type) {
  for (let i = 0; ; i++) {
    const code = "KH" + String(crypto.randomInt(0, 1e7)).padStart(7, "0");
    try {
      const [r] = await conn.query(
        `INSERT INTO customers (customer_code, name, phone, address, type) VALUES (?, ?, ?, ?, ?)`,
        [code, name, phone, address, type]
      );
      return r.insertId;
    } catch (e) {
      if (e.code !== "ER_DUP_ENTRY" || !/customer_code/.test(e.message) || i >= 4) throw e;
    }
  }
}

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

    if (debtAmount > 0 && !rawName && !cusPhone) {
      return res.status(400).json({ error: "Bán ghi nợ cần nhập tên hoặc số điện thoại khách để theo dõi công nợ." });
    }

    await connection.beginTransaction();

    let customerId = null;

    // Khách đã chọn từ danh bạ ở quầy -> dùng đúng hồ sơ đó (kể cả khách không có SĐT)
    const pickedId = Number(customer.customerId) || 0;
    let picked = null;
    if (pickedId) {
      [[picked]] = await connection.query(
        `SELECT id, phone FROM customers WHERE id = ? AND customer_code <> 'KH-LE'`,
        [pickedId]
      );
    }

    if (picked) {
      customerId = picked.id;
      let newPhone = null;
      if (cusPhone && !picked.phone) {
        const [[dup]] = await connection.query(`SELECT id FROM customers WHERE phone = ? LIMIT 1`, [cusPhone]);
        if (!dup) newPhone = cusPhone;
      }
      await connection.query(
        `UPDATE customers
         SET name = COALESCE(NULLIF(?, ''), name),
             address = COALESCE(NULLIF(?, ''), address),
             phone = COALESCE(?, phone)
         WHERE id = ?`,
        [rawName, cusAddress, newPhone, customerId]
      );
    } else if (cusPhone) {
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
        customerId = await insertCustomer(connection, cusName, cusPhone, cusAddress, cusType);
      }
    } else if (rawName && rawName.toLowerCase() !== "khách lẻ") {
      // Có tên, không SĐT: hồ sơ riêng theo tên (không gộp vào "Khách lẻ"), SĐT để trống.
      // Đã có hồ sơ cùng tên mà cũng chưa có SĐT -> dùng lại, không tạo thêm mỗi lần bán.
      const [[same]] = await connection.query(
        `SELECT id FROM customers
         WHERE (phone IS NULL OR phone = '') AND customer_code <> 'KH-LE' AND LOWER(TRIM(name)) = LOWER(?)
         ORDER BY id LIMIT 1`,
        [rawName]
      );
      if (same) {
        customerId = same.id;
        await connection.query(
          `UPDATE customers SET address = COALESCE(NULLIF(?, ''), address) WHERE id = ?`,
          [cusAddress, customerId]
        );
      } else {
        customerId = await insertCustomer(connection, cusName, null, cusAddress, cusType);
      }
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
        payment_method, paid_amount, debt_amount, invoice_note, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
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
        finalTotal - debtAmount,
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

      // Dịch vụ (sửa máy, cài Win...): không trừ kho, không serial. Chi phí lấy từ danh sách dịch vụ.
      if (item.is_service) {
        let name = String(item.name || "").trim().slice(0, 255);
        let svcCost = 0;
        if (item.sku !== CUSTOM_CODE) {
          const [[svc]] = await connection.query("SELECT name, cost_price FROM services WHERE code = ?", [item.sku]);
          if (!svc) throw new Error(`Dịch vụ "${name || item.sku}" không còn trong danh sách dịch vụ.`);
          name = name || svc.name;
          svcCost = Number(svc.cost_price) || 0;
        }
        if (!name) throw new Error("Dịch vụ tự nhập cần có tên.");
        if (price < 0) throw new Error(`Giá dịch vụ "${name}" không hợp lệ.`);
        await connection.query(
          `INSERT INTO invoice_details (invoice_id, product_sku, product_name, qty, price, cost_price, warranty, serials, is_service)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [invoiceId, item.sku, name, qty, price, svcCost, warranty, serialNote],
        );
        continue;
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
          // Chỉ những mã CÓ trong kho serial mới được xử lý; chữ khác coi là ghi chú (vẫn in trên hóa đơn)
          const [known] = await connection.query(
            `SELECT serial_number, status FROM product_serials
             WHERE product_sku = ? AND serial_number IN (?) FOR UPDATE`,
            [item.sku, serialArray]
          );
          const sold = known.filter((s) => s.status !== "IN_STOCK").map((s) => s.serial_number);
          if (sold.length) {
            throw new Error(`Serial ${sold.join(", ")} của "${item.name}" đã bán rồi (không còn trong kho).`);
          }
          if (known.length) {
            await connection.query(
              `UPDATE product_serials
               SET status = 'SOLD', invoice_id = ?
               WHERE product_sku = ? AND status = 'IN_STOCK' AND serial_number IN (?)`,
              [invoiceId, item.sku, known.map((s) => s.serial_number)]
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

    // Tính tiền cho phiếu nhận máy sửa -> gắn hóa đơn, chuyển "Đã trả máy"
    const repairId = req.body?.repair_ticket_id;
    const repair = repairId ? await attachInvoice(connection, repairId, invoiceId) : null;

    // Sổ quỹ: số khách trả ngay (phần ghi nợ thì vào sổ lúc thu nợ). "Nợ / Trả chậm" trả trước 1 phần -> tiền mặt.
    const cashIn = await cashbook.record(connection, "SALE", {
      amount: finalTotal - debtAmount,
      method: paymentMethod,
      partner: cusName,
      ref_type: "invoice",
      ref_id: invoiceId,
      ref_code: `HĐ #${invoiceId}`,
    });

    const [[debtRow]] = await connection.query(
      "SELECT COALESCE(SUM(debt_amount),0) d FROM invoices WHERE customer_id = ?",
      [customerId]
    );
    const [[cusRow]] = await connection.query("SELECT customer_code FROM customers WHERE id = ?", [customerId]);
    const isWalkIn = cusRow?.customer_code === "KH-LE";
    const totalDebt = isWalkIn ? debtAmount : Number(debtRow.d);

    await connection.commit();
    if (repair) req.app.get("io")?.emit("repairs:changed", { id: repair.id, client: "" });
    if (cashIn) cashbook.notify(req);
    {
      const names = cart.slice(0, 3).map((i) => `• ${i.name} x${Number(i.qty) || 1}`).join("\n");
      require("../services/notify").activity(req, {
        type: "don-hang",
        title: `Đơn mới HĐ #${invoiceId}: ${finalTotal.toLocaleString("vi-VN")}đ – ${cusName}`,
        body: `${names}${cart.length > 3 ? `\n… và ${cart.length - 3} món khác` : ""}${debtAmount > 0 ? `\nGhi nợ: ${debtAmount.toLocaleString("vi-VN")}đ` : ""}`,
        link: "page-pos",
      });
    }
    res.json({
      repairCode: repair?.code || null,
      paidAmount: finalTotal - debtAmount,
      previousDebt: totalDebt - debtAmount,
      totalDebt,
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
