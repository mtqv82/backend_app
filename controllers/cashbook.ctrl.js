// SỔ QUỸ THU CHI (trang "Sổ quỹ thu chi", src/js/cashbook.js)
// Mỗi lần tiền vào / ra là 1 dòng cash_entries.
// - Phần mềm tự ghi (record): bán hàng (số khách trả ngay), thu nợ khách, hoàn tiền trả hàng,
//   trả tiền nhập hàng / thu mua đồ cũ, hủy phiếu nhập.
// - Tự nhập: phiếu thu / phiếu chi (tiền điện, mặt bằng, lương...), chuyển quỹ, kiểm quỹ.
// Quỹ: CASH = tiền mặt, BANK = ngân hàng (chuyển khoản, QR).
// Lãi lỗ: lãi gộp bán hàng (hàng trả tính vào ngày trả, bảng sales_returns) - chi phí + thu nhập khác.
const db = require("../config/db");

const FUNDS = ["CASH", "BANK"];
const FUND_NAME = { CASH: "Tiền mặt", BANK: "Ngân hàng" };
const MAX_MONEY = 1e12;
const MAX_DAYS = 1830; // 5 năm
const MAX_ROWS = 3000; // dòng trả về cho bảng

// Loại phần mềm tự ghi
const AUTO = {
  SALE: { dir: "IN", category: "Bán hàng" },
  DEBT: { dir: "IN", category: "Thu nợ khách" },
  REFUND: { dir: "OUT", category: "Hoàn tiền trả hàng" },
  PURCHASE: { dir: "OUT", category: "Nhập hàng" },
  BUYBACK: { dir: "OUT", category: "Thu mua đồ cũ" },
  PURCHASE_CANCEL: { dir: "IN", category: "Hủy phiếu nhập" },
  SUPPLIER_DEBT: { dir: "OUT", category: "Trả nợ NCC" },
};
// Tiền chủ bỏ vào / rút ra, vay mượn: không phải lãi lỗ
const NOT_PNL = /(góp|rút|bỏ thêm)\s*(tiền|vốn)|\bvay\b|trả nợ vay/i;
// Dòng hóa đơn: dịch vụ lấy chi phí ghi trên dòng; hàng chưa ghi giá vốn thì lấy giá vốn hiện tại (như Tổng quan)
const COST = "CASE WHEN d.is_service = 1 THEN d.cost_price ELSE COALESCE(NULLIF(d.cost_price, 0), p.cost_price, 0) END";

const fail = (res, status, error) => res.status(status).json({ error });
const num = (v) => Number(v) || 0;
const notify = (req) => req.app.get("io")?.emit("cashbook:changed", {});
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** Hình thức thanh toán ("Chuyển khoản NH (QR)", "Tiền mặt", "Nợ / Trả chậm"...) -> quỹ */
function fundOf(method) {
  return /chuyển|khoản|\bck\b|\bqr\b|ngân hàng|bank|thẻ|card|momo|zalo\s*pay|vnpay|\bví\b/i.test(String(method || "")) ? "BANK" : "CASH";
}

/** Tiền: số hoặc chuỗi "150.000" -> số nguyên > 0. Sai -> undefined */
function readMoney(v) {
  if (typeof v === "number") return Number.isInteger(v) && v > 0 && v <= MAX_MONEY ? v : undefined;
  const s = String(v ?? "").replace(/[.,\s₫đ]/gi, "");
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n > 0 && n <= MAX_MONEY ? n : undefined;
}

