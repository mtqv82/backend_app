const db = require("../config/db");
const { logMovement } = require("../services/stock");
const cashbook = require("./cashbook.ctrl");
const { detectBrandFromDb } = require("../services/brand");
const { defaultWarranty } = require("../services/warranty-default");

// Báo Telegram + chuông: máy nào vừa làm gì với phiếu nhập
const tell = (req, title, body = "") =>
  require("../services/notify").activity(req, { type: "nhap-hang", title, body, link: "page-purchases" });
const money = (n) => `${Number(n || 0).toLocaleString("vi-VN")}đ`;

const toInt = (v) => Math.round(Number(String(v ?? "").replace(/[^0-9.-]/g, "")) || 0);

const splitSerials = (v) =>
  (Array.isArray(v) ? v : String(v || "").split(/[\n,;]+/))
    .map((s) => String(s).trim())
    .filter(Boolean);

function normalizeCondition(raw, fallback) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return fallback;
  if (s.includes("like")) return "Like New 99%";
  if (s.includes("cũ") || s.includes("2nd") || s.includes("used")) return "Hàng Cũ (2nd)";
  return "Mới 100%";
}

// Mã phiếu: PN-261204-001 (nhập NCC) / TM-261204-001 (thu mua)
async function nextCode(conn, type) {
  const d = new Date();
  const ymd = String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
  const prefix = `${type === "BUYBACK" ? "TM" : "PN"}-${ymd}-`;
  const [[r]] = await conn.query(
    "SELECT MAX(CAST(SUBSTRING(code, ?) AS UNSIGNED)) n FROM purchase_orders WHERE code LIKE ? FOR UPDATE",
    [prefix.length + 1, `${prefix}%`],
  );
  return prefix + String((Number(r.n) || 0) + 1).padStart(3, "0");
}

