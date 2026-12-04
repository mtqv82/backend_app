// Gắn NHÀ CUNG CẤP cho sản phẩm (products.supplier_id).
// Sản phẩm đã từng nhập qua phiếu NCC -> lấy NCC của phiếu gần nhất.
// Chạy: node backend/migrations/004_ncc_san_pham.js [--apply]
const db = require("../config/db");
const APPLY = process.argv.includes("--apply");

(async () => {
  const conn = await db.getConnection();
  console.log(APPLY ? ">>> CHẾ ĐỘ THỰC HIỆN (--apply)\n" : ">>> CHẾ ĐỘ XEM TRƯỚC (thêm --apply để thực hiện)\n");
  try {
    const [col] = await conn.query(
      "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='products' AND COLUMN_NAME='supplier_id'",
    );
    if (col.length) {
      console.log("  = products.supplier_id (đã có)");
    } else {
      console.log("  + Thêm cột products.supplier_id (khóa ngoại tới suppliers, xóa NCC -> để trống)");
      if (APPLY) {
        await conn.query(
          `ALTER TABLE products
             ADD COLUMN supplier_id INT NULL AFTER brand,
             ADD KEY idx_products_supplier (supplier_id),
             ADD CONSTRAINT fk_products_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL`,
        );
      }
    }

    if (APPLY || col.length) {
      const [r] = await conn.query(
        `UPDATE products p
         JOIN (
           SELECT i.product_sku, po.supplier_id,
                  ROW_NUMBER() OVER (PARTITION BY i.product_sku ORDER BY po.created_at DESC, po.id DESC) rn
           FROM purchase_order_items i
           JOIN purchase_orders po ON po.id = i.po_id
           WHERE po.type = 'PURCHASE' AND po.status = 'COMPLETED' AND po.supplier_id IS NOT NULL
         ) last ON last.product_sku = p.sku AND last.rn = 1
         SET p.supplier_id = last.supplier_id
         WHERE p.supplier_id IS NULL`,
      );
      console.log(`  + Gán NCC từ phiếu nhập cũ cho ${r.affectedRows} sản phẩm`);
    }
    console.log(APPLY ? "\n>>> HOÀN TẤT." : "\n>>> Chưa thay đổi gì. Thêm --apply để thực hiện.");
  } catch (err) {
    console.error("\n!!! LỖI:", err.message);
    process.exitCode = 1;
  } finally {
    conn.release();
    process.exit();
  }
})();
