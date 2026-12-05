// TRA CỨU HẠN BẢO HÀNH hàng đã bán: theo Serial, SĐT, mã hóa đơn hoặc mã SP
const db = require("../config/db");
const { warrantyExpiry } = require("../services/warranty-term");
const { getPrefixes, invoiceIdFromCode } = require("../services/doc-codes");

exports.lookup = async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json({ q, items: [] });

    const digits = q.replace(/\D/g, "");
    const invoiceId = invoiceIdFromCode(q, (await getPrefixes()).order); // 128, #128, HD-000128
    const where = ["d.serials LIKE ?", "d.product_sku = ?"];
    const params = [`%${q}%`, q];
    if (invoiceId) {
      where.push("i.id = ?");
      params.push(invoiceId);
    }
    if (digits.length >= 4 && digits.length === q.replace(/[\s.+-]/g, "").length) {
      where.push("i.customer_phone LIKE ?");
      params.push(`%${digits}%`);
    }

    const [rows] = await db.query(
      `SELECT d.id AS detail_id, d.invoice_id, d.product_sku, d.product_name, d.qty, d.returned_qty,
              d.serials, d.warranty, i.created_at AS sold_at, i.customer_name, i.customer_phone
       FROM invoice_details d
       JOIN invoices i ON i.id = d.invoice_id
       WHERE ${where.join(" OR ")}
       ORDER BY i.created_at DESC
       LIMIT 60`,
      params,
    );

    const now = Date.now();
    const items = rows.map((r) => {
      const exp = warrantyExpiry(r.sold_at, r.warranty);
      const daysLeft = exp ? Math.ceil((exp.getTime() - now) / 86400000) : null;
      const serialHit = String(r.serials || "")
        .split(/[\n,;]+/)
        .map((x) => x.trim())
        .find((x) => x && x.toLowerCase() === q.toLowerCase());
      return {
        ...r,
        matched_serial: serialHit || null,
        expires_at: exp,
        days_left: daysLeft,
        state: !exp ? "none" : daysLeft >= 0 ? "valid" : "expired",
        fully_returned: Number(r.qty) === 0 && Number(r.returned_qty) > 0,
      };
    });
    // Khớp đúng serial lên đầu
    items.sort((a, b) => (b.matched_serial ? 1 : 0) - (a.matched_serial ? 1 : 0));
    res.json({ q, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
