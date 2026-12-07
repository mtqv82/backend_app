// Số liệu trang Tổng quan (Dashboard).
// GET /api/dashboard?from=YYYY-MM-DD&to=YYYY-MM-DD[&prev_from=...&prev_to=...]   (tính cả 2 ngày đầu cuối)
//
// Doanh thu = tổng tiền hóa đơn (đã trừ chiết khấu, đã tính lại khi khách trả hàng).
// Lợi nhuận gộp = doanh thu - VAT - giá vốn của số hàng còn lại sau khi trả.
// Giá vốn lấy theo lúc bán; dòng bán chưa ghi giá vốn (= 0, hóa đơn cũ) thì tạm lấy giá vốn hiện tại của sản phẩm,
// vẫn bằng 0 thì đếm vào noCostItems để giao diện cảnh báo lãi có thể cao hơn thực tế.
const db = require("../config/db");

// Dịch vụ: chi phí ghi trên dòng hóa đơn (không lấy giá vốn sản phẩm trùng mã)
const COST = "CASE WHEN d.is_service = 1 THEN d.cost_price ELSE COALESCE(NULLIF(d.cost_price, 0), p.cost_price, 0) END";
// Dòng hàng chưa ghi giá vốn (lãi đang tính cao hơn thực tế). Dịch vụ (is_service) chi phí 0 là bình thường.
const NO_COST = `(d.is_service = 0 AND ${COST} = 0 AND d.price > 0)`;
const SOLD = "(d.qty - d.returned_qty)";
const DETAIL_FROM = `FROM invoice_details d
  JOIN invoices i ON i.id = d.invoice_id
  LEFT JOIN products p ON p.sku = d.product_sku
  WHERE i.created_at >= ? AND i.created_at < ?`;
const WARRANTY_DONE = "Đã trả khách";
const WARRANTY_READY = "Đã xong";
const MAX_DAYS = 1830; // 5 năm

const num = (v) => Number(v) || 0;
const rows = async (sql, params) => (await db.query(sql, params))[0];
const one = async (sql, params) => (await rows(sql, params))[0] || {};

// ---------- Ngày dạng "YYYY-MM-DD" (cộng trừ theo lịch, không lệch múi giờ) ----------
const DAY_MS = 86400000;
function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ""));
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(t);
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? t : null;
}
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const addDays = (day, n) => ymd(parseDay(day) + n * DAY_MS);
const spanDays = (from, to) => Math.round((parseDay(to) - parseDay(from)) / DAY_MS) + 1;
function localToday() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// [from, to] tính cả 2 đầu -> created_at >= from 00:00 AND created_at < (to + 1 ngày) 00:00
const bounds = (from, to) => [`${from} 00:00:00`, `${addDays(to, 1)} 00:00:00`];

function dayKeys(from, to) {
  const out = [];
  for (let t = parseDay(from), end = parseDay(to); t <= end; t += DAY_MS) out.push(ymd(t));
  return out;
}
function monthKeys(from, to) {
  let [y, m] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  const out = [];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) [m, y] = [1, y + 1];
  }
  return out;
}

// ---------- Các khối số liệu ----------

/** Chỉ số tổng của 1 khoảng thời gian */
async function summary(b) {
  const [inv, cost, pay, po] = await Promise.all([
    one(
      `SELECT COUNT(*) orders, COALESCE(SUM(final_total), 0) revenue, COALESCE(SUM(vat_amount), 0) vat,
              COALESCE(SUM(discount), 0) discount, COALESCE(SUM(debt_amount), 0) debt
       FROM invoices WHERE created_at >= ? AND created_at < ?`,
      b,
    ),
    one(
      `SELECT COALESCE(SUM(${SOLD} * ${COST}), 0) cogs, COALESCE(SUM(${SOLD}), 0) items,
              COALESCE(SUM(CASE WHEN ${NO_COST} THEN ${SOLD} ELSE 0 END), 0) no_cost
       ${DETAIL_FROM}`,
      b,
    ),
    one("SELECT COALESCE(SUM(amount_paid), 0) collected FROM debt_payments WHERE created_at >= ? AND created_at < ?", b),
    one(
      `SELECT COALESCE(SUM(CASE WHEN type = 'PURCHASE' THEN total_amount END), 0) purchase,
              COALESCE(SUM(CASE WHEN type = 'BUYBACK' THEN total_amount END), 0) buyback
       FROM purchase_orders WHERE status = 'COMPLETED' AND created_at >= ? AND created_at < ?`,
      b,
    ),
  ]);
  const revenue = num(inv.revenue);
  const vat = num(inv.vat);
  const cogs = num(cost.cogs);
  return {
    orders: num(inv.orders),
    revenue,
    vat,
    discount: num(inv.discount),
    cogs,
    profit: revenue - vat - cogs,
    debt: num(inv.debt),
    debtCollected: num(pay.collected),
    items: num(cost.items),
    noCostItems: num(cost.no_cost),
    purchase: num(po.purchase),
    buyback: num(po.buyback),
  };
}

