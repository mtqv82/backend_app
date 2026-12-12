// CẢNH BÁO NGHI TRÙNG khi tạo mới (2 người cùng nhập 1 đơn trên 2 máy).
// Khác middlewares/dedupe.js (cùng 1 máy bấm 2 lần, dữ liệu giống hệt): ở đây so theo NGHĨA (cùng khách + cùng món...).
// - Nghi trùng -> 409 { code: "DUP_SUSPECT", error, matches } ; giao diện hỏi "Vẫn tạo?" rồi gửi lại kèm header X-QV-Force-Dup: 1.
//   Vẫn tạo -> ghi chuông thông báo (mức thông tin) để mọi người biết.
// - Kiểm kê: chỉ 1 phiếu đang mở -> 409 { code: "DUP_BLOCK" } (không cho "vẫn tạo").
const db = require("../config/db");

const WINDOW_MIN = 10;
const lc = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const squash = (s) => lc(s).replace(/[^\p{L}\p{N}]+/gu, "");
const num = (v) => Math.round(Number(v) || 0);
const p2 = (n) => String(n).padStart(2, "0");
const hm = (d) => {
  const x = new Date(d);
  return `${p2(x.getHours())}:${p2(x.getMinutes())} ${p2(x.getDate())}/${p2(x.getMonth() + 1)}`;
};
/** Giỏ hàng -> chuỗi so sánh (không phụ thuộc thứ tự) */
const bag = (items) =>
  items
    .map((x) => `${lc(x.k)}×${num(x.q) || 1}`)
    .sort()
    .join("|");

