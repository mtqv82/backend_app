const db = require("../config/db");
const { logMovement } = require("../services/stock");
const cashbook = require("./cashbook.ctrl");
const { getPrefixes, invoiceIdFromCode } = require("../services/doc-codes");

// Số tiền / số lượng gõ tay: VNĐ không có số lẻ nên bỏ hết dấu chấm, phẩy, "đ"...
// "1.600.000 đ" -> 1600000. (Trước đây giữ lại dấu chấm nên "1.600.000" thành 0, "160.000" thành 160.)
function parseWholeNumber(value) {
  const s = String(value ?? "").trim();
  if (s.startsWith("-")) throw new Error("Không được nhập số âm.");
  return Number(s.replace(/\D/g, "")) || 0;
}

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
        i.invoice_note,
        i.created_at,
        i.customer_id,
        i.payment_method,
        i.paid_amount,
        i.debt_amount,
        c.customer_code,
        d.id AS detail_id,
        d.product_sku,
        d.product_name,
        d.qty,
        d.returned_qty,
        d.returned_at,
        d.price,
        d.cost_price,
        d.warranty,
        d.serials,
        d.is_service,
        CASE WHEN d.is_service = 1 THEN 'Dịch vụ' ELSE COALESCE(p.category, 'Linh kiện') END AS category
      FROM invoices i
      LEFT JOIN invoice_details d ON i.id = d.invoice_id
      LEFT JOIN products p ON d.product_sku = p.sku
      LEFT JOIN customers c ON c.id = i.customer_id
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
        CAST(i.id AS CHAR) LIKE ? OR
        i.id = ?
      )`;
      // gõ mã in trên phiếu (HD-000128) cũng ra hóa đơn
      params.push(kw, kw, kw, kw, kw, kw, invoiceIdFromCode(keyword, (await getPrefixes()).order));
    }

    sql += ` ORDER BY i.created_at DESC, i.id DESC, d.id ASC`;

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
        (SELECT COALESCE(SUM(x.debt_amount),0) FROM invoices x WHERE x.customer_id = i.customer_id) AS customer_total_debt,
        (SELECT c.customer_code FROM customers c WHERE c.id = i.customer_id) AS customer_code,
        d.id AS detail_id, d.product_sku, d.product_name, d.qty, d.returned_qty, d.price, d.cost_price, d.warranty, d.serials, d.is_service,
        CASE WHEN d.is_service = 1 THEN 'Dịch vụ' ELSE p.category END AS category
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
    // 1. Nhận thêm tham số customerId từ giao diện
    const { customerId, phone } = req.query;

    // Nếu không có cả ID và không có cả SĐT hợp lệ -> Trả về rỗng luôn
    if (!customerId && (!phone || phone.trim() === "" || phone === "null")) {
      return res.json([]);
    }

    let sql = `
      SELECT 
        i.id, 
        i.final_total, 
        i.debt_amount,
        i.paid_amount,
        i.payment_method,
        i.discount,
        i.created_at,
        i.invoice_note AS note,
        d.id AS detail_id,
        d.warranty,
        d.product_sku,
        d.product_name,
        d.qty,
        d.returned_qty,
        d.price,
        d.serials,
        d.is_service
      FROM invoices i
      LEFT JOIN invoice_details d ON i.id = d.invoice_id
      WHERE 
    `;

    const params = [];

    if (customerId && customerId !== "null") {
      sql += ` i.customer_id = ? `;
      params.push(customerId);
    } else {
      sql += ` i.customer_phone = ? `;
      params.push(phone);
    }

    sql += ` ORDER BY i.created_at DESC`;

    const [rows] = await db.query(sql, params);

    const invoiceMap = {};
    const formattedRows = [];

    rows.forEach((row) => {
      if (!invoiceMap[row.id]) {
        invoiceMap[row.id] = {
          id: row.id,
          final_total: row.final_total,
          debt_amount: row.debt_amount,
          paid_amount: row.paid_amount,
          payment_method: row.payment_method,
          discount: row.discount,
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
          // Serial lưu dạng "SN1, SN2" (bản cũ có thể là JSON)
          try {
            const j = JSON.parse(row.serials);
            if (!Array.isArray(j)) throw new Error("not array"); // vd "1234" parse ra số
            parsedSerials = j;
          } catch (e) {
            parsedSerials = row.serials.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
          }
        } else if (Array.isArray(row.serials)) {
          parsedSerials = row.serials;
        }

        invoiceMap[row.id].raw_items.push({
          detail_id: row.detail_id,
          sku: row.product_sku,
          name: row.product_name,
          warranty: row.warranty || "",
          qty: row.qty,
          returned_qty: row.returned_qty || 0,
          price: row.price,
          serials: parsedSerials,
          is_service: !!row.is_service,
        });
      }
    });

    formattedRows.forEach((inv) => {
      if (inv.raw_items.length > 0) {
        inv.items_list = inv.raw_items
          .map(
            (item) =>
              `- ${item.qty}x ${item.name}` +
              (item.returned_qty > 0 ? ` (đã trả ${item.returned_qty})` : ""),
          )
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
    let totalCost = 0; // giá vốn hàng trả (lãi lỗ ở sổ quỹ tính vào ngày trả)
    const today = new Date().toLocaleDateString("vi-VN");

    for (let item of itemsToReturn) {
      if (item.qty <= 0) throw new Error("Số lượng trả phải lớn hơn 0!");

      // Theo đúng dòng (detail_id): 1 hóa đơn có thể có nhiều dòng "Dịch vụ khác" cùng mã DV-KHAC.
      // Bản app cũ chưa gửi detail_id -> tìm theo mã như trước.
      const detailId = Number(item.detail_id) || 0;
      const [invDetails] = await conn.query(
        detailId
          ? `SELECT d.id, d.qty, d.price, d.is_service, ${cashbook.COST} AS unit_cost FROM invoice_details d
             LEFT JOIN products p ON p.sku = d.product_sku WHERE d.id = ? AND d.invoice_id = ?`
          : `SELECT d.id, d.qty, d.price, d.is_service, ${cashbook.COST} AS unit_cost FROM invoice_details d
             LEFT JOIN products p ON p.sku = d.product_sku WHERE d.invoice_id = ? AND d.product_sku = ?`,
        detailId ? [detailId, invoiceId] : [invoiceId, item.sku],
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

      // Dịch vụ (sửa máy, cài Win...) không có trong kho: chỉ hoàn tiền
      if (!invDetails[0].is_service) {
        await conn.query("UPDATE products SET stock = stock + ? WHERE sku = ?", [
          item.qty,
          item.sku,
        ]);
        await logMovement(conn, {
          sku: item.sku, change: item.qty, type: "RETURN", refType: "invoice", refId: invoiceId, note: "Khách trả hàng",
        });
      }

      if (!invDetails[0].is_service && item.serials && item.serials.length > 0) {
        await conn.query(
          "UPDATE product_serials SET status = 'IN_STOCK', invoice_id = NULL WHERE serial_number IN (?) AND product_sku = ?",
          [item.serials, item.sku],
        );
      }

      const remainingQty = boughtQty - item.qty;

      // qty = số còn giữ (để tính doanh thu/lãi), returned_qty = số đã trả
      await conn.query(
        `UPDATE invoice_details
         SET qty = ?, returned_qty = returned_qty + ?, returned_at = NOW()
         WHERE id = ?`,
        [remainingQty, item.qty, invDetails[0].id],
      );

      totalRefund += originalPrice * item.qty;
      totalCost += (Number(invDetails[0].unit_cost) || 0) * item.qty;
    }

    const returnedItemNames = itemsToReturn
      .map((item) => `${item.name} (x${item.qty})`)
      .join(", ");

    // Tiền trả hàng: trừ vào nợ trước, phần còn lại mới hoàn tiền mặt cho khách
    const [[inv]] = await conn.query("SELECT final_total, paid_amount, payment_method, customer_name FROM invoices WHERE id = ? FOR UPDATE", [invoiceId]);
    const newFinal = Math.max(Number(inv.final_total) - totalRefund, 0);
    const oldDebt = Math.max(Number(inv.final_total) - Number(inv.paid_amount), 0);
    const cashBack = Math.max(Number(inv.paid_amount) - newFinal, 0);
    const newPaid = Number(inv.paid_amount) - cashBack;
    const newDebt = Math.max(newFinal - newPaid, 0);
    await conn.query("UPDATE invoices SET paid_amount = ?, debt_amount = ? WHERE id = ?", [newPaid, newDebt, invoiceId]);
    const debtReduced = oldDebt - newDebt;

    // Tổng mới = newFinal (không âm: HĐ có chiết khấu thì giá trị hàng trả có thể lớn hơn tổng HĐ).
    // sub_total tính lại từ các món còn giữ (qty đã trừ phần trả), giống khi sửa hóa đơn.
    await conn.query(
      `
      UPDATE invoices
      SET final_total = ?,
          sub_total = (SELECT COALESCE(SUM(d.qty * d.price), 0) FROM invoice_details d WHERE d.invoice_id = ?),
          invoice_note = CONCAT_WS(' | ', NULLIF(invoice_note, ''), CONCAT('Đã nhận trả ', ?, ': ', ?))
      WHERE id = ?
    `,
      [newFinal, invoiceId, today, returnedItemNames, invoiceId],
    );

    // Sổ quỹ: ghi lần trả này vào đúng ngày trả (lãi lỗ) + tiền hoàn cho khách (chi khỏi quỹ)
    await conn.query(
      "INSERT INTO sales_returns (invoice_id, amount, goods_value, cost, cash_back, debt_reduced, items) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        invoiceId, Math.round(Number(inv.final_total) - newFinal), Math.round(totalRefund), Math.round(totalCost),
        Math.round(cashBack), Math.round(debtReduced), returnedItemNames.slice(0, 1000),
      ],
    );
    await cashbook.record(conn, "REFUND", {
      amount: cashBack,
      method: inv.payment_method,
      partner: inv.customer_name,
      note: `Trả: ${returnedItemNames}`,
      ref_type: "invoice",
      ref_id: Number(invoiceId),
      ref_code: `HĐ #${invoiceId}`,
    });

    await conn.commit();
    cashbook.notify(req);
    res.json({
      success: true,
      refund: totalRefund,
      debt_reduced: debtReduced,
      cash_back: cashBack,
      message:
        `Trả hàng thành công! Giá trị hàng trả: ${totalRefund.toLocaleString("vi-VN")} đ.` +
        (debtReduced > 0 ? ` Trừ vào nợ: ${debtReduced.toLocaleString("vi-VN")} đ.` : "") +
        ` Hoàn tiền khách: ${cashBack.toLocaleString("vi-VN")} đ`,
    });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message, success: false });
  } finally {
    conn.release();
  }
};
/**
 * Đổi cách thanh toán của 1 hóa đơn, số nợ và phiếu thu bán hàng trong sổ quỹ đi theo (gọi trong transaction).
 * Tiền mặt <-> chuyển khoản: chỉ đổi quỹ. Đổi từ / sang ghi nợ: tính lại đã trả / còn nợ và số tiền phiếu thu;
 * không cho khi hóa đơn đã có lần thu nợ hoặc trả hàng (tiền đã ghi ở chỗ khác, đổi sẽ lệch sổ).
 */
