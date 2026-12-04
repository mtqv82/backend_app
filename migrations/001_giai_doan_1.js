// GIAI ĐOẠN 1 — Chuẩn hóa dữ liệu
// Chạy:  node backend/migrations/001_giai_doan_1.js            (chạy thử, KHÔNG lưu)
//        node backend/migrations/001_giai_doan_1.js --apply    (lưu thật)
// Nên sao lưu database trước (mysqldump).
//
// Phần dữ liệu (DML) chạy trong 1 transaction: lỗi giữa chừng -> hoàn tác hết.
// Phần cấu trúc (ALTER TABLE) chạy sau cùng, chỉ khi --apply, và tự bỏ qua nếu đã làm.

const db = require("../config/db");
const APPLY = process.argv.includes("--apply");

const log = (...a) => console.log(...a);
const section = (t) => log(`\n=== ${t} ===`);

// ---------------- Cấu hình chuẩn hóa ----------------
const TEST_INVOICES = [45, 46, 47, 48, 49, 50, 51, 52, 53, 55];
const TEST_CUSTOMERS = [24, 25, 26, 27];
const DUP_MONITORS = { oldFrom: 618, oldTo: 640, offset: 23 }; // giữ lô 641-663

const CONDITION = { NEW: "Mới 100%", LIKE_NEW: "Like New 99%", USED: "Hàng Cũ (2nd)" };

const CATEGORY_RENAME = {
  "Bàn ": "Bàn",
  "Màn Hình": "Màn hình",
  Ram: "RAM",
  "Lót Chuột": "Lót chuột",
  Arm: "Giá treo màn hình",
};
// Danh mục chuẩn + tiền tố SKU
const CATEGORIES = [
  ["CPU", "CPU"], ["Mainboard", "MB"], ["RAM", "RAM"], ["VGA", "VGA"], ["SSD", "SSD"],
  ["HDD", "HDD"], ["Nguồn", "PSU"], ["Vỏ Case", "CAS"], ["Case đồng bộ", "DB"],
  ["Laptop", "LAP"], ["Màn hình", "MH"], ["Giá treo màn hình", "ARM"], ["Chuột", "CHU"],
  ["Bàn phím", "BP"], ["Lót chuột", "LOT"], ["Tai nghe", "TN"], ["Loa", "LOA"],
  ["Tản khí", "TAN"], ["Fan CPU", "FCPU"], ["Fan led", "FAN"], ["Bàn", "BAN"],
  ["Ghế", "GHE"], ["Khác", "KHAC"],
];
// Nhận diện danh mục theo đầu tên sản phẩm (sửa các dòng bị đè do trùng SKU khi nhập Excel)
const NAME_PREFIX_CATEGORY = [
  ["case đồng bộ", "Case đồng bộ"], ["đồng bộ", "Case đồng bộ"], ["ssd", "SSD"], ["ram", "RAM"],
  ["loa", "Loa"], ["tai nghe", "Tai nghe"], ["vga", "VGA"], ["main", "Mainboard"], ["nguồn", "Nguồn"],
  ["màn hình", "Màn hình"], ["chuột", "Chuột"], ["bàn phím", "Bàn phím"], ["laptop", "Laptop"],
  ["vỏ", "Vỏ Case"], ["ghế", "Ghế"], ["tản", "Tản khí"], ["lót chuột", "Lót chuột"],
  ["tay đỡ màn hình", "Giá treo màn hình"],
];
const categoryFromName = (name) => {
  const n = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  const hit = NAME_PREFIX_CATEGORY.find(([p]) => n === p || n.startsWith(p + " "));
  return hit ? hit[1] : null;
};

