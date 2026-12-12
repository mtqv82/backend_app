// DỊCH VỤ (trang "Sửa chữa & Dịch vụ", src/js/services.js)
// Danh sách dịch vụ (sửa máy, vệ sinh tra keo, cài Win...) để bán chung hóa đơn ở Bán hàng:
// dòng hóa đơn có invoice_details.is_service = 1, không trừ kho. Kèm báo cáo doanh thu dịch vụ.
const db = require("../config/db");

const CUSTOM_CODE = "DV-KHAC"; // dịch vụ tự nhập ở Bán hàng (không có trong danh sách)
const MAX_MONEY = 1e12;

const fail = (res, status, error) => res.status(status).json({ error });
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const notify = (req) => req.app.get("io")?.emit("services:changed", {});

/** Tiền: số hoặc chuỗi "150.000" -> số nguyên >= 0. Rỗng -> 0. Sai -> undefined */
function readMoney(v) {
  if (v === null || v === undefined || String(v).trim() === "") return 0;
  if (typeof v === "number") return Number.isInteger(v) && v >= 0 && v <= MAX_MONEY ? v : undefined;
  const s = String(v).replace(/[.,\s₫đ]/gi, "");
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n <= MAX_MONEY ? n : undefined;
}

const out = (r) => ({
  id: r.id,
  code: r.code,
  name: r.name,
  retail_price: Number(r.retail_price) || 0,
  dealer_price: Number(r.dealer_price) || 0,
  cost_price: Number(r.cost_price) || 0,
  warranty: r.warranty || "",
  note: r.note || "",
  active: !!r.active,
  used: Number(r.used) || 0, // số lần đã làm (theo hóa đơn)
  last_used: r.last_used || null,
  updated_at: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at || null, // middlewares/stale-guard.js
});

/** Đọc + kiểm tra dữ liệu gửi lên. partial = sửa (chỉ trường có gửi) */
function readBody(b, partial) {
  const v = {};
  if (!partial || b.name !== undefined) {
    const name = String(b.name ?? "").trim().replace(/\s+/g, " ").slice(0, 255);
    if (!name) return { error: "Nhập tên dịch vụ" };
    v.name = name;
  }
  for (const [k, label] of [["retail_price", "Giá lẻ"], ["dealer_price", "Giá thợ"], ["cost_price", "Chi phí"]]) {
    if (partial && b[k] === undefined) continue;
    const n = readMoney(b[k]);
    if (n === undefined) return { error: `${label} không hợp lệ` };
    v[k] = n;
  }
  if (!partial || b.warranty !== undefined) v.warranty = String(b.warranty ?? "").trim().slice(0, 100) || null;
  if (!partial || b.note !== undefined) v.note = String(b.note ?? "").trim().slice(0, 255) || null;
  if (b.active !== undefined) v.active = b.active === false || b.active === 0 || b.active === "0" ? 0 : 1;
  return { v };
}

async function nextCode(conn, latest = false) {
  const [[row]] = await conn.query(
    `SELECT code FROM services WHERE code REGEXP '^DV-[0-9]+$' ORDER BY LENGTH(code) DESC, code DESC LIMIT 1${latest ? " FOR UPDATE" : ""}`,
  );
  const n = row ? (parseInt(row.code.slice(3), 10) || 0) + 1 : 1;
  return `DV-${String(n).padStart(3, "0")}`;
}

const LIST_SQL = `SELECT s.*, u.used, DATE_FORMAT(u.last_used, '%Y-%m-%d') last_used
  FROM services s
  LEFT JOIN (
    SELECT d.product_sku, SUM(d.qty) used, MAX(i.created_at) last_used
    FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id
    WHERE d.is_service = 1 GROUP BY d.product_sku
  ) u ON u.product_sku = s.code`;