async function changePaymentMethod(conn, id, value, paidInput) {
  const want = String(value || "").trim();
  const toDebt = /nợ/i.test(want);
  const bank = /chuyển|qr/i.test(want);
  if (!toDebt && !bank && want !== "Tiền mặt") throw new Error("Cách thanh toán không hợp lệ");

  const [[inv]] = await conn.query(
    `SELECT i.payment_method, i.final_total, i.created_at, i.customer_name, c.customer_code
     FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ? FOR UPDATE`,
    [id],
  );
  if (!inv) throw new Error("Không tìm thấy hóa đơn");
  const fromDebt = /nợ/i.test(inv.payment_method || "");
  const method = toDebt ? "Nợ / Trả chậm" : bank ? "Chuyển khoản NH (QR)" : "Tiền mặt";
  const fund = bank ? "BANK" : "CASH"; // trả trước của đơn ghi nợ tính là tiền mặt, giống lúc bán

  if (!toDebt && !fromDebt) {
    await conn.query("UPDATE invoices SET payment_method = ? WHERE id = ?", [method, id]);
    await conn.query("UPDATE cash_entries SET fund = ? WHERE ref_type = 'invoice' AND ref_id = ? AND kind IN ('SALE', 'REFUND')", [fund, id]);
    return "Đã đổi cách thanh toán";
  }

  const [[col]] = await conn.query("SELECT COALESCE(SUM(amount_paid), 0) s FROM debt_payments WHERE invoice_id = ?", [id]);
  if (Number(col.s) > 0) throw new Error(`Hóa đơn này đã thu nợ ${Number(col.s).toLocaleString("vi-VN")} đ nên không đổi được nữa`);
  const [[ret]] = await conn.query("SELECT COUNT(*) n FROM sales_returns WHERE invoice_id = ?", [id]);
  if (Number(ret.n) > 0) throw new Error("Hóa đơn này đã có trả hàng nên không đổi qua lại với ghi nợ được");

  const total = Math.round(Number(inv.final_total) || 0);
  let paid = total;
  if (toDebt) {
    if (inv.customer_code === "KH-LE" || !inv.customer_code) throw new Error("Hóa đơn khách lẻ không chuyển ghi nợ được vì không theo dõi được ai nợ");
    paid = Math.max(0, parseWholeNumber(paidInput) || 0);
    if (paid >= total) throw new Error("Số trả trước phải nhỏ hơn tổng hóa đơn");
  }
  await conn.query("UPDATE invoices SET payment_method = ?, paid_amount = ?, debt_amount = ? WHERE id = ?", [method, paid, total - paid, id]);

  const where = "ref_type = 'invoice' AND ref_id = ? AND kind = 'SALE'";
  const [[sale]] = await conn.query(`SELECT COUNT(*) n FROM cash_entries WHERE ${where}`, [id]);
  if (paid <= 0) await conn.query(`DELETE FROM cash_entries WHERE ${where}`, [id]);
  else if (Number(sale.n) > 0) await conn.query(`UPDATE cash_entries SET amount = ?, fund = ? WHERE ${where}`, [paid, fund, id]);
  else {
    const added = await cashbook.record(conn, "SALE", { amount: paid, fund, partner: inv.customer_name, ref_type: "invoice", ref_id: Number(id), ref_code: `HĐ #${id}` });
    if (added) await conn.query("UPDATE cash_entries SET created_at = ? WHERE id = ?", [inv.created_at, added.id]); // tiền thu ngày bán
  }
  return toDebt ? `Đã chuyển sang ghi nợ (còn nợ ${(total - paid).toLocaleString("vi-VN")} đ)` : "Đã đổi sang đã thanh toán đủ";
}

