// Kiểm tra file mẫu + đọc file đã điền (module thật src/js/excel/product-excel-template.js, SheetJS bản vendored)
// node excel-template-test.mjs <srcDir> <outDir>
import assert from "node:assert";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [SRC, OUT] = process.argv.slice(2);
const require = createRequire(import.meta.url);
globalThis.XLSX = require(path.join(SRC, "vendor", "xlsx.full.min.js"));
XLSX.set_fs(require("fs")); // Node: SheetJS cần được đưa fs để ghi file
const T = await import(pathToFileURL(path.join(SRC, "js", "excel", "product-excel-template.js")).href);

let failed = 0;
const run = async (name, fn) => {
  try { await fn(); console.log("PASS", name); }
  catch (e) { failed++; console.log("FAIL", name, "\n   ", e.message); }
};
const roundTrip = (wb) => XLSX.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { type: "buffer" });
const xmlOf = (wb, name) => {
  const zip = XLSX.CFB.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { type: "buffer" });
  const i = zip.FullPaths.indexOf("Root Entry/" + name);
  return i < 0 ? "" : Buffer.from(zip.FileIndex[i].content).toString("utf8");
};
const HEADERS = ["Mã SKU", "Tên sản phẩm (*)", "S/N (cách nhau dấu phẩy)", "Loại linh kiện", "Hãng", "Tình trạng",
  "Tồn kho", "Giá vốn", "Giá thợ", "Giá lẻ", "Bảo hành", "Ghi chú", "Nhà cung cấp"];
const OLD_HEADERS = ["Mã SKU", "Tên sản phẩm", "S/N (Cách nhau dấu phẩy)", "Loại linh kiện", "Hãng", "Tình trạng",
  "Tồn kho", "Giá vốn", "Giá thợ", "Giá lẻ", "Bảo hành", "Ghi chú"];

const lists = { categories: [{ name: "RAM", prefix: "RAM" }, { name: "CPU", prefix: "CPU" }, { name: "RAM" }],
  brands: [{ name: "Kingston" }, { name: "Asus" }], suppliers: null };
const tpl = T.buildProductTemplate(lists);
XLSX.writeFile(tpl, path.join(OUT, "File_Mau_Nhap_Linh_Kien.xlsx"));
const back = roundTrip(tpl);

