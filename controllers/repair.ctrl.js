// PHIẾU NHẬN MÁY SỬA (trang "Sửa chữa & Dịch vụ", src/js/services.js)
// Nhận máy của khách -> in biên nhận -> đang sửa -> sửa xong -> tính tiền ở Bán hàng (hóa đơn có dòng dịch vụ,
// checkout.ctrl.js gắn hóa đơn vào phiếu và chuyển "Đã trả máy") hoặc trả máy không tính tiền.
const fs = require("fs");
const path = require("path");
const db = require("../config/db");
const { readMoney } = require("./service.ctrl");

const STATUSES = ["RECEIVED", "REPAIRING", "DONE", "RETURNED", "CANCELLED"];
const OPEN = ["RECEIVED", "REPAIRING", "DONE"]; // máy còn ở tiệm
const CLOSED = ["RETURNED", "CANCELLED"];

const pad = (n) => String(n).padStart(2, "0");
const fail = (res, status, error, extra = {}) => res.status(status).json({ error, ...extra });
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const notify = (req, id) =>
  req.app.get("io")?.emit("repairs:changed", { id, client: String(req.get("X-QV-Client") || "").slice(0, 64) });
const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);
const ymd = (d) => (d instanceof Date ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : d || null);

const IMG_DIR = path.join(__dirname, "../../uploads/repairs");
const parseImages = (v) => {
  try {
    const a = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(a) ? a.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
};
const dropFiles = (names) =>
  Promise.all(names.map((n) => fs.promises.rm(path.join(IMG_DIR, path.basename(n)), { force: true }).catch(() => {})));

const out = (r) => ({
  id: r.id,
  code: r.code,
  customer_id: r.customer_id,
  customer_name: r.customer_name,
  customer_phone: r.customer_phone || "",
  device: r.device,
  device_serial: r.device_serial || "",
  accessories: r.accessories || "",
  condition_note: r.condition_note || "",
  issue: r.issue || "",
  estimate: Number(r.estimate) || 0,
  promised_at: ymd(r.promised_at),
  technician: r.technician || "",
  work_note: r.work_note || "",
  status: r.status,
  invoice_id: r.invoice_id || null,
  images: parseImages(r.image_urls),
  invoice_total: r.invoice_total === null || r.invoice_total === undefined ? null : Number(r.invoice_total),
  received_at: iso(r.received_at),
  done_at: iso(r.done_at),
  returned_at: iso(r.returned_at),
  updated_at: iso(r.updated_at), // máy khác sửa trước -> lưu bị chặn (middlewares/stale-guard.js)
});

const SELECT = `SELECT r.*, i.final_total AS invoice_total FROM repair_tickets r LEFT JOIN invoices i ON i.id = r.invoice_id`;
const loadOne = async (conn, id, lock = false) =>
  (await conn.query(`${SELECT} WHERE r.id = ?${lock ? " FOR UPDATE" : ""}`, [id]))[0][0] || null;

const TEXT = {
  customer_name: [255, "Tên khách"],
  customer_phone: [50],
  device: [255, "Máy / thiết bị"],
  device_serial: [100],
  accessories: [255],
  condition_note: [500],
  issue: [5000, "Lỗi khách báo"],
  technician: [100],
  work_note: [5000],
};

/** Đọc + kiểm tra dữ liệu gửi lên. partial = sửa (chỉ trường có gửi) */
function readBody(b, partial) {
  const v = {};
  for (const [k, [max, required]] of Object.entries(TEXT)) {
    if (partial && b[k] === undefined) continue;
    const s = String(b[k] ?? "").trim().slice(0, max);
    if (required && !s) return { error: `Nhập ${required.toLowerCase()}` };
    v[k] = s || (required ? s : null);
  }
  if (!partial || b.estimate !== undefined) {
    const n = readMoney(b.estimate);
    if (n === undefined) return { error: "Báo giá dự kiến không hợp lệ" };
    v.estimate = n;
  }
  if (!partial || b.promised_at !== undefined) {
    const s = String(b.promised_at ?? "").trim();
    // Đúng dạng và là ngày có thật (2026-02-30 -> sai, không để database báo lỗi 500)
    if (s && (!/^\d{4}-\d{2}-\d{2}$/.test(s) || ymd(new Date(`${s}T00:00:00`)) !== s)) return { error: "Ngày hẹn trả không hợp lệ" };
    v.promised_at = s || null;
  }
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) return { error: "Trạng thái không hợp lệ" };
    v.status = b.status;
  }
  return { v };
}

async function nextCode(conn, latest = false) {
  const d = new Date();
  const prefix = `SC-${String(d.getFullYear()).slice(-2)}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`;
  const [[row]] = await conn.query(
    `SELECT code FROM repair_tickets WHERE code LIKE ? ORDER BY LENGTH(code) DESC, code DESC LIMIT 1${latest ? " FOR UPDATE" : ""}`,
    [`${prefix}%`],
  );
  const n = row ? (parseInt(row.code.slice(prefix.length), 10) || 0) + 1 : 1;
  return prefix + pad(n);
}

