// ĐỒNG BỘ CẤU TRÚC DATABASE THEO CODE
// So database với cấu trúc code đang dùng (SCHEMA bên dưới):
//   - đã có  -> để nguyên. Cột có rồi mà khác kiểu thì chỉ báo, không sửa.
//   - thiếu  -> thêm: database, bảng, cột (điền sẵn dữ liệu nếu suy ra được), index, khóa ngoại.
//   - thừa   -> xóa bảng, cột code không dùng. Cột cũ có dữ liệu cần giữ thì gộp sang cột mới trước.
//              Index, khóa ngoại thừa thì chỉ báo, không xóa (không chứa dữ liệu).
//
// Chạy:  node backend/migrations/dong_bo_cau_truc.js            xem trước: chỉ đọc, không đổi gì
//        node backend/migrations/dong_bo_cau_truc.js --apply    sao lưu bằng mysqldump rồi thực hiện
// Thêm:  --db=ten_database      làm trên database khác (mặc định: database trong lan-config.json)
//        --mysqldump=duong_dan  chỉ chỗ mysqldump nếu script không tự tìm thấy
//        --khong-sao-luu        bỏ bước sao lưu (không nên)
// Chạy lại bao nhiêu lần cũng được: phần đã khớp sẽ bỏ qua.
// Code thêm bảng hay cột mới thì phải thêm vào SCHEMA, nếu không script sẽ coi là thừa và xóa.
//
// TỰ CHẠY khi bật server (`node backend/server.js`, xem cuối server.js) như --apply, khác ở chỗ:
//   - chỉ chạy khi MySQL nằm trên chính máy này (máy khác trỏ vào database dùng chung thì bỏ qua);
//   - không tự tạo database (sai tên trong lan-config.json sẽ ra database rỗng), chỉ báo;
//   - cột / bảng lạ đang có dữ liệu thì chỉ cảnh báo, không tự xóa (muốn xóa: chạy tay --apply);
//   - đã khớp thì chỉ in 1 dòng. Bỏ qua bước này: node backend/server.js --khong-dong-bo
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const mysql = require("mysql2/promise");
const { getConfig } = require("../config/db");

const SELF = path.relative(process.cwd(), __filename) || __filename;

// ---------------- Cấu trúc code cần ----------------
// Thứ tự bảng = thứ tự tạo: bảng được khóa ngoại trỏ tới phải đứng trước.
// fill: khi cột vừa được thêm, điền dữ liệu cho các dòng cũ.
const col = (name, def, fill) => ({ name, def, fill });
const key = (name, cols, opt = {}) => ({ name, cols: [].concat(cols), unique: false, ...opt });
// dedupe: trùng giá trị thì xóa dòng mới hơn, giữ dòng cũ nhất. blankToNull: chuỗi rỗng đổi thành NULL trước.
const uniq = (name, cols, opt = {}) => ({ name, cols: [].concat(cols), unique: true, ...opt });
const fk = (name, column, refTable, refColumn, onDelete = "RESTRICT", onUpdate = "RESTRICT") => ({
  name, column, refTable, refColumn, onDelete, onUpdate,
});
const ID = col("id", "INT NOT NULL AUTO_INCREMENT");