// ---------- Từng loại ----------
const RULES = [
  {
    path: /^\/checkout\/?$/,
    name: "hóa đơn",
    async check(b) {
      const cart = Array.isArray(b.cart) ? b.cart : [];
      if (!cart.length) return null;
      const c = b.customer || {};
      const name = String(c.cusName || "").trim() || "Khách lẻ";
      const phone = String(c.cusPhone || "").trim();
      const total = num(b.totals?.finalTotal);
      const [rows] = await db.query(
        `SELECT id, customer_name, customer_phone, final_total, created_at FROM invoices
         WHERE created_at >= NOW() - INTERVAL ? MINUTE AND ROUND(final_total) = ? AND LOWER(TRIM(customer_name)) = ?
         ${phone ? "AND customer_phone = ?" : ""} ORDER BY id DESC LIMIT 10`,
        [WINDOW_MIN, total, lc(name), ...(phone ? [phone] : [])],
      );
      if (!rows.length) return null;
      const want = bag(cart.map((x) => ({ k: x.sku || x.name, q: x.qty })));
      const [det] = await db.query("SELECT invoice_id, product_sku, product_name, qty FROM invoice_details WHERE invoice_id IN (?)", [rows.map((r) => r.id)]);
      const same = rows.filter((r) => bag(det.filter((d) => d.invoice_id === r.id).map((d) => ({ k: d.product_sku || d.product_name, q: d.qty }))) === want);
      if (!same.length) return null;
      return {
        error: `Vừa có hóa đơn giống hệt (cùng khách "${name}", cùng món, cùng tổng tiền) trong ${WINDOW_MIN} phút qua. Có thể máy khác đã thanh toán đơn này.`,
        matches: same.map((r) => ({ id: r.id, label: `Hóa đơn #${r.id} – ${r.customer_name} – ${num(r.final_total).toLocaleString("vi-VN")}đ`, at: r.created_at })),
      };
    },
  },
  {
    path: /^\/quotations\/?$/,
    name: "báo giá",
    async check(b) {
      const items = (Array.isArray(b.items) ? b.items : []).filter((x) => String(x.name || "").trim());
      if (!items.length) return null;
      const name = lc(b.customer_name);
      const phone = String(b.customer_phone || "").trim();
      const [rows] = await db.query(
        `SELECT id, code, customer_name, items, total, created_at FROM quotations
         WHERE created_at >= NOW() - INTERVAL ? MINUTE AND LOWER(TRIM(COALESCE(customer_name, ''))) = ? AND COALESCE(customer_phone, '') = ?
         ORDER BY id DESC LIMIT 10`,
        [WINDOW_MIN, name, phone],
      );
      const want = bag(items.map((x) => ({ k: `${x.sku || x.name}@${num(x.price)}`, q: x.qty })));
      const same = rows.filter((r) => {
        let its = [];
        try {
          its = typeof r.items === "string" ? JSON.parse(r.items) : r.items || [];
        } catch {
          /* bỏ qua */
        }
        return bag(its.map((x) => ({ k: `${x.sku || x.name}@${num(x.price)}`, q: x.qty }))) === want;
      });
      if (!same.length) return null;
      return {
        error: `Vừa có báo giá giống hệt (cùng khách, cùng món, cùng giá) trong ${WINDOW_MIN} phút qua.`,
        matches: same.map((r) => ({ id: r.id, label: `${r.code} – ${r.customer_name || "Khách"} – ${num(r.total).toLocaleString("vi-VN")}đ`, at: r.created_at })),
      };
    },
  },
  {
    path: /^\/repairs\/?$/,
    name: "phiếu sửa chữa",
    async check(b) {
      const phone = String(b.customer_phone || "").trim();
      const device = lc(b.device);
      const serial = String(b.device_serial || "").trim();
      if (!serial && !(phone && device)) return null;
      const cond = [];
      const args = [];
      if (serial) cond.push("LOWER(TRIM(device_serial)) = ?"), args.push(lc(serial));
      if (phone && device) cond.push("(customer_phone = ? AND LOWER(TRIM(device)) = ?)"), args.push(phone, device);
      const [rows] = await db.query(
        `SELECT id, code, customer_name, device, status, received_at AS created_at FROM repair_tickets
         WHERE status IN ('RECEIVED', 'REPAIRING', 'DONE') AND (${cond.join(" OR ")}) ORDER BY id DESC LIMIT 5`,
        args,
      );
      if (!rows.length) return null;
      return {
        error: serial
          ? `Máy có serial "${serial}" đang có phiếu sửa chữa chưa trả.`
          : `Khách ${phone} đang có phiếu sửa "${b.device}" chưa trả máy.`,
        matches: rows.map((r) => ({ id: r.id, label: `${r.code} – ${r.customer_name} – ${r.device}`, at: r.created_at })),
      };
    },
  },
  {
    path: /^\/warranties\/?$/,
    name: "phiếu bảo hành",
    async check(b) {
      const serial = String(b.serial_number || "").trim();
      if (!serial) return null;
      const [rows] = await db.query(
        `SELECT id, ticket_code, customer_name, product_name, receive_date FROM warranties
         WHERE LOWER(TRIM(serial_number)) = ? AND COALESCE(status, '') <> 'Đã trả khách' ORDER BY id DESC LIMIT 5`,
        [lc(serial)],
      );
      if (!rows.length) return null;
      return {
        error: `Serial "${serial}" đang có phiếu bảo hành chưa trả khách.`,
        matches: rows.map((r) => ({ id: r.id, label: `${r.ticket_code} – ${r.customer_name || ""} – ${r.product_name || ""}`, at: r.receive_date })),
      };
    },
  },
  {
    path: /^\/purchases\/?$/,
    name: "phiếu nhập",
    async check(b) {
      const name = lc(b.partner?.name);
      const items = Array.isArray(b.items) ? b.items : [];
      if (!name || !items.length) return null;
      const type = b.type === "BUYBACK" ? "BUYBACK" : "PURCHASE";
      const total = items.reduce((s, it) => s + num(it.qty) * num(it.cost_price), 0);
      const [rows] = await db.query(
        `SELECT id, code, partner_name, total_amount, created_at FROM purchase_orders
         WHERE type = ? AND status <> 'CANCELLED' AND created_at >= CURDATE() AND LOWER(TRIM(partner_name)) = ? AND ROUND(total_amount) = ?
         ORDER BY id DESC LIMIT 5`,
        [type, name, total],
      );
      if (!rows.length) return null;
      return {
        error: `Hôm nay đã có phiếu ${type === "BUYBACK" ? "thu mua" : "nhập"} của "${b.partner.name}" cùng tổng tiền ${total.toLocaleString("vi-VN")}đ.`,
        matches: rows.map((r) => ({ id: r.id, label: `${r.code} – ${r.partner_name} – ${num(r.total_amount).toLocaleString("vi-VN")}đ`, at: r.created_at })),
      };
    },
  },
  {
    path: /^\/stock-counts\/?$/,
    name: "phiếu kiểm kê",
    block: true,
    async check() {
      const [rows] = await db.query("SELECT id, code, title, created_at FROM stock_counts WHERE status = 'OPEN' ORDER BY id DESC LIMIT 3");
      if (!rows.length) return null;
      return {
        error: `Đang có phiếu kiểm kê chưa xong (${rows.map((r) => r.code).join(", ")}). Hoàn tất hoặc hủy phiếu đó trước khi tạo phiếu mới.`,
        matches: rows.map((r) => ({ id: r.id, label: `${r.code} – ${r.title || ""}`, at: r.created_at })),
      };
    },
  },
  {
    path: /^\/cashbook\/?$/,
    name: "phiếu thu / chi",
    async check(b) {
      if (!["IN", "OUT"].includes(b.direction) || !num(b.amount)) return null;
      const args = [b.direction, num(b.amount), lc(b.category), lc(b.note), lc(b.partner)];
      const when = b.date ? String(b.date).slice(0, 10) : null;
      const [rows] = await db.query(
        `SELECT id, code, amount, category, note, created_at FROM cash_entries
         WHERE kind = 'MANUAL' AND direction = ? AND ROUND(amount) = ? AND LOWER(TRIM(category)) = ?
           AND LOWER(TRIM(COALESCE(note, ''))) = ? AND LOWER(TRIM(COALESCE(partner, ''))) = ?
           AND ${when && /^\d{4}-\d{2}-\d{2}$/.test(when) ? "DATE(created_at) = ?" : "created_at >= NOW() - INTERVAL ? MINUTE"}
         ORDER BY id DESC LIMIT 5`,
        [...args, when && /^\d{4}-\d{2}-\d{2}$/.test(when) ? when : WINDOW_MIN],
      );
      if (!rows.length) return null;
      return {
        error: `Vừa có phiếu ${b.direction === "IN" ? "thu" : "chi"} giống hệt (cùng loại, số tiền, nội dung).`,
        matches: rows.map((r) => ({ id: r.id, label: `${r.code} – ${r.category} – ${num(r.amount).toLocaleString("vi-VN")}đ`, at: r.created_at })),
      };
    },
  },
  {
    path: /^\/products\/?$/,
    name: "sản phẩm",
    async check(b) {
      const name = String(b.name || "").trim();
      const key = squash(name);
      if (key.length < 4) return null;
      const [rows] = await db.query(
        "SELECT id, sku, name FROM products WHERE LOWER(REPLACE(REPLACE(REPLACE(REPLACE(name, ' ', ''), '-', ''), '.', ''), '/', '')) = ? AND sku <> ? LIMIT 5",
        [key, String(b.sku || "").trim()],
      );
      // So lại bằng JS (bỏ mọi dấu câu) cho chắc
      const same = rows.filter((r) => squash(r.name) === key);
      if (!same.length) return null;
      return {
        error: `Đã có sản phẩm cùng tên "${name}". Có thể đang tạo trùng (nên nhập thêm hàng vào mã cũ).`,
        matches: same.map((r) => ({ id: r.id, label: `${r.sku} – ${r.name}` })),
      };
    },
  },
  {
    path: /^\/customers\/?$/,
    name: "khách hàng",
    async check(b) {
      const name = lc(b.name);
      if (!name) return null;
      const phone = String(b.phone || "").trim();
      const [rows] = await db.query(
        `SELECT id, customer_code, name, phone, address FROM customers
         WHERE LOWER(TRIM(name)) = ? AND LOWER(TRIM(COALESCE(address, ''))) = ? ${phone ? "AND (phone IS NULL OR phone = '')" : ""} LIMIT 5`,
        [name, lc(b.address)],
      );
      if (!rows.length) return null;
      return {
        error: `Đã có khách "${b.name}"${b.address ? ` ở "${b.address}"` : " (không địa chỉ)"}. Có thể là cùng 1 người.`,
        matches: rows.map((r) => ({ id: r.id, label: `${r.customer_code} – ${r.name}${r.phone ? ` – ${r.phone}` : ""}` })),
      };
    },
  },
];

