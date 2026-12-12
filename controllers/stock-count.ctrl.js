// KIỂM KÊ KHO (trang "Kiểm kê kho", src/js/stock-count.js)
// Mỗi tháng lập 1 phiếu: app ghi lại số tồn trên app lúc đó -> in phiếu / xuất Excel để đếm ->
// nhập lại số thực tế (gõ tay, nhập file Excel đã điền, hoặc quét serial) -> xem hàng nào thiếu / thừa -> chốt phiếu
// -> (tùy chọn) cân bằng kho.
// - Lập phiếu, đếm, chốt: chỉ so sánh và báo cáo, KHÔNG sửa tồn kho. Chỉ "Cân bằng kho" (phiếu đã chốt) mới sửa
//   tồn kho + thẻ kho (loại STOCKTAKE), và hoàn tác được.
// - Nhập / bán sau lúc lấy số tính từ thẻ kho (stock_movements có id > movement_from), để biết
//   chỗ lệch có thể do bán hàng trong lúc đang đếm.
// - "Đã bù đơn" (settled): hàng thiếu vì đã xuất mà quên lên đơn, sau đó làm đơn bù (hoặc thừa vì quên phiếu nhập)
//   -> phần nhập / bán sau lúc lấy số của dòng đó được tính vào số trên app, chỉ tới mức bằng chỗ lệch.
// - Serial (stock_count_serials): quét serial thấy được -> FOUND. Lúc chốt, mã đã quét serial thì serial còn trong
//   kho trên app mà không thấy ghi MISSING. Cân bằng kho: MISSING -> product_serials LOST, serial lạ chưa có trên app
//   -> thêm vào kho.
const db = require("../config/db");
const { logMovement } = require("../services/stock");

const MAX_QTY = 1000000;
const MAX_ROWS = 10000;
const MAX_SERIALS = 2000;
const OPEN = "OPEN";
const DONE = "DONE";

const pad = (n) => String(n).padStart(2, "0");
const lc = (s) => String(s ?? "").trim().toLowerCase();
const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const fail = (res, status, error, extra = {}) => res.status(status).json({ error, ...extra });
const defaultTitle = (d = new Date()) => `Kiểm kê tháng ${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
const LOCKED = "Phiếu đã chốt. Bấm \"Mở lại phiếu\" nếu cần sửa.";
const BALANCED = "Phiếu đã cân bằng kho. Bấm \"Hoàn tác cân bằng kho\" (menu …) trước.";

// Báo các máy khác đang mở trang Kiểm kê. client = mã của máy vừa sửa (header X-QV-Client) để máy đó bỏ qua.
const notify = (req, id) =>
  req.app.get("io")?.emit("stock-counts:changed", { id, client: String(req.get("X-QV-Client") || "").slice(0, 64) });

/** Số đếm thực tế: rỗng / null = chưa đếm; số nguyên 0..MAX_QTY. Sai -> undefined */
function readQty(v) {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n <= MAX_QTY ? n : undefined;
}

// latest = đọc bản mới nhất đã lưu (FOR UPDATE). Lần thử lại sau khi trùng mã phải dùng, vì đọc thường trong
// transaction chỉ thấy dữ liệu lúc bắt đầu transaction -> không thấy mã máy kia vừa lập -> trùng mãi.
async function nextCode(conn, latest = false) {
  const d = new Date();
  const prefix = `KK-${String(d.getFullYear()).slice(-2)}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`;
  const [[row]] = await conn.query(
    `SELECT code FROM stock_counts WHERE code LIKE ? ORDER BY LENGTH(code) DESC, code DESC LIMIT 1${latest ? " FOR UPDATE" : ""}`,
    [`${prefix}%`],
  );
  const n = row ? (parseInt(row.code.slice(prefix.length), 10) || 0) + 1 : 1;
  return prefix + pad(n);
}

function parseScope(s) {
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const outHead = (h) => ({
  id: h.id,
  code: h.code,
  title: h.title,
  scope: parseScope(h.scope), // null = tất cả loại hàng
  only_in_stock: !!h.only_in_stock,
  status: h.status,
  snapshot_at: iso(h.snapshot_at),
  created_at: iso(h.created_at),
  done_at: iso(h.done_at),
  balanced_at: iso(h.balanced_at),
  note: h.note || "",
});

/**
 * Phần "sau đó" được tính vào số trên app khi dòng đã đánh dấu "Đã bù đơn": cùng chiều với chỗ lệch
 * và không quá chỗ lệch (vd lệch -1, sau đó -3 -> tính -1). Không áp dụng được -> 0.
 * Giống hàm adjOf trong src/js/stock-count.js.
 */
function settleAdj(system, counted, later, settled) {
  if (!settled || counted === null || counted === undefined || !later) return 0;
  const d = Number(counted) - Number(system);
  if (d < 0 && later < 0) return Math.max(later, d);
  if (d > 0 && later > 0) return Math.min(later, d);
  return 0;
}

const ITEM_SQL = `SELECT i.id, i.product_id, COALESCE(p.sku, i.product_sku) AS sku, i.product_name AS name, i.category, i.brand,
    i.system_qty, i.counted_qty, i.later_change, i.settled, i.cost_price, i.note, i.counted_at, i.auto_zero, i.adjusted_qty,
    p.stock AS current_stock, (p.id IS NULL) AS deleted,
    (SELECT COUNT(*) FROM product_serials ps WHERE ps.product_sku = p.sku AND ps.status = 'IN_STOCK') AS serial_stock
  FROM stock_count_items i
  LEFT JOIN products p ON p.id = i.product_id
  LEFT JOIN categories c ON c.name = i.category`;
const ITEM_ORDER = "ORDER BY c.id IS NULL, c.id, i.category, i.product_name, i.id";

/** Tổng nhập (+) / xuất (-) theo mã SKU trên thẻ kho trong khoảng id (from, to] */
async function laterMap(conn, from, to = null) {
  const [rows] = await conn.query(
    `SELECT product_sku AS sku, SUM(change_qty) AS n FROM stock_movements
     WHERE id > ?${to === null ? "" : " AND id <= ?"} GROUP BY product_sku`,
    to === null ? [from] : [from, to],
  );
  return new Map(rows.map((r) => [lc(r.sku), Number(r.n) || 0]));
}

const num = (v) => (v === null || v === undefined ? null : Number(v));
const outItem = (r, later) => ({
  id: r.id,
  product_id: r.product_id,
  sku: r.sku,
  name: r.name,
  category: r.category || "",
  brand: r.brand || "",
  system_qty: Number(r.system_qty) || 0,
  counted_qty: num(r.counted_qty),
  later_change: later !== undefined ? later : Number(r.later_change) || 0,
  settled: !!r.settled,
  cost_price: Number(r.cost_price) || 0,
  note: r.note || "",
  counted_at: iso(r.counted_at),
  auto_zero: !!r.auto_zero,
  adjusted_qty: num(r.adjusted_qty),
  current_stock: num(r.current_stock),
  serial_stock: Number(r.serial_stock) || 0, // số serial đang trong kho trên app (bây giờ)
  deleted: !!r.deleted,
});

async function itemsOf(conn, head, where = "", params = []) {
  const [rows] = await conn.query(`${ITEM_SQL} WHERE i.count_id = ?${where} ${ITEM_ORDER}`, [head.id, ...params]);
  const live = head.status === OPEN ? await laterMap(conn, head.movement_from) : null;
  return rows.map((r) => outItem(r, live ? live.get(lc(r.sku)) || 0 : undefined));
}

const loadHead = async (conn, id, lock = false) =>
  (await conn.query(`SELECT * FROM stock_counts WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [id]))[0][0] || null;

