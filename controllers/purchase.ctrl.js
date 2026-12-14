const db = require("../config/db");
const { logMovement } = require("../services/stock");
const cashbook = require("./cashbook.ctrl");
const { detectBrandFromDb } = require("../services/brand");
const { defaultWarranty } = require("../services/warranty-default");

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
    res.json({ ...po, items });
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
    const back = await cashbook.record(conn, "PURCHASE_CANCEL", {
      amount: po.paid_amount,
      method: po.payment_method,
      partner: po.partner_name,
      category: po.type === "BUYBACK" ? "Hủy phiếu thu mua" : "Hủy phiếu nhập",
      note: `Hủy ${po.code}`,
      ref_type: "purchase",
      ref_id: po.id,
      ref_code: po.code,
    });
    await conn.commit();
    if (back) cashbook.notify(req);
    res.json({ success: true, message: `Đã hủy phiếu ${po.code} và trừ lại tồn kho.` });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
};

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