const deviceName = (req) => req.qvDevice?.name || String(req.socket?.remoteAddress || "?").replace(/^::ffff:/, "");

async function dupGuard(req, res, next) {
  if (req.method !== "POST" || !req.is("application/json")) return next();
  const rule = RULES.find((r) => r.path.test(req.path));
  if (!rule) return next();
  const force = req.get("x-qv-force-dup") === "1" && !rule.block;
  let hit = null;
  try {
    hit = await rule.check(req.body || {});
  } catch (e) {
    console.warn(`[Nghi trùng] Bỏ qua kiểm tra ${rule.name}: ${e.message}`);
    return next(); // kiểm tra lỗi thì không chặn việc chính
  }
  if (!hit) return next();
  if (!force) {
    res.locals.qvNoReport = true; // cảnh báo cho người dùng, không phải lỗi phần mềm
    const matches = hit.matches.map((m) => ({ ...m, at_text: m.at ? hm(m.at) : "" }));
    return res.status(409).json({
      ok: false,
      code: rule.block ? "DUP_BLOCK" : "DUP_SUSPECT",
      kind: rule.name,
      error: hit.error,
      matches,
      can_force: !rule.block,
    });
  }
  // Người dùng đã bấm "Vẫn tạo": làm bình thường, xong thì ghi chuông để mọi người biết
  res.on("finish", () => {
    if (res.statusCode >= 400) return;
    require("../services/notify")
      .notify({
        level: "info",
        type: "nghi-trung",
        title: `${deviceName(req)} vẫn tạo ${rule.name} dù nghi trùng`,
        body: `${hit.error}\nGiống: ${hit.matches.map((m) => m.label).join("; ")}`,
        by: deviceName(req),
      })
      .catch(() => {});
  });
  next();
}

module.exports = { dupGuard, RULES, WINDOW_MIN };