// Hãng: gộp tên viết khác nhau về 1 tên
const BRAND_ALIAS = {
  "e-dra": "Edra", "g-net": "Gnet", darue: "DareU", dareu: "DareU", coolermaster: "Cooler Master",
  coloful: "Colorful", ximatek: "Xigmatek", galaxy: "Galax", galaxbyte: "Galax", asrock: "ASRock",
  viewsonic: "ViewSonic", asestek: "Acestek", "corsair gaming": "Corsair", "dell ultrasharp": "Dell",
  wd: "Western Digital", mik: "MIK", "xpg spectrix": "XPG", xeon: "Intel", "t-force": "TeamGroup",
};
// Không phải tên hãng -> bỏ
const BRAND_JUNK = new Set(["vỏ case", "case đồng bộ", "1", "ecc", "noname", ""]);

function canonicalBrand(raw) {
  const t = String(raw || "").trim().replace(/\s+/g, " ");
  const k = t.toLowerCase();
  if (BRAND_JUNK.has(k)) return "";
  return BRAND_ALIAS[k] || t;
}

// Bảo hành hợp lệ: "12", "36 Tháng", "12T", "1 năm"...; còn lại (ngày nhập, mã lô) chuyển sang ghi chú
const looksLikeWarranty = (w) =>
  /^\s*\d{1,2}\s*(t|th|tháng|thang|háng|m|năm|nam)?\s*$/i.test(w) || /tháng|năm|thang/i.test(w);

// ----------------------------------------------------
async function columnExists(conn, table, column) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?",
    [table, column],
  );
  return r.length > 0;
}
async function indexExists(conn, table, index) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?",
    [table, index],
  );
  return r.length > 0;
}
async function fkExists(conn, table, name) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=? AND CONSTRAINT_TYPE='FOREIGN KEY'",
    [table, name],
  );
  return r.length > 0;
}

