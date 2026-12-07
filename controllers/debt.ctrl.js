// CÔNG NỢ KHÁCH HÀNG: danh sách khách nợ, chi tiết, thu nợ, phiếu thu
const db = require("../config/db");
const cashbook = require("./cashbook.ctrl");

const num = (v) => Math.round(Number(String(v ?? "").replace(/[^0-9.-]/g, "")) || 0);

// Mã phiếu thu: PT-261204-001
async function nextReceiptCode(conn) {
  const d = new Date();
  const ymd = String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  const prefix = `PT-${ymd}-`;
  const [[r]] = await conn.query(
    "SELECT MAX(CAST(SUBSTRING(receipt_code, ?) AS UNSIGNED)) n FROM debt_payments WHERE receipt_code LIKE ? FOR UPDATE",
    [prefix.length + 1, `${prefix}%`],
  );
  return prefix + String((Number(r.n) || 0) + 1).padStart(3, "0");
}

// ============ DANH SÁCH KHÁCH ĐANG NỢ ============
exports.getDebtors = async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT c.id, c.customer_code, c.name, c.phone, c.address, c.type,
        SUM(i.debt_amount) AS total_debt,
        COUNT(i.id) AS invoice_count,
        MIN(i.created_at) AS oldest_debt_at,
        (SELECT MAX(p.created_at) FROM debt_payments p WHERE p.customer_id = c.id) AS last_payment_at
      FROM customers c
      JOIN invoices i ON i.customer_id = c.id AND i.debt_amount > 0
      GROUP BY c.id
      ORDER BY total_debt DESC`);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ============ CHI TIẾT NỢ 1 KHÁCH ============
exports.getCustomerDebt = async (req, res) => {
  try {
    const id = req.params.id;
    const [[customer]] = await db.query("SELECT id, customer_code, name, phone, address, type FROM customers WHERE id = ?", [id]);
    if (!customer) return res.status(404).json({ error: "Không tìm thấy khách hàng." });

    const [invoices] = await db.query(
      `SELECT i.id, i.created_at, i.final_total, i.paid_amount, i.debt_amount, i.payment_method, i.invoice_note,
         (SELECT GROUP_CONCAT(CONCAT(d.product_name, ' x', d.qty) SEPARATOR '; ') FROM invoice_details d WHERE d.invoice_id = i.id AND d.qty > 0) AS items_summary
       FROM invoices i
       WHERE i.customer_id = ? AND i.debt_amount > 0
       ORDER BY i.created_at ASC, i.id ASC`,
      [id],
    );
    const [payments] = await db.query(
      `SELECT receipt_code, MIN(created_at) AS created_at, SUM(amount_paid) AS amount,
         MAX(payment_method) AS payment_method, MAX(note) AS note,
         GROUP_CONCAT(CONCAT('HĐ #', invoice_id, ': ', FORMAT(amount_paid, 0, 'de_DE')) SEPARATOR '; ') AS allocations
       FROM debt_payments WHERE customer_id = ?
       GROUP BY receipt_code
       ORDER BY created_at DESC
       LIMIT 100`,
      [id],
    );
    const totalDebt = invoices.reduce((s, i) => s + Number(i.debt_amount), 0);
    res.json({ customer, total_debt: totalDebt, invoices, payments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ============ THU NỢ ============
// body: { customer_id, amount, payment_method, note, invoice_id? }
// Không chọn hóa đơn -> trừ dần vào hóa đơn nợ CŨ NHẤT trước.
async function collect(conn, { customerId, invoiceId, amount, method, note }) {
  let pay = num(amount);
  if (pay <= 0) throw new Error("Số tiền thu phải lớn hơn 0.");

  if (!customerId && invoiceId) {
    const [[inv]] = await conn.query("SELECT customer_id FROM invoices WHERE id = ?", [invoiceId]);
    if (!inv) throw new Error("Không tìm thấy hóa đơn.");
    customerId = inv.customer_id;
  }
  if (!customerId) throw new Error("Hóa đơn này không gắn với khách hàng nào, không thể ghi nợ.");

  const [[customer]] = await conn.query("SELECT id, name, phone, address FROM customers WHERE id = ?", [customerId]);
  if (!customer) throw new Error("Không tìm thấy khách hàng.");

  const [open] = await conn.query(
    `SELECT id, created_at, final_total, paid_amount, debt_amount FROM invoices
     WHERE customer_id = ? AND debt_amount > 0 ${invoiceId ? "AND id = ?" : ""}
     ORDER BY created_at ASC, id ASC FOR UPDATE`,
    invoiceId ? [customerId, invoiceId] : [customerId],
  );
  const owed = open.reduce((s, i) => s + Number(i.debt_amount), 0);
  if (owed <= 0) throw new Error(invoiceId ? "Hóa đơn này đã hết nợ." : "Khách này không còn nợ.");
  if (pay > owed) {
    throw new Error(`Số tiền thu (${pay.toLocaleString("vi-VN")} đ) lớn hơn số nợ (${owed.toLocaleString("vi-VN")} đ).`);
  }

  const [[before]] = await conn.query("SELECT COALESCE(SUM(debt_amount),0) d FROM invoices WHERE customer_id = ?", [customerId]);
  const code = await nextReceiptCode(conn);
  const allocations = [];
  for (const inv of open) {
    if (pay <= 0) break;
    const part = Math.min(pay, Number(inv.debt_amount));
    await conn.query(
      "INSERT INTO debt_payments (receipt_code, invoice_id, customer_id, amount_paid, payment_method, note) VALUES (?, ?, ?, ?, ?, ?)",
      [code, inv.id, customerId, part, method || "Tiền mặt", note || null],
    );
    await conn.query(
      "UPDATE invoices SET paid_amount = paid_amount + ?, debt_amount = GREATEST(final_total - (paid_amount), 0) WHERE id = ?",
      [part, inv.id],
    );
    allocations.push({ invoice_id: inv.id, created_at: inv.created_at, amount: part, debt_before: Number(inv.debt_amount), debt_after: Number(inv.debt_amount) - part });
    pay -= part;
  }
  const [[after]] = await conn.query("SELECT COALESCE(SUM(debt_amount),0) d FROM invoices WHERE customer_id = ?", [customerId]);
  return {
    receipt_code: code,
    customer,
    amount: num(amount),
    payment_method: method || "Tiền mặt",
    note: note || "",
    debt_before: Number(before.d),
    debt_after: Number(after.d),
    allocations,
    created_at: new Date(),
  };
}

exports.payDebt = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const b = req.body || {};
    await conn.beginTransaction();
    const receipt = await collect(conn, {
      customerId: b.customer_id,
      invoiceId: b.invoice_id || b.invoiceId,
      amount: b.amount ?? b.amountPaid,
      method: b.payment_method || b.paymentMethod,
      note: String(b.note || "").trim(),
    });
    // Sổ quỹ: tiền thu nợ vào quỹ theo hình thức (tiền mặt / chuyển khoản)
    await cashbook.record(conn, "DEBT", {
      amount: receipt.amount,
      method: receipt.payment_method,
      partner: receipt.customer.name,
      note: receipt.note,
      ref_type: "debt_receipt",
      ref_code: receipt.receipt_code,
    });
    await conn.commit();
    cashbook.notify(req);
    res.json({ success: true, message: `Đã thu ${receipt.amount.toLocaleString("vi-VN")} đ (${receipt.receipt_code})`, receipt });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// ============ XEM LẠI PHIẾU THU (in lại) ============
exports.getReceipt = async (req, res) => {
  try {
    const code = req.params.code;
    const [rows] = await db.query(
      `SELECT p.*, i.created_at AS invoice_date, i.debt_amount AS invoice_debt_now
       FROM debt_payments p JOIN invoices i ON i.id = p.invoice_id
       WHERE p.receipt_code = ? ORDER BY p.id`,
      [code],
    );
    if (!rows.length) return res.status(404).json({ error: "Không tìm thấy phiếu thu." });
    const customerId = rows[0].customer_id;
    const [[customer]] = await db.query("SELECT id, name, phone, address FROM customers WHERE id = ?", [customerId]);
    const amount = rows.reduce((s, r) => s + Number(r.amount_paid), 0);
    // Nợ sau phiếu = nợ hiện tại + các lần thu SAU phiếu này
    const [[now]] = await db.query("SELECT COALESCE(SUM(debt_amount),0) d FROM invoices WHERE customer_id = ?", [customerId]);
    const [[later]] = await db.query(
      "SELECT COALESCE(SUM(amount_paid),0) s FROM debt_payments WHERE customer_id = ? AND id > ?",
      [customerId, rows[rows.length - 1].id],
    );
    const debtAfter = Number(now.d) + Number(later.s);
    res.json({
      receipt_code: code,
      customer,
      amount,
      payment_method: rows[0].payment_method,
      note: rows[0].note || "",
      created_at: rows[0].created_at,
      debt_after: debtAfter,
      debt_before: debtAfter + amount,
      allocations: rows.map((r) => ({ invoice_id: r.invoice_id, created_at: r.invoice_date, amount: Number(r.amount_paid) })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ============ SỔ THU NỢ THEO NGÀY ============
exports.getPayments = async (req, res) => {
  try {
    const { from, to } = req.query;
    const where = [];
    const params = [];
    if (from) { where.push("p.created_at >= ?"); params.push(`${from} 00:00:00`); }
    if (to) { where.push("p.created_at <= ?"); params.push(`${to} 23:59:59`); }
    const [rows] = await db.query(
      `SELECT p.receipt_code, MIN(p.created_at) created_at, SUM(p.amount_paid) amount, MAX(p.payment_method) payment_method,
         c.id customer_id, c.name customer_name, c.phone customer_phone
       FROM debt_payments p LEFT JOIN customers c ON c.id = p.customer_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       GROUP BY p.receipt_code, c.id
       ORDER BY created_at DESC LIMIT 500`,
      params,
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.collect = collect;