// ---------- Ngày giờ (giờ máy chủ) ----------
const p2 = (n) => String(n).padStart(2, "0");
const fmtDay = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const fmtTime = (d) => `${fmtDay(d)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
/** "YYYY-MM-DD" có thật (2026-02-30 -> null) */
const parseDay = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && fmtDay(new Date(`${s}T00:00:00`)) === s ? String(s) : null);
function nextDay(s) {
  const d = new Date(`${s}T00:00:00`);
  d.setDate(d.getDate() + 1);
  return fmtDay(d);
}
function readRange(q) {
  const from = parseDay(q.from);
  const to = parseDay(q.to);
  if (!from || !to || from > to) return { error: "Khoảng ngày không hợp lệ" };
  if ((new Date(`${to}T00:00:00`) - new Date(`${from}T00:00:00`)) / 86400000 > MAX_DAYS) return { error: "Chọn tối đa 5 năm" };
  return { from, to, b: [`${from} 00:00:00`, `${nextDay(to)} 00:00:00`] };
}
/** Ngày người dùng chọn cho phiếu -> "YYYY-MM-DD HH:mm:ss" (giờ hiện tại). Không chọn = bây giờ. */
function readWhen(date) {
  const now = new Date();
  if (date === undefined || date === null || date === "") return { when: fmtTime(now) };
  const d = parseDay(date);
  if (!d || d < "2000-01-01") return { error: "Ngày không hợp lệ" };
  if (d > fmtDay(now)) return { error: "Không ghi phiếu cho ngày chưa tới" };
  return { when: `${d} ${fmtTime(now).slice(11)}` };
}

/** Bỏ dấu để tìm (không dấu cũng tìm được) */
const fold = (s) =>
  String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d");

// ---------- Ghi 1 dòng (mã PT/PC theo ngày, 2 máy ghi cùng lúc thì thử lại) ----------
async function insertEntry(conn, e) {
  const when = e.when || fmtTime(new Date());
  const prefix = `${e.direction === "IN" ? "PT" : "PC"}-${when.slice(2, 10).replace(/-/g, "")}-`;
  for (let tries = 0; ; tries++) {
    const [[last]] = await conn.query(
      "SELECT code FROM cash_entries WHERE code LIKE ? ORDER BY LENGTH(code) DESC, code DESC LIMIT 1",
      [`${prefix}%`],
    );
    // Trong transaction, SELECT đọc ảnh chụp cũ (không thấy mã máy khác vừa ghi) -> thử lại phải tự tăng số, không thì lặp đúng mã cũ
    const code = prefix + p2((last ? parseInt(last.code.slice(prefix.length), 10) || 0 : 0) + 1 + tries);
    try {
      const [r] = await conn.query(
        `INSERT INTO cash_entries (code, created_at, direction, fund, amount, kind, category, pnl, partner, note, ref_type, ref_id, ref_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          code, when, e.direction, e.fund, e.amount, e.kind, e.category, e.pnl ? 1 : 0,
          e.partner ? String(e.partner).slice(0, 255) : null, e.note ? String(e.note).slice(0, 500) : null,
          e.ref_type || null, e.ref_id || null, e.ref_code ? String(e.ref_code).slice(0, 50) : null,
        ],
      );
      return { id: r.insertId, code };
    } catch (err) {
      if (err.code !== "ER_DUP_ENTRY" || tries >= 5) throw err;
    }
  }
}

/**
 * Phần mềm tự ghi (gọi trong transaction của hóa đơn / thu nợ / trả hàng / nhập hàng).
 * kind: SALE | DEBT | REFUND | PURCHASE | BUYBACK | PURCHASE_CANCEL. Số tiền <= 0 thì bỏ qua.
 */
async function record(conn, kind, o) {
  const k = AUTO[kind];
  const amount = Math.round(num(o.amount));
  if (!k || amount <= 0) return null;
  return insertEntry(conn, {
    direction: k.dir,
    fund: FUNDS.includes(o.fund) ? o.fund : fundOf(o.method),
    amount,
    kind,
    category: o.category || k.category,
    pnl: 0, // đã nằm trong doanh thu / giá vốn
    partner: o.partner,
    note: o.note,
    ref_type: o.ref_type,
    ref_id: o.ref_id,
    ref_code: o.ref_code,
  });
}

const SIGNED = "IF(direction = 'IN', amount, -amount)";

async function balances(q = db) {
  const [rows] = await q.query(`SELECT fund, COALESCE(SUM(${SIGNED}), 0) v FROM cash_entries GROUP BY fund`);
  const out = { CASH: 0, BANK: 0 };
  for (const r of rows) if (FUNDS.includes(r.fund)) out[r.fund] = num(r.v);
  return { ...out, total: out.CASH + out.BANK };
}