await run("file mẫu: 4 sheet, sheet nhập đứng đầu", () => {
  assert.deepStrictEqual(back.SheetNames, ["Nhap_Linh_Kien", "Huong_Dan", "Vi_Du", "Danh_Sach"]);
});
await run("sheet nhập: dòng 1 hướng dẫn nhanh, dòng 2 đủ 13 tiêu đề, cột M là Nhà cung cấp", () => {
  const rows = XLSX.utils.sheet_to_json(back.Sheets.Nhap_Linh_Kien, { header: 1 });
  assert.match(rows[0][0], /^Điền từ dòng 3/);
  assert.deepStrictEqual(rows[1], HEADERS);
  assert.ok(rows.slice(2).every((r) => r.every((v) => v == null)), "sheet nhập không được có dòng dữ liệu sẵn");
});
await run("ô tiêu đề nào cũng có ghi chú hướng dẫn (ẩn, rê chuột mới hiện)", () => {
  const ws = back.Sheets.Nhap_Linh_Kien;
  HEADERS.forEach((h, i) => {
    const c = ws[XLSX.utils.encode_cell({ r: 1, c: i })];
    assert.ok(c.c && /Để trống: /.test(c.c[0].t), `thiếu ghi chú ở cột ${h}`);
  });
  assert.match(ws.K2.c[0].t, /Mới 24 tháng, Like New 12 tháng, Cũ 1 tháng/);
  assert.match(xmlOf(tpl, "xl/drawings/vmlDrawing1.vml"), /visibility:hidden/);
});
await run("cột Mã SKU, S/N để sẵn định dạng chữ (Text) tới dòng 1002", () => {
  const xml = xmlOf(tpl, "xl/worksheets/sheet1.xml");
  const styles = xmlOf(tpl, "xl/styles.xml");
  const textXf = [...styles.match(/<cellXfs[\s\S]*?<\/cellXfs>/)[0].matchAll(/<xf [^>]*>/g)].findIndex((m) => /numFmtId="49"/.test(m[0]));
  assert.ok(textXf > 0, "không có kiểu chữ @");
  for (const ref of ["A3", "C3", "A1002", "C1002"]) assert.match(xml, new RegExp(`<c r="${ref}" s="${textXf}"`), ref);
  assert.doesNotMatch(xml, /<c r="B3"/, "cột khác không cần ô dựng sẵn");
  assert.doesNotMatch(xml, /<c r="A1003"/);
});
await run("sheet Huong_Dan: đủ cách làm + 13 cột, có mặc định và ví dụ", () => {
  const text = XLSX.utils.sheet_to_json(back.Sheets.Huong_Dan, { header: 1 }).map((r) => r[0] || "").join("\n");
  for (const s of ["CÁCH LÀM", "Tồn kho được cộng thêm; ô nào có điền thì cập nhật", "S/N đã có trong máy sẽ bị bỏ qua",
    "chưa nhập gì cả", "Cột M: Nhà cung cấp", "Cột B: Tên sản phẩm (*) — BẮT BUỘC", "Ví dụ: 1.250.000", "Ví dụ: RAM-0001"]) {
    assert.ok(text.includes(s), `thiếu: ${s}`);
  }
  assert.strictEqual((text.match(/^Cột [A-M]: /gm) || []).length, 13);
});
await run("sheet Vi_Du: 4 dòng mẫu đủ 13 cột + giải thích, giá định dạng #,##0", () => {
  const ws = back.Sheets.Vi_Du;
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
  assert.deepStrictEqual(rows[1], [...HEADERS, "Giải thích"]);
  assert.strictEqual(rows.length, 6);
  assert.strictEqual(ws.H3.v, 450000);
  assert.strictEqual(ws.H3.w, "450,000");
  assert.ok(rows.slice(2).every((r) => typeof r[13] === "string" && r[13].length > 20));
});
await run("sheet Danh_Sach: loại / hãng sắp xếp, bỏ trùng; NCC không tải được thì ghi rõ", () => {
  const rows = XLSX.utils.sheet_to_json(back.Sheets.Danh_Sach, { header: 1, defval: null });
  assert.deepStrictEqual(rows[1], ["Loại linh kiện đang có", "Hãng đang có", "Nhà cung cấp đang có", "Tình trạng (chọn 1)", "Bảo hành (ví dụ)"]);
  assert.deepStrictEqual(rows.slice(2).map((r) => r[0]).filter(Boolean), ["CPU", "RAM"]);
  assert.deepStrictEqual(rows.slice(2).map((r) => r[1]).filter(Boolean), ["Asus", "Kingston"]);
  assert.match(rows[2][2], /không tải được/);
  assert.deepStrictEqual(rows.slice(2, 5).map((r) => r[3]), ["Mới 100%", "Like New 99%", "Hàng Cũ (2nd)"]);
});
await run("Danh_Sach khi danh sách rỗng ghi (chưa có)", () => {
  const wb = roundTrip(T.buildProductTemplate({ categories: [], brands: [], suppliers: [] }));
  const rows = XLSX.utils.sheet_to_json(wb.Sheets.Danh_Sach, { header: 1, defval: null });
  assert.deepStrictEqual(rows[2].slice(0, 3), ["(chưa có)", "(chưa có)", "(chưa có)"]);
});

// ---------- Đọc file đã điền ----------
await run("file mẫu chưa điền: 0 dòng, không lỗi", () => {
  const r = T.readProductRows(back);
  assert.strictEqual(r.sheetName, "Nhap_Linh_Kien");
  assert.deepStrictEqual([r.products.length, r.skippedRows, r.ignoredColumns, r.error], [0, [], [], undefined]);
});

// Điền vào file mẫu như người dùng (ghi đè lên ô dựng sẵn), giữ nguyên các sheet khác
const filled = roundTrip(tpl);
XLSX.utils.sheet_add_aoa(filled.Sheets.Nhap_Linh_Kien, [
  ["", "RAM Kingston 8GB", "SN-1, SN-2\nSN-3", "RAM", "Kingston", "Mới 100%", "", 450000, 500000, 550000, "", "ghi chú", "NCC Mới"],
  ["  TST-001 ", "SSD cũ", null, null, null, null, 2, "1.250.000", null, null, 12, null, null],
  [null, null, null, "CPU", null, null, 5],          // có dữ liệu nhưng thiếu tên -> bỏ qua, báo lại
  [12345, 98765, 1234567890123, null, null, "cũ"],  // ô số: SKU / tên / S/N đọc thành chữ
], { origin: "A3" });
XLSX.writeFile(filled, path.join(OUT, "da_dien.xlsx"));
const filledBack = roundTrip(filled);

