// Thẻ kho: mọi thay đổi tồn kho đều ghi 1 dòng vào stock_movements.
// Gọi SAU khi đã UPDATE products.stock, trong cùng transaction (conn).

/**
 * @param conn  kết nối đang trong transaction
 * @param {object} m
 * @param {string} m.sku
 * @param {number} m.change   số lượng thay đổi (+ nhập, - xuất)
 * @param {string} m.type     OPENING, CREATE, PURCHASE, BUYBACK, PURCHASE_CANCEL, SALE, RETURN, INVOICE_EDIT, ADJUST, IMPORT,
 *                            STOCKTAKE (cân bằng kho theo phiếu kiểm kê)
 * @param {string} [m.refType] 'invoice' | 'purchase' | 'stock_count'
 * @param {number} [m.refId]
 * @param {string} [m.note]
 */
async function logMovement(conn, { sku, change, type, refType = null, refId = null, note = null }) {
  const qty = Number(change) || 0;
  if (!sku || qty === 0) return;
  await conn.query(
    `INSERT INTO stock_movements (product_sku, change_qty, stock_after, type, ref_type, ref_id, note)
     SELECT ?, ?, stock, ?, ?, ?, ? FROM products WHERE sku = ?`,
    [sku, qty, type, refType, refId, note ? String(note).slice(0, 255) : null, sku],
  );
}

module.exports = { logMovement };