const outRow = (r) => ({
  id: r.id,
  code: r.code,
  time: r.t,
  date: r.t.slice(0, 10),
  direction: r.direction,
  fund: r.fund,
  amount: num(r.amount),
  kind: r.kind,
  category: r.category,
  pnl: !!r.pnl,
  partner: r.partner || "",
  note: r.note || "",
  ref_type: r.ref_type || null,
  ref_id: r.ref_id || null,
  ref_code: r.ref_code || "",
  auto: !!AUTO[r.kind],
  updated_at: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at || null, // middlewares/stale-guard.js
});
const COLS = `id, code, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') t, direction, fund, amount, kind, category, pnl, partner, note, ref_type, ref_id, ref_code, updated_at`;

// GET /api/cashbook?from=&to=&fund=ALL|CASH|BANK&dir=ALL|IN|OUT&q=
// Tồn quỹ từng dòng tính theo quỹ đang xem (Tất cả = tiền mặt + ngân hàng). Lọc thu/chi, tìm chỉ ẩn bớt dòng.
exports.list = async (req, res) => {
  const r = readRange(req.query);
  if (r.error) return fail(res, 400, r.error);
  const fund = FUNDS.includes(req.query.fund) ? req.query.fund : "ALL";
  const dir = ["IN", "OUT"].includes(req.query.dir) ? req.query.dir : "ALL";
  const q = fold(req.query.q).trim();
  const fSql = fund === "ALL" ? "" : " AND fund = ?";
  const fArg = fund === "ALL" ? [] : [fund];
  try {
    const [[[open]], [rows], bal, [cats], [counted]] = await Promise.all([
      db.query(`SELECT COALESCE(SUM(${SIGNED}), 0) v FROM cash_entries WHERE created_at < ?${fSql}`, [r.b[0], ...fArg]),
      db.query(`SELECT ${COLS} FROM cash_entries WHERE created_at >= ? AND created_at < ?${fSql} ORDER BY created_at, id`, [...r.b, ...fArg]),
      balances(),
      db.query(
        `SELECT direction, category, COUNT(*) n FROM cash_entries WHERE kind = 'MANUAL'
         GROUP BY direction, category ORDER BY n DESC, category LIMIT 60`,
      ),
      db.query(`SELECT fund, DATE_FORMAT(MAX(created_at), '%Y-%m-%d %H:%i') t FROM cash_entries WHERE kind = 'ADJUST' GROUP BY fund`),
    ]);
    const lastCount = { CASH: null, BANK: null };
    for (const c of counted) if (FUNDS.includes(c.fund)) lastCount[c.fund] = c.t;
    let run = num(open.v);
    let tin = 0;
    let tout = 0;
    const all = rows.map((row) => {
      const e = outRow(row);
      run += e.direction === "IN" ? e.amount : -e.amount;
      e.balance = run;
      // Xem cả 2 quỹ: chuyển quỹ chỉ là chuyển chỗ để tiền, không tính thu / chi
      if (!(fund === "ALL" && e.kind === "TRANSFER")) {
        if (e.direction === "IN") tin += e.amount;
        else tout += e.amount;
      }
      return e;
    });
    const shown = all.filter(
      (e) => (dir === "ALL" || e.direction === dir) && (!q || fold(`${e.code} ${e.category} ${e.partner} ${e.note} ${e.ref_code} ${e.ref_id ? "#" + e.ref_id : ""}`).includes(q)),
    );
    const fin = shown.reduce((s, e) => s + (e.direction === "IN" ? e.amount : 0), 0);
    const fout = shown.reduce((s, e) => s + (e.direction === "OUT" ? e.amount : 0), 0);
    res.json({
      from: r.from,
      to: r.to,
      fund,
      balances: bal,
      last_count: lastCount,
      period: { opening: num(open.v), in: tin, out: tout, closing: run, count: all.length },
      filtered: { count: shown.length, in: fin, out: fout },
      truncated: shown.length > MAX_ROWS,
      entries: shown.reverse().slice(0, MAX_ROWS),
      categories: cats.map((c) => ({ direction: c.direction, category: c.category, n: num(c.n) })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/** Đọc phiếu thu / chi tự nhập. partial = sửa (chỉ trường có gửi) */
function readManual(b, partial) {
  const v = {};
  if (!partial) {
    if (!["IN", "OUT"].includes(b.direction)) return { error: "Chọn phiếu thu hay phiếu chi" };
    v.direction = b.direction;
  }
  if (!partial || b.amount !== undefined) {
    const a = readMoney(b.amount);
    if (a === undefined) return { error: "Nhập số tiền lớn hơn 0" };
    v.amount = a;
  }
  if (!partial || b.fund !== undefined) {
    if (!FUNDS.includes(b.fund)) return { error: "Chọn quỹ: tiền mặt hoặc ngân hàng" };
    v.fund = b.fund;
  }
  if (!partial || b.category !== undefined) {
    const c = String(b.category ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
    if (!c) return { error: "Chọn hoặc nhập loại thu / chi" };
    v.category = c;
  }
  if (b.pnl !== undefined) v.pnl = b.pnl === true || b.pnl === 1 || b.pnl === "1" ? 1 : 0;
  else if (!partial) v.pnl = NOT_PNL.test(v.category) ? 0 : 1;
  if (!partial || b.partner !== undefined) v.partner = String(b.partner ?? "").trim().slice(0, 255) || null;
  if (!partial || b.note !== undefined) v.note = String(b.note ?? "").trim().slice(0, 500) || null;
  if (!partial || b.date !== undefined) {
    const w = readWhen(b.date);
    if (w.error) return { error: w.error };
    v.when = w.when;
  }
  return { v };
}

async function getEntry(q, id) {
  const [[row]] = await q.query(`SELECT ${COLS} FROM cash_entries WHERE id = ?`, [id]);
  return row ? outRow(row) : null;
}

// POST /api/cashbook  { direction, amount, fund, category, pnl?, partner, note, date? }
exports.create = async (req, res) => {
  const { v, error } = readManual(req.body || {}, false);
  if (error) return fail(res, 400, error);
  const conn = await db.getConnection();
  try {
    const { id } = await insertEntry(conn, { ...v, kind: "MANUAL" });
    const entry = await getEntry(conn, id);
    notify(req);
    res.json({ ok: true, entry });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// PUT /api/cashbook/:id   Phiếu tự nhập: sửa hết (trừ thu/chi). Phiếu phần mềm tự ghi: chỉ đổi quỹ + ghi chú.
exports.update = async (req, res) => {
  const id = toId(req.params.id);
  const b = req.body || {};
  try {
    const cur = id && (await getEntry(db, id));
    if (!cur) return fail(res, 404, "Không tìm thấy phiếu (có thể đã bị xóa)");
    let v;
    if (cur.kind === "MANUAL") {
      const r = readManual(b, true);
      if (r.error) return fail(res, 400, r.error);
      v = r.v;
    } else if (cur.auto) {
      v = {};
      if (b.fund !== undefined) {
        if (!FUNDS.includes(b.fund)) return fail(res, 400, "Chọn quỹ: tiền mặt hoặc ngân hàng");
        v.fund = b.fund;
      }
      if (b.note !== undefined) v.note = String(b.note ?? "").trim().slice(0, 500) || null;
      if (["amount", "category", "date", "direction", "partner", "pnl"].some((k) => b[k] !== undefined)) {
        return fail(res, 409, "Phiếu phần mềm tự ghi: số tiền theo hóa đơn / phiếu gốc, chỉ đổi được quỹ và ghi chú");
      }
    } else {
      return fail(res, 409, "Phiếu chuyển quỹ / kiểm quỹ không sửa được, xóa rồi làm lại");
    }
    const sets = Object.keys(v).map((k) => (k === "when" ? "created_at = ?" : `${k} = ?`));
    if (!sets.length) return fail(res, 400, "Không có gì để lưu");
    await db.query(`UPDATE cash_entries SET ${sets.join(", ")} WHERE id = ?`, [...Object.values(v), id]);
    const entry = await getEntry(db, id);
    notify(req);
    res.json({ ok: true, entry });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// DELETE /api/cashbook/:id   Chỉ phiếu tự nhập / chuyển quỹ (xóa cả 2 dòng) / kiểm quỹ
exports.remove = async (req, res) => {
  const id = toId(req.params.id);
  try {
    const cur = id && (await getEntry(db, id));
    if (!cur) return fail(res, 404, "Không tìm thấy phiếu");
    if (cur.auto) return fail(res, 409, "Phiếu phần mềm tự ghi theo hóa đơn / phiếu gốc, không xóa ở sổ quỹ được");
    const [r] =
      cur.kind === "TRANSFER" && cur.ref_code
        ? await db.query("DELETE FROM cash_entries WHERE kind = 'TRANSFER' AND ref_type = 'transfer' AND ref_code = ?", [cur.ref_code])
        : await db.query("DELETE FROM cash_entries WHERE id = ?", [id]);
    notify(req);
    res.json({ ok: true, deleted: r.affectedRows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/cashbook/transfer  { from: CASH|BANK, amount, note, date? }  vd nộp tiền mặt vào tài khoản
exports.transfer = async (req, res) => {
  const b = req.body || {};
  if (!FUNDS.includes(b.from)) return fail(res, 400, "Chọn quỹ chuyển đi");
  const amount = readMoney(b.amount);
  if (amount === undefined) return fail(res, 400, "Nhập số tiền lớn hơn 0");
  const w = readWhen(b.date);
  if (w.error) return fail(res, 400, w.error);
  const to = b.from === "CASH" ? "BANK" : "CASH";
  const note = String(b.note ?? "").trim().slice(0, 400);
  const label = `${FUND_NAME[b.from]} → ${FUND_NAME[to]}`;
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const base = { amount, kind: "TRANSFER", category: "Chuyển quỹ", pnl: 0, note: note ? `${label}: ${note}` : label, ref_type: "transfer", when: w.when };
    const out = await insertEntry(conn, { ...base, direction: "OUT", fund: b.from });
    const inn = await insertEntry(conn, { ...base, direction: "IN", fund: to });
    // 2 dòng cùng 1 lần chuyển: ref_code = mã dòng chi
    await conn.query("UPDATE cash_entries SET ref_code = ? WHERE id IN (?, ?)", [out.code, out.id, inn.id]);
    await conn.commit();
    notify(req);
    res.json({ ok: true, codes: [out.code, inn.code], balances: await balances() });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// POST /api/cashbook/count  { fund, actual, note }  Kiểm quỹ: đếm tiền thật -> ghi phần chênh với sổ
// (dùng cả lúc mới bắt đầu dùng sổ quỹ: nhập số tiền đang có)
exports.count = async (req, res) => {
  const b = req.body || {};
  if (!FUNDS.includes(b.fund)) return fail(res, 400, "Chọn quỹ cần kiểm");
  const s = String(b.actual ?? "").replace(/[.,\s₫đ]/gi, "");
  if (!/^-?\d+$/.test(s) || Math.abs(Number(s)) > MAX_MONEY) return fail(res, 400, "Nhập số tiền thực tế");
  const actual = Number(s);
  const note = String(b.note ?? "").trim().slice(0, 400);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    // Khóa sổ của quỹ này trong lúc tính chênh lệch (2 máy kiểm cùng lúc không ghi 2 lần)
    await conn.query("SELECT id FROM cash_entries WHERE fund = ? FOR UPDATE", [b.fund]);
    const [[cur]] = await conn.query(`SELECT COALESCE(SUM(${SIGNED}), 0) v FROM cash_entries WHERE fund = ?`, [b.fund]);
    const book = num(cur.v);
    const diff = actual - book;
    // Khớp sổ vẫn ghi 1 dòng 0 đ: biết lần kiểm quỹ gần nhất (thẻ quỹ "Kiểm lần cuối")
    const { id } = await insertEntry(conn, {
      direction: diff < 0 ? "OUT" : "IN",
      fund: b.fund,
      amount: Math.abs(diff),
      kind: "ADJUST",
      category: "Kiểm quỹ",
      pnl: 0,
      note: [
        diff === 0
          ? `Khớp sổ: ${actual.toLocaleString("vi-VN")} đ`
          : `Sổ ${book.toLocaleString("vi-VN")} đ, đếm thực tế ${actual.toLocaleString("vi-VN")} đ`,
        note,
      ].filter(Boolean).join(". "),
    });
    const entry = await getEntry(conn, id);
    await conn.commit();
    notify(req);
    res.json({ ok: true, book, actual, diff, entry, balances: await balances() });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// GET /api/cashbook/report?from=&to=   Lãi lỗ trong kỳ + thu chi theo loại
// Doanh thu bán = tổng hóa đơn lập trong kỳ (giá trị lúc bán, cộng lại phần đã trả về sau).
// Hàng trả lại tính vào ngày trả (bảng sales_returns). Hàng trả trước khi có sổ quỹ đã trừ thẳng vào hóa đơn.
exports.report = async (req, res) => {
  const r = readRange(req.query);
  if (r.error) return fail(res, 400, r.error);
  const b = r.b;
  try {
    const [[[sales]], [[cogs]], [[ret]], [pnlRows], [flow]] = await Promise.all([
      db.query(
        `SELECT COUNT(*) n, COALESCE(SUM(i.final_total), 0) total, COALESCE(SUM(i.vat_amount), 0) vat,
                COALESCE(SUM(x.amount), 0) later_amount, COALESCE(SUM(x.cost), 0) later_cost
         FROM invoices i
         LEFT JOIN (SELECT invoice_id, SUM(amount) amount, SUM(cost) cost FROM sales_returns GROUP BY invoice_id) x ON x.invoice_id = i.id
         WHERE i.created_at >= ? AND i.created_at < ?`,
        b,
      ),
      db.query(
        `SELECT COALESCE(SUM(d.qty * (${COST})), 0) v,
                COALESCE(SUM(d.is_service = 0 AND d.qty > 0 AND d.price > 0 AND (${COST}) = 0), 0) no_cost
         FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id LEFT JOIN products p ON p.sku = d.product_sku
         WHERE i.created_at >= ? AND i.created_at < ?`,
        b,
      ),
      db.query(
        `SELECT COUNT(*) n, COALESCE(SUM(amount), 0) amount, COALESCE(SUM(cost), 0) cost, COALESCE(SUM(cash_back), 0) cash_back
         FROM sales_returns WHERE created_at >= ? AND created_at < ?`,
        b,
      ),
      db.query(
        `SELECT direction, category, SUM(amount) v, COUNT(*) n FROM cash_entries
         WHERE pnl = 1 AND created_at >= ? AND created_at < ? GROUP BY direction, category ORDER BY v DESC`,
        b,
      ),
      db.query(
        `SELECT direction, category, SUM(amount) v, COUNT(*) n FROM cash_entries
         WHERE kind <> 'TRANSFER' AND created_at >= ? AND created_at < ? GROUP BY direction, category ORDER BY v DESC`,
        b,
      ),
    ]);
    const gross = num(sales.total) + num(sales.later_amount); // giá trị lúc bán
    const returns = num(ret.amount);
    const netRevenue = gross - returns;
    const vat = num(sales.vat);
    const cogsTotal = num(cogs.v) + num(sales.later_cost) - num(ret.cost);
    const grossProfit = netRevenue - vat - cogsTotal;
    const pick = (dir) => pnlRows.filter((x) => x.direction === dir).map((x) => ({ category: x.category, amount: num(x.v), count: num(x.n) }));
    const expenses = pick("OUT");
    const otherIncome = pick("IN");
    const expenseTotal = expenses.reduce((s, x) => s + x.amount, 0);
    const otherTotal = otherIncome.reduce((s, x) => s + x.amount, 0);
    const flowOf = (dir) => flow.filter((x) => x.direction === dir).map((x) => ({ category: x.category, amount: num(x.v), count: num(x.n) }));
    res.json({
      from: r.from,
      to: r.to,
      sales: { invoices: num(sales.n), gross, vat },
      returns: { count: num(ret.n), amount: returns, cost: num(ret.cost), cash_back: num(ret.cash_back) },
      net_revenue: netRevenue,
      cogs: cogsTotal,
      no_cost_items: num(cogs.no_cost),
      gross_profit: grossProfit,
      expenses,
      expense_total: expenseTotal,
      other_income: otherIncome,
      other_income_total: otherTotal,
      net_profit: grossProfit - expenseTotal + otherTotal,
      cash_in: flowOf("IN"),
      cash_out: flowOf("OUT"),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.record = record;
exports.fundOf = fundOf;
exports.notify = notify;
exports.COST = COST;