await run("đọc file mẫu đã điền: đúng cột, đúng số dòng Excel, ô trống = null", () => {
  const r = T.readProductRows(filledBack);
  assert.strictEqual(r.products.length, 3);
  assert.deepStrictEqual(r.skippedRows, [5]);
  const [a, b, c] = r.products;
  assert.strictEqual(a.row, 3);
  assert.ok(a.autoSku && /^EX-\d{6}-\d{4}-[A-Z0-9]{6}$/.test(a.sku), a.sku);
  assert.deepStrictEqual(a.serial_numbers, ["SN-1", "SN-2", "SN-3"]);
  assert.deepStrictEqual([a.category, a.brand, a.condition, a.stock, a.costPrice, a.dealerPrice, a.retailPrice, a.warranty, a.note, a.supplier],
    ["RAM", "Kingston", "Mới 100%", null, 450000, 500000, 550000, null, "ghi chú", "NCC Mới"]);
  assert.deepStrictEqual([b.row, b.sku, b.autoSku, b.stock, b.costPrice, b.warranty, b.supplier, b.serial_numbers],
    [4, "TST-001", false, 2, "1.250.000", 12, null, []]);
  assert.deepStrictEqual([c.row, c.sku, c.name, c.serial_numbers, c.condition], [6, "12345", "98765", ["1234567890123"], "cũ"]);
});

const sheetOf = (aoa, name = "Sheet1", origin) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, origin ? XLSX.utils.sheet_add_aoa(XLSX.utils.aoa_to_sheet([]), aoa, { origin }) : XLSX.utils.aoa_to_sheet(aoa), name);
  return roundTrip(wb);
};
await run("file theo mẫu CŨ (12 cột, sheet Mau_Nhap_Linh_Kien) vẫn đọc đúng", () => {
  const r = T.readProductRows(sheetOf([OLD_HEADERS, ["OLD-1", "VGA cũ", "", "VGA", "Asus", "Like New", 1, 1000, 2000, 3000, "3 Tháng", "x"]], "Mau_Nhap_Linh_Kien"));
  assert.strictEqual(r.sheetName, "Mau_Nhap_Linh_Kien");
  const p = r.products[0];
  assert.deepStrictEqual([p.row, p.sku, p.name, p.category, p.brand, p.condition, p.stock, p.retailPrice, p.warranty, p.note, p.supplier],
    [2, "OLD-1", "VGA cũ", "VGA", "Asus", "Like New", 1, 3000, "3 Tháng", "x", null]);
});
await run("đổi thứ tự cột / bớt cột: nhận theo tên tiêu đề; cột lạ báo lại", () => {
  const r = T.readProductRows(sheetOf([["Tên sản phẩm", "Giá bán", "Mã SKU", "Màu sắc", "NCC", "Số lượng"], ["Chuột", 150000, "M-1", "đen", "ABC", 4]]));
  const p = r.products[0];
  assert.deepStrictEqual([p.name, p.retailPrice, p.sku, p.supplier, p.stock, p.costPrice], ["Chuột", 150000, "M-1", "ABC", 4, null]);
  assert.deepStrictEqual(r.ignoredColumns, ["Màu sắc"]);
});
await run("tiêu đề tự đặt không nhận ra: đọc theo thứ tự cột của mẫu (như trước)", () => {
  const r = T.readProductRows(sheetOf([["Code", "Name", "Serial", "Type"], ["C-1", "Keyboard", "", "Phím"]]));
  const p = r.products[0];
  assert.deepStrictEqual([p.row, p.sku, p.name, p.category], [2, "C-1", "Keyboard", "Phím"]);
  assert.deepStrictEqual(r.ignoredColumns, []);
});
await run("bảng không bắt đầu từ A1: số dòng báo lỗi vẫn khớp Excel", () => {
  const r = T.readProductRows(sheetOf([["Tên sản phẩm", "Tồn kho"], ["Ổ cứng", 2], [null, 7]], "S", "C4"));
  assert.deepStrictEqual([r.products[0].row, r.products[0].name, r.products[0].stock, r.skippedRows], [5, "Ổ cứng", 2, [6]]);
});
await run("có sheet hướng dẫn đứng trước: vẫn đọc đúng sheet nhập", () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["hướng dẫn"]]), "Huong_Dan");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["x"], ["Tên sản phẩm (*)"], ["Tai nghe"]]), "Nhap_Linh_Kien");
  const r = T.readProductRows(roundTrip(wb));
  assert.deepStrictEqual([r.sheetName, r.products.map((p) => [p.row, p.name])], ["Nhap_Linh_Kien", [[3, "Tai nghe"]]]);
});
await run("chỉ có sheet hướng dẫn / sheet trống: báo lỗi rõ", () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["a"]]), "Huong_Dan");
  assert.match(T.readProductRows(roundTrip(wb)).error, /không có sheet dữ liệu/);
  const wb2 = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([]), "Trong");
  assert.match(T.readProductRows(wb2).error, /trống/);
});

console.log(failed ? `\n${failed} test FAIL` : "\nTất cả PASS");
process.exitCode = failed ? 1 : 0;