/**
 * Serial của phiếu: [{ item_id, serial, state, on_app, applied, app_status, app_sku }]
 * state: "found" = đã quét thấy, "wait" = đang trong kho trên app, chưa thấy (phiếu đang mở),
 *        "missing" = không thấy (ghi lúc chốt, chỉ cho mã đã quét serial).
 * on_app: serial thấy được đang nằm trong kho của đúng mã này trên app (false = serial lạ: đã bán, mã khác, chưa có).
 * Phiếu đang mở tính theo app lúc này; phiếu đã chốt theo bảng ghi lúc chốt. itemIds: chỉ các dòng này.
 */
async function serialsOf(conn, head, itemIds = null) {
  if (itemIds && !itemIds.length) return [];
  const only = itemIds ? " AND i.id IN (?)" : "";
  const params = itemIds ? [head.id, itemIds] : [head.id];
  const open = head.status === OPEN;
  const [scan] = await conn.query(
    `SELECT s.item_id, s.serial_number AS serial, s.state, s.on_app, s.applied,
       ps.status AS app_status, ps.product_sku AS app_sku, COALESCE(p.sku, i.product_sku) AS item_sku
     FROM stock_count_serials s
     JOIN stock_count_items i ON i.id = s.item_id
     LEFT JOIN products p ON p.id = i.product_id
     LEFT JOIN product_serials ps ON ps.serial_number = s.serial_number
     WHERE s.count_id = ?${only}
     ORDER BY s.id`,
    params,
  );
  const out = [];
  const seen = new Set();
  for (const r of scan) {
    seen.add(lc(r.serial));
    const live = r.app_status === "IN_STOCK" && lc(r.app_sku) === lc(r.item_sku);
    out.push({
      item_id: r.item_id,
      serial: r.serial,
      state: r.state === "MISSING" ? "missing" : "found",
      on_app: r.state === "MISSING" ? true : open ? live : !!r.on_app,
      applied: r.applied || null,
      app_status: r.app_status || null,
      app_sku: r.app_sku || null,
    });
  }
  if (open) {
    const [stock] = await conn.query(
      `SELECT i.id AS item_id, ps.serial_number AS serial, ps.product_sku AS app_sku
       FROM stock_count_items i
       LEFT JOIN products p ON p.id = i.product_id
       JOIN product_serials ps ON ps.product_sku = COALESCE(p.sku, i.product_sku) AND ps.status = 'IN_STOCK'
       WHERE i.count_id = ?${only}
       ORDER BY ps.id`,
      params,
    );
    for (const r of stock) {
      if (seen.has(lc(r.serial))) continue;
      out.push({ item_id: r.item_id, serial: r.serial, state: "wait", on_app: true, applied: null, app_status: "IN_STOCK", app_sku: r.app_sku });
    }
  }
  return out;
}

/** Số serial đã quét thấy của từng dòng: Map(item_id -> n) */
async function foundCounts(conn, countId, itemIds = null) {
  if (itemIds && !itemIds.length) return new Map();
  const [rows] = await conn.query(
    `SELECT item_id, COUNT(*) AS n FROM stock_count_serials WHERE count_id = ? AND state = 'FOUND'${itemIds ? " AND item_id IN (?)" : ""}
     GROUP BY item_id`,
    itemIds ? [countId, itemIds] : [countId],
  );
  return new Map(rows.map((r) => [r.item_id, Number(r.n) || 0]));
}