exports.updateInvoiceField = async (req, res) => {
  const connection = await db.getConnection();

  try {
    const { id } = req.params; // id có thể là invoice_id hoặc detail_id tùy vào cột đang sửa
    const { field, value } = req.body;

    if (!id || !field) {
      return res.status(400).json({ error: "Thiếu dữ liệu cập nhật!" });
    }

    // 1. Danh sách các trường được phép sửa (Chống Hacker)
    const allowedInvoiceFields = [
      "customer_name",
      "customer_phone",
      "customer_address",
      "invoice_note",
      "discount"
    ];

    const allowedDetailFields = [
      "category",
      "product_name",
      "qty",
      "price",
      "cost_price",
      "warranty"
    ];

    await connection.beginTransaction();
    let moneyChanged = false;

    // 2a. SỬA NGÀY HÓA ĐƠN: "YYYY-MM-DD HH:mm" (hoặc có chữ T ở giữa); phiếu thu bán hàng trong sổ quỹ đi theo
    if (field === "created_at") {
      const m = String(value || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
      const d = m && new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
      if (!d || d.getFullYear() !== +m[1] || d.getMonth() !== m[2] - 1 || d.getDate() !== +m[3] || +m[4] > 23 || +m[5] > 59) {
        throw new Error("Ngày giờ không hợp lệ (dạng dd/mm/yyyy hh:mm)");
      }
      if (d.getFullYear() < 2000) throw new Error("Ngày không hợp lệ");
      if (d > new Date()) throw new Error("Không đặt ngày hóa đơn ở tương lai");
      const when = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] || "00"}`;
      const [r] = await connection.query(`UPDATE invoices SET created_at = ? WHERE id = ?`, [when, id]);
      if (!r.affectedRows) throw new Error("Không tìm thấy hóa đơn");
      await connection.query(
        `UPDATE cash_entries SET created_at = ? WHERE ref_type = 'invoice' AND ref_id = ? AND kind = 'SALE'`,
        [when, id]
      );
      await connection.commit();
      cashbook.notify(req);
      return res.json({ success: true, message: "Đã đổi ngày hóa đơn" });
    }

    // 2b. ĐỔI CÁCH THANH TOÁN (ghi nhầm): tiền mặt / chuyển khoản / ghi nợ (kèm số trả trước "paid")
    if (field === "payment_method") {
      const message = await changePaymentMethod(connection, id, value, req.body.paid);
      await connection.commit();
      cashbook.notify(req);
      return res.json({ success: true, message });
    }

    // 2. NHÁNH 1: SỬA THÔNG TIN CHUNG CỦA HÓA ĐƠN
    if (allowedInvoiceFields.includes(field)) {

      let finalValue = value;

      // Khử lỗi Duplicate: Nếu xóa trắng SĐT thì biến thành NULL
      if (field === "customer_phone" && (!value || value.trim() === "")) {
        finalValue = null;
      }
      // Chiết khấu là số tiền: "50.000" -> 50000 (để nguyên thì MySQL hiểu thành 50)
      if (field === "discount") {
        finalValue = parseWholeNumber(value);
      }

      // A. Cập nhật hóa đơn hiện tại
      await connection.query(
        `UPDATE invoices SET ${field} = ? WHERE id = ?`,
        [finalValue, id]
      );

      // B. Đồng bộ ngược lại Danh bạ và các Hóa đơn khác
      if (["customer_name", "customer_phone", "customer_address"].includes(field)) {

        const [inv] = await connection.query(
          `SELECT i.customer_id, c.customer_code FROM invoices i
           LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ?`,
          [id]
        );

        // Khách lẻ dùng chung 1 hồ sơ 'KH-LE' -> chỉ sửa hóa đơn này, không lan sang hóa đơn khác
        if (inv.length > 0 && inv[0].customer_id && inv[0].customer_code !== "KH-LE") {
          const customerId = inv[0].customer_id;

          // Ánh xạ tên cột: invoices -> customers
          const customerFieldMap = {
            "customer_name": "name",
            "customer_phone": "phone",
            "customer_address": "address"
          };
          const targetField = customerFieldMap[field];

          // Sửa vào Danh bạ (Bảng customers)
          await connection.query(
            `UPDATE customers SET ${targetField} = ? WHERE id = ?`,
            [finalValue, customerId]
          );

          // Sửa tất cả các hóa đơn cũ/khác của người này cho đồng nhất
          await connection.query(
            `UPDATE invoices SET ${field} = ? WHERE customer_id = ?`,
            [finalValue, customerId]
          );
        }
      }

      // 3. NHÁNH 2: SỬA CHI TIẾT MÓN HÀNG
    } else if (allowedDetailFields.includes(field)) {

      let parsedValue = value;

      // Số lượng / giá: bỏ dấu chấm, phẩy, chữ (vd: "1.600.000 đ" -> 1600000)
      if (["qty", "price", "cost_price"].includes(field)) {
        parsedValue = parseWholeNumber(value);
      }

      if (field === "category") {
        // Danh mục hiển thị lấy từ sản phẩm -> sửa ở bảng products
        const [[line]] = await connection.query("SELECT is_service FROM invoice_details WHERE id = ?", [id]);
        if (line?.is_service) throw new Error("Dòng dịch vụ luôn thuộc nhóm 'Dịch vụ', không đổi danh mục được");
        await connection.query(
          `UPDATE products p JOIN invoice_details d ON d.product_sku = p.sku
           SET p.category = ? WHERE d.id = ?`,
          [parsedValue, id]
        );
      } else {
        if (field === "qty") {
          // Bán thêm/bớt -> trừ/cộng lại tồn kho tương ứng
          const [[old]] = await connection.query(
            `SELECT qty, product_sku, invoice_id, is_service, serials FROM invoice_details WHERE id = ?`,
            [id]
          );
          // Dòng có Serial: đổi số lượng ở đây sẽ lệch với Serial đã xuất
          if (old && !old.is_service && String(old.serials || "").trim() && parsedValue !== Number(old.qty)) {
            throw new Error("Món này bán theo Serial, không đổi số lượng ở đây. Hãy dùng Trả hàng, hoặc lập đơn mới cho phần bán thêm.");
          }
          if (old && !old.is_service) { // dịch vụ không trừ / cộng kho
            const diff = parsedValue - Number(old.qty);
            if (diff !== 0) {
              const [r] = await connection.query(
                `UPDATE products SET stock = stock - ? WHERE sku = ? AND stock - ? >= 0`,
                [diff, old.product_sku, diff]
              );
              if (r.affectedRows === 0 && diff > 0) {
                throw new Error("Không đủ tồn kho để tăng số lượng!");
              }
              await logMovement(connection, {
                sku: old.product_sku, change: -diff, type: "INVOICE_EDIT", refType: "invoice", refId: old.invoice_id,
                note: `Sửa SL trên hóa đơn ${old.qty} -> ${parsedValue}`,
              });
            }
          }
        }
        await connection.query(
          `UPDATE invoice_details SET ${field} = ? WHERE id = ?`,
          [parsedValue, id]
        );
      }

    } else {
      throw new Error("Trường dữ liệu không hợp lệ hoặc không được phép sửa!");
    }

    // 4. TỰ ĐỘNG TÍNH LẠI TỔNG TIỀN (Nếu đụng đến Số lượng, Giá bán, Chiết khấu)
    if (["qty", "price", "discount"].includes(field)) {

      let currentInvoiceId = id;

      // Nếu sửa ở bảng details thì phải tìm ngược ra invoice_id
      if (allowedDetailFields.includes(field)) {
        const [dt] = await connection.query(`SELECT invoice_id FROM invoice_details WHERE id = ?`, [id]);
        if (dt.length > 0) currentInvoiceId = dt[0].invoice_id;
      }

      // Cộng dồn toàn bộ tiền hàng mới
      const [totals] = await connection.query(
        `SELECT SUM(qty * price) as new_sub_total FROM invoice_details WHERE invoice_id = ?`,
        [currentInvoiceId]
      );

      const newSubTotal = totals[0].new_sub_total || 0;

      // Lấy chiết khấu hiện tại
      // final_total ở đây vẫn là số CŨ (chưa cập nhật)
      const [invInfo] = await connection.query(
        `SELECT discount, vat_amount, final_total, paid_amount, payment_method, customer_name FROM invoices WHERE id = ? FOR UPDATE`,
        [currentInvoiceId]
      );
      const currentDiscount = Number(invInfo[0].discount) || 0;
      const vat = Number(invInfo[0].vat_amount) || 0;

      // Tính tổng cuối cùng (không cho phép âm)
      const newFinalTotal = Math.max(Number(newSubTotal) - currentDiscount + vat, 0);

      // Đơn trả đủ (không ghi nợ) thì vẫn là trả đủ: số đã trả và Sổ quỹ đi theo tổng mới.
      // Đơn ghi nợ: giữ số đã trả, phần chênh vào công nợ.
      const { final_total: oldFinal, paid_amount, payment_method, customer_name } = invInfo[0];
      const oldPaid = Number(paid_amount) || 0;
      const isDebt = /nợ/i.test(payment_method || "");
      if (isDebt && newFinalTotal < oldPaid) {
        throw new Error(`Khách đã trả ${oldPaid.toLocaleString("vi-VN")}đ, tổng mới không được thấp hơn. Hãy dùng Trả hàng để hoàn tiền.`);
      }
      const paid = !isDebt && oldPaid === Number(oldFinal) ? newFinalTotal : oldPaid;

      await connection.query(
        `UPDATE invoices SET sub_total = ?, final_total = ?, paid_amount = ?, debt_amount = GREATEST(? - ?, 0) WHERE id = ?`,
        [newSubTotal, newFinalTotal, paid, newFinalTotal, paid, currentInvoiceId]
      );

      // Sổ quỹ: chỉnh phiếu thu lúc bán theo phần chênh (các dòng hoàn tiền trả hàng giữ nguyên)
      const delta = paid - oldPaid;
      if (delta !== 0) {
        const [[sale]] = await connection.query(
          `SELECT id, amount FROM cash_entries WHERE ref_type = 'invoice' AND ref_id = ? AND kind = 'SALE' ORDER BY id LIMIT 1`,
          [currentInvoiceId]
        );
        if (sale && Number(sale.amount) + delta > 0) {
          await connection.query("UPDATE cash_entries SET amount = amount + ? WHERE id = ?", [delta, sale.id]);
        } else if (sale) {
          await connection.query("DELETE FROM cash_entries WHERE id = ?", [sale.id]);
        } else if (delta > 0) {
          await cashbook.record(connection, "SALE", {
            amount: delta, method: payment_method, partner: customer_name,
            ref_type: "invoice", ref_id: Number(currentInvoiceId), ref_code: `HĐ #${currentInvoiceId}`,
          });
        }
        moneyChanged = true;
      }
    }

    await connection.commit();
    if (moneyChanged) cashbook.notify(req);
    res.json({ success: true, message: "Cập nhật thành công!" });

  } catch (err) {
    await connection.rollback();
    console.error("LỖI CẬP NHẬT HÓA ĐƠN:", err.message);

    // Bắt lỗi nếu sửa SĐT thành một SĐT đã có của khách khác
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ error: "Số điện thoại này đã được sử dụng cho một khách hàng khác!" });
    }

    res.status(500).json({ error: err.message });
  } finally {
    connection.release();
  }
};