async function main() {
  const conn = await db.getConnection();
  log(APPLY ? ">>> CHẾ ĐỘ LƯU THẬT (--apply)" : ">>> CHẾ ĐỘ CHẠY THỬ (không lưu). Thêm --apply để lưu.");

  // Cột invoice_details.returned_qty cần có trước (DDL, không nằm trong transaction)
  if (APPLY) {
    if (!(await columnExists(conn, "invoice_details", "returned_qty"))) {
      await conn.query("ALTER TABLE invoice_details ADD COLUMN returned_qty INT NOT NULL DEFAULT 0 AFTER qty, ADD COLUMN returned_at DATETIME NULL AFTER returned_qty");
      log("+ Thêm cột invoice_details.returned_qty, returned_at");
    }
  }

  await conn.beginTransaction();
  try {
    // ---------- 1. Xóa dữ liệu test ----------
    section("1. Xóa dữ liệu test");
    const [tc] = await conn.query("SELECT id, name FROM customers WHERE id IN (?)", [TEST_CUSTOMERS]);
    const notTest = tc.filter((c) => !/^\d+$/.test(c.name));
    if (notTest.length) throw new Error("Khách không giống dữ liệu test: " + JSON.stringify(notTest));
    const [ti] = await conn.query("SELECT id, customer_name FROM invoices WHERE id IN (?)", [TEST_INVOICES]);
    const notTestInv = ti.filter((i) => !/^\d+$/.test(i.customer_name));
    if (notTestInv.length) throw new Error("Hóa đơn không giống dữ liệu test: " + JSON.stringify(notTestInv));

    const [restock] = await conn.query(
      `UPDATE products p JOIN (SELECT product_sku, SUM(qty) q FROM invoice_details WHERE invoice_id IN (?) GROUP BY product_sku) d
       ON p.sku = d.product_sku SET p.stock = p.stock + d.q`,
      [TEST_INVOICES],
    );
    log(`  Trả lại tồn kho cho ${restock.affectedRows} sản phẩm`);
    await conn.query("UPDATE product_serials SET status='IN_STOCK', invoice_id=NULL WHERE invoice_id IN (?)", [TEST_INVOICES]);
    await conn.query("DELETE FROM debt_payments WHERE invoice_id IN (?)", [TEST_INVOICES]);
    await conn.query("DELETE FROM invoice_details WHERE invoice_id IN (?)", [TEST_INVOICES]);
    const [di] = await conn.query("DELETE FROM invoices WHERE id IN (?)", [TEST_INVOICES]);
    const [dc] = await conn.query("DELETE FROM customers WHERE id IN (?)", [TEST_CUSTOMERS]);
    log(`  Đã xóa ${di.affectedRows} hóa đơn, ${dc.affectedRows} khách test`);

    // ---------- 2. Màn hình nhập trùng ----------
    section("2. Gộp lô màn hình nhập trùng (giữ lô 03/12)");
    const [pairs] = await conn.query(
      `SELECT a.id ida, a.sku skua, a.name na, b.id idb, b.sku skub, b.name nb
       FROM products a JOIN products b ON b.id = a.id + ? WHERE a.id BETWEEN ? AND ?`,
      [DUP_MONITORS.offset, DUP_MONITORS.oldFrom, DUP_MONITORS.oldTo],
    );
    let removed = 0;
    for (const p of pairs) {
      if (p.na !== p.nb) { log(`  ! Bỏ qua ${p.ida}: tên khác (${p.na} / ${p.nb})`); continue; }
      const [[sold]] = await conn.query("SELECT COALESCE(SUM(qty),0) q FROM invoice_details WHERE product_sku=?", [p.skua]);
      if (Number(sold.q) > 0) {
        await conn.query("UPDATE invoice_details SET product_sku=? WHERE product_sku=?", [p.skub, p.skua]);
        await conn.query("UPDATE products SET stock = GREATEST(stock - ?, 0) WHERE id=?", [sold.q, p.idb]);
        log(`  Chuyển ${sold.q} lượt bán "${p.na}" từ #${p.ida} sang #${p.idb}`);
      }
      await conn.query("UPDATE IGNORE product_serials SET product_sku=? WHERE product_sku=?", [p.skub, p.skua]);
      await conn.query("DELETE FROM products WHERE id=?", [p.ida]);
      removed++;
    }
    log(`  Đã xóa ${removed} dòng trùng`);

    // ---------- 3. Danh mục ----------
    section("3. Chuẩn hóa danh mục");
    for (const [from, to] of Object.entries(CATEGORY_RENAME)) {
      const [r] = await conn.query("UPDATE products SET category=? WHERE category=?", [to, from]);
      if (r.affectedRows) log(`  "${from}" -> "${to}": ${r.affectedRows} sản phẩm`);
    }
    // Cột bị đảo: brand = "Case đồng bộ", category = HP/Dell/FU
    const [swapped] = await conn.query("SELECT id, name FROM products WHERE brand='Case đồng bộ'");
    for (const p of swapped) {
      const m = p.name.match(/\b(HP|Dell|FU|Lenovo|Asus|Acer)\b/i);
      await conn.query("UPDATE products SET category='Case đồng bộ', brand=? WHERE id=?", [m ? m[1].toUpperCase() === "DELL" ? "Dell" : m[1].toUpperCase() === "LENOVO" ? "Lenovo" : m[1].toUpperCase() : "", p.id]);
    }
    log(`  Sửa ${swapped.length} dòng bị đảo cột danh mục/hãng`);
    // Danh mục sai so với tên (do bị đè)
    const [all] = await conn.query("SELECT id, name, category FROM products");
    for (const p of all) {
      const cat = categoryFromName(p.name);
      if (cat && cat !== p.category) {
        await conn.query("UPDATE products SET category=? WHERE id=?", [cat, p.id]);
        log(`  #${p.id} "${p.name}": ${p.category} -> ${cat}`);
      }
    }
    // Làm lại bảng categories
    await conn.query("DELETE FROM categories");
    for (const [name, prefix] of CATEGORIES) {
      await conn.query("INSERT INTO categories (name, prefix) VALUES (?, ?)", [name, prefix]);
    }
    const [unknown] = await conn.query("SELECT DISTINCT category FROM products WHERE category NOT IN (?)", [CATEGORIES.map((c) => c[0])]);
    for (const u of unknown) {
      if (!u.category) continue;
      await conn.query("INSERT INTO categories (name, prefix) VALUES (?, ?)", [u.category, u.category.slice(0, 3).toUpperCase()]);
      log(`  + Danh mục lạ được giữ lại: ${u.category}`);
    }
    log(`  Bảng categories: ${CATEGORIES.length + unknown.length} danh mục`);

    // ---------- 4. Hãng ----------
    section("4. Gộp hãng trùng");
    const [prodBrands] = await conn.query("SELECT id, brand FROM products WHERE brand IS NOT NULL");
    let brandFixed = 0;
    for (const p of prodBrands) {
      const c = canonicalBrand(p.brand);
      if (c !== p.brand) {
        await conn.query("UPDATE products SET brand=? WHERE id=?", [c, p.id]);
        brandFixed++;
      }
    }
    const [oldBrands] = await conn.query("SELECT name FROM brands ORDER BY id");
    const seen = new Map();
    for (const { name } of oldBrands) {
      const c = canonicalBrand(name);
      if (c && !seen.has(c.toLowerCase())) seen.set(c.toLowerCase(), c);
    }
    const [usedBrands] = await conn.query("SELECT DISTINCT brand FROM products WHERE brand <> ''");
    for (const { brand } of usedBrands) if (!seen.has(brand.toLowerCase())) seen.set(brand.toLowerCase(), brand);
    await conn.query("DELETE FROM brands");
    for (const name of [...seen.values()].sort((a, b) => a.localeCompare(b, "vi"))) {
      await conn.query("INSERT INTO brands (name) VALUES (?)", [name]);
    }
    log(`  ${oldBrands.length} dòng -> ${seen.size} hãng; sửa hãng cho ${brandFixed} sản phẩm`);

    // ---------- 5. Tình trạng hàng ----------
    section("5. Chuẩn hóa tình trạng hàng");
    const [c1] = await conn.query("UPDATE products SET item_condition=? WHERE item_condition IN ('New','Mới','Mới 100%','new') OR item_condition IS NULL OR item_condition=''", [CONDITION.NEW]);
    const [c2] = await conn.query("UPDATE products SET item_condition=? WHERE item_condition IN ('Cũ','cũ','2nd')", [CONDITION.USED]);
    const [c3] = await conn.query(
      "UPDATE products SET item_condition=? WHERE item_condition=? AND (name REGEXP '(^|[^[:alnum:]])cũ([^[:alnum:]]|$)' OR name LIKE '%xác%')",
      [CONDITION.USED, CONDITION.NEW],
    );
    log(`  -> "${CONDITION.NEW}": ${c1.affectedRows}, -> "${CONDITION.USED}": ${c2.affectedRows}, tên có "cũ" nhưng ghi Mới: ${c3.affectedRows}`);

    // ---------- 6. Cột bảo hành bị dùng sai ----------
    section("6. Chuyển ngày nhập / mã lô từ cột Bảo hành sang Ghi chú");
    const [ws] = await conn.query("SELECT id, warranty, note FROM products WHERE warranty IS NOT NULL AND warranty <> ''");
    let moved = 0;
    for (const p of ws) {
      if (looksLikeWarranty(p.warranty)) continue;
      const note = [p.note, `TT nhập: ${p.warranty}`].filter((x) => x && String(x).trim()).join(" | ");
      await conn.query("UPDATE products SET warranty=NULL, note=? WHERE id=?", [note, p.id]);
      moved++;
    }
    log(`  Đã chuyển ${moved} / ${ws.length} giá trị`);

    // ---------- 7. Hóa đơn ----------
    section("7. Hóa đơn: gộp 2 cột ghi chú, điền giá vốn");
    if (await columnExists(conn, "invoices", "note")) {
      const [n] = await conn.query(
        `UPDATE invoices SET invoice_note = NULLIF(CONCAT_WS(' | ', NULLIF(TRIM(invoice_note),''), NULLIF(TRIM(note),'')), '')
         WHERE (note IS NOT NULL AND TRIM(note) <> '')`,
      );
      log(`  Gộp ghi chú cho ${n.affectedRows} hóa đơn`);
    }
    const [cost] = await conn.query(
      `UPDATE invoice_details d JOIN products p ON p.sku = d.product_sku
       SET d.cost_price = p.cost_price WHERE d.cost_price = 0 AND p.cost_price > 0`,
    );
    log(`  Điền giá vốn cho ${cost.affectedRows} dòng hóa đơn (trước đây = 0)`);
    const [orph] = await conn.query(
      "UPDATE invoices i LEFT JOIN customers c ON c.id = i.customer_id SET i.customer_id = NULL WHERE i.customer_id IS NOT NULL AND c.id IS NULL",
    );
    log(`  Hóa đơn trỏ tới khách không tồn tại: ${orph.affectedRows}`);

    if (!APPLY) {
      await conn.rollback();
      log("\n>>> CHẠY THỬ XONG — đã hoàn tác, database không đổi.");
      return;
    }
    await conn.commit();
    log("\n>>> Đã lưu phần dữ liệu.");

    // ---------- 8. Cấu trúc ----------
    section("8. Cấu trúc bảng");
    const ddl = async (label, cond, sql) => {
      if (await cond()) { log(`  = ${label} (đã có)`); return; }
      await conn.query(sql);
      log(`  + ${label}`);
    };
    await ddl("brands.name UNIQUE", () => indexExists(conn, "brands", "uq_brand_name"),
      "ALTER TABLE brands ADD UNIQUE KEY uq_brand_name (name)");
    await ddl("categories.name UNIQUE", () => indexExists(conn, "categories", "uq_category_name"),
      "ALTER TABLE categories ADD UNIQUE KEY uq_category_name (name)");
    await ddl("Bỏ cột invoices.note (đã gộp vào invoice_note)", async () => !(await columnExists(conn, "invoices", "note")),
      "ALTER TABLE invoices DROP COLUMN note");
    await ddl("Bỏ cột customers.total_spent/order_count (luôn tính từ hóa đơn)", async () => !(await columnExists(conn, "customers", "total_spent")),
      "ALTER TABLE customers DROP COLUMN total_spent, DROP COLUMN order_count");
    await ddl("customers.phone cho phép trống (khách lẻ không SĐT)",
      async () => {
        const [r] = await conn.query("SELECT IS_NULLABLE n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='customers' AND COLUMN_NAME='phone'");
        return r[0]?.n === "YES";
      },
      "ALTER TABLE customers MODIFY phone VARCHAR(20) NULL");
    await ddl("Khóa ngoại invoices.customer_id -> customers", () => fkExists(conn, "invoices", "fk_invoices_customer"),
      "ALTER TABLE invoices ADD CONSTRAINT fk_invoices_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL");
    await ddl("Index invoices.created_at (thống kê theo ngày)", () => indexExists(conn, "invoices", "idx_invoices_created_at"),
      "ALTER TABLE invoices ADD KEY idx_invoices_created_at (created_at)");
    await ddl("Index invoice_details.product_sku", () => indexExists(conn, "invoice_details", "idx_details_sku"),
      "ALTER TABLE invoice_details ADD KEY idx_details_sku (product_sku)");

    log("\n>>> HOÀN TẤT GIAI ĐOẠN 1.");
  } catch (err) {
    try { await conn.rollback(); } catch {}
    console.error("\n!!! LỖI — đã hoàn tác phần dữ liệu:", err.message);
    process.exitCode = 1;
  } finally {
    conn.release();
    setTimeout(() => process.exit(), 100);
  }
}

main();