// SKU cho sản phẩm mới: tiền tố danh mục + 6 ký tự ngẫu nhiên
async function newSku(conn, category) {
  const [[cat]] = await conn.query("SELECT prefix FROM categories WHERE name = ?", [category]);
  const prefix = cat?.prefix || "SP";
  for (;;) {
    const sku = `${prefix}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const [e] = await conn.query("SELECT 1 FROM products WHERE sku = ?", [sku]);
    if (e.length === 0) return sku;
  }
}

// ================== DANH SÁCH PHIẾU ==================
exports.getPurchases = async (req, res) => {
  try {
    const { type, from, to, q } = req.query;
    const where = [];
    const params = [];
    if (type === "PURCHASE" || type === "BUYBACK") {
      where.push("po.type = ?");
      params.push(type);
    }
    if (from) { where.push("po.created_at >= ?"); params.push(`${from} 00:00:00`); }
    if (to) { where.push("po.created_at <= ?"); params.push(`${to} 23:59:59`); }
    if (q) {
      where.push("(po.code LIKE ? OR po.partner_name LIKE ? OR po.partner_phone LIKE ? OR EXISTS (SELECT 1 FROM purchase_order_items x WHERE x.po_id = po.id AND (x.product_name LIKE ? OR x.product_sku LIKE ? OR x.serials LIKE ?)))");
      const like = `%${q}%`;
      params.push(like, like, like, like, like, like);
    }
    const [rows] = await db.query(
      `SELECT po.*,
         (SELECT COALESCE(SUM(qty),0) FROM purchase_order_items WHERE po_id = po.id) AS item_qty,
         (SELECT GROUP_CONCAT(CONCAT(product_name, ' x', qty) SEPARATOR '; ') FROM purchase_order_items WHERE po_id = po.id) AS items_summary
       FROM purchase_orders po
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY po.created_at DESC, po.id DESC
       LIMIT 500`,
      params,
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Người bán đã từng thu mua (gợi ý khi gõ tên / số điện thoại ở phiếu thu mua); mỗi người một dòng, lấy thông tin mới nhất
exports.getSellers = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT partner_name, partner_phone, partner_id_card, partner_address
       FROM purchase_orders WHERE type = 'BUYBACK' AND status <> 'CANCELLED'
       ORDER BY id DESC LIMIT 2000`,
    );
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      const key = `${String(r.partner_name || "").trim().toLowerCase()}|${String(r.partner_phone || "").replace(/\D/g, "")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name: r.partner_name,
        phone: r.partner_phone || "",
        id_card: r.partner_id_card || "",
        address: r.partner_address || "",
      });
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.getPurchaseById =async (req, res) => {
  try {
    const [[po]] = await db.query("SELECT * FROM purchase_orders WHERE id = ?", [req.params.id]);
    if (!po) return res.status(404).json({ error: "Không tìm thấy phiếu." });
    const [items] = await db.query(
      `SELECT i.*, p.category, p.brand, p.stock AS current_stock
       FROM purchase_order_items i LEFT JOIN products p ON p.sku = i.product_sku
       WHERE i.po_id = ? ORDER BY i.id`,
      [po.id],
    );
    const [edits] = await db.query(
      "SELECT device_name, ip, changes, created_at FROM purchase_edits WHERE po_id = ? ORDER BY id DESC",
      [po.id],
    );
    const [payments] = await db.query(
      "SELECT created_at, amount, fund, note FROM cash_entries WHERE ref_type = 'purchase' AND ref_id = ? AND kind = 'SUPPLIER_DEBT' ORDER BY id",
      [po.id],
    );
    res.json({ ...po, items, edits, payments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ================== TẠO PHIẾU NHẬP / THU MUA ==================
exports.createPurchase = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const body = req.body || {};
    const type = body.type === "BUYBACK" ? "BUYBACK" : "PURCHASE";
    const partner = body.partner || {};
    const partnerName = String(partner.name || "").trim();
    const partnerPhone = String(partner.phone || "").trim();
    const items = Array.isArray(body.items) ? body.items : [];

    if (!partnerName) {
      return res.status(400).json({ error: type === "BUYBACK" ? "Chưa nhập tên người bán." : "Chưa nhập nhà cung cấp." });
    }
    if (items.length === 0) return res.status(400).json({ error: "Phiếu chưa có món hàng nào." });

    await conn.beginTransaction();

    // --- Đối tác ---
    let supplierId = null;
    let customerId = null;
    if (type === "PURCHASE") {
      const [[s]] = await conn.query("SELECT id, phone FROM suppliers WHERE name = ?", [partnerName]);
      if (s) {
        supplierId = s.id;
        if (partnerPhone && !s.phone) await conn.query("UPDATE suppliers SET phone = ? WHERE id = ?", [partnerPhone, s.id]);
      } else {
        const [r] = await conn.query("INSERT INTO suppliers (name, phone, address) VALUES (?, ?, ?)", [
          partnerName, partnerPhone || null, partner.address || null,
        ]);
        supplierId = r.insertId;
      }
    } else if (partnerPhone) {
      // Người bán là khách quen -> gắn vào hồ sơ khách (không tự tạo khách mới)
      const [[c]] = await conn.query("SELECT id FROM customers WHERE phone = ?", [partnerPhone]);
      customerId = c?.id || null;
    }

    const code = await nextCode(conn, type);
    const [poRes] = await conn.query(
      `INSERT INTO purchase_orders (code, type, supplier_id, customer_id, partner_name, partner_phone, partner_id_card, partner_address, payment_method, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        code, type, supplierId, customerId, partnerName, partnerPhone || null,
        String(partner.id_card || "").trim() || null, String(partner.address || "").trim() || null,
        body.payment_method || "Tiền mặt", String(body.note || "").trim() || null,
      ],
    );
    const poId = poRes.insertId;
    const movementType = type === "BUYBACK" ? "BUYBACK" : "PURCHASE";
    const defaultCondition = type === "BUYBACK" ? "Hàng Cũ (2nd)" : "Mới 100%";

    let total = 0;
    for (const it of items) {
      const serials = splitSerials(it.serials);
      let qty = toInt(it.qty);
      if (serials.length > 0) {
        if (qty && qty !== serials.length) {
          throw new Error(`"${it.name || it.sku}": số lượng (${qty}) khác số Serial đã nhập (${serials.length}).`);
        }
        qty = serials.length;
      }
      const cost = toInt(it.cost_price);
      if (qty <= 0) throw new Error(`"${it.name || it.sku}": số lượng phải lớn hơn 0.`);
      if (cost < 0) throw new Error(`"${it.name || it.sku}": giá nhập không hợp lệ.`);

      let sku = String(it.sku || "").trim();
      let name;
      let condition;
      let isNew = 0;

      if (sku) {
        // Hàng đã có trong kho: cộng tồn, giá vốn = bình quân gia quyền
        const [[p]] = await conn.query("SELECT name, stock, cost_price, item_condition FROM products WHERE sku = ? FOR UPDATE", [sku]);
        if (!p) throw new Error(`Không tìm thấy mã ${sku} trong kho.`);
        const oldStock = Math.max(0, Number(p.stock) || 0);
        const avgCost = oldStock > 0 ? Math.round((oldStock * Number(p.cost_price || 0) + qty * cost) / (oldStock + qty)) : cost;
        const sets = ["stock = stock + ?", "cost_price = ?"];
        const vals = [qty, avgCost];
        if (toInt(it.retail_price) > 0) { sets.push("retail_price = ?"); vals.push(toInt(it.retail_price)); }
        if (toInt(it.dealer_price) > 0) { sets.push("dealer_price = ?"); vals.push(toInt(it.dealer_price)); }
        await conn.query(`UPDATE products SET ${sets.join(", ")} WHERE sku = ?`, [...vals, sku]);
        name = p.name;
        condition = p.item_condition;
      } else {
        // Hàng mới: tạo sản phẩm
        name = String(it.name || "").trim();
        if (!name) throw new Error("Có món hàng mới chưa nhập tên.");
        const category = String(it.category || "").trim() || "Khác";
        const brand = String(it.brand || "").trim() || (await detectBrandFromDb(conn, name, category));
        condition = normalizeCondition(it.condition, defaultCondition);
        sku = await newSku(conn, category);
        isNew = 1;
        await conn.query(
          `INSERT INTO products (sku, name, category, brand, item_condition, stock, cost_price, dealer_price, retail_price, warranty, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            sku, name, category, brand, condition, qty, cost, toInt(it.dealer_price), toInt(it.retail_price),
            String(it.warranty || "").trim() || defaultWarranty(condition) || null,
            String(it.note || "").trim() || (type === "BUYBACK" ? `Thu mua ${code}` : null),
          ],
        );
        if (brand) await conn.query("INSERT IGNORE INTO brands (name) VALUES (?)", [brand]);
      }

      // Serial: mới -> thêm; đã từng bán ra (khách bán lại) -> đưa về IN_STOCK
      for (const sn of serials) {
        const [[old]] = await conn.query("SELECT id, status, product_sku FROM product_serials WHERE serial_number = ?", [sn]);
        if (!old) {
          await conn.query("INSERT INTO product_serials (product_sku, serial_number, status, po_id) VALUES (?, ?, 'IN_STOCK', ?)", [sku, sn, poId]);
        } else if (old.status === "IN_STOCK") {
          throw new Error(`Serial ${sn} đang có sẵn trong kho (mã ${old.product_sku}).`);
        } else {
          await conn.query(
            "UPDATE product_serials SET product_sku = ?, status = 'IN_STOCK', invoice_id = NULL, po_id = ? WHERE id = ?",
            [sku, poId, old.id],
          );
        }
      }

      await conn.query(
        `INSERT INTO purchase_order_items (po_id, product_sku, product_name, item_condition, qty, cost_price, serials, is_new_product)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [poId, sku, name, condition, qty, cost, serials.join(", ") || null, isNew],
      );
      // Nhập từ NCC -> ghi NCC (gần nhất) cho sản phẩm
      if (supplierId) await conn.query("UPDATE products SET supplier_id = ? WHERE sku = ?", [supplierId, sku]);
      await logMovement(conn, { sku, change: qty, type: movementType, refType: "purchase", refId: poId, note: `${code} - ${partnerName}` });
      total += qty * cost;
    }

    const paid = body.paid_amount === undefined || body.paid_amount === "" ? total : Math.min(total, Math.max(0, toInt(body.paid_amount)));
    await conn.query("UPDATE purchase_orders SET total_amount = ?, paid_amount = ?, debt_amount = ? WHERE id = ?", [
      total, paid, total - paid, poId,
    ]);
    // Sổ quỹ: tiền đã trả NCC / người bán (phần còn nợ chưa ra khỏi quỹ)
    await cashbook.record(conn, type === "BUYBACK" ? "BUYBACK" : "PURCHASE", {
      amount: paid,
      method: body.payment_method,
      partner: partnerName,
      ref_type: "purchase",
      ref_id: poId,
      ref_code: code,
    });

    await conn.commit();
    if (paid > 0) cashbook.notify(req);
    tell(req, `📦 ${type === "BUYBACK" ? "Thu mua" : "Nhập hàng"} ${code}: ${money(total)}`,
      `${partnerName}${total - paid > 0 ? ` · còn nợ ${money(total - paid)}` : ""}`);
    res.json({ success: true, id: poId, code, total, paid, debt: total - paid, message: `Đã lưu phiếu ${code}` });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// ================== HỦY PHIẾU (trả lại tồn kho) ==================
exports.cancelPurchase = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[po]] = await conn.query("SELECT * FROM purchase_orders WHERE id = ? FOR UPDATE", [req.params.id]);
    if (!po) throw new Error("Không tìm thấy phiếu.");
    if (po.status === "CANCELLED") throw new Error("Phiếu này đã hủy trước đó.");

    const [items] = await conn.query("SELECT * FROM purchase_order_items WHERE po_id = ?", [po.id]);
    for (const it of items) {
      const [upd] = await conn.query("UPDATE products SET stock = stock - ? WHERE sku = ? AND stock >= ?", [it.qty, it.product_sku, it.qty]);
      if (upd.affectedRows === 0) {
        throw new Error(`"${it.product_name}" đã bán bớt hoặc bị xóa, tồn kho không đủ để hủy phiếu.`);
      }
      const serials = splitSerials(it.serials);
      if (serials.length) {
        const [del] = await conn.query(
          "DELETE FROM product_serials WHERE serial_number IN (?) AND status = 'IN_STOCK' AND po_id = ?",
          [serials, po.id],
        );
        if (del.affectedRows !== serials.length) {
          throw new Error(`Một số Serial của "${it.product_name}" đã bán ra, không thể hủy phiếu.`);
        }
      }
      await logMovement(conn, {
        sku: it.product_sku, change: -it.qty, type: "PURCHASE_CANCEL", refType: "purchase", refId: po.id,
        note: `Hủy ${po.code}`,
      });
    }
    await conn.query("UPDATE purchase_orders SET status = 'CANCELLED', cancelled_at = NOW(), debt_amount = 0 WHERE id = ?", [po.id]);
    // Sổ quỹ: tiền đã trả cho phiếu này coi như được trả lại (NCC / người bán hoàn lại)
    const [spent] = await conn.query(
      `SELECT fund, SUM(amount) v FROM cash_entries
       WHERE ref_type = 'purchase' AND ref_id = ? AND kind IN ('PURCHASE', 'BUYBACK', 'SUPPLIER_DEBT') GROUP BY fund`,
      [po.id],
    );
    let left = Number(po.paid_amount);
    const refunds = spent.map((r) => {
      const amount = Math.min(left, Number(r.v));
      left -= amount;
      return { fund: r.fund, amount };
    });
    if (left > 0) refunds.push({ method: po.payment_method, amount: left }); // phiếu cũ chưa ghi sổ
    let back = false;
    for (const r of refunds) {
      const done = await cashbook.record(conn, "PURCHASE_CANCEL", {
        ...r,
        partner: po.partner_name,
        category: po.type === "BUYBACK" ? "Hủy phiếu thu mua" : "Hủy phiếu nhập",
        note: `Hủy ${po.code}`,
        ref_type: "purchase",
        ref_id: po.id,
        ref_code: po.code,
      });
      back = back || !!done;
    }
    await conn.commit();
    if (back) cashbook.notify(req);
    tell(req, `🚫 Hủy phiếu ${po.code}: ${money(po.total_amount)}`, po.partner_name);
    res.json({ success: true, message: `Đã hủy phiếu ${po.code} và trừ lại tồn kho.` });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// ================== SỬA PHIẾU (ghi lại máy nào sửa, IP, lúc nào, sửa gì) ==================