// GET /api/services[?all=1]   all = cả dịch vụ đã ngừng làm
exports.list = async (req, res) => {
  try {
    const all = req.query.all === "1";
    const [rows] = await db.query(`${LIST_SQL}${all ? "" : " WHERE s.active = 1"} ORDER BY s.active DESC, s.name`);
    res.json(rows.map(out));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.create = async (req, res) => {
  const { v, error } = readBody(req.body || {}, false);
  if (error) return fail(res, 400, error);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[dup]] = await conn.query("SELECT id FROM services WHERE name = ? LIMIT 1", [v.name]);
    if (dup) {
      await conn.rollback();
      return fail(res, 409, `Đã có dịch vụ "${v.name}"`);
    }
    let id = null;
    for (let tries = 0; !id; tries++) {
      const code = await nextCode(conn, tries > 0);
      try {
        const [r] = await conn.query(
          `INSERT INTO services (code, name, retail_price, dealer_price, cost_price, warranty, note, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [code, v.name, v.retail_price, v.dealer_price, v.cost_price, v.warranty, v.note, v.active ?? 1],
        );
        id = r.insertId;
      } catch (e) {
        if (e.code !== "ER_DUP_ENTRY" || tries >= 3) throw e; // 2 máy thêm cùng lúc
      }
    }
    await conn.commit();
    const [[row]] = await db.query(`${LIST_SQL} WHERE s.id = ?`, [id]);
    notify(req);
    res.json({ ok: true, service: out(row) });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.update = async (req, res) => {
  const id = toId(req.params.id);
  const { v, error } = readBody(req.body || {}, true);
  if (error) return fail(res, 400, error);
  const keys = Object.keys(v);
  if (!keys.length) return fail(res, 400, "Không có gì để lưu");
  try {
    if (v.name) {
      const [[dup]] = await db.query("SELECT id FROM services WHERE name = ? AND id <> ? LIMIT 1", [v.name, id]);
      if (dup) return fail(res, 409, `Đã có dịch vụ "${v.name}"`);
    }
    const [r] = await db.query(`UPDATE services SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => v[k]), id]);
    if (!r.affectedRows) return fail(res, 404, "Không tìm thấy dịch vụ (có thể đã bị xóa)");
    const [[row]] = await db.query(`${LIST_SQL} WHERE s.id = ?`, [id]);
    notify(req);
    res.json({ ok: true, service: out(row) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Xóa khỏi danh sách. Hóa đơn cũ vẫn giữ tên + giá dịch vụ đã bán.
exports.remove = async (req, res) => {
  const id = toId(req.params.id);
  try {
    const [r] = await db.query("DELETE FROM services WHERE id = ?", [id]);
    if (!r.affectedRows) return fail(res, 404, "Không tìm thấy dịch vụ");
    notify(req);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ---------------- Báo cáo doanh thu dịch vụ ----------------
const p2 = (n) => String(n).padStart(2, "0");
const fmtDay = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
/** "YYYY-MM-DD" có thật (2026-02-30 -> null, JS tự dời sang 02/03 nên phải so lại) */
const parseDay = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && fmtDay(new Date(`${s}T00:00:00`)) === s ? String(s) : null);
function nextDay(s) {
  const d = new Date(`${s}T00:00:00`);
  d.setDate(d.getDate() + 1);
  return fmtDay(d);
}

// GET /api/services/report?from=YYYY-MM-DD&to=YYYY-MM-DD (tính cả 2 ngày)
// Doanh thu dịch vụ = giá x số lượng từng dòng dịch vụ (số còn giữ sau khi khách trả), chưa trừ giảm giá cả hóa đơn.
exports.report = async (req, res) => {
  const from = parseDay(req.query.from);
  const to = parseDay(req.query.to);
  if (!from || !to || from > to) return fail(res, 400, "Khoảng ngày không hợp lệ");
  const b = [`${from} 00:00:00`, `${nextDay(to)} 00:00:00`];
  const WHERE = "d.is_service = 1 AND d.qty > 0 AND i.created_at >= ? AND i.created_at < ?";
  try {
    const [[[sum]], [byService], [recent], [[all]], [[rep]]] = await Promise.all([
      db.query(
        `SELECT COALESCE(SUM(d.qty * d.price), 0) revenue, COALESCE(SUM(d.qty * d.cost_price), 0) cost,
                COALESCE(SUM(d.qty), 0) qty, COUNT(DISTINCT d.invoice_id) invoices
         FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id WHERE ${WHERE}`,
        b,
      ),
      db.query(
        `SELECT d.product_sku code, MAX(d.product_name) name, SUM(d.qty) qty, SUM(d.qty * d.price) revenue, SUM(d.qty * d.cost_price) cost
         FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id WHERE ${WHERE}
         GROUP BY d.product_sku, CASE WHEN d.product_sku = ? THEN d.product_name END
         ORDER BY revenue DESC, qty DESC LIMIT 100`,
        [...b, CUSTOM_CODE],
      ),
      db.query(
        `SELECT d.invoice_id, DATE_FORMAT(i.created_at, '%Y-%m-%d %H:%i') created, i.customer_name, d.product_sku code, d.product_name name,
                d.qty, d.price, d.qty * d.price amount
         FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id WHERE ${WHERE}
         ORDER BY i.created_at DESC, d.id DESC LIMIT 200`,
        b,
      ),
      db.query("SELECT COALESCE(SUM(final_total), 0) revenue FROM invoices WHERE created_at >= ? AND created_at < ?", b),
      db.query(
        `SELECT COALESCE(SUM(received_at >= ? AND received_at < ?), 0) received,
                COALESCE(SUM(status IN ('RETURNED', 'CANCELLED') AND returned_at >= ? AND returned_at < ?), 0) returned
         FROM repair_tickets`,
        [...b, ...b],
      ),
    ]);
    const n = (x) => Number(x) || 0;
    res.json({
      from,
      to,
      summary: {
        revenue: n(sum.revenue),
        cost: n(sum.cost),
        profit: n(sum.revenue) - n(sum.cost),
        qty: n(sum.qty),
        invoices: n(sum.invoices),
        all_revenue: n(all.revenue), // tổng doanh thu cả cửa hàng (để so tỉ lệ)
        repairs_received: n(rep.received),
        repairs_returned: n(rep.returned),
      },
      by_service: byService.map((r) => ({
        code: r.code,
        name: r.name,
        qty: n(r.qty),
        revenue: n(r.revenue),
        profit: n(r.revenue) - n(r.cost),
        custom: r.code === CUSTOM_CODE,
      })),
      recent: recent.map((r) => ({
        invoice_id: r.invoice_id,
        created: r.created,
        customer: r.customer_name || "Khách lẻ",
        code: r.code,
        name: r.name,
        qty: n(r.qty),
        price: n(r.price),
        amount: n(r.amount),
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.CUSTOM_CODE = CUSTOM_CODE;
exports.readMoney = readMoney;