/** Doanh thu / lãi theo từng ngày (khoảng dài hơn 62 ngày thì theo tháng), có đủ cả ngày không bán */
async function series(from, to, b) {
  const unit = spanDays(from, to) > 62 ? "month" : "day";
  const fmt = unit === "month" ? "%Y-%m" : "%Y-%m-%d";
  const [inv, cost] = await Promise.all([
    rows(
      `SELECT DATE_FORMAT(created_at, ?) k, COUNT(*) orders, SUM(final_total) revenue, SUM(vat_amount) vat
       FROM invoices WHERE created_at >= ? AND created_at < ? GROUP BY k`,
      [fmt, ...b],
    ),
    rows(`SELECT DATE_FORMAT(i.created_at, ?) k, SUM(${SOLD} * ${COST}) cogs ${DETAIL_FROM} GROUP BY k`, [fmt, ...b]),
  ]);
  const invByKey = new Map(inv.map((r) => [r.k, r]));
  const costByKey = new Map(cost.map((r) => [r.k, num(r.cogs)]));
  const keys = unit === "month" ? monthKeys(from, to) : dayKeys(from, to);
  return {
    unit,
    points: keys.map((key) => {
      const r = invByKey.get(key) || {};
      const revenue = num(r.revenue);
      return { key, orders: num(r.orders), revenue, profit: revenue - num(r.vat) - (costByKey.get(key) || 0) };
    }),
  };
}

/** Doanh số theo loại hàng (theo giá bán từng món, chưa trừ chiết khấu cả hóa đơn) */
async function categories(b) {
  const list = await rows(
    `SELECT CASE WHEN d.is_service = 1 THEN 'Dịch vụ' ELSE COALESCE(NULLIF(TRIM(p.category), ''), 'Khác') END cat,
            SUM(${SOLD} * d.price) amount, SUM(${SOLD}) sold
     ${DETAIL_FROM}
     GROUP BY cat HAVING sold > 0 ORDER BY amount DESC, sold DESC`,
    b,
  );
  return list.map((r) => ({ name: r.cat, revenue: num(r.amount), qty: num(r.sold) }));
}

async function topProducts(b) {
  const list = await rows(
    `SELECT d.product_sku sku, MAX(d.product_name) pname, SUM(${SOLD}) sold,
            SUM(${SOLD} * d.price) amount, SUM(${SOLD} * (d.price - ${COST})) gross,
            SUM(CASE WHEN ${NO_COST} THEN ${SOLD} ELSE 0 END) no_cost
     ${DETAIL_FROM}
     GROUP BY d.product_sku HAVING sold > 0 ORDER BY amount DESC, sold DESC LIMIT 8`,
    b,
  );
  return list.map((r) => ({
    sku: r.sku,
    name: r.pname,
    qty: num(r.sold),
    revenue: num(r.amount),
    profit: num(r.gross),
    noCost: num(r.no_cost) > 0, // có món chưa ghi giá vốn -> lãi đang tính cao hơn thực tế
  }));
}

/** Hàng sắp hết (mức báo lấy ở Cài đặt) + giá trị tồn kho */
async function stockInfo() {
  let threshold = 3;
  try {
    const s = await one("SELECT low_stock_limit FROM store_settings WHERE id = 1");
    if (s.low_stock_limit !== undefined && s.low_stock_limit !== null) threshold = num(s.low_stock_limit);
  } catch {
    // database chưa có cột low_stock_limit -> dùng mặc định 3
  }
  const [low, counts, value] = await Promise.all([
    rows("SELECT sku, name, stock, category FROM products WHERE stock <= ? ORDER BY stock ASC, name ASC LIMIT 8", [threshold]),
    one("SELECT COUNT(*) n, COALESCE(SUM(stock <= 0), 0) out_n FROM products WHERE stock <= ?", [threshold]),
    one(
      "SELECT COUNT(*) skus, COALESCE(SUM(stock), 0) units, COALESCE(SUM(stock * cost_price), 0) value FROM products WHERE stock > 0",
    ),
  ]);
  return {
    threshold,
    low: low.map((r) => ({ sku: r.sku, name: r.name, stock: num(r.stock), category: r.category || "" })),
    lowCount: num(counts.n),
    outCount: num(counts.out_n),
    skus: num(value.skus),
    units: num(value.units),
    value: num(value.value),
  };
}