// body: { partner, note, payment_method, paid_amount, items: [{ id, sku, qty, cost_price, serials, name, remove }], edit_count }
// sku khác mã đang có trên dòng -> đổi dòng đó sang sản phẩm khác trong kho; chỉ gửi name -> đổi tên sản phẩm.
// Tồn kho, giá vốn, serial, thẻ kho và sổ quỹ đi theo. Muốn thêm món mới thì lập phiếu khác.
const vnd = (n) => Number(n || 0).toLocaleString("vi-VN");

exports.updatePurchase = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const body = req.body || {};
    await conn.beginTransaction();
    const [[po]] = await conn.query("SELECT * FROM purchase_orders WHERE id = ? FOR UPDATE", [req.params.id]);
    if (!po) throw new Error("Không tìm thấy phiếu.");
    if (po.status === "CANCELLED") throw new Error("Phiếu đã hủy, không sửa được.");
    // Máy khác sửa sau khi mình mở phiếu -> không ghi đè
    const [[{ n: editCount }]] = await conn.query("SELECT COUNT(*) n FROM purchase_edits WHERE po_id = ? FOR UPDATE", [po.id]);
    if (body.edit_count !== undefined && Number(body.edit_count) !== Number(editCount)) {
      throw new Error("Phiếu này vừa được máy khác sửa. Đóng phiếu, mở lại rồi sửa.");
    }

    const changes = [];
    const diff = (label, before, after) => {
      if (String(before ?? "") !== String(after ?? "")) changes.push(`${label}: ${before || "—"} → ${after || "—"}`);
    };

    // --- Đối tác, ghi chú ---
    const partner = body.partner || {};
    const pick = (v, old) => (v === undefined ? old : String(v ?? "").trim() || null);
    const next = {
      partner_name: pick(partner.name, po.partner_name),
      partner_phone: pick(partner.phone, po.partner_phone),
      partner_id_card: pick(partner.id_card, po.partner_id_card),
      partner_address: pick(partner.address, po.partner_address),
      payment_method: pick(body.payment_method, po.payment_method) || "Tiền mặt",
      note: pick(body.note, po.note),
    };
    if (!next.partner_name) throw new Error("Tên người bán / nhà cung cấp không được để trống.");
    diff(po.type === "BUYBACK" ? "Người bán" : "Nhà cung cấp", po.partner_name, next.partner_name);
    diff("SĐT", po.partner_phone, next.partner_phone);
    diff("CCCD", po.partner_id_card, next.partner_id_card);
    diff("Địa chỉ", po.partner_address, next.partner_address);
    diff("Thanh toán", po.payment_method, next.payment_method);
    diff("Ghi chú", po.note, next.note);

    let supplierId = po.supplier_id;
    let customerId = po.customer_id;
    if (po.type === "PURCHASE" && next.partner_name !== po.partner_name) {
      const [[s]] = await conn.query("SELECT id FROM suppliers WHERE name = ?", [next.partner_name]);
      supplierId = s
        ? s.id
        : (await conn.query("INSERT INTO suppliers (name, phone, address) VALUES (?, ?, ?)", [next.partner_name, next.partner_phone, next.partner_address]))[0].insertId;
    } else if (po.type === "BUYBACK" && next.partner_phone !== po.partner_phone) {
      const [[c]] = await conn.query("SELECT id FROM customers WHERE phone = ?", [next.partner_phone]);
      customerId = c?.id || null;
    }

    // --- Hàng trong phiếu ---
    const [rows] = await conn.query("SELECT * FROM purchase_order_items WHERE po_id = ? ORDER BY id", [po.id]);
    const wanted = new Map((Array.isArray(body.items) ? body.items : []).map((i) => [Number(i.id), i]));
    for (const id of wanted.keys()) {
      if (!rows.some((r) => r.id === id)) throw new Error("Có món hàng không thuộc phiếu này.");
    }

    // Dòng đổi sang sản phẩm khác đã có trong kho
    const targets = new Map();
    for (const row of rows) {
      const it = wanted.get(row.id);
      const sku = String(it?.sku || "").trim();
      if (!sku || it.remove || sku === row.product_sku) continue;
      const [[p]] = await conn.query("SELECT sku, name, item_condition FROM products WHERE sku = ? FOR UPDATE", [sku]);
      if (!p) throw new Error(`Không tìm thấy mã ${sku} trong kho.`);
      targets.set(row.id, p);
    }

    const plan = rows.map((row) => {
      const it = wanted.get(row.id) || {};
      const oldSerials = splitSerials(row.serials);
      const remove = !!it.remove;
      const serials = remove ? [] : it.serials === undefined ? oldSerials : splitSerials(it.serials);
      let qty = remove ? 0 : it.qty === undefined ? row.qty : toInt(it.qty);
      const cost = it.cost_price === undefined || remove ? Number(row.cost_price) : toInt(it.cost_price);
      const label = `"${row.product_name}"`;
      if (serials.length) {
        if (qty && qty !== serials.length && qty !== row.qty) {
          throw new Error(`${label}: số lượng (${qty}) khác số Serial (${serials.length}).`);
        }
        qty = serials.length;
      }
      if (!remove && qty <= 0) throw new Error(`${label}: số lượng phải lớn hơn 0.`);
      if (cost < 0) throw new Error(`${label}: giá nhập không hợp lệ.`);
      if (new Set(serials.map((s) => s.toLowerCase())).size !== serials.length) throw new Error(`${label}: Serial bị nhập trùng.`);
      const target = targets.get(row.id) || null;
      let name = row.product_name;
      if (target) name = target.name;
      else if (!remove && it.name !== undefined) name = String(it.name).trim() || row.product_name;
      const lower = (list) => new Set(list.map((s) => s.toLowerCase()));
      const had = lower(oldSerials);
      const has = lower(serials);
      return {
        row, remove, qty, cost, serials, name, target,
        // Đổi sản phẩm: gỡ hết serial khỏi mã cũ rồi nhập lại vào mã mới
        removedSn: target ? oldSerials : oldSerials.filter((s) => !has.has(s.toLowerCase())),
        addedSn: target ? serials : serials.filter((s) => !had.has(s.toLowerCase())),
      };
    });
    if (plan.every((p) => p.remove)) throw new Error("Phiếu phải còn ít nhất 1 món. Muốn bỏ hết thì dùng Hủy phiếu.");

    // Gỡ serial cũ của mọi dòng trước, để chuyển serial sang dòng khác không bị báo trùng
    for (const p of plan) {
      if (!p.removedSn.length) continue;
      const [del] = await conn.query(
        "DELETE FROM product_serials WHERE serial_number IN (?) AND status = 'IN_STOCK' AND po_id = ?",
        [p.removedSn, po.id],
      );
      if (del.affectedRows !== p.removedSn.length) {
        throw new Error(`Một số Serial của "${p.row.product_name}" đã bán ra, không bỏ / đổi được.`);
      }
    }

    let total = 0;
    for (const p of plan) {
      const { row, target } = p;
      const sku = target ? target.sku : row.product_sku;
      const delta = p.qty - row.qty;
      const oldCost = Number(row.cost_price);
      total += p.qty * p.cost;

      if (target) {
        // Trừ khỏi mã cũ (bỏ luôn phần giá vốn của phiếu), cộng vào mã mới
        const [[from]] = await conn.query("SELECT stock, cost_price FROM products WHERE sku = ? FOR UPDATE", [row.product_sku]);
        const fromStock = Number(from?.stock) || 0;
        if (!from || fromStock < row.qty) {
          throw new Error(`"${row.product_name}" đã bán bớt hoặc bị xóa, không đổi sang sản phẩm khác được.`);
        }
        const left = fromStock - row.qty;
        let fromAvg = Number(from.cost_price) || 0;
        if (left > 0) fromAvg = Math.max(0, Math.round((fromStock * fromAvg - row.qty * oldCost) / left));
        await conn.query("UPDATE products SET stock = ?, cost_price = ? WHERE sku = ?", [left, fromAvg, row.product_sku]);
        await logMovement(conn, { sku: row.product_sku, change: -row.qty, type: "PURCHASE_EDIT", refType: "purchase", refId: po.id, note: `Sửa ${po.code}: đổi sang ${sku}` });

        const [[to]] = await conn.query("SELECT stock, cost_price FROM products WHERE sku = ? FOR UPDATE", [sku]);
        const toStock = Math.max(0, Number(to.stock) || 0);
        const toAvg = toStock > 0 ? Math.round((toStock * Number(to.cost_price || 0) + p.qty * p.cost) / (toStock + p.qty)) : p.cost;
        await conn.query("UPDATE products SET stock = stock + ?, cost_price = ? WHERE sku = ?", [p.qty, toAvg, sku]);
        await logMovement(conn, { sku, change: p.qty, type: "PURCHASE_EDIT", refType: "purchase", refId: po.id, note: `Sửa ${po.code}: đổi từ ${row.product_sku}` });
        if (supplierId) await conn.query("UPDATE products SET supplier_id = ? WHERE sku = ?", [supplierId, sku]);
      } else if (delta !== 0 || p.cost !== oldCost) {
        const [[prod]] = await conn.query("SELECT stock, cost_price FROM products WHERE sku = ? FOR UPDATE", [sku]);
        if (!prod) {
          if (delta !== 0) throw new Error(`"${row.product_name}" đã bị xóa khỏi kho, không sửa số lượng được.`);
        } else {
          const stock = Number(prod.stock) || 0;
          const newStock = stock + delta;
          if (newStock < 0) throw new Error(`"${row.product_name}" đã bán bớt, tồn kho (${stock}) không đủ để giảm ${-delta}.`);
          // Giá vốn bình quân: bỏ phần cũ của phiếu, cộng phần mới. Đã bán bớt cả hàng của phiếu này -> lấy giá mới.
          let avg = Number(prod.cost_price) || 0;
          if (!p.remove && stock < row.qty) avg = p.cost;
          else if (newStock > 0) avg = Math.max(0, Math.round((stock * avg - row.qty * oldCost + p.qty * p.cost) / newStock));
          await conn.query("UPDATE products SET stock = ?, cost_price = ? WHERE sku = ?", [newStock, avg, sku]);
          await logMovement(conn, { sku, change: delta, type: "PURCHASE_EDIT", refType: "purchase", refId: po.id, note: `Sửa ${po.code}` });
        }
      }

      for (const sn of p.addedSn) {
        const [[old]] = await conn.query("SELECT id, status, product_sku FROM product_serials WHERE serial_number = ?", [sn]);
        if (!old) {
          await conn.query("INSERT INTO product_serials (product_sku, serial_number, status, po_id) VALUES (?, ?, 'IN_STOCK', ?)", [sku, sn, po.id]);
        } else if (old.status === "IN_STOCK") {
          throw new Error(`Serial ${sn} đang có sẵn trong kho (mã ${old.product_sku}).`);
        } else {
          await conn.query("UPDATE product_serials SET product_sku = ?, status = 'IN_STOCK', invoice_id = NULL, po_id = ? WHERE id = ?", [sku, po.id, old.id]);
        }
      }

      if (p.remove) {
        changes.push(`Bỏ món "${row.product_name}" (SL ${row.qty}, giá ${vnd(oldCost)})`);
        await conn.query("DELETE FROM purchase_order_items WHERE id = ?", [row.id]);
        continue;
      }
      const label = `"${row.product_name}"`;
      if (target) changes.push(`Đổi món ${label} (${row.product_sku}) → "${target.name}" (${target.sku})`);
      else diff(`${label} tên`, row.product_name, p.name);
      diff(`${label} số lượng`, row.qty, p.qty);
      diff(`${label} giá nhập`, vnd(oldCost), vnd(p.cost));
      diff(`${label} serial`, row.serials, p.serials.join(", "));
      await conn.query(
        "UPDATE purchase_order_items SET product_name = ?, qty = ?, cost_price = ?, serials = ? WHERE id = ?",
        [p.name, p.qty, p.cost, p.serials.join(", ") || null, row.id],
      );
      if (target) {
        await conn.query("UPDATE purchase_order_items SET product_sku = ?, item_condition = ?, is_new_product = 0 WHERE id = ?", [
          sku, target.item_condition, row.id,
        ]);
      } else if (p.name !== row.product_name) await conn.query("UPDATE products SET name = ? WHERE sku = ?", [p.name, sku]);
      if (supplierId && supplierId !== po.supplier_id) await conn.query("UPDATE products SET supplier_id = ? WHERE sku = ?", [supplierId, sku]);
    }

    // --- Tiền ---
    const oldPaid = Number(po.paid_amount);
    let paid;
    if (body.paid_amount !== undefined && body.paid_amount !== "") paid = toInt(body.paid_amount);
    else paid = Number(po.debt_amount) > 0 ? oldPaid : total; // trước đó trả đủ thì vẫn coi là trả đủ
    paid = Math.min(total, Math.max(0, paid));
    const [[{ v: repaidRaw }]] = await conn.query(
      "SELECT COALESCE(SUM(amount), 0) v FROM cash_entries WHERE ref_type = 'purchase' AND ref_id = ? AND kind = 'SUPPLIER_DEBT'",
      [po.id],
    );
    const repaid = Number(repaidRaw);
    if (paid < repaid) throw new Error(`Phiếu đã trả nợ ${money(repaid)} (có trong Sổ quỹ), số đã trả không được nhỏ hơn.`);
    diff("Tổng tiền", vnd(po.total_amount), vnd(total));
    diff("Đã trả", vnd(oldPaid), vnd(paid));

    if (!changes.length) {
      await conn.rollback();
      return res.json({ success: true, unchanged: true, message: "Không có gì thay đổi." });
    }

    await conn.query(
      `UPDATE purchase_orders SET supplier_id = ?, customer_id = ?, partner_name = ?, partner_phone = ?, partner_id_card = ?,
         partner_address = ?, payment_method = ?, note = ?, total_amount = ?, paid_amount = ?, debt_amount = ? WHERE id = ?`,
      [supplierId, customerId, next.partner_name, next.partner_phone, next.partner_id_card, next.partner_address,
        next.payment_method, next.note, total, paid, total - paid, po.id],
    );

    // Sổ quỹ: phiếu chi của phiếu nhập này đổi theo (số tiền, quỹ, người nhận)
    let moneyChanged = false;
    if (paid !== oldPaid || next.payment_method !== po.payment_method || next.partner_name !== po.partner_name) {
      const [[entry]] = await conn.query(
        "SELECT id FROM cash_entries WHERE ref_type = 'purchase' AND ref_id = ? AND kind IN ('PURCHASE', 'BUYBACK') ORDER BY id LIMIT 1",
        [po.id],
      );
      if (entry && paid - repaid > 0) {
        await conn.query("UPDATE cash_entries SET amount = ?, fund = ?, partner = ? WHERE id = ?", [
          paid - repaid, cashbook.fundOf(next.payment_method), next.partner_name, entry.id,
        ]);
      } else if (entry) {
        await conn.query("DELETE FROM cash_entries WHERE id = ?", [entry.id]);
      } else if (paid !== oldPaid) {
        // Phiếu cũ chưa có dòng trong sổ: chỉ ghi phần chênh trả thêm
        await cashbook.record(conn, po.type === "BUYBACK" ? "BUYBACK" : "PURCHASE", {
          amount: paid - oldPaid, method: next.payment_method, partner: next.partner_name,
          ref_type: "purchase", ref_id: po.id, ref_code: po.code,
        });
      }
      moneyChanged = true;
    }

    const ip = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
    await conn.query("INSERT INTO purchase_edits (po_id, device_name, ip, changes) VALUES (?, ?, ?, ?)", [
      po.id, String(req.qvDevice?.name || "Không rõ máy").slice(0, 100), ip.slice(0, 64), changes.join("\n"),
    ]);

    await conn.commit();
    if (moneyChanged) cashbook.notify(req);
    tell(req, `✏️ Sửa phiếu ${po.code}`, changes.join("\n").slice(0, 1500));
    res.json({ success: true, message: `Đã lưu thay đổi phiếu ${po.code}.` });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// ================== TRẢ NỢ NHÀ CUNG CẤP / NGƯỜI BÁN ==================
