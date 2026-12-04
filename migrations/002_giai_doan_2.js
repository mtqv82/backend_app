// GIAI ĐOẠN 2: Nhà cung cấp, Phiếu nhập / Thu mua đồ cũ, Thẻ kho (lịch sử nhập - xuất).
// Chạy: node backend/migrations/002_giai_doan_2.js          (xem trước, không đổi gì)
//       node backend/migrations/002_giai_doan_2.js --apply  (thực hiện)
// Chạy lại nhiều lần vẫn an toàn: bước nào đã có sẽ bỏ qua.
const db = require("../config/db");
const APPLY = process.argv.includes("--apply");

async function exists(conn, sql, params = []) {
  const [r] = await conn.query(sql, params);
  return r.length > 0;
}
const tableExists = (conn, t) =>
  exists(conn, "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [t]);
const columnExists = (conn, t, c) =>
  exists(conn, "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?", [t, c]);

const TABLES = {
  suppliers: `CREATE TABLE suppliers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    phone VARCHAR(20) NULL,
    address TEXT NULL,
    note TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_suppliers_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  purchase_orders: `CREATE TABLE purchase_orders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(30) NOT NULL,
    type VARCHAR(20) NOT NULL COMMENT 'PURCHASE = nhập từ NCC, BUYBACK = thu mua đồ cũ',
    supplier_id INT NULL,
    customer_id INT NULL,
    partner_name VARCHAR(255) NOT NULL,
    partner_phone VARCHAR(50) NULL,
    partner_id_card VARCHAR(30) NULL COMMENT 'CCCD người bán (thu mua)',
    partner_address TEXT NULL,
    total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
    paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
    debt_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
    payment_method VARCHAR(50) DEFAULT 'Tiền mặt',
    note TEXT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'COMPLETED' COMMENT 'COMPLETED / CANCELLED',
    cancelled_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_po_code (code),
    KEY idx_po_created (created_at),
    KEY idx_po_type (type),
    CONSTRAINT fk_po_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
    CONSTRAINT fk_po_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  purchase_order_items: `CREATE TABLE purchase_order_items (
    id INT AUTO_INCREMENT PRIMARY KEY,
    po_id INT NOT NULL,
    product_sku VARCHAR(50) NOT NULL,
    product_name VARCHAR(255) NOT NULL,
    item_condition VARCHAR(50) NULL,
    qty INT NOT NULL,
    cost_price BIGINT NOT NULL DEFAULT 0,
    serials TEXT NULL,
    is_new_product TINYINT(1) NOT NULL DEFAULT 0,
    KEY idx_poi_sku (product_sku),
    CONSTRAINT fk_poi_po FOREIGN KEY (po_id) REFERENCES purchase_orders(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  stock_movements: `CREATE TABLE stock_movements (
    id INT AUTO_INCREMENT PRIMARY KEY,
    product_sku VARCHAR(50) NOT NULL,
    change_qty INT NOT NULL,
    stock_after INT NOT NULL,
    type VARCHAR(20) NOT NULL COMMENT 'OPENING, CREATE, PURCHASE, BUYBACK, PURCHASE_CANCEL, SALE, RETURN, INVOICE_EDIT, ADJUST, IMPORT',
    ref_type VARCHAR(20) NULL COMMENT 'invoice / purchase',
    ref_id INT NULL,
    note VARCHAR(255) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_sm_sku_time (product_sku, created_at),
    KEY idx_sm_time (created_at),
    KEY idx_sm_ref (ref_type, ref_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
};

(async () => {
  const conn = await db.getConnection();
  console.log(APPLY ? ">>> CHẾ ĐỘ THỰC HIỆN (--apply)\n" : ">>> CHẾ ĐỘ XEM TRƯỚC (thêm --apply để thực hiện)\n");
  try {
    console.log("=== 1. Bảng mới ===");
    for (const [name, sql] of Object.entries(TABLES)) {
      if (await tableExists(conn, name)) {
        console.log(`  = ${name} (đã có)`);
      } else {
        console.log(`  + Tạo bảng ${name}`);
        if (APPLY) await conn.query(sql);
      }
    }

    console.log("\n=== 2. Serial biết nhập từ phiếu nào ===");
    if (await columnExists(conn, "product_serials", "po_id")) {
      console.log("  = product_serials.po_id (đã có)");
    } else {
      console.log("  + Thêm cột product_serials.po_id");
      if (APPLY) await conn.query("ALTER TABLE product_serials ADD COLUMN po_id INT NULL AFTER invoice_id, ADD KEY idx_serial_po (po_id)");
    }

    console.log("\n=== 3. Tồn đầu kỳ cho thẻ kho ===");
    const hasMov =
      (await tableExists(conn, "stock_movements")) &&
      (await exists(conn, "SELECT 1 FROM stock_movements WHERE type='OPENING' LIMIT 1"));
    if (hasMov) {
      console.log("  = Đã ghi tồn đầu kỳ");
    } else {
      const [[c]] = await conn.query("SELECT COUNT(*) n, COALESCE(SUM(stock),0) s FROM products");
      console.log(`  + Ghi tồn đầu kỳ cho ${c.n} sản phẩm (tổng ${c.s} cái)`);
      if (APPLY) {
        await conn.query(
          `INSERT INTO stock_movements (product_sku, change_qty, stock_after, type, note)
           SELECT sku, stock, stock, 'OPENING', 'Tồn đầu kỳ khi bật thẻ kho' FROM products WHERE stock <> 0`,
        );
      }
    }

    console.log(APPLY ? "\n>>> HOÀN TẤT GIAI ĐOẠN 2." : "\n>>> Chưa thay đổi gì. Thêm --apply để thực hiện.");
  } catch (err) {
    console.error("\n!!! LỖI:", err.message);
    process.exitCode = 1;
  } finally {
    conn.release();
    await db.end?.();
    process.exit();
  }
})();