/** Thêm 1 sản phẩm vào phiếu: số trên app = tồn hiện tại trừ phần nhập / bán sau lúc lấy số */
async function addProduct(conn, head, p) {
  const [[m]] = await conn.query(
    "SELECT COALESCE(SUM(change_qty), 0) AS n FROM stock_movements WHERE product_sku = ? AND id > ?",
    [p.sku, head.movement_from],
  );
  const [r] = await conn.query(
    `INSERT INTO stock_count_items (count_id, product_id, product_sku, product_name, category, brand, system_qty, cost_price)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [head.id, p.id, p.sku, p.name || "", p.category || null, p.brand || null, Number(p.stock) - Number(m.n), Number(p.cost_price) || 0],
  );
  return r.insertId;
}

const PRODUCT_COLS = "id, sku, name, category, brand, stock, cost_price";

// ---------------- Danh sách phiếu ----------------
exports.list = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT s.*, COUNT(i.id) AS total,
         SUM(i.counted_qty IS NOT NULL) AS counted,
         SUM(i.counted_qty = i.system_qty) AS matched,
         SUM(i.counted_qty < i.system_qty) AS short_n,
         SUM(CASE WHEN i.counted_qty < i.system_qty THEN i.system_qty - i.counted_qty ELSE 0 END) AS short_qty,
         SUM(i.counted_qty > i.system_qty) AS over_n,
         SUM(CASE WHEN i.counted_qty > i.system_qty THEN i.counted_qty - i.system_qty ELSE 0 END) AS over_qty
       FROM stock_counts s
       LEFT JOIN stock_count_items i ON i.count_id = s.id
       GROUP BY s.id
       ORDER BY s.id DESC
       LIMIT 300`,
    );
    const out = rows.map((r) => ({
      ...outHead(r),
      total: Number(r.total) || 0,
      counted: Number(r.counted) || 0,
      matched: Number(r.matched) || 0,
      settled_n: 0, // khớp sau khi tính đơn bù
      short_n: Number(r.short_n) || 0,
      short_qty: Number(r.short_qty) || 0,
      over_n: Number(r.over_n) || 0,
      over_qty: Number(r.over_qty) || 0,
    }));

    // Dòng "Đã bù đơn": chuyển từ thiếu / thừa sang khớp (hoặc bớt số lệch)
    const byId = new Map(rows.map((r, i) => [r.id, { head: r, sum: out[i] }]));
    const [st] = byId.size
      ? await db.query(
          `SELECT i.count_id, COALESCE(p.sku, i.product_sku) AS sku, i.system_qty, i.counted_qty, i.later_change
           FROM stock_count_items i LEFT JOIN products p ON p.id = i.product_id
           WHERE i.settled = 1 AND i.counted_qty IS NOT NULL AND i.counted_qty <> i.system_qty AND i.count_id IN (?)`,
          [[...byId.keys()]],
        )
      : [[]];
    const live = new Map(); // phiếu đang mở: "sau đó" tính tới bây giờ
    for (const r of st) {
      const c = byId.get(r.count_id);
      let later = Number(r.later_change) || 0;
      if (c.head.status === OPEN) {
        if (!live.has(r.count_id)) live.set(r.count_id, await laterMap(db, c.head.movement_from));
        later = live.get(r.count_id).get(lc(r.sku)) || 0;
      }
      const d = r.counted_qty - r.system_qty;
      const adj = settleAdj(r.system_qty, r.counted_qty, later, true);
      if (!adj) continue;
      const s = c.sum;
      if (d < 0) {
        s.short_n--;
        s.short_qty += d;
      } else {
        s.over_n--;
        s.over_qty -= d;
      }
      const left = d - adj;
      if (!left) s.settled_n++;
      else if (left < 0) {
        s.short_n++;
        s.short_qty -= left;
      } else {
        s.over_n++;
        s.over_qty += left;
      }
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ---------------- Lập phiếu: các loại hàng + số mã từng loại ----------------
exports.scope = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT COALESCE(TRIM(category), '') AS category, COUNT(*) AS total, SUM(stock <> 0) AS in_stock
       FROM products GROUP BY COALESCE(TRIM(category), '')`,
    );
    const [cats] = await db.query("SELECT name FROM categories ORDER BY id");
    const order = new Map(cats.map((c, i) => [lc(c.name), i]));
    const pos = (c) => (order.has(lc(c)) ? order.get(lc(c)) : 1e9);
    const categories = rows
      .map((r) => ({ category: r.category, total: Number(r.total) || 0, in_stock: Number(r.in_stock) || 0 }))
      .sort((a, b) => pos(a.category) - pos(b.category) || (a.category ? 0 : 1) - (b.category ? 0 : 1) || a.category.localeCompare(b.category, "vi"));
    const [open] = await db.query("SELECT id, code, title FROM stock_counts WHERE status = ? ORDER BY id DESC", [OPEN]);
    res.json({ categories, open, default_title: defaultTitle() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.create = async (req, res) => {
  const b = req.body || {};
  const title = String(b.title ?? "").trim().slice(0, 255) || defaultTitle();
  let cats = null; // null = tất cả loại
  if (Array.isArray(b.categories)) {
    cats = [...new Set(b.categories.map((c) => String(c ?? "").trim().slice(0, 50)))].slice(0, 500);
    if (!cats.length) return fail(res, 400, "Chọn ít nhất 1 loại hàng");
  }
  const onlyInStock = b.only_in_stock !== false;

  const conn = await db.getConnection();
  let locked = false;
  try {
    // Khóa tuần tự việc cấp mã (lấy TRƯỚC khi mở giao dịch): nhiều máy lập phiếu cùng lúc mà đọc mã lớn nhất bằng
    // FOR UPDATE sẽ tranh khóa khoảng và 1 máy bị Deadlock (lỗi 500)
    const [[lk]] = await conn.query("SELECT GET_LOCK('qv_stockcount_code', 10) AS l");
    if (lk.l !== 1) return fail(res, 503, "Máy chủ đang bận lập phiếu khác, thử lại sau vài giây.");
    locked = true;
    await conn.beginTransaction();
    // Mốc thẻ kho + tồn kho đọc trong cùng 1 transaction -> cùng 1 thời điểm
    const [[mv]] = await conn.query("SELECT COALESCE(MAX(id), 0) AS n FROM stock_movements");
    const where = [];
    const params = [];
    if (cats) {
      where.push("COALESCE(TRIM(category), '') IN (?)");
      params.push(cats);
    }
    if (onlyInStock) where.push("stock <> 0");
    const [prods] = await conn.query(
      `SELECT ${PRODUCT_COLS} FROM products${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`,
      params,
    );
    if (!prods.length) {
      await conn.rollback();
      return fail(res, 400, onlyInStock
        ? "Không có sản phẩm nào đang có tồn trong các loại đã chọn. Bỏ tích \"Chỉ lấy hàng đang có tồn\" nếu muốn kiểm cả hàng tồn 0."
        : "Không có sản phẩm nào trong các loại đã chọn.");
    }

    let id = null;
    let code = "";
    for (let tries = 0; !id; tries++) {
      code = await nextCode(conn, tries > 0);
      try {
        const [ins] = await conn.query(
          "INSERT INTO stock_counts (code, title, scope, only_in_stock, movement_from, snapshot_at) VALUES (?, ?, ?, ?, ?, NOW())",
          [code, title, cats ? JSON.stringify(cats) : "", onlyInStock ? 1 : 0, Number(mv.n) || 0],
        );
        id = ins.insertId;
      } catch (e) {
        if (e.code !== "ER_DUP_ENTRY" || tries >= 3) throw e; // 2 máy lập phiếu cùng lúc
      }
    }
    for (let i = 0; i < prods.length; i += 500) {
      const rows = prods.slice(i, i + 500).map((p) => [
        id, p.id, p.sku, p.name || "", p.category || null, p.brand || null, Number(p.stock) || 0, Number(p.cost_price) || 0,
      ]);
      await conn.query(
        "INSERT INTO stock_count_items (count_id, product_id, product_sku, product_name, category, brand, system_qty, cost_price) VALUES ?",
        [rows],
      );
    }
    await conn.commit();
    notify(req, id);
    res.json({ ok: true, id, code, items: prods.length });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('qv_stockcount_code')").catch(() => {});
    conn.release();
  }
};

// ---------------- Xem 1 phiếu ----------------
exports.detail = async (req, res) => {
  const id = toId(req.params.id);
  try {
    const head = id && (await loadHead(db, id));
    if (!head) return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    res.json({ ...outHead(head), items: await itemsOf(db, head), serials: await serialsOf(db, head) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Đổi tên / ghi chú phiếu (cả khi đã chốt)
exports.update = async (req, res) => {
  const id = toId(req.params.id);
  const b = req.body || {};
  const sets = [];
  const params = [];
  if (b.title !== undefined) {
    const t = String(b.title ?? "").trim().slice(0, 255);
    if (!t) return fail(res, 400, "Tên phiếu không được để trống");
    sets.push("title = ?");
    params.push(t);
  }
  if (b.note !== undefined) {
    sets.push("note = ?");
    params.push(String(b.note ?? "").trim().slice(0, 5000) || null);
  }
  if (!sets.length) return fail(res, 400, "Không có gì để lưu");
  try {
    const [r] = await db.query(`UPDATE stock_counts SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
    if (!r.affectedRows) return fail(res, 404, "Không tìm thấy phiếu kiểm kê");
    notify(req, id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.remove = async (req, res) => {
  const id = toId(req.params.id);
  try {
    // Phiếu đã cân bằng kho: thẻ kho trỏ tới phiếu này, hoàn tác trước rồi mới xóa
    const [r] = await db.query("DELETE FROM stock_counts WHERE id = ? AND balanced_at IS NULL", [id]);
    if (!r.affectedRows) {
      const head = id && (await loadHead(db, id));
      return head ? fail(res, 409, BALANCED) : fail(res, 404, "Không tìm thấy phiếu kiểm kê");
    }
    notify(req, id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ---------------- Số đếm thực tế ----------------
// PUT /:id/items { items: [{ id | sku, counted?, note?, row? }], add_missing? }
// - counted: rỗng / null = xóa số (chưa đếm); số nguyên 0..1.000.000
// - add_missing: mã SKU có trên app nhưng chưa có trong phiếu thì thêm vào phiếu (nhập file Excel)
// Sai 1 dòng là không lưu gì.
exports.saveItems = async (req, res) => {
  const id = toId(req.params.id);
  const list = Array.isArray(req.body?.items) ? req.body.items : null;
  const addMissing = req.body?.add_missing === true;
  if (!list || !list.length) return fail(res, 400, "Không có dòng nào để lưu");
  if (list.length > MAX_ROWS) return fail(res, 400, `Tối đa ${MAX_ROWS} dòng mỗi lần`);

  const entries = [];
  for (const [i, e] of list.entries()) {
    const where = e?.row ? `Dòng ${e.row}` : `Dòng ${i + 1}`;
    if (!e || typeof e !== "object") return fail(res, 400, `${where}: dữ liệu không hợp lệ`);
    const itemId = toId(e.id);
    const sku = String(e.sku ?? "").trim();
    if (!itemId && !sku) return fail(res, 400, `${where}: thiếu mã sản phẩm`);
    const hasQty = Object.prototype.hasOwnProperty.call(e, "counted");
    const qty = hasQty ? readQty(e.counted) : undefined;
    if (hasQty && qty === undefined) {
      return fail(res, 400, `${where}${sku ? ` (${sku})` : ""}: số thực tế phải là số nguyên từ 0 đến ${MAX_QTY.toLocaleString("vi-VN")}`);
    }
    const hasNote = e.note !== undefined;
    const note = hasNote ? String(e.note ?? "").trim().slice(0, 255) || null : undefined;
    if (!hasQty && !hasNote) continue;
    entries.push({ itemId, sku, hasQty, qty, hasNote, note });
  }
  if (!entries.length) return fail(res, 400, "Không có số thực tế hay ghi chú nào để lưu");

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (head.status !== OPEN) {
      await conn.rollback();
      return fail(res, 409, LOCKED);
    }

    const [cur] = await conn.query(
      `SELECT i.id, i.product_id, i.product_sku, p.sku AS cur_sku FROM stock_count_items i
       LEFT JOIN products p ON p.id = i.product_id WHERE i.count_id = ?`,
      [id],
    );
    const byId = new Set(cur.map((r) => r.id));
    const bySku = new Map();
    const byProduct = new Map();
    for (const r of cur) {
      bySku.set(lc(r.product_sku), r.id);
      if (r.cur_sku) bySku.set(lc(r.cur_sku), r.id); // mã SKU đã đổi sau lúc lập phiếu
      if (r.product_id) byProduct.set(r.product_id, r.id);
    }

    const unknown = [];
    const touched = new Set();
    let added = 0;
    for (const e of entries) {
      let itemId = e.itemId && byId.has(e.itemId) ? e.itemId : null;
      if (!itemId && e.sku) itemId = bySku.get(lc(e.sku)) || null;
      if (!itemId && e.sku && addMissing) {
        const [[p]] = await conn.query(`SELECT ${PRODUCT_COLS} FROM products WHERE sku = ?`, [e.sku]);
        if (p) {
          itemId = byProduct.get(p.id) || (await addProduct(conn, head, p));
          if (!byProduct.has(p.id)) added++;
          byId.add(itemId);
          bySku.set(lc(p.sku), itemId);
          byProduct.set(p.id, itemId);
        }
      }
      if (!itemId) {
        if (e.itemId && !e.sku) {
          await conn.rollback();
          return fail(res, 409, "Dòng này không còn trong phiếu (máy khác vừa xóa). Tải lại phiếu.");
        }
        unknown.push(e.sku);
        continue;
      }
      const sets = [];
      const params = [];
      if (e.hasQty) {
        // counted_at gán trước (dùng giá trị cũ của counted_qty): chỉ đổi giờ khi số đổi
        sets.push("counted_at = IF(counted_qty <=> ?, counted_at, IF(? IS NULL, NULL, NOW()))", "counted_qty = ?", "auto_zero = 0");
        params.push(e.qty, e.qty, e.qty);
      }
      if (e.hasNote) {
        sets.push("note = ?");
        params.push(e.note);
      }
      await conn.query(`UPDATE stock_count_items SET ${sets.join(", ")} WHERE id = ? AND count_id = ?`, [...params, itemId, id]);
      touched.add(itemId);
    }
    await conn.commit();

    const items = touched.size ? await itemsOf(db, head, " AND i.id IN (?)", [[...touched]]) : [];
    if (touched.size) notify(req, id);
    res.json({ ok: true, updated: touched.size, added, unknown: [...new Set(unknown)], items });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// Thêm 1 sản phẩm vào phiếu (hàng tìm thấy khi đếm nhưng phiếu chưa có)
exports.addItem = async (req, res) => {
  const id = toId(req.params.id);
  const productId = toId(req.body?.product_id);
  const sku = String(req.body?.sku ?? "").trim();
  if (!productId && !sku) return fail(res, 400, "Chọn sản phẩm cần thêm");
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (head.status !== OPEN) {
      await conn.rollback();
      return fail(res, 409, LOCKED);
    }
    const [[p]] = await conn.query(
      `SELECT ${PRODUCT_COLS} FROM products WHERE ${productId ? "id = ?" : "sku = ?"}`,
      [productId || sku],
    );
    if (!p) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy sản phẩm trên app");
    }
    const [[dup]] = await conn.query("SELECT id FROM stock_count_items WHERE count_id = ? AND product_id = ?", [id, p.id]);
    if (dup) {
      await conn.rollback();
      return fail(res, 409, "Sản phẩm này đã có trong phiếu", { item_id: dup.id });
    }
    const itemId = await addProduct(conn, head, p);
    await conn.commit();
    const [item] = await itemsOf(db, head, " AND i.id = ?", [itemId]);
    notify(req, id);
    res.json({ ok: true, item });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.removeItem = async (req, res) => {
  const id = toId(req.params.id);
  const itemId = toId(req.params.itemId);
  try {
    const head = id && (await loadHead(db, id));
    if (!head) return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    if (head.status !== OPEN) return fail(res, 409, LOCKED);
    const [r] = await db.query("DELETE FROM stock_count_items WHERE id = ? AND count_id = ?", [itemId, id]);
    if (!r.affectedRows) return fail(res, 404, "Dòng này không còn trong phiếu");
    notify(req, id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ---------------- Đã bù đơn ----------------
// POST /:id/items/:itemId/settle { settled: true | false }
// Bật: dòng phải đã đếm, đang lệch, và có nhập / bán sau lúc lấy số cùng chiều với chỗ lệch.
exports.settleItem = async (req, res) => {
  const id = toId(req.params.id);
  const itemId = toId(req.params.itemId);
  const on = req.body?.settled === true;
  try {
    const head = id && (await loadHead(db, id));
    if (!head) return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    if (head.status !== OPEN) return fail(res, 409, LOCKED);
    const [item] = itemId ? await itemsOf(db, head, " AND i.id = ?", [itemId]) : [];
    if (!item) return fail(res, 404, "Dòng này không còn trong phiếu. Tải lại phiếu.");
    if (on && !settleAdj(item.system_qty, item.counted_qty, item.later_change, true)) {
      return fail(
        res,
        400,
        item.counted_qty === null
          ? "Mã này chưa nhập số thực tế"
          : "Mã này không có đơn bán / phiếu nhập nào sau lúc lấy số khớp với chỗ lệch (có thể đơn bù vừa bị xóa). Tải lại phiếu.",
      );
    }
    await db.query("UPDATE stock_count_items SET settled = ? WHERE id = ? AND count_id = ?", [on ? 1 : 0, itemId, id]);
    notify(req, id);
    res.json({ ok: true, item: { ...item, settled: on } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ---------------- Lấy lại số trên app (phiếu lập từ trước, giờ mới đếm) ----------------
exports.resnapshot = async (req, res) => {
  const id = toId(req.params.id);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (head.status !== OPEN) {
      await conn.rollback();
      return fail(res, 409, LOCKED);
    }
    const [[mv]] = await conn.query("SELECT COALESCE(MAX(id), 0) AS n FROM stock_movements");
    await conn.query(
      `UPDATE stock_count_items i JOIN products p ON p.id = i.product_id
       SET i.system_qty = p.stock, i.cost_price = p.cost_price, i.product_sku = p.sku, i.product_name = p.name,
           i.category = p.category, i.brand = p.brand
       WHERE i.count_id = ?`,
      [id],
    );
    // Số mới đã gồm các đơn bù -> bỏ đánh dấu "Đã bù đơn"
    await conn.query("UPDATE stock_count_items SET settled = 0 WHERE count_id = ?", [id]);
    await conn.query("UPDATE stock_counts SET movement_from = ?, snapshot_at = NOW() WHERE id = ?", [Number(mv.n) || 0, id]);
    await conn.commit();
    notify(req, id);
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// ---------------- Chốt / mở lại ----------------
// POST /:id/finish { uncounted: "zero" | "keep" } - dòng chưa nhập số: coi là 0 (không thấy hàng) hoặc để "chưa đếm"
exports.finish = async (req, res) => {
  const id = toId(req.params.id);
  const zero = req.body?.uncounted === "zero";
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (head.status !== OPEN) {
      await conn.rollback();
      return fail(res, 409, "Phiếu này đã chốt rồi");
    }
    const [[mv]] = await conn.query("SELECT COALESCE(MAX(id), 0) AS n FROM stock_movements");
    const to = Number(mv.n) || 0;
    // Ghi lại phần nhập / bán sau lúc lấy số (đến lúc chốt) để xem lại sau này vẫn đúng
    await conn.query(
      `UPDATE stock_count_items i
       LEFT JOIN products p ON p.id = i.product_id
       LEFT JOIN (SELECT product_sku, SUM(change_qty) AS n FROM stock_movements WHERE id > ? AND id <= ? GROUP BY product_sku) m
         ON m.product_sku = COALESCE(p.sku, i.product_sku)
       SET i.later_change = COALESCE(m.n, 0)
       WHERE i.count_id = ?`,
      [head.movement_from, to, id],
    );
    if (zero) {
      // auto_zero: mở lại phiếu thì các dòng này trả về "chưa đếm" (không lẫn với dòng đếm thật ra 0)
      await conn.query(
        "UPDATE stock_count_items SET counted_qty = 0, counted_at = NOW(), auto_zero = 1 WHERE count_id = ? AND counted_qty IS NULL",
        [id],
      );
    }
    // Serial: ghi lại serial lạ (không nằm trong kho của mã đó trên app) và serial không thấy của các mã đã quét serial
    await conn.query(
      `UPDATE stock_count_serials s
       JOIN stock_count_items i ON i.id = s.item_id
       LEFT JOIN products p ON p.id = i.product_id
       LEFT JOIN product_serials ps ON ps.serial_number = s.serial_number
       SET s.on_app = COALESCE(ps.status = 'IN_STOCK' AND ps.product_sku = COALESCE(p.sku, i.product_sku), 0)
       WHERE s.count_id = ? AND s.state = 'FOUND'`,
      [id],
    );
    await conn.query(
      `INSERT INTO stock_count_serials (count_id, item_id, serial_number, state, on_app)
       SELECT ?, i.id, ps.serial_number, 'MISSING', 1
       FROM stock_count_items i
       LEFT JOIN products p ON p.id = i.product_id
       JOIN product_serials ps ON ps.product_sku = COALESCE(p.sku, i.product_sku) AND ps.status = 'IN_STOCK'
       WHERE i.count_id = ?
         AND EXISTS (SELECT 1 FROM stock_count_serials f WHERE f.item_id = i.id AND f.state = 'FOUND')
         AND NOT EXISTS (SELECT 1 FROM stock_count_serials x WHERE x.count_id = ? AND x.serial_number = ps.serial_number)`,
      [id, id, id],
    );
    await conn.query("UPDATE stock_counts SET status = ?, done_at = NOW(), movement_to = ? WHERE id = ?", [DONE, to, id]);
    await conn.commit();
    notify(req, id);
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.reopen = async (req, res) => {
  const id = toId(req.params.id);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (head.status === OPEN) {
      await conn.rollback();
      return fail(res, 409, "Phiếu này đang mở rồi");
    }
    if (head.balanced_at) {
      await conn.rollback();
      return fail(res, 409, BALANCED);
    }
    await conn.query("UPDATE stock_count_items SET later_change = NULL WHERE count_id = ?", [id]);
    // Dòng app tự điền 0 lúc chốt ("Coi là 0") -> trả về chưa đếm
    await conn.query(
      "UPDATE stock_count_items SET counted_qty = NULL, counted_at = NULL, auto_zero = 0 WHERE count_id = ? AND auto_zero = 1",
      [id],
    );
    // Serial không thấy ghi lúc chốt: tính lại khi chốt lần sau
    await conn.query("DELETE FROM stock_count_serials WHERE count_id = ? AND state = 'MISSING'", [id]);
    await conn.query("UPDATE stock_counts SET status = ?, done_at = NULL, movement_to = NULL WHERE id = ?", [OPEN, id]);
    await conn.commit();
    notify(req, id);
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// ---------------- Serial ----------------
// POST /:id/serials { serials: [...], item_id?, found?: true | false }
// found (mặc định true) = đánh dấu đã thấy:
//   - serial đang trong kho trên app -> tính cho mã của nó (mã chưa có trong phiếu thì thêm vào phiếu);
//   - serial đã bán / mất -> tính là thừa cho dòng item_id, không có item_id thì cho mã của nó trên app;
//   - serial không có trên app -> thừa cho dòng item_id, không có item_id thì bỏ qua (result "unknown").
// found = false: bỏ đánh dấu (item_id: chỉ của dòng đó).
// Số thực tế của dòng đi theo số serial đã thấy, trừ khi đã gõ tay số khác (không đè số gõ tay).
exports.scanSerials = async (req, res) => {
  const id = toId(req.params.id);
  const b = req.body || {};
  const hasItem = b.item_id !== undefined && b.item_id !== null && b.item_id !== "";
  const itemId = hasItem ? toId(b.item_id) : null;
  if (hasItem && !itemId) return fail(res, 400, "Dòng không hợp lệ");
  const on = b.found !== false;
  if (!Array.isArray(b.serials)) return fail(res, 400, "Không có serial nào");
  const list = [];
  const seen = new Set();
  for (const s of b.serials) {
    const v = String(s ?? "").trim();
    if (!v || seen.has(lc(v))) continue;
    if (v.length > 100) return fail(res, 400, `Serial "${v.slice(0, 30)}..." dài quá 100 ký tự`);
    seen.add(lc(v));
    list.push(v);
  }
  if (!list.length) return fail(res, 400, "Không có serial nào");
  if (list.length > MAX_SERIALS) return fail(res, 400, `Tối đa ${MAX_SERIALS} serial mỗi lần`);

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (head.status !== OPEN) {
      await conn.rollback();
      return fail(res, 409, LOCKED);
    }
    const [cur] = await conn.query(
      `SELECT i.id, COALESCE(p.sku, i.product_sku) AS sku, i.product_name AS name FROM stock_count_items i
       LEFT JOIN products p ON p.id = i.product_id WHERE i.count_id = ?`,
      [id],
    );
    const byItem = new Map(cur.map((r) => [r.id, r]));
    const bySku = new Map(cur.map((r) => [lc(r.sku), r.id]));
    if (itemId && !byItem.has(itemId)) {
      await conn.rollback();
      return fail(res, 409, "Dòng này không còn trong phiếu (máy khác vừa xóa). Tải lại phiếu.");
    }
    const [app] = await conn.query("SELECT serial_number, product_sku, status FROM product_serials WHERE serial_number IN (?)", [list]);
    const appOf = new Map(app.map((r) => [lc(r.serial_number), r]));
    const [mine] = await conn.query("SELECT serial_number, item_id, state FROM stock_count_serials WHERE count_id = ? AND serial_number IN (?)", [id, list]);
    const mineOf = new Map(mine.map((r) => [lc(r.serial_number), r]));
    const before = await foundCounts(conn, id);

    /** Dòng của mã SKU trong phiếu; chưa có mà sản phẩm còn trên app thì thêm vào phiếu */
    const itemOfSku = async (sku) => {
      const have = bySku.get(lc(sku));
      if (have) return { id: have, added: false };
      const [[p]] = await conn.query(`SELECT ${PRODUCT_COLS} FROM products WHERE sku = ?`, [sku]);
      if (!p) return null;
      const nid = await addProduct(conn, head, p);
      bySku.set(lc(p.sku), nid);
      byItem.set(nid, { id: nid, sku: p.sku, name: p.name || "" });
      return { id: nid, added: true };
    };

    const results = [];
    const touched = new Set();
    let added = 0;
    for (const s of list) {
      const a = appOf.get(lc(s));
      const m = mineOf.get(lc(s));
      const base = { serial: a?.serial_number || m?.serial_number || s, app_status: a?.status || null, app_sku: a?.product_sku || null };
      if (!on) {
        if (!m || m.state !== "FOUND" || (itemId && m.item_id !== itemId)) {
          results.push({ ...base, result: "not_marked", item_id: m?.item_id || null });
          continue;
        }
        await conn.query("DELETE FROM stock_count_serials WHERE count_id = ? AND serial_number = ?", [id, m.serial_number]);
        touched.add(m.item_id);
        results.push({ ...base, result: "removed", item_id: m.item_id });
        continue;
      }
      if (m && m.state === "FOUND") {
        const it = byItem.get(m.item_id);
        results.push({ ...base, result: "already", item_id: m.item_id, sku: it?.sku, name: it?.name });
        continue;
      }
      let target = null;
      let result = "extra";
      if (a?.status === "IN_STOCK") {
        target = await itemOfSku(a.product_sku);
        result = "found";
      } else if (itemId) {
        target = { id: itemId, added: false };
      } else if (a) {
        target = await itemOfSku(a.product_sku);
      }
      if (!target) {
        results.push({ ...base, result: "unknown", item_id: null });
        continue;
      }
      await conn.query(
        `INSERT INTO stock_count_serials (count_id, item_id, serial_number, state, on_app) VALUES (?, ?, ?, 'FOUND', ?)
         ON DUPLICATE KEY UPDATE item_id = VALUES(item_id), state = 'FOUND', on_app = VALUES(on_app), applied = NULL`,
        [id, target.id, base.serial, result === "found" ? 1 : 0],
      );
      touched.add(target.id);
      if (target.added) added++;
      const it = byItem.get(target.id);
      results.push({ ...base, result, item_id: target.id, sku: it?.sku, name: it?.name, added: target.added });
    }

    // Số thực tế đi theo số serial thấy: chỉ khi chưa nhập, hoặc đang bằng số serial thấy trước đó
    const after = await foundCounts(conn, id, [...touched]);
    for (const iid of touched) {
      const was = before.get(iid) || 0;
      const n = after.get(iid) || 0;
      if (was === n) continue;
      const qty = n || null;
      await conn.query(
        `UPDATE stock_count_items SET counted_at = IF(counted_qty <=> ?, counted_at, IF(? IS NULL, NULL, NOW())), counted_qty = ?, auto_zero = 0
         WHERE id = ? AND count_id = ? AND (counted_qty IS NULL OR counted_qty = ?)`,
        [qty, qty, qty, iid, id, was],
      );
    }
    await conn.commit();

    const ids = [...touched];
    const items = ids.length ? await itemsOf(db, head, " AND i.id IN (?)", [ids]) : [];
    const serials = await serialsOf(db, head, ids);
    if (ids.length) notify(req, id);
    res.json({ ok: true, results, added, item_ids: ids, items, serials });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// ---------------- Cân bằng kho ----------------
// POST /:id/balance { item_ids: [...] } (phiếu đã chốt). Mỗi dòng:
//   - tồn mới = tồn hiện tại + lệch (lệch sau khi tính đơn bù) -> phần bán / nhập sau lúc lấy số vẫn giữ;
//     thẻ kho ghi loại STOCKTAKE kèm mã phiếu;
//   - mã đã quét serial: serial không thấy -> LOST (bỏ khỏi kho), serial lạ chưa có trên app -> thêm vào kho.
//     Serial lạ đã có trên app (đã bán, mã khác...) giữ nguyên, kiểm tra tay.
// Sai 1 dòng (đã cân bằng, chưa đếm, sản phẩm đã xóa, tồn mới âm...) là không làm gì.
exports.balance = async (req, res) => {
  const id = toId(req.params.id);
  const raw = Array.isArray(req.body?.item_ids) ? req.body.item_ids : null;
  const ids = raw ? [...new Set(raw.map(toId))] : [];
  if (!ids.length || ids.some((x) => !x)) return fail(res, 400, "Chọn ít nhất 1 mã để cân bằng kho");
  if (ids.length > MAX_ROWS) return fail(res, 400, `Tối đa ${MAX_ROWS} mã mỗi lần`);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (head.status !== DONE) {
      await conn.rollback();
      return fail(res, 409, "Chốt phiếu trước rồi mới cân bằng kho.");
    }
    const [rows] = await conn.query(
      `SELECT i.id, i.product_id, i.product_sku, i.system_qty, i.counted_qty, i.later_change, i.settled, i.adjusted_qty,
         p.sku, p.stock
       FROM stock_count_items i LEFT JOIN products p ON p.id = i.product_id
       WHERE i.count_id = ? AND i.id IN (?) ORDER BY i.id FOR UPDATE`,
      [id, ids],
    );
    if (rows.length !== ids.length) {
      await conn.rollback();
      return fail(res, 409, "Có dòng không còn trong phiếu. Tải lại phiếu.");
    }
    const [ser] = await conn.query(
      `SELECT s.id, s.item_id, s.serial_number, s.state, s.on_app, ps.id AS app_id
       FROM stock_count_serials s LEFT JOIN product_serials ps ON ps.serial_number = s.serial_number
       WHERE s.count_id = ? AND s.item_id IN (?) AND s.applied IS NULL AND (s.state = 'MISSING' OR s.on_app = 0)`,
      [id, ids],
    );
    const plan = [];
    for (const r of rows) {
      const sku = r.sku || r.product_sku;
      const stop = async (status, msg) => {
        await conn.rollback();
        fail(res, status, `${sku}: ${msg}`);
        return true;
      };
      if (r.adjusted_qty !== null && (await stop(409, "đã cân bằng kho rồi. Tải lại phiếu."))) return;
      if (r.counted_qty === null && (await stop(400, "chưa đếm (không có số thực tế)"))) return;
      if (!r.product_id && (await stop(400, "sản phẩm đã bị xóa khỏi app"))) return;
      const diff =
        Number(r.counted_qty) - Number(r.system_qty) -
        settleAdj(Number(r.system_qty), Number(r.counted_qty), Number(r.later_change) || 0, !!r.settled);
      const lost = ser.filter((s) => s.item_id === r.id && s.state === "MISSING");
      const extra = ser.filter((s) => s.item_id === r.id && s.state === "FOUND" && !s.on_app);
      if (!diff && !lost.length && !extra.length && (await stop(400, "không lệch, không cần cân bằng"))) return;
      const stock = Number(r.stock) + diff;
      if (stock < 0 && (await stop(400, `tồn mới sẽ âm (${stock}) vì đã bán / xuất sau lúc lấy số. Sửa tay ở trang Sản phẩm.`))) return;
      plan.push({ r, sku, diff, stock, lost, extra });
    }

    let changed = 0;
    let lostN = 0;
    let addedN = 0;
    let keptN = 0;
    for (const { r, sku, diff, stock, lost, extra } of plan) {
      if (diff) {
        await conn.query("UPDATE products SET stock = ? WHERE id = ?", [stock, r.product_id]);
        await logMovement(conn, {
          sku, change: diff, type: "STOCKTAKE", refType: "stock_count", refId: id,
          note: `${head.code}: kiểm kê ${diff < 0 ? "thiếu" : "thừa"} ${Math.abs(diff)}`,
        });
        changed++;
      }
      for (const s of lost) {
        const [u] = await conn.query(
          "UPDATE product_serials SET status = 'LOST' WHERE serial_number = ? AND product_sku = ? AND status = 'IN_STOCK'",
          [s.serial_number, sku],
        );
        if (u.affectedRows) {
          await conn.query("UPDATE stock_count_serials SET applied = 'LOST' WHERE id = ?", [s.id]);
          lostN++;
        } else keptN++; // đã bán / đổi sau lúc chốt
      }
      for (const s of extra) {
        if (s.app_id) {
          keptN++; // đã có trên app (đã bán, mã khác...): không tự đổi
          continue;
        }
        await conn.query("INSERT INTO product_serials (product_sku, serial_number, status) VALUES (?, ?, 'IN_STOCK')", [sku, s.serial_number]);
        await conn.query("UPDATE stock_count_serials SET applied = 'ADDED' WHERE id = ?", [s.id]);
        addedN++;
      }
      await conn.query("UPDATE stock_count_items SET adjusted_qty = ? WHERE id = ?", [diff, r.id]);
    }
    await conn.query("UPDATE stock_counts SET balanced_at = COALESCE(balanced_at, NOW()) WHERE id = ?", [id]);
    await conn.commit();
    notify(req, id);
    res.json({ ok: true, balanced: plan.length, stock_changed: changed, serial_lost: lostN, serial_added: addedN, serial_kept: keptN });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// POST /:id/unbalance - hoàn tác mọi dòng đã cân bằng kho của phiếu (trả tồn kho + serial về như trước)
exports.unbalance = async (req, res) => {
  const id = toId(req.params.id);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const head = id && (await loadHead(conn, id, true));
    if (!head) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    }
    if (!head.balanced_at) {
      await conn.rollback();
      return fail(res, 409, "Phiếu này chưa cân bằng kho.");
    }
    const [rows] = await conn.query(
      `SELECT i.id, i.product_id, i.adjusted_qty, COALESCE(p.sku, i.product_sku) AS sku, p.stock
       FROM stock_count_items i LEFT JOIN products p ON p.id = i.product_id
       WHERE i.count_id = ? AND i.adjusted_qty IS NOT NULL ORDER BY i.id FOR UPDATE`,
      [id],
    );
    for (const r of rows) {
      const stock = Number(r.stock) - Number(r.adjusted_qty);
      if (r.product_id && r.adjusted_qty && stock < 0) {
        await conn.rollback();
        return fail(res, 409, `${r.sku}: đã bán / xuất sau khi cân bằng, hoàn tác thì tồn âm (${stock}). Sửa tay ở trang Sản phẩm.`);
      }
    }
    for (const r of rows) {
      if (!r.product_id || !r.adjusted_qty) continue;
      await conn.query("UPDATE products SET stock = stock - ? WHERE id = ?", [r.adjusted_qty, r.product_id]);
      await logMovement(conn, {
        sku: r.sku, change: -r.adjusted_qty, type: "STOCKTAKE", refType: "stock_count", refId: id,
        note: `${head.code}: hoàn tác cân bằng kho`,
      });
    }
    const [ser] = await conn.query("SELECT id, serial_number, applied FROM stock_count_serials WHERE count_id = ? AND applied IS NOT NULL", [id]);
    let kept = 0;
    for (const s of ser) {
      const [u] =
        s.applied === "LOST"
          ? await conn.query("UPDATE product_serials SET status = 'IN_STOCK' WHERE serial_number = ? AND status = 'LOST'", [s.serial_number])
          : await conn.query("DELETE FROM product_serials WHERE serial_number = ? AND status = 'IN_STOCK' AND invoice_id IS NULL", [s.serial_number]);
      if (!u.affectedRows) kept++; // serial đã đổi sau khi cân bằng (đã bán...): giữ nguyên
    }
    await conn.query("UPDATE stock_count_serials SET applied = NULL WHERE count_id = ?", [id]);
    await conn.query("UPDATE stock_count_items SET adjusted_qty = NULL WHERE count_id = ?", [id]);
    await conn.query("UPDATE stock_counts SET balanced_at = NULL WHERE id = ?", [id]);
    await conn.commit();
    notify(req, id);
    res.json({ ok: true, reverted: rows.length, serial_kept: kept });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.MAX_QTY = MAX_QTY;
