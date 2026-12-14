const db = require("../config/db");
const { logMovement } = require("../services/stock");
const { detectBrandFromDb } = require("../services/brand");
const { defaultWarranty } = require("../services/warranty-default");
const { findOrCreateSupplier } = require("../services/supplier");

// Lấy danh sách sản phẩm
exports.getProducts = async (req, res) => {
  try {
    const query = `
      SELECT p.*, s.name AS supplier_name, GROUP_CONCAT(ps.serial_number SEPARATOR ', ') AS serial_numbers 
      FROM products p 
      LEFT JOIN suppliers s ON s.id = p.supplier_id
      LEFT JOIN product_serials ps ON p.sku = ps.product_sku AND ps.status = 'IN_STOCK'
      GROUP BY p.id 
      ORDER BY p.id DESC
    `;
    const [rows] = await db.query(query);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Thêm sản phẩm mới (Dùng Transaction)
// Thêm sản phẩm mới (Dùng Transaction)
exports.addProduct = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const {
      sku,
      name,
      category,
      condition,
      sn,
      serial_numbers,
      costPrice,
      dealerPrice,
      retailPrice,
      warranty,
      note,
    } = req.body;

    let snArray = serial_numbers || [];

    // Sửa lỗi ở đây: Ép kiểu sn thành chuỗi trước khi dùng .split() để tránh sập Node.js
    if (!serial_numbers && sn) {
      snArray = String(sn)
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter((s) => s !== "");
    }

    let finalStock = parseInt(req.body.stock) || 0;
    if (snArray.length > 0) finalStock = snArray.length;

    // Bỏ trống hãng -> đoán từ tên (VD "Case đồng bộ Dell H61" -> Dell)
    const brand = String(req.body.brand || "").trim() || (await detectBrandFromDb(conn, name, category));
    const supplierId = await findOrCreateSupplier(conn, req.body.supplier);

    // 1. Lưu sản phẩm vào bảng products
    const [result] = await conn.query(
      `INSERT INTO products (sku, name, category, brand, supplier_id, item_condition, stock, cost_price, dealer_price, retail_price, warranty, note) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sku,
        name,
        category || "",
        brand || "",
        supplierId,
        condition || "Mới 100%",
        finalStock,
        costPrice ? costPrice.toString().replace(/\D/g, "") : 0,
        dealerPrice ? dealerPrice.toString().replace(/\D/g, "") : 0,
        retailPrice ? retailPrice.toString().replace(/\D/g, "") : 0,
        String(warranty || "").trim() || defaultWarranty(condition || "Mới 100%"),
        note || "",
      ],
    );

    await logMovement(conn, { sku, change: finalStock, type: "CREATE", note: "Thêm sản phẩm mới" });

    // 2. TỰ ĐỘNG LƯU THƯƠNG HIỆU MỚI (Nếu có nhập Hãng)
    if (brand && brand.trim() !== "") {
      await conn.query("INSERT IGNORE INTO brands (name) VALUES (?)", [
        brand.trim(),
      ]);
    }

    // 3. Lưu Serial Numbers (nếu có)
    if (snArray.length > 0) {
      for (let serial of snArray) {
        await conn.query(
          `INSERT INTO product_serials (product_sku, serial_number, status) VALUES (?, ?, 'IN_STOCK')`,
          [sku, serial],
        );
      }
    }

    await conn.commit();
    require("../services/notify").activity(req, {
      type: "san-pham",
      title: `Thêm sản phẩm: ${name}`,
      body: `Mã: ${sku} · Tồn: ${finalStock}${retailPrice ? ` · Giá lẻ: ${Number(String(retailPrice).replace(/\D/g, "")).toLocaleString("vi-VN")}đ` : ""}`,
      link: "page-inventory",
    });
    res.json({ id: result.insertId, message: "Đã thêm sản phẩm thành công" });
  } catch (err) {
    await conn.rollback();
    console.error("LỖI THÊM SẢN PHẨM:", err.message);

    // Tuyệt chiêu: Dịch lỗi khô khan của MySQL thành câu chữ thân thiện cho nhân viên
    if (err.code === "ER_DUP_ENTRY") {
      if (err.message.includes("serial")) {
        return res.status(400).json({
          error:
            "Lỗi: Một trong các mã Serial (S/N) này đã tồn tại trong hệ thống!",
        });
      }
      if (err.message.includes("sku")) {
        return res
          .status(400)
          .json({ error: "Lỗi: Mã SKU này đã bị trùng với sản phẩm khác!" });
      }
    }

    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};
// Cập nhật sản phẩm
exports.updateProduct = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[before]] = await conn.query("SELECT sku, stock FROM products WHERE id=? FOR UPDATE", [req.params.id]);
    if (!before) throw new Error("Không tìm thấy sản phẩm");
    const {
      sku,
      name,
      category,
      brand,
      condition,
      stock,
      costPrice,
      dealerPrice,
      retailPrice,
      warranty,
      note,
    } = req.body;
    await conn.query(
      `UPDATE products 
       SET sku=?, name=?, category=?, brand=?, item_condition=?, stock=?, cost_price=?, dealer_price=?, retail_price=?, warranty=?, note=? 
       WHERE id=?`,
      [
        sku,
        name,
        category,
        brand,
        condition,
        stock,
        costPrice ? costPrice.toString().replace(/\D/g, "") : 0,
        dealerPrice ? dealerPrice.toString().replace(/\D/g, "") : 0,
        retailPrice ? retailPrice.toString().replace(/\D/g, "") : 0,
        warranty,
        note,
        req.params.id,
      ],
    );
    if (sku && sku !== before.sku) {
      await conn.query("UPDATE stock_movements SET product_sku=? WHERE product_sku=?", [sku, before.sku]);
    }
    await logMovement(conn, {
      sku: sku || before.sku, change: (parseInt(stock) || 0) - Number(before.stock), type: "ADJUST", note: "Sửa tồn kho",
    });
    await conn.commit();
    res.json({ message: "Đã cập nhật thông tin sản phẩm" });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

// Xóa sản phẩm
exports.deleteProduct = async (req, res) => {
  try {
    await db.query("DELETE FROM products WHERE id=?", [req.params.id]);
    res.json({ message: "Đã xóa sản phẩm" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Cập nhật nhanh Tên sản phẩm (Inline Edit)
// Cập nhật nhanh 1 ô bất kỳ (Inline Edit)
// Cập nhật nhanh 1 ô bất kỳ (Bao gồm cả Serial Numbers)
exports.updateProductField = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const { field, value } = req.body;
    // Thêm 'serial_numbers' vào danh sách cho phép
    const allowedFields = [
      "name",
      "category",
      "brand",
      "item_condition",
      "stock",
      "cost_price",
      "dealer_price",
      "retail_price",
      "warranty",
      "note",
      "serial_numbers",
      "supplier_name",
    ];

    if (!allowedFields.includes(field)) {
      return res.status(400).json({ error: "Cột không hợp lệ!" });
    }

    await conn.beginTransaction();
    const [[before]] = await conn.query("SELECT sku, stock FROM products WHERE id=? FOR UPDATE", [req.params.id]);
    if (!before) throw new Error("Không tìm thấy sản phẩm");

    // NẾU LÀ SỬA SERIAL NUMBERS (S/N)
    if (field === "serial_numbers") {
      // 1. Lấy SKU của sản phẩm hiện tại
      const [prod] = await conn.query("SELECT sku FROM products WHERE id=?", [
        req.params.id,
      ]);
      if (prod.length === 0) throw new Error("Không tìm thấy sản phẩm");
      const currentSku = prod[0].sku;

      // 2. Xóa Serial còn trong kho của SKU này (serial đã bán giữ lại để tra bảo hành)
      await conn.query("DELETE FROM product_serials WHERE product_sku=? AND status='IN_STOCK'", [
        currentSku,
      ]);

      // 3. Tách chuỗi S/N mới và thêm lại vào database
      let snArray = [];
      if (value && value.trim() !== "") {
        snArray = String(value)
          .split(/[\n,]+/)
          .map((s) => s.trim())
          .filter((s) => s !== "");
        for (let serial of snArray) {
          // Dùng INSERT IGNORE để tránh lỗi trùng lặp khi người dùng lỡ gõ 2 mã giống nhau
          await conn.query(
            `INSERT IGNORE INTO product_serials (product_sku, serial_number, status) VALUES (?, ?, 'IN_STOCK')`,
            [currentSku, serial],
          );
        }
      }

      // 4. Cập nhật lại số lượng Tồn kho (stock) dựa trên số lượng Serial mới (nếu có Serial)
      // Nếu không có Serial nào (nhập rỗng), giữ nguyên tồn kho hiện tại (không thay đổi)
      if (snArray.length > 0) {
        await conn.query("UPDATE products SET stock=? WHERE id=?", [
          snArray.length,
          req.params.id,
        ]);
      }
    }
    // NHÀ CUNG CẤP: nhập tên, chưa có thì tạo NCC mới, để trống = bỏ NCC
    else if (field === "supplier_name") {
      const supplierId = await findOrCreateSupplier(conn, value);
      await conn.query("UPDATE products SET supplier_id=? WHERE id=?", [supplierId, req.params.id]);
    }
    // NẾU LÀ SỬA CÁC CỘT THÔNG THƯỜNG KHÁC
    else {
      let finalValue = value;
      // Chỉ giữ lại số cho các cột giá/tồn kho
      if (
        ["cost_price", "dealer_price", "retail_price", "stock"].includes(field)
      ) {
        finalValue = value.toString().replace(/\D/g, "");
        if (finalValue === "") finalValue = 0; // Tránh lỗi SQL null
      }
      await conn.query(`UPDATE products SET ${field}=? WHERE id=?`, [
        finalValue,
        req.params.id,
      ]);
    }

    if (field === "stock" || field === "serial_numbers") {
      const [[after]] = await conn.query("SELECT stock FROM products WHERE id=?", [req.params.id]);
      await logMovement(conn, {
        sku: before.sku, change: Number(after.stock) - Number(before.stock), type: "ADJUST",
        note: field === "stock" ? "Sửa tồn kho" : "Sửa danh sách Serial",
      });
    }

    await conn.commit();
    res.json({ message: "Đã cập nhật thành công" });
  } catch (err) {
    await conn.rollback();
    console.error("LỖI CẬP NHẬT:", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};
// ---------- Đọc ô Excel ----------
const cellText = (v) => (v === undefined || v === null ? "" : String(v).trim());
// Bỏ dấu, chữ thường: "Hàng Cũ" -> "hang cu"
const plain = (s) =>
  cellText(s)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase();

// Tình trạng -> đúng 1 trong 3 giá trị giao diện dùng. Trống -> null, không hiểu -> undefined
function normalizeCondition(raw) {
  const s = plain(raw);
  if (!s) return null;
  if (s.includes("like")) return "Like New 99%";
  if (/(^|[^a-z])(cu|2nd|used)([^a-z]|$)/.test(s)) return "Hàng Cũ (2nd)";
  if (/(^|[^a-z])(moi|new)([^a-z]|$)|100/.test(s)) return "Mới 100%";
  return undefined;
}

// Số ghi kiểu 1250000 / "1250000" / "1.250.000" / "1,250,000". Trống -> null, sai -> NaN.
// round: ô số lẻ (VD giá tính bằng công thức) thì làm tròn; không có round thì số lẻ là sai.
function parseWholeNumber(v, max, round) {
  let n;
  if (typeof v === "number") n = round ? Math.round(v) : Number.isInteger(v) ? v : NaN;
  else {
    const s = cellText(v).toLowerCase().replace(/\s+/g, "").replace(/(vnđ|vnd|đ)$/, "");
    if (!s) return null;
    if (/^\d+$/.test(s)) n = Number(s);
    else if (/^\d{1,3}([.,]\d{3})+$/.test(s)) n = Number(s.replace(/[.,]/g, ""));
    else return NaN;
  }
  return Number.isFinite(n) && n >= 0 && n <= max ? n : NaN;
}

// Bảo hành: chỉ ghi số -> "N Tháng" (0 -> Không BH); chữ giữ nguyên. Trống -> null
function parseWarranty(v) {
  const s = cellText(v);
  if (!s) return null;
  if (typeof v === "number" || /^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 120) return NaN;
    return n === 0 ? "Không BH" : `${n} Tháng`;
  }
  return s;
}

/** Kiểm tra + chuẩn hóa 1 dòng Excel. Ô trống -> null (SP mới lấy mặc định, SP đã có giữ nguyên). */
function readImportRow(p, index) {
  const errors = [];
  const text = (v, label, max) => {
    const s = cellText(v);
    if (s.length > max) errors.push(`${label} dài quá ${max} ký tự`);
    return s || null;
  };
  const number = (v, label, max, hint, round = false) => {
    const n = parseWholeNumber(v, max, round);
    if (Number.isNaN(n)) errors.push(`${label} "${cellText(v)}" ${hint}`);
    return Number.isNaN(n) ? null : n;
  };
  const money = (v, label) => number(v, label, 1e12, "không phải số tiền (ghi 1250000 hoặc 1.250.000)", true);

  const condition = normalizeCondition(p.condition);
  if (condition === undefined) {
    errors.push(`Tình trạng "${cellText(p.condition)}" không rõ, ghi Mới 100% / Like New 99% / Hàng Cũ (2nd)`);
  }
  const warranty = parseWarranty(p.warranty);
  if (Number.isNaN(warranty)) errors.push(`Bảo hành "${cellText(p.warranty)}" không hợp lệ (VD: 12, 12 Tháng, 1 năm)`);

  const rawSerials = Array.isArray(p.serial_numbers) ? p.serial_numbers : String(p.serial_numbers ?? "").split(/[\n,;]+/);
  const serials = [...new Set(rawSerials.map(cellText).filter(Boolean))];
  const longSerial = serials.find((s) => s.length > 100);
  if (longSerial) errors.push(`S/N "${longSerial.slice(0, 30)}..." dài quá 100 ký tự`);

  const row = {
    row: Number(p.row) || index + 1,
    sku: text(p.sku, "Mã SKU", 50),
    autoSku: !!p.autoSku,
    name: text(p.name, "Tên sản phẩm", 255),
    category: text(p.category, "Loại linh kiện", 50),
    brand: text(p.brand, "Hãng", 100),
    supplier: text(p.supplier, "Nhà cung cấp", 150),
    condition: condition || null,
    stock: number(p.stock, "Tồn kho", 1e6, "không phải số nguyên"),
    costPrice: money(p.costPrice, "Giá vốn"),
    dealerPrice: money(p.dealerPrice, "Giá thợ"),
    retailPrice: money(p.retailPrice, "Giá lẻ"),
    warranty: Number.isNaN(warranty) ? null : warranty,
    note: cellText(p.note) || null,
    serials,
  };
  if (warranty && warranty.length > 100) errors.push("Bảo hành dài quá 100 ký tự");
  if (!row.sku) errors.push("thiếu Mã SKU");
  return { row, errors: errors.map((e) => `Dòng ${row.row}: ${e}`) };
}

// Tiền tố SKU cho danh mục mới: bỏ dấu, viết hoa, tối đa 4 ký tự
const categoryPrefix = (name) =>
  String(name)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "D")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase()
    .slice(0, 4) || "SP";

// Nhập hàng loạt từ Excel (file mẫu: src/js/excel/product-excel-template.js)
// - SKU chưa có: tạo sản phẩm mới, ô trống lấy mặc định (loại Khác, hãng đoán từ tên, Mới 100%, bảo hành theo tình trạng).
// - SKU đã có: cộng thêm tồn kho; ô nào có điền thì cập nhật, ô trống giữ nguyên.
// - Có S/N: tồn kho cộng theo số S/N thêm được; S/N đã có trong máy thì bỏ qua và báo lại.
// - Dòng nào sai (giá không phải số...) thì không nhập gì cả, trả về danh sách lỗi theo số dòng Excel.
exports.importExcel = async (req, res) => {
  const rows = [];
  const errors = [];
  (Array.isArray(req.body) ? req.body : []).forEach((p, i) => {
    if (!p || typeof p !== "object" || !cellText(p.name)) return; // dòng không có tên: bỏ qua
    const r = readImportRow(p, i);
    rows.push(r.row);
    errors.push(...r.errors);
  });
  if (errors.length) {
    return res.status(400).json({ error: `Chưa nhập gì: file có ${errors.length} lỗi, sửa rồi nhập lại.`, errors: errors.slice(0, 200) });
  }
  if (rows.length === 0) return res.status(400).json({ error: "Không có dòng nào có Tên sản phẩm để nhập." });

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    let created = 0;
    let updated = 0;
    const skippedSerials = [];

    // Loại / hãng gõ khác hoa thường, có / không dấu ("Ram", "asus") -> dùng đúng tên đang có ("RAM", "ASUS").
    // Ghi lệch tên thì danh mục chỉ có "RAM" mà sản phẩm lại là "Ram" (Báo giá từng không nhận ra món đó).
    const nameKey = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/\s+/g, " ").trim();
    const knownNames = async (table) => {
      const [list] = await conn.query(`SELECT name FROM ${table}`);
      return new Map(list.filter((r) => r.name).map((r) => [nameKey(r.name), r.name]));
    };
    const knownCats = await knownNames("categories");
    const knownBrands = await knownNames("brands");
    const sameAs = (known, value) => {
      if (!value) return value;
      const k = nameKey(value);
      if (!known.has(k)) known.set(k, value); // loại / hãng mới: các dòng sau gõ khác hoa thường cũng dùng chung 1 tên
      return known.get(k);
    };

    for (const p of rows) {
      // SKU do app tự sinh mà lỡ trùng -> đổi SKU khác, KHÔNG được đè lên sản phẩm có sẵn.
      // SKU do người dùng tự ghi trong Excel -> nếu đã có thì nhập thêm vào sản phẩm đó (cố ý).
      if (p.autoSku) {
        let candidate = p.sku;
        for (let i = 2; ; i++) {
          const [exists] = await conn.query("SELECT 1 FROM products WHERE sku = ?", [candidate]);
          if (exists.length === 0) break;
          candidate = `${p.sku}-${i}`;
        }
        p.sku = candidate;
      }

      const [[prev]] = await conn.query("SELECT id, sku FROM products WHERE sku = ? FOR UPDATE", [p.sku]);
      if (prev) p.sku = prev.sku; // gõ "tst-001" vẫn ghi thẻ kho / S/N theo đúng mã "TST-001"
      const supplierId = p.supplier ? await findOrCreateSupplier(conn, p.supplier) : null;
      const qty = p.serials.length ? 0 : p.stock ?? 0; // có S/N thì cộng theo số S/N thêm được (bên dưới)
      let category = sameAs(knownCats, p.category);
      let brand = sameAs(knownBrands, p.brand);

      if (prev) {
        await conn.query(
          `UPDATE products SET name = ?, category = COALESCE(?, category), brand = COALESCE(?, brand),
             supplier_id = COALESCE(?, supplier_id), item_condition = COALESCE(?, item_condition),
             cost_price = COALESCE(?, cost_price), dealer_price = COALESCE(?, dealer_price),
             retail_price = COALESCE(?, retail_price), warranty = COALESCE(?, warranty), note = COALESCE(?, note),
             stock = stock + ?
           WHERE id = ?`,
          [
            p.name, category, brand, supplierId, p.condition, p.costPrice, p.dealerPrice, p.retailPrice,
            p.warranty, p.note, qty, prev.id,
          ],
        );
        updated++;
      } else {
        category = category || sameAs(knownCats, "Khác");
        brand = sameAs(knownBrands, brand || (await detectBrandFromDb(conn, p.name, category)));
        const condition = p.condition || "Mới 100%";
        await conn.query(
          `INSERT INTO products (sku, name, category, brand, supplier_id, item_condition, stock, cost_price, dealer_price, retail_price, warranty, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            p.sku, p.name, category, brand || "", supplierId, condition, qty,
            p.costPrice ?? 0, p.dealerPrice ?? 0, p.retailPrice ?? 0,
            p.warranty || defaultWarranty(condition), p.note || "",
          ],
        );
        created++;
      }

      // S/N đã có trong máy (kể cả đã bán) -> bỏ qua, không cộng tồn kho
      let added = 0;
      for (const sn of p.serials) {
        const [r] = await conn.query(
          "INSERT IGNORE INTO product_serials (product_sku, serial_number, status) VALUES (?, ?, 'IN_STOCK')",
          [p.sku, sn],
        );
        if (r.affectedRows) added++;
        else skippedSerials.push(`${sn} (dòng ${p.row})`);
      }
      if (added) await conn.query("UPDATE products SET stock = stock + ? WHERE sku = ?", [added, p.sku]);

      await logMovement(conn, {
        sku: p.sku,
        change: p.serials.length ? added : qty,
        type: "IMPORT",
        note: prev ? "Nhập Excel (cộng thêm)" : "Nhập Excel (sản phẩm mới)",
      });

      // Hãng / loại mới -> thêm vào danh sách để hiện ở bộ lọc và ô chọn
      if (brand) await conn.query("INSERT IGNORE INTO brands (name) VALUES (?)", [brand]);
      if (category) {
        await conn.query("INSERT IGNORE INTO categories (name, prefix) VALUES (?, ?)", [category, categoryPrefix(category)]);
      }
    }

    await conn.commit();
    const parts = [];
    if (created) parts.push(`${created} sản phẩm mới`);
    if (updated) parts.push(`${updated} dòng nhập thêm vào sản phẩm đã có`);
    res.json({ message: `Đã nhập ${rows.length} dòng: ${parts.join(", ")}.`, created, updated, skippedSerials });
  } catch (err) {
    await conn.rollback();
    console.error("LỖI NHẬP EXCEL:", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};