const SCHEMA = [
  {
    table: "suppliers",
    about: "nhà cung cấp",
    columns: [
      ID,
      col("name", "VARCHAR(150) NOT NULL"),
      col("phone", "VARCHAR(20) NULL"),
      col("address", "TEXT NULL"),
      col("note", "TEXT NULL"),
      col("created_at", "TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [uniq("uq_suppliers_name", "name")],
  },
  {
    table: "customers",
    about: "khách hàng",
    columns: [
      ID,
      col("customer_code", "VARCHAR(20) NOT NULL COMMENT 'Mã KH (VD: KH01)'"),
      col("name", "VARCHAR(100) NOT NULL"),
      col("phone", "VARCHAR(20) NULL DEFAULT NULL"),
      col("type", "VARCHAR(50) DEFAULT 'Khách lẻ' COMMENT 'Khách lẻ hoặc Khách thợ'"),
      col("address", "TEXT NULL"),
      col("note", "TEXT NULL"),
      col("created_at", "TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [
      uniq("customer_code", "customer_code"),
      // Khách không có SĐT để NULL (UNIQUE cho phép nhiều NULL)
      uniq("phone", "phone", { blankToNull: true }),
    ],
  },
  {
    table: "products",
    about: "sản phẩm",
    columns: [
      ID,
      col("sku", "VARCHAR(50) NOT NULL COMMENT 'Mã sản phẩm (duy nhất)'"),
      col("name", "VARCHAR(255) NOT NULL COMMENT 'Tên linh kiện'"),
      col("category", "VARCHAR(50) NULL COMMENT 'Loại: CPU, RAM, Main...'"),
      col("brand", "VARCHAR(100) NULL COMMENT 'Hãng sản xuất'"),
      col("supplier_id", "INT NULL", {
        note: "lấy NCC của phiếu nhập gần nhất",
        sql: `UPDATE products p
              JOIN (
                SELECT i.product_sku, po.supplier_id,
                       ROW_NUMBER() OVER (PARTITION BY i.product_sku ORDER BY po.created_at DESC, po.id DESC) rn
                FROM purchase_order_items i
                JOIN purchase_orders po ON po.id = i.po_id
                WHERE po.type = 'PURCHASE' AND po.status = 'COMPLETED' AND po.supplier_id IS NOT NULL
              ) last ON last.product_sku = p.sku AND last.rn = 1
              SET p.supplier_id = last.supplier_id
              WHERE p.supplier_id IS NULL`,
      }),
      col("item_condition", "VARCHAR(50) DEFAULT 'Mới 100%' COMMENT 'Tình trạng'"),
      col("stock", "INT NOT NULL DEFAULT 0 COMMENT 'Số lượng tồn kho'"),
      col("cost_price", "BIGINT DEFAULT 0 COMMENT 'Giá vốn'"),
      col("dealer_price", "BIGINT DEFAULT 0 COMMENT 'Giá thợ'"),
      col("retail_price", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Giá lẻ'"),
      col("warranty", "VARCHAR(100) DEFAULT '36 Tháng' COMMENT 'Thời gian bảo hành'"),
      col("note", "TEXT NULL COMMENT 'Ghi chú thêm'"),
      col("created_at", "TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Ngày tạo'"),
      col("updated_at", "TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Ngày cập nhật cuối'"),
    ],
    indexes: [
      uniq("idx_sku", "sku"),
      key("idx_category", "category"),
      key("idx_name", "name"),
      key("idx_products_supplier", "supplier_id"),
    ],
    fks: [fk("fk_products_supplier", "supplier_id", "suppliers", "id", "SET NULL")],
  },
  {
    table: "product_serials",
    about: "serial sản phẩm",
    columns: [
      ID,
      col("product_sku", "VARCHAR(50) NOT NULL COMMENT 'Liên kết mã SKU linh kiện'"),
      col("serial_number", "VARCHAR(100) NOT NULL COMMENT 'Mã vạch S/N'"),
      col("status", "VARCHAR(20) DEFAULT 'IN_STOCK' COMMENT 'IN_STOCK, SOLD, LOST (cân bằng kho: kiểm kê không thấy), DEFECTIVE...'"),
      col("invoice_id", "INT NULL"),
      col("po_id", "INT NULL"),
      col("created_at", "TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [uniq("idx_serial", "serial_number"), key("idx_product_sku", "product_sku"), key("idx_serial_po", "po_id")],
    fks: [fk("fk_product_sku", "product_sku", "products", "sku", "CASCADE", "CASCADE")],
  },
  {
    table: "invoices",
    about: "hóa đơn bán",
    columns: [
      ID,
      col("customer_id", "INT NULL"),
      col("customer_name", "VARCHAR(255) NOT NULL"),
      col("customer_phone", "VARCHAR(50) NULL"),
      col("customer_address", "TEXT NULL"),
      col("sub_total", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("discount", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("vat_amount", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("final_total", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("payment_method", "VARCHAR(50) DEFAULT 'Tiền mặt'", {
        note: "HĐ còn nợ ghi 'Nợ / Trả chậm', còn lại 'Tiền mặt'",
        sql: "UPDATE invoices SET payment_method = 'Nợ / Trả chậm' WHERE debt_amount > 0",
      }),
      col("paid_amount", "DECIMAL(15,2) NOT NULL DEFAULT 0", {
        note: "= tổng tiền - còn nợ",
        sql: "UPDATE invoices SET paid_amount = GREATEST(final_total - COALESCE(debt_amount, 0), 0)",
      }),
      col("debt_amount", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("invoice_note", "TEXT NULL"),
      col("created_at", "DATETIME DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [
      key("idx_invoices_customer_id", "customer_id"),
      key("idx_invoices_customer_phone", "customer_phone"),
      key("idx_invoices_created_at", "created_at"),
      key("idx_invoices_debt", ["customer_id", "debt_amount"]),
    ],
    fks: [fk("fk_invoices_customer", "customer_id", "customers", "id", "SET NULL")],
  },
  {
    table: "invoice_details",
    about: "dòng hàng trong hóa đơn",
    columns: [
      ID,
      col("invoice_id", "INT NOT NULL"),
      col("product_sku", "VARCHAR(100) NOT NULL"),
      col("product_name", "VARCHAR(255) NOT NULL"),
      col("qty", "INT NOT NULL DEFAULT 1"),
      col("returned_qty", "INT NOT NULL DEFAULT 0"),
      col("returned_at", "DATETIME NULL"),
      col("price", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("cost_price", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("warranty", "VARCHAR(100) NULL"),
      col("serials", "TEXT NULL"),
      col("is_service", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = dòng dịch vụ (sửa, cài đặt...): không trừ kho'"),
    ],
    indexes: [key("idx_details_invoice", "invoice_id"), key("idx_details_sku", "product_sku")],
    fks: [fk("fk_details_invoice", "invoice_id", "invoices", "id", "CASCADE")],
  },
  {
    table: "debt_payments",
    about: "phiếu thu nợ",
    columns: [
      ID,
      col("receipt_code", "VARCHAR(30) NULL COMMENT 'Mã phiếu thu (1 phiếu trừ được vào nhiều hóa đơn)'", {
        note: "phiếu thu cũ được mã PT-OLD-<id>",
        sql: "UPDATE debt_payments SET receipt_code = CONCAT('PT-OLD-', id) WHERE receipt_code IS NULL",
      }),
      col("invoice_id", "INT NOT NULL"),
      col("customer_id", "INT NULL"),
      col("amount_paid", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("payment_method", "VARCHAR(50) DEFAULT 'Tiền mặt'"),
      col("note", "TEXT NULL"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [
      key("idx_dp_receipt", "receipt_code"),
      key("idx_dp_invoice", "invoice_id"),
      key("idx_dp_customer", "customer_id"),
      key("idx_dp_created", "created_at"),
    ],
  },
  {
    table: "purchase_orders",
    about: "phiếu nhập / thu mua",
    columns: [
      ID,
      col("code", "VARCHAR(30) NOT NULL"),
      col("type", "VARCHAR(20) NOT NULL COMMENT 'PURCHASE = nhập từ NCC, BUYBACK = thu mua đồ cũ'"),
      col("supplier_id", "INT NULL"),
      col("customer_id", "INT NULL"),
      col("partner_name", "VARCHAR(255) NOT NULL"),
      col("partner_phone", "VARCHAR(50) NULL"),
      col("partner_id_card", "VARCHAR(30) NULL COMMENT 'CCCD người bán (thu mua)'"),
      col("partner_address", "TEXT NULL"),
      col("total_amount", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("paid_amount", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("debt_amount", "DECIMAL(15,2) NOT NULL DEFAULT 0"),
      col("payment_method", "VARCHAR(50) DEFAULT 'Tiền mặt'"),
      col("note", "TEXT NULL"),
      col("status", "VARCHAR(20) NOT NULL DEFAULT 'COMPLETED' COMMENT 'COMPLETED / CANCELLED'"),
      col("cancelled_at", "DATETIME NULL"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [
      uniq("uq_po_code", "code"),
      key("idx_po_created", "created_at"),
      key("idx_po_type", "type"),
      key("idx_po_supplier", "supplier_id"),
      key("idx_po_customer", "customer_id"),
    ],
    fks: [
      fk("fk_po_supplier", "supplier_id", "suppliers", "id", "RESTRICT"),
      fk("fk_po_customer", "customer_id", "customers", "id", "SET NULL"),
    ],
  },
  {
    table: "purchase_order_items",
    about: "dòng hàng trong phiếu nhập",
    columns: [
      ID,
      col("po_id", "INT NOT NULL"),
      col("product_sku", "VARCHAR(50) NOT NULL"),
      col("product_name", "VARCHAR(255) NOT NULL"),
      col("item_condition", "VARCHAR(50) NULL"),
      col("qty", "INT NOT NULL"),
      col("cost_price", "BIGINT NOT NULL DEFAULT 0"),
      col("serials", "TEXT NULL"),
      col("is_new_product", "TINYINT(1) NOT NULL DEFAULT 0"),
    ],
    indexes: [key("idx_poi_po", "po_id"), key("idx_poi_sku", "product_sku")],
    fks: [fk("fk_poi_po", "po_id", "purchase_orders", "id", "CASCADE")],
  },
  {
    table: "purchase_edits",
    about: "nhật ký sửa phiếu nhập: máy nào, IP, lúc nào, sửa gì",
    columns: [
      ID,
      col("po_id", "INT NOT NULL"),
      col("device_name", "VARCHAR(100) NULL"),
      col("ip", "VARCHAR(64) NULL"),
      col("changes", "TEXT NOT NULL"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [key("idx_pe_po", "po_id")],
    fks: [fk("fk_pe_po", "po_id", "purchase_orders", "id", "CASCADE")],
  },
  {
    table: "stock_movements",
    about: "thẻ kho",
    columns: [
      ID,
      col("product_sku", "VARCHAR(50) NOT NULL"),
      col("change_qty", "INT NOT NULL"),
      col("stock_after", "INT NOT NULL"),
      col("type", "VARCHAR(20) NOT NULL COMMENT 'OPENING, CREATE, PURCHASE, BUYBACK, PURCHASE_CANCEL, SALE, RETURN, INVOICE_EDIT, ADJUST, IMPORT'"),
      col("ref_type", "VARCHAR(20) NULL COMMENT 'invoice / purchase'"),
      col("ref_id", "INT NULL"),
      col("note", "VARCHAR(255) NULL"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [key("idx_sm_sku_time", ["product_sku", "created_at"]), key("idx_sm_time", "created_at"), key("idx_sm_ref", ["ref_type", "ref_id"])],
  },
  {
    table: "categories",
    about: "danh mục",
    columns: [
      ID,
      col("name", "VARCHAR(100) NOT NULL COMMENT 'Tên danh mục (CPU, RAM...)'"),
      col("prefix", "VARCHAR(20) NOT NULL COMMENT 'Tiền tố SKU (CPU, MB...)'"),
    ],
    indexes: [uniq("uq_category_name", "name", { dedupe: true })],
  },
  {
    table: "brands",
    about: "hãng",
    columns: [ID, col("name", "VARCHAR(100) NOT NULL COMMENT 'Tên thương hiệu'")],
    // Không có UNIQUE thì "INSERT IGNORE INTO brands" thêm trùng mỗi lần lưu sản phẩm
    indexes: [uniq("uq_brand_name", "name", { dedupe: true })],
  },
  {
    table: "store_settings",
    about: "thông tin cửa hàng",
    columns: [
      ID,
      col("name", "VARCHAR(255) NULL"),
      col("address", "VARCHAR(255) NULL"),
      col("phoneSales", "VARCHAR(255) NULL"),
      col("phoneWarranty", "VARCHAR(255) NULL"),
      col("fanpage", "VARCHAR(255) NULL"),
      col("facebook", "VARCHAR(255) NULL"),
      col("website", "VARCHAR(255) NULL"),
      col("warranty_terms", "TEXT NULL"),
      // Các ô còn lại của trang Cài đặt (trước đây bấm Lưu nhưng không có chỗ lưu)
      col("slogan", "VARCHAR(255) NULL"),
      col("tax_code", "VARCHAR(50) NULL"),
      col("paper_size", "VARCHAR(10) NOT NULL DEFAULT 'A5' COMMENT 'Khổ giấy in hóa đơn: A5 / A4'"),
      col("prefix_order", "VARCHAR(10) NOT NULL DEFAULT 'HD'"),
      col("prefix_warranty", "VARCHAR(10) NOT NULL DEFAULT 'BH'"),
      col("low_stock_limit", "INT NOT NULL DEFAULT 3 COMMENT 'Tồn kho <= mức này thì báo sắp hết'"),
      col("footer_note", "VARCHAR(255) NULL"),
    ],
  },
  {
    table: "warranties",
    about: "phiếu bảo hành",
    columns: [
      ID,
      col("ticket_code", "VARCHAR(20) NOT NULL"),
      col("customer_name", "VARCHAR(100) NOT NULL"),
      col("customer_phone", "VARCHAR(20) NOT NULL"),
      col("product_name", "VARCHAR(255) NOT NULL"),
      col("serial_number", "VARCHAR(100) NULL"),
      col("issue_description", "TEXT NULL"),
      col("receive_date", "DATETIME DEFAULT CURRENT_TIMESTAMP"),
      col("return_date", "DATETIME NULL"),
      col("status", "VARCHAR(50) DEFAULT 'Đang xử lý'"),
      col("note", "TEXT NULL"),
      col("image_urls", "LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL CHECK (JSON_VALID(image_urls))"),
      col("updated_at", "DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Lần sửa cuối (chống ghi đè)'"),
    ],
    indexes: [uniq("ticket_code", "ticket_code")],
  },
  {
    table: "quotations",
    about: "báo giá / cấu hình build PC",
    columns: [
      ID,
      col("code", "VARCHAR(30) NOT NULL COMMENT 'BG-YYMMDD-NNN'"),
      col("title", "VARCHAR(255) NULL COMMENT 'Tên cấu hình, VD: PC Gaming i5 12400F'"),
      col("customer_id", "INT NULL"),
      col("customer_name", "VARCHAR(150) NULL"),
      col("customer_phone", "VARCHAR(20) NULL"),
      col("price_mode", "VARCHAR(10) NOT NULL DEFAULT 'retail' COMMENT 'retail = giá lẻ, dealer = giá thợ'"),
      col("items", "LONGTEXT NOT NULL COMMENT 'JSON danh sách món'"),
      col("subtotal", "BIGINT NOT NULL DEFAULT 0"),
      col("discount", "BIGINT NOT NULL DEFAULT 0"),
      col("vat_percent", "DECIMAL(5,2) NOT NULL DEFAULT 0"),
      col("total", "BIGINT NOT NULL DEFAULT 0"),
      col("cost_total", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Tổng giá vốn lúc lưu'"),
      col("note", "TEXT NULL"),
      col("status", "VARCHAR(30) NOT NULL DEFAULT 'Mới' COMMENT 'Mới / Đã gửi khách / Đã chốt / Hủy'"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("updated_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [
      uniq("uq_quotations_code", "code"),
      key("idx_q_created", "created_at"),
      key("idx_q_phone", "customer_phone"),
    ],
  },
  {
    table: "news_analyses",
    about: "Tin tức & Phân tích: kết quả phân tích link / bản tin thị trường / so giá (controllers/news.ctrl.js)",
    columns: [
      ID,
      col("kind", "VARCHAR(10) NOT NULL COMMENT 'link = phân tích link, brief = bản tin thị trường, price = so giá'"),
      col("title", "VARCHAR(255) NOT NULL DEFAULT ''"),
      col("input", "LONGTEXT NOT NULL COMMENT 'JSON yêu cầu'"),
      col("messages", "LONGTEXT NOT NULL COMMENT 'JSON hội thoại [{role, content}]'"),
      col("has_cost", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = kết quả có giá vốn (làm mờ khi đang ẩn giá vốn)'"),
      col("provider", "VARCHAR(20) NULL"),
      col("model", "VARCHAR(80) NULL"),
      col("cost_usd", "DECIMAL(10,4) NOT NULL DEFAULT 0"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("updated_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [key("idx_news_kind", ["kind", "created_at"]), key("idx_news_updated", "updated_at")],
  },
  {
    table: "stock_counts",
    about: "phiếu kiểm kê kho (controllers/stock-count.ctrl.js)",
    columns: [
      ID,
      col("code", "VARCHAR(30) NOT NULL COMMENT 'KK-YYMMDD-NN'"),
      col("title", "VARCHAR(255) NOT NULL DEFAULT ''"),
      col("scope", "VARCHAR(2000) NOT NULL DEFAULT '' COMMENT 'JSON loại hàng đã chọn, rỗng = tất cả'"),
      col("only_in_stock", "TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1 = chỉ lấy hàng tồn khác 0'"),
      col("status", "VARCHAR(10) NOT NULL DEFAULT 'OPEN' COMMENT 'OPEN = đang kiểm, DONE = đã chốt'"),
      col("snapshot_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Lúc lấy số tồn trên app'"),
      col("movement_from", "INT NOT NULL DEFAULT 0 COMMENT 'id thẻ kho cuối cùng lúc lấy số'"),
      col("movement_to", "INT NULL COMMENT 'id thẻ kho cuối cùng lúc chốt'"),
      col("note", "TEXT NULL"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("done_at", "DATETIME NULL"),
      col("balanced_at", "DATETIME NULL COMMENT 'Lúc cân bằng kho theo phiếu, NULL = chưa'"),
    ],
    indexes: [uniq("uq_stock_counts_code", "code"), key("idx_stock_counts_status", "status")],
  },
  {
    table: "stock_count_items",
    about: "dòng phiếu kiểm kê: số trên app lúc lấy số + số đếm thực tế",
    columns: [
      ID,
      col("count_id", "INT NOT NULL"),
      col("product_id", "INT NULL COMMENT 'NULL khi sản phẩm đã bị xóa'"),
      col("product_sku", "VARCHAR(50) NOT NULL"),
      col("product_name", "VARCHAR(255) NOT NULL DEFAULT ''"),
      col("category", "VARCHAR(50) NULL"),
      col("brand", "VARCHAR(100) NULL"),
      col("system_qty", "INT NOT NULL DEFAULT 0 COMMENT 'Tồn trên app lúc lấy số'"),
      col("counted_qty", "INT NULL COMMENT 'Số đếm thực tế, NULL = chưa đếm'"),
      col("later_change", "INT NULL COMMENT 'Nhập / bán sau lúc lấy số (thẻ kho), ghi lúc chốt'"),
      col("settled", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Đã bù đơn: phần nhập / bán sau lúc lấy số tính vào số trên app'"),
      col("cost_price", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Giá vốn lúc lấy số'"),
      col("note", "VARCHAR(255) NULL"),
      col("counted_at", "DATETIME NULL"),
      col("auto_zero", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = chưa đếm, lúc chốt app tự điền 0 (mở lại phiếu thì trả về chưa đếm)'"),
      col("adjusted_qty", "INT NULL COMMENT 'Cân bằng kho: số đã cộng / trừ vào tồn, NULL = chưa cân bằng'"),
    ],
    indexes: [
      uniq("uq_sci_count_product", ["count_id", "product_id"]),
      key("idx_sci_product", "product_id"), // khóa ngoại product_id cần index riêng
      key("idx_sci_sku", "product_sku"),
    ],
    fks: [
      fk("fk_sci_count", "count_id", "stock_counts", "id", "CASCADE", "CASCADE"),
      fk("fk_sci_product", "product_id", "products", "id", "SET NULL", "CASCADE"),
    ],
  },
  {
    table: "stock_count_serials",
    about: "serial quét được khi kiểm kê + serial không thấy (ghi lúc chốt)",
    columns: [
      ID,
      col("count_id", "INT NOT NULL"),
      col("item_id", "INT NOT NULL"),
      col("serial_number", "VARCHAR(100) NOT NULL"),
      col("state", "VARCHAR(10) NOT NULL DEFAULT 'FOUND' COMMENT 'FOUND = quét thấy, MISSING = trong kho trên app mà không thấy (ghi lúc chốt)'"),
      col("on_app", "TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'FOUND: 1 = đang trong kho của mã này trên app, 0 = serial lạ (ghi lại lúc chốt)'"),
      col("applied", "VARCHAR(10) NULL COMMENT 'Cân bằng kho đã đổi serial: LOST = đánh dấu mất, ADDED = thêm vào kho'"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [uniq("uq_scs_count_serial", ["count_id", "serial_number"]), key("idx_scs_item", "item_id")],
    fks: [
      fk("fk_scs_count", "count_id", "stock_counts", "id", "CASCADE", "CASCADE"),
      fk("fk_scs_item", "item_id", "stock_count_items", "id", "CASCADE", "CASCADE"),
    ],
  },
  {
    table: "services",
    about: "danh sách dịch vụ: sửa máy, vệ sinh, cài đặt... (controllers/service.ctrl.js)",
    columns: [
      ID,
      col("code", "VARCHAR(30) NOT NULL COMMENT 'DV-001...'"),
      col("name", "VARCHAR(255) NOT NULL"),
      col("retail_price", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Giá lẻ'"),
      col("dealer_price", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Giá thợ, 0 = như giá lẻ'"),
      col("cost_price", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Chi phí (keo, vật tư...) để tính lãi'"),
      col("warranty", "VARCHAR(100) NULL"),
      col("note", "VARCHAR(255) NULL"),
      col("active", "TINYINT(1) NOT NULL DEFAULT 1 COMMENT '0 = ngừng làm, ẩn khỏi Bán hàng'"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("updated_at", "TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [uniq("uq_services_code", "code")],
  },
  {
    table: "repair_tickets",
    about: "phiếu nhận máy sửa của khách (controllers/repair.ctrl.js)",
    columns: [
      ID,
      col("code", "VARCHAR(30) NOT NULL COMMENT 'SC-YYMMDD-NN'"),
      col("customer_id", "INT NULL"),
      col("customer_name", "VARCHAR(255) NOT NULL"),
      col("customer_phone", "VARCHAR(50) NULL"),
      col("device", "VARCHAR(255) NOT NULL COMMENT 'Máy / thiết bị'"),
      col("device_serial", "VARCHAR(100) NULL"),
      col("accessories", "VARCHAR(255) NULL COMMENT 'Phụ kiện kèm theo (sạc, túi...)'"),
      col("condition_note", "VARCHAR(500) NULL COMMENT 'Tình trạng ngoài lúc nhận (trầy, nứt...)'"),
      col("issue", "TEXT NOT NULL COMMENT 'Lỗi khách báo'"),
      col("estimate", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Báo giá dự kiến'"),
      col("promised_at", "DATE NULL COMMENT 'Hẹn trả'"),
      col("technician", "VARCHAR(100) NULL COMMENT 'Người sửa'"),
      col("work_note", "TEXT NULL COMMENT 'Đã sửa / thay gì'"),
      col("status", "VARCHAR(20) NOT NULL DEFAULT 'RECEIVED' COMMENT 'RECEIVED, REPAIRING, DONE, RETURNED, CANCELLED'"),
      col("invoice_id", "INT NULL COMMENT 'Hóa đơn tính tiền'"),
      col("image_urls", "LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL CHECK (JSON_VALID(image_urls))"),
      col("received_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("done_at", "DATETIME NULL"),
      col("returned_at", "DATETIME NULL"),
      col("updated_at", "TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [
      uniq("uq_repair_code", "code"),
      key("idx_repair_status", "status"),
      key("idx_repair_phone", "customer_phone"),
      key("idx_repair_customer", "customer_id"),
      key("idx_repair_invoice", "invoice_id"),
    ],
    fks: [
      fk("fk_repair_customer", "customer_id", "customers", "id", "SET NULL", "CASCADE"),
      fk("fk_repair_invoice", "invoice_id", "invoices", "id", "SET NULL", "CASCADE"),
    ],
  },
  {
    table: "cash_entries",
    about: "sổ quỹ thu chi: tiền mặt / ngân hàng vào ra (controllers/cashbook.ctrl.js)",
    columns: [
      ID,
      col("code", "VARCHAR(30) NOT NULL COMMENT 'PT-YYMMDD-NN (thu) / PC-YYMMDD-NN (chi)'"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Lúc tiền vào / ra'"),
      col("direction", "VARCHAR(3) NOT NULL COMMENT 'IN = thu, OUT = chi'"),
      col("fund", "VARCHAR(10) NOT NULL DEFAULT 'CASH' COMMENT 'CASH = tiền mặt, BANK = ngân hàng'"),
      col("amount", "BIGINT NOT NULL"),
      col("kind", "VARCHAR(20) NOT NULL COMMENT 'SALE, DEBT, REFUND, PURCHASE, BUYBACK, PURCHASE_CANCEL, SUPPLIER_DEBT, MANUAL, TRANSFER, ADJUST'"),
      col("category", "VARCHAR(100) NOT NULL COMMENT 'Loại thu / chi (Bán hàng, Tiền điện, Lương...)'"),
      col("pnl", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = tính vào lãi lỗ (chi phí / thu nhập khác)'"),
      col("partner", "VARCHAR(255) NULL COMMENT 'Người nộp / người nhận'"),
      col("note", "VARCHAR(500) NULL"),
      col("ref_type", "VARCHAR(20) NULL COMMENT 'invoice, debt_receipt, purchase, transfer'"),
      col("ref_id", "INT NULL"),
      col("ref_code", "VARCHAR(50) NULL"),
      col("updated_at", "TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [
      uniq("uq_cash_code", "code"),
      key("idx_cash_time", "created_at"),
      key("idx_cash_fund_time", ["fund", "created_at"]),
      key("idx_cash_ref", ["ref_type", "ref_id"]),
    ],
  },
  {
    table: "sales_returns",
    about: "lần khách trả hàng: tính trả hàng vào đúng ngày trả (sổ quỹ, lãi lỗ)",
    columns: [
      ID,
      col("invoice_id", "INT NOT NULL"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("amount", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Tổng hóa đơn giảm đi (doanh thu giảm)'"),
      col("goods_value", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Giá trị hàng trả theo giá bán'"),
      col("cost", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Giá vốn hàng trả'"),
      col("cash_back", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Tiền hoàn cho khách'"),
      col("debt_reduced", "BIGINT NOT NULL DEFAULT 0 COMMENT 'Trừ vào nợ'"),
      col("items", "VARCHAR(1000) NULL"),
    ],
    indexes: [key("idx_sr_time", "created_at"), key("idx_sr_invoice", "invoice_id")],
    fks: [fk("fk_sr_invoice", "invoice_id", "invoices", "id", "CASCADE", "CASCADE")],
  },
  {
    table: "video_templates",
    about: "mẫu video: các cảnh cần quay, chữ, khung hình, logo, nhạc (services/video-template.js)",
    columns: [
      ID,
      col("name", "VARCHAR(150) NOT NULL"),
      col("note", "VARCHAR(500) NULL COMMENT 'Ghi chú: mẫu lấy theo video của ai, dùng khi nào'"),
      col("spec", "MEDIUMTEXT NOT NULL COMMENT 'JSON: settings (khung hình, logo, nhạc...), music_mood, slots (các cảnh)'"),
      col("sample_file", "VARCHAR(255) NULL COMMENT 'Video mẫu trong thư mục video gốc'"),
      col("source", "VARCHAR(10) NOT NULL DEFAULT 'MANUAL' COMMENT 'MANUAL = tự nhập, AI = AI phân tích video mẫu'"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("updated_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [key("idx_vt_updated", "updated_at")],
  },
  {
    table: "video_projects",
    about: "dự án video làm theo mẫu",
    columns: [
      ID,
      col("template_id", "INT NULL COMMENT 'NULL khi mẫu đã bị xóa (dự án vẫn giữ các cảnh)'"),
      col("template_name", "VARCHAR(150) NOT NULL DEFAULT ''"),
      col("name", "VARCHAR(150) NOT NULL"),
      col("settings", "MEDIUMTEXT NOT NULL COMMENT 'JSON: khung hình, logo, nhạc, fade, chất lượng, vars (chữ thay cho {ten_sp}...)'"),
      col("status", "VARCHAR(10) NOT NULL DEFAULT 'DRAFT' COMMENT 'DRAFT = đang làm, DONE = đã xuất'"),
      col("output_file", "VARCHAR(255) NULL COMMENT 'Video xuất gần nhất (thư mục video đã xuất)'"),
      col("output_files", "TEXT NULL COMMENT 'JSON: các file của lần xuất gần nhất, mỗi khung hình 1 file [{aspect, file}]'"),
      col("sample_file", "VARCHAR(255) NULL COMMENT 'Video mẫu của mẫu (AI phân tích), để xem lại từng cảnh mẫu'"),
      col("clip_pool", "MEDIUMTEXT NULL COMMENT 'JSON: các clip đã quay cho dự án (AI chọn đoạn, xếp vào cảnh)'"),
      col("product_id", "INT NULL COMMENT 'Sản phẩm của video (lấy tên, giá, bảo hành điền vào chữ); không khóa ngoại: xóa sản phẩm thì bỏ qua'"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("updated_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [key("idx_vp_template", "template_id"), key("idx_vp_updated", "updated_at")],
    fks: [fk("fk_vp_template", "template_id", "video_templates", "id", "SET NULL", "CASCADE")],
  },
  {
    table: "video_project_slots",
    about: "cảnh của dự án video: clip, đoạn cắt, chữ, trạng thái duyệt",
    columns: [
      ID,
      col("project_id", "INT NOT NULL"),
      col("idx", "INT NOT NULL DEFAULT 0 COMMENT 'Thứ tự cảnh, từ 0'"),
      col("title", "VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'Nội dung cảnh (lấy từ mẫu)'"),
      col("shot", "VARCHAR(50) NULL COMMENT 'Góc máy: cận, trung, toàn...'"),
      col("guide", "VARCHAR(1000) NULL COMMENT 'Hướng dẫn quay'"),
      col("dur", "DECIMAL(6,2) NOT NULL DEFAULT 3 COMMENT 'Độ dài theo mẫu (giây)'"),
      col("clip_file", "VARCHAR(255) NULL COMMENT 'Video gốc, NULL = chưa có clip'"),
      col("clip_start", "DECIMAL(10,3) NOT NULL DEFAULT 0"),
      col("clip_end", "DECIMAL(10,3) NOT NULL DEFAULT 0"),
      col("texts", "TEXT NULL COMMENT 'JSON: chữ trên cảnh, thời gian tính từ đầu cảnh'"),
      col("motion", "VARCHAR(10) NULL COMMENT 'Chuyển động chậm: in / out = zoom vào / ra, left / right = lia; NULL = đứng yên'"),
      col("status", "VARCHAR(10) NOT NULL DEFAULT 'EMPTY' COMMENT 'EMPTY = chưa có clip, READY = chờ duyệt, OK = đã duyệt, REDO = cần sửa'"),
      col("note", "VARCHAR(500) NULL COMMENT 'Ghi chú cần sửa gì'"),
      col("ai_note", "VARCHAR(500) NULL COMMENT 'AI xếp clip: vì sao chọn đoạn này / cảnh chưa có clip hợp thì nên quay gì'"),
      col("history", "MEDIUMTEXT NULL COMMENT 'JSON: các bản trước (tối đa 10) để hoàn tác'"),
      col("ref_start", "DECIMAL(10,3) NULL COMMENT 'Cảnh mẫu: đoạn tương ứng trong video mẫu (giây)'"),
      col("ref_end", "DECIMAL(10,3) NULL"),
      col("updated_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    ],
    indexes: [key("idx_vps_project", ["project_id", "idx"]), key("idx_vps_clip", "clip_file")],
    fks: [fk("fk_vps_project", "project_id", "video_projects", "id", "CASCADE", "CASCADE")],
  },
  {
    table: "devices",
    about: "máy tính / điện thoại được kết nối máy chủ, mỗi máy 1 mã riêng (services/devices.js)",
    columns: [
      ID,
      col("device_uid", "VARCHAR(64) NOT NULL COMMENT 'Mã máy tự tạo lần đầu mở app'"),
      col("name", "VARCHAR(100) NOT NULL"),
      col("kind", "VARCHAR(10) NOT NULL DEFAULT 'pc' COMMENT 'pc | mobile'"),
      col("token_hash", "CHAR(64) NOT NULL COMMENT 'sha256 của mã kết nối riêng (không lưu mã gốc)'"),
      col("status", "VARCHAR(10) NOT NULL DEFAULT 'pending' COMMENT 'pending = chờ duyệt, approved, blocked'"),
      col("app_version", "VARCHAR(20) NULL COMMENT 'Phiên bản giao diện máy đang chạy (services/app-version.js)'"),
      col("last_ip", "VARCHAR(64) NULL"),
      col("user_agent", "VARCHAR(255) NULL"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("approved_at", "DATETIME NULL"),
      col("last_seen_at", "DATETIME NULL"),
    ],
    indexes: [uniq("uq_device_uid", "device_uid"), uniq("uq_device_token", "token_hash")],
  },
  {
    table: "thong_bao",
    about: "chuông thông báo chung cho mọi máy (services/notify.js)",
    columns: [
      ID,
      col("level", "VARCHAR(10) NOT NULL DEFAULT 'info' COMMENT 'info | warning | critical'"),
      col("type", "VARCHAR(40) NOT NULL DEFAULT 'khac' COMMENT 'Loại: thiet-bi, sao-luu, nghi-trung, tin-nhan...'"),
      col("title", "VARCHAR(255) NOT NULL"),
      col("body", "TEXT NULL"),
      col("link", "VARCHAR(255) NULL COMMENT 'Trang cần mở khi bấm (vd page-settings#st-sec-devices)'"),
      col("created_by", "VARCHAR(100) NULL COMMENT 'Tên máy tạo'"),
      col("created_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
      col("handled_at", "DATETIME NULL COMMENT 'Đã xử lý (chung mọi máy)'"),
      col("handled_by", "VARCHAR(100) NULL"),
      col("reminded_at", "DATETIME NULL COMMENT 'Đã nhắc lại qua Telegram'"),
    ],
    indexes: [key("idx_tb_handled", "handled_at"), key("idx_tb_created", "created_at")],
  },
  {
    table: "thong_bao_da_doc",
    about: "máy nào đã đọc thông báo nào (mỗi máy 1 dòng / thông báo)",
    columns: [
      ID,
      col("notice_id", "INT NOT NULL"),
      col("reader", "VARCHAR(80) NOT NULL COMMENT 'd<id thiết bị> hoặc ip:<ip> (máy dùng mã chung)'"),
      col("reader_name", "VARCHAR(100) NULL"),
      col("read_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP"),
    ],
    indexes: [uniq("uq_tb_read", ["notice_id", "reader"]), key("idx_tb_reader", "reader")],
  },
];

// Cột cũ code không dùng nữa nhưng có dữ liệu cần giữ: gộp sang cột mới trước khi xóa.
// (Chạy lại không bị gộp 2 lần.)
const OLD_COLUMNS = {
  "invoices.note": {
    why: "gộp vào invoice_note",
    count: "SELECT COUNT(*) n FROM invoices WHERE note IS NOT NULL AND TRIM(note) <> ''",
    merge: `UPDATE invoices
            SET invoice_note = NULLIF(CONCAT_WS(' | ', NULLIF(TRIM(invoice_note), ''), TRIM(note)), '')
            WHERE note IS NOT NULL AND TRIM(note) <> ''
              AND (invoice_note IS NULL OR LOCATE(TRIM(note), invoice_note) = 0)`,
  },
  "customers.customer_type": {
    why: "chép sang cột type ở khách đang để trống type",
    count: "SELECT COUNT(*) n FROM customers WHERE (type IS NULL OR TRIM(type) = '') AND TRIM(COALESCE(customer_type, '')) <> ''",
    merge: "UPDATE customers SET type = customer_type WHERE (type IS NULL OR TRIM(type) = '') AND TRIM(COALESCE(customer_type, '')) <> ''",
  },
  "customers.total_spent": { why: "code tự tính từ hóa đơn" },
  "customers.order_count": { why: "code tự tính từ hóa đơn" },
};

const OPENING_SQL = `INSERT INTO stock_movements (product_sku, change_qty, stock_after, type, note)
  SELECT sku, stock, stock, 'OPENING', 'Tồn đầu kỳ khi bật thẻ kho' FROM products WHERE stock <> 0`;

// Có tên các bảng này mới đúng là database của phần mềm (chặn chạy nhầm database khác rồi xóa sạch)
const CORE_TABLES = ["products", "invoices", "customers"];
const SYSTEM_DBS = ["mysql", "information_schema", "performance_schema", "sys", "phpmyadmin"];

// ---------------- Tiện ích ----------------
const q = (name) => "`" + String(name).replace(/`/g, "``") + "`";
const lc = (s) => String(s).toLowerCase();
const typeOf = (def) => def.match(/^\s*([a-z]+(?:\s*\([^)]*\))?(?:\s+unsigned)?)/i)[1];
// int(11) = int: MySQL 8 không còn ghi độ rộng hiển thị
const normType = (t) =>
  lc(t)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^integer\b/, "int")
    .replace(/^(tinyint|smallint|mediumint|int|bigint)\s*\(\d+\)/, "$1");
const shortDef = (def) => def.replace(/\s+COMMENT\s+'.*'\s*$/i, "");
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const rule = (r) => (lc(r) === "no action" ? "RESTRICT" : String(r).toUpperCase());
const freeName = (base, taken) => {
  let name = base;
  for (let i = 2; taken.has(lc(name)); i++) name = `${base}_${i}`;
  return name;
};
const count = async (conn, sql) => Number((await conn.query(sql))[0][0].n);
const tryCount = (conn, sql) => count(conn, sql).catch(() => null);

function createTableSql(t) {
  const parts = t.columns.map((c) => `  ${q(c.name)} ${c.def}`);
  parts.push("  PRIMARY KEY (`id`)");
  for (const i of t.indexes || []) parts.push(`  ${i.unique ? "UNIQUE KEY" : "KEY"} ${q(i.name)} (${i.cols.map(q).join(", ")})`);
  for (const f of t.fks || []) {
    parts.push(
      `  CONSTRAINT ${q(f.name)} FOREIGN KEY (${q(f.column)}) REFERENCES ${q(f.refTable)} (${q(f.refColumn)}) ON DELETE ${f.onDelete} ON UPDATE ${f.onUpdate}`,
    );
  }
  return `CREATE TABLE ${q(t.table)} (\n${parts.join(",\n")}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
}

// ---------------- Đọc cấu trúc đang có ----------------
const emptyLive = () => ({ tables: new Map(), others: [], columns: new Map(), indexes: new Map(), fks: [] });

async function readLive(conn, db) {
  const live = emptyLive();
  const [tables] = await conn.query("SELECT TABLE_NAME name, TABLE_TYPE type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [db]);
  for (const t of tables) {
    if (t.type === "BASE TABLE" || t.type === "SYSTEM VERSIONED") live.tables.set(lc(t.name), t.name);
    else live.others.push(`${t.name} (${lc(t.type)})`);
  }

  const [cols] = await conn.query(
    `SELECT TABLE_NAME t, COLUMN_NAME name, COLUMN_TYPE type, IS_NULLABLE nullable, COLUMN_DEFAULT def
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [db],
  );
  for (const c of cols) {
    const t = lc(c.t);
    if (!live.tables.has(t)) continue;
    if (!live.columns.has(t)) live.columns.set(t, new Map());
    live.columns.get(t).set(lc(c.name), c);
  }

  const [idx] = await conn.query(
    `SELECT TABLE_NAME t, INDEX_NAME name, NON_UNIQUE non_unique, COLUMN_NAME c
     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    [db],
  );
  for (const r of idx) {
    const t = lc(r.t);
    if (!live.indexes.has(t)) live.indexes.set(t, new Map());
    const m = live.indexes.get(t);
    if (!m.has(r.name)) m.set(r.name, { name: r.name, unique: Number(r.non_unique) === 0, cols: [] });
    m.get(r.name).cols.push(lc(r.c));
  }

  const [fks] = await conn.query(
    `SELECT k.TABLE_NAME t, k.CONSTRAINT_NAME name, k.COLUMN_NAME c, k.REFERENCED_TABLE_NAME rt, k.REFERENCED_COLUMN_NAME rc,
            r.DELETE_RULE del, r.UPDATE_RULE upd
     FROM information_schema.KEY_COLUMN_USAGE k
     JOIN information_schema.REFERENTIAL_CONSTRAINTS r
       ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
     WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
     ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    [db],
  );
  const byName = new Map();
  for (const r of fks) {
    const id = `${lc(r.t)}|${r.name}`;
    if (!byName.has(id)) {
      byName.set(id, { table: lc(r.t), name: r.name, cols: [], refTable: lc(r.rt), refCols: [], onDelete: rule(r.del), onUpdate: rule(r.upd) });
    }
    byName.get(id).cols.push(lc(r.c));
    byName.get(id).refCols.push(lc(r.rc));
  }
  live.fks = [...byName.values()];
  return live;
}

// ---------------- Lập danh sách việc cần làm ----------------
const S = {
  tables: "1. Bảng",
  columns: "2. Cột",
  oldColumns: "3. Cột thừa",
  oldTables: "4. Bảng thừa",
  indexes: "5. Index",
  fks: "6. Khóa ngoại",
  data: "7. Dữ liệu bắt buộc",
};
// sign: + thêm, - xóa (2 loại này là việc sẽ làm), ~ khác nhưng để nguyên, ! cần xử lý tay, · thừa nhưng để nguyên, = đã khớp

// keepUnknownData: cột / bảng thừa mà script không biết là gì (không có trong OLD_COLUMNS) nhưng đang có dữ liệu
// thì không xóa, chỉ cảnh báo (dùng khi tự chạy lúc bật server, không có người xem trước).
async function buildPlan(conn, live, { keepUnknownData = false } = {}) {
  const steps = [];
  const manualHint = `muốn xóa thì chạy tay: node ${SELF} --apply`;
  const add = (section, sign, text, run) => steps.push({ section, sign, text, run });
  const wanted = new Map(SCHEMA.map((t) => [t.table, t]));
  const has = (t) => live.tables.has(t);
  const liveCols = (t) => live.columns.get(t) || new Map();

  // 1. Bảng thiếu
  const existing = SCHEMA.filter((t) => has(t.table)).map((t) => t.table);
  if (existing.length) add(S.tables, "=", `Đã có ${existing.length}/${SCHEMA.length} bảng: ${existing.join(", ")}`);
  for (const t of SCHEMA) {
    if (!has(t.table)) add(S.tables, "+", `Tạo bảng ${t.table} (${t.about})`, () => conn.query(createTableSql(t)));
  }

  // 2. Cột thiếu (thêm đúng vị trí); điền dữ liệu sau khi đã thêm đủ cột (câu điền có thể cần cột khác vừa thêm)
  const colSteps = [];
  const fills = [];
  const complete = [];
  for (const t of SCHEMA) {
    if (!has(t.table)) continue;
    const cols = liveCols(t.table);
    let missing = 0;
    t.columns.forEach((c, i) => {
      const cur = cols.get(lc(c.name));
      if (!cur) {
        missing++;
        const pos = i === 0 ? "FIRST" : `AFTER ${q(t.columns[i - 1].name)}`;
        colSteps.push(["+", `${t.table}.${c.name}  ${shortDef(c.def)}`, () =>
          conn.query(`ALTER TABLE ${q(t.table)} ADD COLUMN ${q(c.name)} ${c.def} ${pos}`)]);
        if (c.fill) fills.push({ t, c });
        return;
      }
      const sameType = normType(cur.type) === normType(typeOf(c.def));
      if (!sameType) {
        colSteps.push(["~", `${t.table}.${c.name}: đang là ${cur.type}, code dùng ${typeOf(c.def)} (để nguyên)`]);
      }
      if (!/\bNOT\s+NULL\b/i.test(c.def) && cur.nullable === "NO") {
        if (sameType) {
          // Cho phép để trống: không mất dữ liệu. Cột có UNIQUE blankToNull (vd customers.phone) thì đổi ô rỗng thành
          // NULL luôn, để nhiều dòng cùng không có giá trị không bị báo trùng.
          const blank = (t.indexes || []).some((e) => e.blankToNull && e.cols.map(lc).includes(lc(c.name)));
          colSteps.push([
            "+",
            `${t.table}.${c.name}: cho phép để trống (đang bắt buộc có giá trị, code cần để trống được)${blank ? ", ô rỗng đổi thành để trống" : ""}`,
            async () => {
              await conn.query(`ALTER TABLE ${q(t.table)} MODIFY COLUMN ${q(c.name)} ${c.def}`);
              if (blank) await conn.query(`UPDATE ${q(t.table)} SET ${q(c.name)} = NULL WHERE TRIM(${q(c.name)}) = ''`);
            },
          ]);
        } else {
          colSteps.push(["!", `${t.table}.${c.name}: đang bắt buộc có giá trị (NOT NULL) nhưng code cần để trống được, khác kiểu nên cần sửa tay`]);
        }
      }
    });
    if (!missing) complete.push(t.table);
  }
  if (complete.length) add(S.columns, "=", `Đủ cột: ${complete.join(", ")}`);
  for (const [sign, text, run] of colSteps) add(S.columns, sign, text, run);
  for (const { t, c } of fills) {
    add(S.columns, "+", `Điền ${t.table}.${c.name} cho dữ liệu cũ: ${c.fill.note}`, () => conn.query(c.fill.sql));
  }

  // 3. Cột thừa
  const fkDropped = new Set(); // khóa ngoại đã có bước xóa (mục 3 và 4 không xóa trùng)
  for (const t of SCHEMA) {
    if (!has(t.table)) continue;
    const want = new Set(t.columns.map((c) => lc(c.name)));
    for (const [name, cur] of liveCols(t.table)) {
      if (want.has(name)) continue;
      const old = OLD_COLUMNS[`${t.table}.${name}`] || {};
      const filled = await tryCount(
        conn,
        `SELECT COUNT(*) n FROM ${q(t.table)} WHERE ${q(cur.name)} IS NOT NULL AND TRIM(CAST(${q(cur.name)} AS CHAR)) NOT REGEXP '^[0.]*$'`,
      );
      let text = `${t.table}.${cur.name}: ${filled ?? "?"} dòng có dữ liệu`;
      if (keepUnknownData && !old.why && filled !== 0) {
        add(S.oldColumns, "!", `${text}, code không dùng: không tự xóa khi bật server (${manualHint})`);
        continue;
      }
      if (old.merge) text += `; ${old.why}: ${(await tryCount(conn, old.count)) ?? "?"} dòng`;
      else text += `, ${old.why || "code không dùng"}`;
      const fksOnCol = live.fks.filter((f) => f.table === t.table && f.cols.includes(name) && !fkDropped.has(f));
      fksOnCol.forEach((f) => fkDropped.add(f));
      add(S.oldColumns, "-", `${text} -> xóa cột`, async () => {
        if (old.merge) await conn.query(old.merge);
        for (const f of fksOnCol) await conn.query(`ALTER TABLE ${q(t.table)} DROP FOREIGN KEY ${q(f.name)}`);
        await conn.query(`ALTER TABLE ${q(t.table)} DROP COLUMN ${q(cur.name)}`);
      });
    }
  }

  // 4. Bảng thừa
  for (const [name, realName] of live.tables) {
    if (wanted.has(name)) continue;
    const rows = await tryCount(conn, `SELECT COUNT(*) n FROM ${q(realName)}`);
    if (keepUnknownData && rows !== 0) {
      add(S.oldTables, "!", `Bảng ${realName} (${rows ?? "?"} dòng, code không dùng): không tự xóa khi bật server (${manualHint})`);
      continue;
    }
    // khóa ngoại từ bảng giữ lại trỏ tới bảng này phải xóa trước, nếu không DROP TABLE báo lỗi
    const refs = live.fks.filter((f) => f.refTable === name && wanted.has(f.table) && !fkDropped.has(f));
    refs.forEach((f) => fkDropped.add(f));
    add(S.oldTables, "-", `Xóa bảng ${realName} (${rows ?? "?"} dòng, code không dùng)`, async () => {
      for (const f of refs) await conn.query(`ALTER TABLE ${q(live.tables.get(f.table))} DROP FOREIGN KEY ${q(f.name)}`);
      await conn.query("SET FOREIGN_KEY_CHECKS = 0");
      try {
        await conn.query(`DROP TABLE ${q(realName)}`);
      } finally {
        await conn.query("SET FOREIGN_KEY_CHECKS = 1");
      }
    });
  }
  for (const o of live.others) add(S.oldTables, "·", `${o}: không phải bảng, để nguyên`);

  // 5. Index: so theo cột, không theo tên
  for (const t of SCHEMA) {
    if (!has(t.table)) continue; // bảng mới tạo đã đủ index
    const cur = [...(live.indexes.get(t.table) || new Map()).values()];
    const taken = new Set(cur.map((i) => lc(i.name)));
    const colsNow = liveCols(t.table);
    for (const e of t.indexes || []) {
      const ec = e.cols.map(lc);
      const ok = cur.some((l) => (e.unique ? l.unique && sameSet(l.cols, ec) : sameList(l.cols.slice(0, ec.length), ec)));
      if (ok) continue;
      const name = freeName(e.name, taken);
      taken.add(lc(name));
      const ddl = `ALTER TABLE ${q(t.table)} ADD ${e.unique ? "UNIQUE " : ""}KEY ${q(name)} (${e.cols.map(q).join(", ")})`;
      const label = `${t.table}: ${e.unique ? "UNIQUE " : ""}${name} (${e.cols.join(", ")})`;
      if (!e.unique) {
        add(S.indexes, "+", label, () => conn.query(ddl));
        continue;
      }
      let dup = 0;
      if (ec.every((c) => colsNow.has(c))) {
        const where = e.cols.map((c) => `${q(c)} IS NOT NULL${e.blankToNull ? ` AND TRIM(${q(c)}) <> ''` : ""}`).join(" AND ");
        dup = await count(
          conn,
          `SELECT COALESCE(SUM(k - 1), 0) n FROM (SELECT COUNT(*) k FROM ${q(t.table)} WHERE ${where} GROUP BY ${e.cols.map(q).join(", ")} HAVING COUNT(*) > 1) x`,
        );
      }
      if (dup && !e.dedupe) {
        add(S.indexes, "!", `Chưa thêm được ${label}: ${dup} dòng trùng giá trị, cần sửa tay rồi chạy lại`);
        continue;
      }
      add(S.indexes, "+", label + (dup ? `, xóa trước ${dup} dòng trùng tên (giữ dòng cũ nhất)` : ""), async () => {
        if (e.blankToNull) for (const c of e.cols) await conn.query(`UPDATE ${q(t.table)} SET ${q(c)} = NULL WHERE TRIM(${q(c)}) = ''`);
        if (e.dedupe) {
          const on = e.cols.map((c) => `a.${q(c)} = b.${q(c)}`).join(" AND ");
          await conn.query(`DELETE a FROM ${q(t.table)} a JOIN ${q(t.table)} b ON ${on} AND a.id > b.id`);
        }
        await conn.query(ddl);
      });
    }
    const wantCols = new Set(t.columns.map((c) => lc(c.name)));
    for (const l of cur) {
      if (l.name === "PRIMARY" || l.cols.some((c) => !wantCols.has(c))) continue; // index trên cột thừa mất theo cột
      const expected = (t.indexes || []).some((e) => {
        const ec = e.cols.map(lc);
        return e.unique === l.unique && (e.unique ? sameSet(l.cols, ec) : sameList(l.cols, ec));
      });
      if (!expected) add(S.indexes, "·", `${t.table}: ${l.unique ? "UNIQUE " : ""}${l.name} (${l.cols.join(", ")}) code không cần, để nguyên`);
    }
  }

  // 6. Khóa ngoại: so theo cột -> bảng.cột đích
  const fkNames = new Set(live.fks.map((f) => lc(f.name)));
  for (const t of SCHEMA) {
    if (!has(t.table)) continue;
    const cur = live.fks.filter((f) => f.table === t.table);
    const match = (e, l) =>
      sameList(l.cols, [lc(e.column)]) && l.refTable === lc(e.refTable) && sameList(l.refCols, [lc(e.refColumn)]);
    for (const e of t.fks || []) {
      const label = `${t.table}.${e.column} -> ${e.refTable}.${e.refColumn} (ON DELETE ${e.onDelete})`;
      const l = cur.find((x) => match(e, x));
      if (l) {
        if (l.onDelete !== e.onDelete || l.onUpdate !== e.onUpdate) {
          add(S.fks, "~", `${label}: đang ON DELETE ${l.onDelete} ON UPDATE ${l.onUpdate} (để nguyên)`);
        }
        continue;
      }
      const name = freeName(e.name, fkNames);
      fkNames.add(lc(name));
      const orphanWhere = `c.${q(e.column)} IS NOT NULL AND p.${q(e.refColumn)} IS NULL`;
      const orphanJoin = `${q(t.table)} c LEFT JOIN ${q(e.refTable)} p ON p.${q(e.refColumn)} = c.${q(e.column)}`;
      let orphans = 0;
      if (liveCols(t.table).has(lc(e.column)) && liveCols(e.refTable).has(lc(e.refColumn))) {
        orphans = await count(conn, `SELECT COUNT(*) n FROM ${orphanJoin} WHERE ${orphanWhere}`);
      }
      if (orphans && e.onDelete !== "SET NULL") {
        add(S.fks, "!", `Chưa thêm được ${label}: ${orphans} dòng trỏ tới ${e.refTable} không còn tồn tại, cần sửa tay`);
        continue;
      }
      const note = orphans ? `, ${orphans} dòng trỏ tới ${e.refTable} không còn tồn tại sẽ để trống` : "";
      add(S.fks, "+", label + note, async () => {
        if (e.onDelete === "SET NULL") await conn.query(`UPDATE ${orphanJoin} SET c.${q(e.column)} = NULL WHERE ${orphanWhere}`);
        await conn.query(
          `ALTER TABLE ${q(t.table)} ADD CONSTRAINT ${q(name)} FOREIGN KEY (${q(e.column)}) REFERENCES ${q(e.refTable)} (${q(e.refColumn)}) ON DELETE ${e.onDelete} ON UPDATE ${e.onUpdate}`,
        );
      });
    }
    const wantCols = new Set(t.columns.map((c) => lc(c.name)));
    for (const l of cur) {
      if ((t.fks || []).some((e) => match(e, l))) continue;
      if (!wanted.has(l.refTable) || l.cols.some((c) => !wantCols.has(c))) continue; // mục 3, 4 xóa luôn khóa này
      add(S.fks, "·", `${t.table}.${l.cols.join(", ")} -> ${l.refTable}.${l.refCols.join(", ")} (${l.name}) code không cần, để nguyên`);
    }
  }

  // 7. Dữ liệu bắt buộc
  // Trang Cài đặt đọc và lưu vào dòng id = 1: thiếu dòng này thì bấm Lưu không có tác dụng.
  if (!has("store_settings") || (await count(conn, "SELECT COUNT(*) n FROM store_settings WHERE id = 1")) === 0) {
    add(S.data, "+", "store_settings: thêm dòng thông tin cửa hàng id = 1 (trang Cài đặt lưu vào dòng này)", () =>
      conn.query("INSERT INTO store_settings (id) VALUES (1)"),
    );
  }
  // Khổ giấy in hóa đơn: bản trước để mặc định A4 (có cả K80) trong khi hóa đơn vẫn in A5 và trang Cài đặt cũ
  // không lưu ô này -> đưa về A5 một lần. Đổi luôn mặc định của cột nên lần sau không chạy lại (giữ lựa chọn của người dùng).
  const paper = has("store_settings") && liveCols("store_settings").get("paper_size");
  if (paper && String(paper.def ?? "").replace(/^'|'$/g, "") === "A4") {
    add(S.data, "+", "store_settings.paper_size: mặc định cũ A4 -> A5 (hóa đơn đang in khổ A5)", async () => {
      await conn.query("ALTER TABLE store_settings ALTER COLUMN paper_size SET DEFAULT 'A5'");
      await conn.query("UPDATE store_settings SET paper_size = 'A5'");
    });
  }
  // Thẻ kho mới (chưa có dòng nào): ghi tồn đầu kỳ để tồn trên thẻ kho khớp tồn hiện tại
  if (has("products") && liveCols("products").has("stock")) {
    const emptyCard = !has("stock_movements") || (await count(conn, "SELECT COUNT(*) n FROM stock_movements")) === 0;
    const inStock = emptyCard ? await count(conn, "SELECT COUNT(*) n FROM products WHERE stock <> 0") : 0;
    if (inStock) add(S.data, "+", `stock_movements: ghi tồn đầu kỳ cho ${inStock} sản phẩm đang có hàng`, () => conn.query(OPENING_SQL));
  }
  return steps;
}

// ---------------- Sao lưu ----------------
function findMysqldump(given) {
  const list = given ? [given] : ["mysqldump", "mariadb-dump"];
  if (!given && process.platform === "win32") {
    list.push("C:\\xampp\\mysql\\bin\\mysqldump.exe");
    for (const pf of new Set([process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramW6432])) {
      if (!pf) continue;
      const dirs = [];
      try {
        for (const d of fs.readdirSync(path.join(pf, "MySQL"))) dirs.push(path.join(pf, "MySQL", d));
      } catch {}
      try {
        for (const d of fs.readdirSync(pf)) if (/^MariaDB/i.test(d)) dirs.push(path.join(pf, d));
      } catch {}
      for (const d of dirs) list.push(path.join(d, "bin", "mysqldump.exe"), path.join(d, "bin", "mariadb-dump.exe"));
    }
  }
  for (const bin of list) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", windowsHide: true });
    if (!r.error && r.status === 0) return bin;
  }
  return null;
}

// Thư mục sao lưu chọn trong Cài đặt → Sao lưu (lan-config.json "backup.dir"); ổ đó hỏng / chưa cắm thì lưu vào thư mục mặc định
function backupDir() {
  const def = path.join(__dirname, "..", "..", "backups");
  const want = typeof getConfig().backup?.dir === "string" ? getConfig().backup.dir.trim() : "";
  if (want && path.isAbsolute(want)) {
    try {
      fs.mkdirSync(want, { recursive: true });
      fs.accessSync(want, fs.constants.W_OK);
      return want;
    } catch {
      console.warn(`  Không ghi được vào thư mục sao lưu ${want}, lưu vào ${def}`);
    }
  }
  fs.mkdirSync(def, { recursive: true });
  return def;
}

function backup(bin, cfg, db) {
  const dir = backupDir();
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const file = path.join(dir, `${db}_${stamp}_truoc-cap-nhat.sql`);
  const r = spawnSync(
    bin,
    [
      `--host=${cfg.host || "127.0.0.1"}`,
      `--port=${cfg.port || 3306}`,
      `--user=${cfg.user || "root"}`,
      "--single-transaction",
      "--routines",
      "--triggers",
      "--default-character-set=utf8mb4",
      `--result-file=${file}`,
      db,
    ],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, MYSQL_PWD: cfg.password || "" } },
  );
  // File sao lưu đầy đủ luôn kết thúc bằng dòng "-- Dump completed"
  let tail = "";
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(size, 300));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    tail = buf.toString("utf8");
  } catch {}
  if (r.error || r.status !== 0 || !tail.includes("Dump completed")) {
    throw new Error(`Sao lưu không thành công nên chưa thay đổi gì. ${(r.stderr || r.error?.message || "").trim()}`);
  }
  return { file, size: fs.statSync(file).size };
}

// ---------------- Chạy ----------------
// In từng mục theo thứ tự; run = true thì làm luôn mục đó. Trả về số việc đã làm.
// quiet (lúc bật server): chỉ in việc làm (+ -) và cảnh báo (!), không in tiêu đề mục.
async function printSteps(steps, { run = false, quiet = false } = {}) {
  let done = 0;
  for (const section of Object.values(S)) {
    const list = steps.filter((s) => s.section === section);
    if (!quiet) {
      console.log(`\n=== ${section} ===`);
      if (!list.length) console.log("  = Đã khớp");
    }
    for (const s of list) {
      if (!quiet || s.run || s.sign === "!") console.log(`  ${s.sign} ${s.text}`);
      if (!run || !s.run) continue;
      try {
        await s.run();
      } catch (err) {
        err.message = `Lỗi ở bước "${s.text}": ${err.message}`;
        err.done = done;
        throw err;
      }
      done++;
    }
  }
  return done;
}

// MySQL có nằm trên chính máy này không (127.0.0.1, localhost, tên máy, IP của máy)
function isLocalHost(host) {
  const h = lc(String(host || "localhost").trim())
    .replace(/^\[|\]$/g, "")
    .replace(/^::ffff:/, "");
  if (["localhost", "::1", "0.0.0.0", lc(os.hostname())].includes(h) || h.startsWith("127.")) return true;
  return Object.values(os.networkInterfaces())
    .flat()
    .some((i) => i && lc(i.address) === h);
}

// Đồng bộ cấu trúc database theo SCHEMA. Lỗi thì throw (message đã kèm hướng dẫn).
//   apply: false = chỉ xem trước (chỉ đọc) | db: database khác lan-config.json | noBackup: bỏ sao lưu
//   mysqldump: đường dẫn mysqldump | auto: gọi lúc bật server (xem đầu file)
// Trả về { db, done: số việc đã làm, left: số việc chưa làm được, skipped: có bỏ qua không }
async function syncSchema({ apply = false, db = null, noBackup = false, mysqldump = null, auto = false } = {}) {
  const cfg = getConfig().mysql || {};
  const DB = db || cfg.database;
  const tag = "[QuocVuongPC]";
  if (!DB || !/^[\w$-]+$/.test(DB)) throw new Error(`Tên database không hợp lệ: "${DB || ""}"`);
  if (SYSTEM_DBS.includes(lc(DB))) throw new Error(`"${DB}" là database hệ thống của MySQL, không phải database của phần mềm. Dừng.`);
  const result = { db: DB, done: 0, left: 0, skipped: false };
  if (auto && !isLocalHost(cfg.host)) {
    console.log(`${tag} MySQL ở máy khác (${cfg.host}) nên không tự đồng bộ cấu trúc database, việc này làm trên máy chứa database.`);
    return { ...result, skipped: true };
  }

  let conn;
  try {
    conn = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectTimeout: 5000 });
  } catch (err) {
    throw new Error(`Không kết nối được MySQL ở ${cfg.host}:${cfg.port}: ${err.message}\n    Bật MySQL (XAMPP Control Panel > MySQL > Start) rồi chạy lại.`);
  }

  let backupFile = null;
  try {
    const [[{ v }]] = await conn.query("SELECT VERSION() v");
    if (!auto) {
      console.log(apply ? ">>> CHẾ ĐỘ THỰC HIỆN (--apply)" : ">>> CHẾ ĐỘ XEM TRƯỚC: chỉ đọc, không đổi gì (thêm --apply để thực hiện)");
      console.log(`Database: ${DB} trên ${cfg.host}:${cfg.port} (${v})`);
    }
    // Chạy 2 lần cùng lúc (vd. bật server 2 lần) thì lần sau chờ lần trước xong rồi mới đọc cấu trúc
    if (apply) {
      const [[{ ok }]] = await conn.query("SELECT GET_LOCK(?, 120) ok", [`qv_dong_bo_${DB}`.slice(0, 64)]);
      if (Number(ok) !== 1) throw new Error("Đang có một lần đồng bộ khác chạy quá lâu, thử lại sau.");
    }

    const dbExists = (await conn.query("SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?", [DB]))[0].length > 0;
    let live = emptyLive();
    if (dbExists) {
      await conn.query(`USE ${q(DB)}`);
      live = await readLive(conn, DB);
      if (live.tables.size && !CORE_TABLES.some((t) => live.tables.has(t))) {
        throw new Error(
          `Database "${DB}" không có bảng nào của phần mềm (${CORE_TABLES.join(", ")}), có thể chọn nhầm database. ` +
            "Không làm gì để tránh xóa nhầm dữ liệu.",
        );
      }
    } else if (auto) {
      // Sai tên database trong lan-config.json mà tự tạo thì app chạy trên database rỗng, tưởng mất dữ liệu
      console.log(`${tag} Chưa có database "${DB}" trên MySQL, kiểm tra tên trong lan-config.json. Muốn tạo mới: node ${SELF} --apply`);
      return { ...result, skipped: true };
    } else {
      console.log(`\n=== 0. Database ===\n  + Tạo database ${DB} (utf8mb4)`);
    }

    const planOpts = { keepUnknownData: auto };
    if (!apply) {
      const steps = await buildPlan(conn, live, planOpts);
      await printSteps(steps);
      const adds = steps.filter((s) => s.run && s.sign === "+").length + (dbExists ? 0 : 1);
      const dels = steps.filter((s) => s.run && s.sign === "-").length;
      const warns = steps.filter((s) => s.sign === "!").length;
      if (!adds && !dels) {
        console.log(`\n>>> Database đã khớp với code, không cần làm gì.${warns ? ` Có ${warns} mục (!) cần xem ở trên.` : ""}`);
      } else {
        console.log(`\n>>> Cần làm: ${adds} mục thêm (+), ${dels} mục xóa (-)${warns ? `, ${warns} mục cần sửa tay (!)` : ""}. Chưa thay đổi gì.`);
        console.log(`    Thực hiện: node ${SELF} --apply${db ? ` --db=${DB}` : ""}   (tự sao lưu trước vào thư mục sao lưu, mặc định backups)`);
      }
      return result;
    }

    // --apply
    if (dbExists) {
      const plan = await buildPlan(conn, live, planOpts);
      const todo = plan.filter((s) => s.run).length;
      if (!todo) {
        if (auto) {
          console.log(`${tag} Database ${DB}: cấu trúc đã khớp với code.`);
          for (const s of plan.filter((x) => x.sign === "!")) console.log(`  ! ${s.text}`);
        } else {
          console.log("\n>>> Database đã khớp với code, không cần làm gì.");
        }
        return result;
      }
      if (auto) console.log(`${tag} Đồng bộ cấu trúc database ${DB} theo code (${todo} việc)...`);
      if (live.tables.size && !noBackup) {
        const bin = findMysqldump(mysqldump);
        if (!bin) {
          throw new Error(
            "Không tìm thấy mysqldump để sao lưu nên chưa thay đổi gì. Chỉ đường dẫn bằng --mysqldump=..., " +
              "hoặc tự sao lưu (phpMyAdmin > Export) rồi chạy lại với --khong-sao-luu.",
          );
        }
        const b = backup(bin, cfg, DB);
        backupFile = b.file;
        const client = path.isAbsolute(bin) ? path.join(path.dirname(bin), "mysql.exe") : "mysql";
        console.log(`  Đã sao lưu: ${b.file} (${Math.ceil(b.size / 1024)} KB)`);
        console.log(`  Khôi phục nếu cần: "${fs.existsSync(client) ? client : "mysql"}" -u ${cfg.user || "root"}${cfg.password ? " -p" : ""} ${DB} < "${b.file}"`);
      } else if (noBackup) {
        console.log("Bỏ qua sao lưu (--khong-sao-luu).");
      }
    } else {
      await conn.query(`CREATE DATABASE ${q(DB)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await conn.query(`USE ${q(DB)}`);
      console.log(`  Đã tạo database ${DB}`);
    }

    result.done = await printSteps(await buildPlan(conn, await readLive(conn, DB), planOpts), { run: true, quiet: auto });

    // Đọc lại để chắc chắn
    const left = (await buildPlan(conn, await readLive(conn, DB), planOpts)).filter((s) => s.run || s.sign === "!");
    result.left = left.filter((s) => s.run).length;
    if (auto) {
      const rest = result.left ? `, còn ${result.left} việc chưa làm được (xem: node ${SELF})` : "";
      console.log(`${tag} Đã đồng bộ xong ${result.done} việc${rest}.`);
    } else {
      console.log(`\n>>> ĐÃ XONG ${result.done} việc.`);
      console.log("\n=== Kiểm tra lại ===");
      if (!left.length) console.log("  = Cấu trúc database đã khớp với code.");
      for (const s of left) console.log(`  ${s.sign} ${s.text}`);
    }
    return result;
  } catch (err) {
    if (err.done !== undefined) {
      err.message += `\n    ${err.done} bước trước đó đã làm xong. Sửa lỗi rồi chạy lại, phần đã khớp sẽ tự bỏ qua.`;
      if (backupFile) err.message += `\n    Bản sao lưu trước khi chạy: ${backupFile}`;
    }
    throw err;
  } finally {
    await conn.end().catch(() => {});
  }
}

module.exports = { syncSchema, findMysqldump };

// ---------------- Chạy tay từ dòng lệnh ----------------
if (require.main === module) {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => !/^--(apply|khong-sao-luu|db=.+|mysqldump=.+)$/.test(a));
  if (unknown.length) {
    console.error(`Không hiểu tham số: ${unknown.join(" ")}`);
    console.error(`Dùng: node ${SELF} [--apply] [--db=ten_database] [--mysqldump=duong_dan] [--khong-sao-luu]`);
    process.exit(1);
  }
  const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) || null;
  syncSchema({
    apply: args.includes("--apply"),
    db: value("db"),
    noBackup: args.includes("--khong-sao-luu"),
    mysqldump: value("mysqldump"),
  })
    .then((r) => {
      if (r.left) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`\n!!! ${err.message}`);
      process.exitCode = 1;
    })
    .finally(() => process.exit());
}