/** Phiếu bảo hành đang giữ máy của khách (theo trạng thái) + số nhận / trả trong kỳ */
async function warrantyInfo(b) {
  const [byStatus, period] = await Promise.all([
    // Phiếu trống trạng thái tính như "Đang xử lý" (giá trị mặc định của cột)
    rows(
      `SELECT COALESCE(NULLIF(TRIM(status), ''), 'Đang xử lý') st, COUNT(*) n,
              COALESCE(SUM(return_date IS NOT NULL AND COALESCE(status, '') NOT IN (?, ?)
                           AND DATE(return_date) < CURDATE()), 0) late
       FROM warranties WHERE COALESCE(status, '') <> ? GROUP BY st`,
      [WARRANTY_READY, WARRANTY_DONE, WARRANTY_DONE],
    ),
    one(
      `SELECT COALESCE(SUM(receive_date >= ? AND receive_date < ?), 0) received,
              COALESCE(SUM(status = ? AND return_date >= ? AND return_date < ?), 0) returned
       FROM warranties`,
      [...b, WARRANTY_DONE, ...b],
    ),
  ]);
  const open = byStatus.map((r) => ({ status: r.st, count: num(r.n) }));
  return {
    open,
    openTotal: open.reduce((s, r) => s + r.count, 0),
    overdue: byStatus.reduce((s, r) => s + num(r.late), 0),
    received: num(period.received),
    returned: num(period.returned),
  };
}

/** Khách đang nợ (mọi thời điểm) */
async function receivables() {
  const [total, top] = await Promise.all([
    one(
      `SELECT COALESCE(SUM(debt_amount), 0) total, COUNT(DISTINCT customer_id) with_profile,
              COUNT(DISTINCT CASE WHEN customer_id IS NULL THEN customer_name END) no_profile
       FROM invoices WHERE debt_amount > 0`,
    ),
    // Không ghép chuỗi giữa 2 bảng trong SQL (2 bảng có thể khác collation) -> chọn tên ở JS
    rows(
      `SELECT i.customer_id cid, MAX(c.name) cname, MAX(i.customer_name) iname, MAX(c.phone) phone,
              SUM(i.debt_amount) debt, COUNT(*) invoices, DATE_FORMAT(MIN(i.created_at), '%Y-%m-%d') oldest
       FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
       WHERE i.debt_amount > 0
       GROUP BY i.customer_id, CASE WHEN i.customer_id IS NULL THEN i.customer_name END
       ORDER BY debt DESC LIMIT 5`,
    ),
  ]);
  return {
    total: num(total.total),
    debtors: num(total.with_profile) + num(total.no_profile),
    top: top.map((r) => ({
      customerId: r.cid,
      name: r.cname || r.iname || "Khách lẻ",
      phone: r.phone || "",
      debt: num(r.debt),
      invoices: num(r.invoices),
      oldest: r.oldest,
    })),
  };
}

async function recentInvoices() {
  const list = await rows(
    `SELECT i.id, i.customer_name, i.final_total, i.debt_amount, DATE_FORMAT(i.created_at, '%Y-%m-%d %H:%i') created,
            (SELECT COALESCE(SUM(qty - returned_qty), 0) FROM invoice_details WHERE invoice_id = i.id) items
     FROM invoices i ORDER BY i.id DESC LIMIT 6`,
  );
  return list.map((r) => ({
    id: r.id,
    customer: r.customer_name || "Khách lẻ",
    total: num(r.final_total),
    debt: num(r.debt_amount),
    created: r.created,
    items: num(r.items),
  }));
}

exports.getDashboard = async (req, res) => {
  try {
    const today = localToday();
    const from = String(req.query.from || `${today.slice(0, 8)}01`);
    const to = String(req.query.to || today);
    if (!parseDay(from) || !parseDay(to) || from > to) {
      return res.status(400).json({ error: "Khoảng ngày không hợp lệ (cần from <= to, dạng YYYY-MM-DD)" });
    }
    if (spanDays(from, to) > MAX_DAYS) return res.status(400).json({ error: "Khoảng ngày tối đa 5 năm" });

    const prevFrom = req.query.prev_from ? String(req.query.prev_from) : null;
    const prevTo = req.query.prev_to ? String(req.query.prev_to) : null;
    const hasPrev = prevFrom || prevTo;
    if (hasPrev && (!parseDay(prevFrom) || !parseDay(prevTo) || prevFrom > prevTo || spanDays(prevFrom, prevTo) > MAX_DAYS)) {
      return res.status(400).json({ error: "Kỳ so sánh không hợp lệ" });
    }

    const b = bounds(from, to);
    const [current, previous, chart, cats, top, todaySummary, stock, warranties, debts, recent] = await Promise.all([
      summary(b),
      hasPrev ? summary(bounds(prevFrom, prevTo)) : null,
      series(from, to, b),
      categories(b),
      topProducts(b),
      summary(bounds(today, today)),
      stockInfo(),
      warrantyInfo(b),
      receivables(),
      recentInvoices(),
    ]);

    res.json({
      range: { from, to, prevFrom, prevTo, days: spanDays(from, to), today },
      current,
      previous,
      series: chart,
      categories: cats,
      topProducts: top,
      today: todaySummary,
      stock,
      warranties,
      receivables: debts,
      recent,
    });
  } catch (err) {
    console.error("LỖI DASHBOARD:", err.message);
    res.status(500).json({ error: err.message });
  }
};

// Cho test
exports._internal = { parseDay, addDays, spanDays, dayKeys, monthKeys, bounds };