// Mỗi lần trả ghi 1 dòng chi trong sổ quỹ (kind SUPPLIER_DEBT) theo ngày trả.
async function payOrder(conn, po, amount, method, note) {
  await conn.query("UPDATE purchase_orders SET paid_amount = paid_amount + ?, debt_amount = debt_amount - ? WHERE id = ?", [amount, amount, po.id]);
  await cashbook.record(conn, "SUPPLIER_DEBT", {
    amount, method, partner: po.partner_name, note: note || `Trả nợ ${po.code}`,
    ref_type: "purchase", ref_id: po.id, ref_code: po.code,
  });
}

// body: { amount, payment_method, note }. Trả theo 1 phiếu (:id) hoặc theo NCC (trả phiếu cũ trước).
async function pay(req, res, where) {
  const conn = await db.getConnection();
  try {
    const amount = toInt(req.body?.amount);
    const method = String(req.body?.payment_method || "Tiền mặt");
    const note = String(req.body?.note || "").trim();
    await conn.beginTransaction();
    const [orders] = await conn.query(
      `SELECT * FROM purchase_orders WHERE ${where} = ? AND status = 'COMPLETED' AND debt_amount > 0 ORDER BY created_at, id FOR UPDATE`,
      [req.params.id],
    );
    const debt = orders.reduce((s, o) => s + Number(o.debt_amount), 0);
    if (debt <= 0) throw new Error("Không còn nợ.");
    if (amount <= 0 || amount > debt) throw new Error(`Số tiền trả phải từ 1 đến ${money(debt)}.`);
    let left = amount;
    const paidCodes = [];
    for (const po of orders) {
      if (left <= 0) break;
      const part = Math.min(left, Number(po.debt_amount));
      await payOrder(conn, po, part, method, note);
      paidCodes.push(po.code);
      left -= part;
    }
    await conn.commit();
    cashbook.notify(req);
    tell(req, `💸 Trả nợ ${money(amount)} cho ${orders[0].partner_name}`, `Phiếu: ${paidCodes.join(", ")} · còn nợ ${money(debt - amount)}`);
    res.json({ success: true, message: `Đã trả ${money(amount)}. Còn nợ ${money(debt - amount)}.` });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
}
exports.payPurchase = (req, res) => pay(req, res, "id");
exports.paySupplier = (req, res) => pay(req, res, "supplier_id");

// ================== THẺ KHO ==================
exports.getStockMovements = async (req, res) => {
  try {
    const { sku, from, to, type } = req.query;
    const where = [];
    const params = [];
    if (sku) { where.push("m.product_sku = ?"); params.push(sku); }
    if (type) { where.push("m.type = ?"); params.push(type); }
    if (from) { where.push("m.created_at >= ?"); params.push(`${from} 00:00:00`); }
    if (to) { where.push("m.created_at <= ?"); params.push(`${to} 23:59:59`); }
    const limit = Math.min(Number(req.query.limit) || 300, 2000);
    const [rows] = await db.query(
      `SELECT m.*, p.name AS product_name,
         CASE WHEN m.ref_type = 'purchase' THEN po.code
              WHEN m.ref_type = 'invoice' THEN CONCAT('HĐ #', m.ref_id)
              WHEN m.ref_type = 'stock_count' THEN sc.code END AS ref_code
       FROM stock_movements m
       LEFT JOIN products p ON p.sku = m.product_sku
       LEFT JOIN purchase_orders po ON m.ref_type = 'purchase' AND po.id = m.ref_id
       LEFT JOIN stock_counts sc ON m.ref_type = 'stock_count' AND sc.id = m.ref_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ${limit}`,
      params,
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
