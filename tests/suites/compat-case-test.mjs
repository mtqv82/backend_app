// Báo giá: món ghi loại "Ram" (chữ thường, nhập Excel) phải vào ô RAM và được kiểm tra tương thích như "RAM"
import { pathToFileURL } from "url";
import path from "path";
const SRC = process.argv[2];
const C = await import(pathToFileURL(path.join(SRC, "js", "quote", "compat.js")).href);
let fail = 0;
const check = (name, ok, info) => { if (!ok) fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "\n      " + JSON.stringify(info)}`); };

const ram3 = { name: "Ram 4gb ddr3 Cũ", category: "Ram" };
const ram4 = { name: "Ram 8gb ddr4 2666", category: "RAM" };
const slotRam = C.slotOf("ram");
check("Ô RAM nhận cả loại 'Ram', 'RAM', ' ram  '", ["Ram", "RAM", " ram  "].every((c) => C.slotHasCategory(slotRam, c)));
check("Ô RAM không nhận loại khác", !C.slotHasCategory(slotRam, "CPU") && !C.slotHasCategory(slotRam, "Ram laptop?"));
check("Ô 'Món khác' nhận mọi món", C.slotHasCategory(C.slotOf("other"), "Ram") && C.slotHasCategory(null, "bất kỳ"));
const spec = C.detectSpec(ram3);
check("Đọc được thông số món loại 'Ram': DDR3 4GB", spec.kind === "ram" && spec.type === 3 && spec.size === 4, spec);
check("Tìm hàng chung rồi chọn món 'Ram' -> vào ô RAM", C.slotForCategory("Ram") === "ram", C.slotForCategory("Ram"));
check("Loại 'Case' -> ô Vỏ case; 'Màn Hình' -> ô Màn hình; 'vga' -> ô VGA",
  C.slotForCategory("Case") === "case" && C.slotForCategory("Màn Hình") === "monitor" && C.slotForCategory("vga") === "vga");
check("Loại lạ vẫn vào Món khác", C.slotForCategory("Bàn") === "other" && C.slotForCategory("") === "other");

const build = (main, extra = []) => [{ slot: "main", name: main, category: "mainboard", qty: 1 }, ...extra];
const h61 = build("Main Giga H61 cũ");
const h610 = build("Main Giga H610 M-K D4");
check("Main H61 (DDR3) + RAM DDR3 loại 'Ram' -> hợp", C.incompatReason({ ...ram3, slot: "ram" }, h61, null) === null,
  C.incompatReason({ ...ram3, slot: "ram" }, h61, null));
const r = C.incompatReason({ ...ram3, slot: "ram" }, h610, null);
check("Main H610 D4 + RAM DDR3 loại 'Ram' -> không hợp, có lý do", r?.hard === true && /DDR4/.test(r.text) && /DDR3/.test(r.text), r);
check("Main H610 D4 + RAM DDR4 -> hợp", C.incompatReason({ ...ram4, slot: "ram" }, h610, null) === null);
const mixed = C.checkBuild([...h61, { ...ram3, qty: 1 }, { name: "Ram 8gb ddr4", category: "ram", qty: 1 }]);
check("Cấu hình có 'Ram' DDR3 + 'ram' DDR4 -> báo trộn loại RAM", mixed.checks.some((c) => c.level === "err" && /trộn/.test(c.text)), mixed.checks);
const fans = C.checkBuild([{ name: "i5 12400F", category: "CPU", qty: 1 }, { name: "Fan led 12cm", category: "FAN LED", qty: 3 }]);
const fans0 = C.checkBuild([{ name: "i5 12400F", category: "CPU", qty: 1 }]);
check("Fan ghi 'FAN LED' vẫn tính vào công suất", fans.power.est === fans0.power.est + 12, { a: fans.power, b: fans0.power });
console.log(`\n${fail ? fail + " FAIL" : "ALL PASS"}`);
process.exit(fail ? 1 : 0);
