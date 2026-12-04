// Bổ sung HÃNG cho sản phẩm: đoán từ tên (VD "Case đồng bộ Dell H61" -> Dell).
// - Sản phẩm chưa có hãng: điền hãng đoán được.
// - Sản phẩm ghi nhầm hãng (tên ghi rõ hãng khác, hãng đang lưu không có trong tên): sửa theo tên.
// Chạy: node backend/migrations/003_bo_sung_hang.js [--apply]
const db = require("../config/db");
const { detectBrand } = require("../services/brand");
const APPLY = process.argv.includes("--apply");

const norm = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase();

(async () => {
  const conn = await db.getConnection();
  console.log(APPLY ? ">>> CHẾ ĐỘ THỰC HIỆN (--apply)\n" : ">>> CHẾ ĐỘ XEM TRƯỚC (thêm --apply để thực hiện)\n");
  try {
    await conn.beginTransaction();
    const [b] = await conn.query("SELECT name FROM brands");
    const brands = b.map((x) => x.name);
    const [products] = await conn.query("SELECT id, name, category, brand FROM products");

    const fills = [];
    const fixes = [];
    for (const p of products) {
      const guess = detectBrand(p.name, p.category, brands);
      if (!guess) continue;
      const current = String(p.brand || "").trim();
      if (!current) {
        fills.push({ ...p, guess });
      } else if (current !== guess && brands.includes(guess) && !norm(p.name).includes(norm(current))) {
        // Chỉ sửa khi tên ghi đúng tên hãng (không phải đoán qua tên dòng máy)
        if (norm(p.name).includes(norm(guess))) fixes.push({ ...p, guess });
      }
    }

    console.log(`=== 1. Điền hãng cho ${fills.length} sản phẩm chưa có hãng ===`);
    fills.forEach((p) => console.log(`  + ${p.name.slice(0, 60).padEnd(60)} -> ${p.guess}`));
    console.log(`\n=== 2. Sửa ${fixes.length} sản phẩm ghi nhầm hãng ===`);
    fixes.forEach((p) => console.log(`  ~ ${p.name.slice(0, 50).padEnd(50)} ${p.brand} -> ${p.guess}`));

    const newBrands = [...new Set([...fills, ...fixes].map((p) => p.guess))].filter((g) => !brands.includes(g));
    console.log(`\n=== 3. Thêm ${newBrands.length} hãng mới vào danh sách: ${newBrands.join(", ") || "(không)"} ===`);

    for (const p of [...fills, ...fixes]) {
      await conn.query("UPDATE products SET brand = ? WHERE id = ?", [p.guess, p.id]);
    }
    for (const n of newBrands) await conn.query("INSERT IGNORE INTO brands (name) VALUES (?)", [n]);

    const [[left]] = await conn.query("SELECT COUNT(*) n FROM products WHERE brand IS NULL OR brand = ''");
    console.log(`\nCòn ${left.n} sản phẩm không ghi hãng trong tên (để trống).`);

    if (APPLY) {
      await conn.commit();
      console.log("\n>>> ĐÃ LƯU.");
    } else {
      await conn.rollback();
      console.log("\n>>> Chưa thay đổi gì. Thêm --apply để thực hiện.");
    }
  } catch (err) {
    await conn.rollback();
    console.error("\n!!! LỖI:", err.message);
    process.exitCode = 1;
  } finally {
    conn.release();
    process.exit();
  }
})();