/** Khách quen theo số điện thoại (không tạo mới: tạo hồ sơ khách lúc tính tiền ở Bán hàng) */
async function customerIdByPhone(conn, phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 8) return null;
  const [[c]] = await conn.query(
    "SELECT id FROM customers WHERE REPLACE(REPLACE(REPLACE(phone, ' ', ''), '.', ''), '-', '') = ? AND customer_code <> 'KH-LE' LIMIT 1",
    [digits],
  );
  return c?.id || null;
}

// GET /api/repairs?status=open|closed|all|RECEIVED...&q=...
exports.list = async (req, res) => {
  const status = String(req.query.status || "open");
  const q = String(req.query.q || "").trim().slice(0, 100);
  const where = [];
  const params = [];
  if (status === "open") where.push(`r.status IN (?)`), params.push(OPEN);
  else if (status === "closed") where.push(`r.status IN (?)`), params.push(CLOSED);
  else if (status === "late") where.push(`r.status IN ('RECEIVED', 'REPAIRING') AND r.promised_at < CURDATE()`);
  else if (STATUSES.includes(status)) where.push("r.status = ?"), params.push(status);
  if (q) {
    where.push("(r.code LIKE ? OR r.customer_name LIKE ? OR r.customer_phone LIKE ? OR r.device LIKE ? OR r.device_serial LIKE ?)");
    params.push(...Array(5).fill(`%${q}%`));
  }
  try {
    const [rows] = await db.query(
      `${SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
       ORDER BY FIELD(r.status, 'DONE', 'REPAIRING', 'RECEIVED', 'RETURNED', 'CANCELLED'),
                CASE WHEN r.status IN ('RETURNED', 'CANCELLED') THEN r.returned_at END DESC, r.id DESC
       LIMIT 500`,
      params,
    );
    const [counts] = await db.query(
      `SELECT status, COUNT(*) n, COALESCE(SUM(status IN ('RECEIVED', 'REPAIRING') AND promised_at < CURDATE()), 0) late
       FROM repair_tickets GROUP BY status`,
    );
    const c = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    let late = 0;
    for (const r of counts) {
      c[r.status] = Number(r.n) || 0;
      late += Number(r.late) || 0;
    }
    res.json({
      items: rows.map(out),
      counts: { ...c, open: OPEN.reduce((s, k) => s + c[k], 0), closed: CLOSED.reduce((s, k) => s + c[k], 0), late },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.detail = async (req, res) => {
  try {
    const r = await loadOne(db, toId(req.params.id));
    if (!r) return fail(res, 404, "Không tìm thấy phiếu sửa (có thể đã bị xóa)");
    res.json(out(r));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.create = async (req, res) => {
  const { v, error } = readBody(req.body || {}, false);
  if (error) return fail(res, 400, error);
  delete v.status; // phiếu mới luôn là "Đã nhận máy"
  const conn = await db.getConnection();
  let locked = false;
  try {
    // Khóa tuần tự việc cấp mã: 2-3 máy nhận máy cùng lúc mà đọc "mã lớn nhất" bằng FOR UPDATE sẽ tranh khóa
    // khoảng (gap lock) và 1 máy bị Deadlock (lỗi 500). Khóa phải lấy TRƯỚC khi mở giao dịch để đọc thấy phiếu vừa lưu.
    const [[lk]] = await conn.query("SELECT GET_LOCK('qv_repair_code', 10) AS l");
    if (lk.l !== 1) return fail(res, 503, "Máy chủ đang bận nhận máy khác, thử lại sau vài giây.");
    locked = true;
    await conn.beginTransaction();
    v.customer_id = await customerIdByPhone(conn, v.customer_phone);
    const keys = Object.keys(v);
    let id = null;
    for (let tries = 0; !id; tries++) {
      const code = await nextCode(conn, tries > 0);
      try {
        const [r] = await conn.query(
          `INSERT INTO repair_tickets (code, ${keys.join(", ")}) VALUES (?, ${keys.map(() => "?").join(", ")})`,
          [code, ...keys.map((k) => v[k])],
        );
        id = r.insertId;
      } catch (e) {
        if (e.code !== "ER_DUP_ENTRY" || tries >= 3) throw e; // 2 máy nhận máy cùng lúc
      }
    }
    await conn.commit();
    const row = await loadOne(db, id);
    notify(req, id);
    require("../services/notify").activity(req, {
      type: "sua-chua",
      title: `Nhận máy sửa ${row.code}: ${row.device}`,
      body: `Khách: ${row.customer_name}${row.customer_phone ? ` · ${row.customer_phone}` : ""}${row.issue ? `\nLỗi: ${String(row.issue).slice(0, 200)}` : ""}`,
      link: "page-services",
    });
    res.json({ ok: true, ticket: out(row) });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    if (locked) await conn.query("SELECT RELEASE_LOCK('qv_repair_code')").catch(() => {});
    conn.release();
  }
};

// PUT /api/repairs/:id { ...trường cần sửa, status? }
exports.update = async (req, res) => {
  const id = toId(req.params.id);
  const { v, error } = readBody(req.body || {}, true);
  if (error) return fail(res, 400, error);
  if (!Object.keys(v).length) return fail(res, 400, "Không có gì để lưu");
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const cur = id && (await loadOne(conn, id, true));
    if (!cur) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu sửa (có thể đã bị xóa)");
    }
    if (cur.invoice_id && v.status && v.status !== cur.status) {
      await conn.rollback();
      return fail(res, 409, `Phiếu đã tính tiền ở hóa đơn #${cur.invoice_id}, không đổi trạng thái được.`);
    }
    const sets = Object.keys(v).map((k) => `${k} = ?`);
    const params = Object.keys(v).map((k) => v[k]);
    if (v.customer_phone !== undefined) {
      sets.push("customer_id = ?");
      params.push(await customerIdByPhone(conn, v.customer_phone));
    }
    if (v.status && v.status !== cur.status) {
      if (v.status === "DONE") sets.push("done_at = COALESCE(done_at, NOW())", "returned_at = NULL");
      else if (CLOSED.includes(v.status)) sets.push("returned_at = NOW()");
      else sets.push("returned_at = NULL", "done_at = NULL"); // quay lại "Đã nhận" / "Đang sửa"
    }
    await conn.query(`UPDATE repair_tickets SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
    await conn.commit();
    const row = await loadOne(db, id);
    notify(req, id);
    res.json({ ok: true, ticket: out(row) });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.remove = async (req, res) => {
  const id = toId(req.params.id);
  try {
    const cur = id && (await loadOne(db, id));
    if (!cur) return fail(res, 404, "Không tìm thấy phiếu sửa");
    if (cur.invoice_id) return fail(res, 409, `Phiếu đã tính tiền ở hóa đơn #${cur.invoice_id}, không xóa được.`);
    await db.query("DELETE FROM repair_tickets WHERE id = ?", [id]);
    await dropFiles(parseImages(cur.image_urls));
    notify(req, id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/repairs/:id/images (multipart, trường "image")
exports.addImage = async (req, res) => {
  if (!req.file) return fail(res, 400, "Không tìm thấy file ảnh!");
  const dropMine = () => dropFiles([req.file.filename]);
  const id = toId(req.params.id);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const cur = id && (await loadOne(conn, id, true));
    if (!cur) {
      await conn.rollback();
      await dropMine();
      return fail(res, 404, "Không tìm thấy phiếu sửa (có thể đã bị xóa)");
    }
    const images = [...parseImages(cur.image_urls), req.file.filename];
    // updated_at = updated_at: thêm ảnh không tính là "sửa phiếu" (không làm máy đang sửa bị báo ghi đè)
    await conn.query("UPDATE repair_tickets SET image_urls = ?, updated_at = updated_at WHERE id = ?", [JSON.stringify(images), id]);
    await conn.commit();
    notify(req, id);
    res.json({ ok: true, fileName: req.file.filename, images });
  } catch (err) {
    await conn.rollback().catch(() => {});
    await dropMine();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// DELETE /api/repairs/:id/images/:name
exports.removeImage = async (req, res) => {
  const id = toId(req.params.id);
  const name = path.basename(String(req.params.name || ""));
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const cur = id && (await loadOne(conn, id, true));
    if (!cur) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy phiếu sửa (có thể đã bị xóa)");
    }
    const list = parseImages(cur.image_urls);
    if (!list.includes(name)) {
      await conn.rollback();
      return fail(res, 404, "Không tìm thấy ảnh (có thể đã bị xóa)");
    }
    const images = list.filter((x) => x !== name);
    await conn.query("UPDATE repair_tickets SET image_urls = ?, updated_at = updated_at WHERE id = ?", [images.length ? JSON.stringify(images) : null, id]);
    await conn.commit();
    await dropFiles([name]);
    notify(req, id);
    res.json({ ok: true, images });
  } catch (err) {
    await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

/**
 * Gắn hóa đơn vừa thanh toán vào phiếu sửa (gọi trong transaction của checkout.ctrl.js).
 * Sai (không có phiếu / đã tính tiền / đã trả máy) -> ném lỗi để hủy cả hóa đơn.
 */
exports.attachInvoice = async (conn, ticketId, invoiceId) => {
  const id = toId(ticketId);
  const [[t]] = id ? await conn.query("SELECT id, code, status, invoice_id FROM repair_tickets WHERE id = ? FOR UPDATE", [id]) : [[]];
  if (!t) throw new Error("Không tìm thấy phiếu sửa cần tính tiền (có thể đã bị xóa).");
  if (t.invoice_id) throw new Error(`Phiếu sửa ${t.code} đã tính tiền ở hóa đơn #${t.invoice_id}.`);
  if (CLOSED.includes(t.status)) throw new Error(`Phiếu sửa ${t.code} đã trả máy rồi.`);
  await conn.query(
    `UPDATE repair_tickets SET invoice_id = ?, status = 'RETURNED', done_at = COALESCE(done_at, NOW()), returned_at = NOW() WHERE id = ?`,
    [invoiceId, t.id],
  );
  return t;
};

exports.STATUSES = STATUSES;
