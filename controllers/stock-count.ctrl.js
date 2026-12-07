// KIỂM KÊ KHO (trang "Kiểm kê kho", src/js/stock-count.js)
// Mỗi tháng lập 1 phiếu: app ghi lại số tồn trên app lúc đó -> in phiếu / xuất Excel để đếm ->
// nhập lại số thực tế (gõ tay hoặc nhập file Excel đã điền) -> xem hàng nào thiếu / thừa -> chốt phiếu.
// - Chỉ so sánh và báo cáo, KHÔNG sửa tồn kho trên app.
// - Nhập / bán sau lúc lấy số tính từ thẻ kho (stock_movements có id > movement_from), để biết
//   chỗ lệch có thể do bán hàng trong lúc đang đếm.
// - "Đã bù đơn" (settled): hàng thiếu vì đã xuất mà quên lên đơn, sau đó làm đơn bù (hoặc thừa vì quên phiếu nhập)
//   -> phần nhập / bán sau lúc lấy số của dòng đó được tính vào số trên app, chỉ tới mức bằng chỗ lệch.
const db = require("../config/db");

const MAX_QTY = 1000000;
const MAX_ROWS = 10000;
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
    i.system_qty, i.counted_qty, i.later_change, i.settled, i.cost_price, i.note, i.counted_at,
    p.stock AS current_stock, (p.id IS NULL) AS deleted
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
  current_stock: num(r.current_stock),
  deleted: !!r.deleted,
});

async function itemsOf(conn, head, where = "", params = []) {
  const [rows] = await conn.query(`${ITEM_SQL} WHERE i.count_id = ?${where} ${ITEM_ORDER}`, [head.id, ...params]);
  const live = head.status === OPEN ? await laterMap(conn, head.movement_from) : null;
  return rows.map((r) => outItem(r, live ? live.get(lc(r.sku)) || 0 : undefined));
}

const loadHead = async (conn, id, lock = false) =>
  (await conn.query(`SELECT * FROM stock_counts WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [id]))[0][0] || null;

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
  try {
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
    conn.release();
  }
};

// ---------------- Xem 1 phiếu ----------------
exports.detail = async (req, res) => {
  const id = toId(req.params.id);
  try {
    const head = id && (await loadHead(db, id));
    if (!head) return fail(res, 404, "Không tìm thấy phiếu kiểm kê (có thể đã bị xóa)");
    res.json({ ...outHead(head), items: await itemsOf(db, head) });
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
    const [r] = await db.query("DELETE FROM stock_counts WHERE id = ?", [id]);
    if (!r.affectedRows) return fail(res, 404, "Không tìm thấy phiếu kiểm kê");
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
        sets.push("counted_at = IF(counted_qty <=> ?, counted_at, IF(? IS NULL, NULL, NOW()))", "counted_qty = ?");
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
      await conn.query(
        "UPDATE stock_count_items SET counted_qty = 0, counted_at = NOW() WHERE count_id = ? AND counted_qty IS NULL",
        [id],
      );
    }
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
    await conn.query("UPDATE stock_count_items SET later_change = NULL WHERE count_id = ?", [id]);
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

exports.MAX_QTY = MAX_QTY;
