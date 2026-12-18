// Danh sách font dùng cho phụ đề: font cài sẵn của Windows (C:\Windows\Fonts) + font người dùng bỏ thêm vào <thư mục video>\fonts
// (vd Anton-Regular.ttf, GreatVibes-Regular.ttf). Đọc TÊN HỌ FONT thật trong file (bảng 'name' của TTF / OTF) để phụ đề (ASS / libass)
// tìm đúng font; gom các file cùng họ (thường / đậm / nghiêng) để chép đủ vào thư mục tạm khi xuất.
const fs = require("fs");
const path = require("path");

const SYSTEM_DIR = process.env.QV_FONTS_DIR || "C:\\Windows\\Fonts";
// Font hay dùng làm phụ đề (có tiếng Việt), hiện lên đầu danh sách nếu máy có
const RECOMMENDED = ["Arial", "Tahoma", "Verdana", "Segoe UI", "Bahnschrift", "Impact", "Comic Sans MS", "Trebuchet MS", "Georgia", "Segoe Script", "Segoe Print", "Calibri", "Times New Roman"];
const MAX_FONT_BYTES = 16 * 1024 * 1024;

/** Tên họ font (nameID 16, không có thì 1) đọc từ bảng 'name'; null nếu không đọc được. Chỉ đọc đúng phần cần, không nạp cả file. */
function familyOf(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) < 12) return null;
    const tag = head.toString("latin1", 0, 4);
    if (!["\x00\x01\x00\x00", "OTTO", "true"].includes(tag)) return null; // .ttc / .woff... bỏ qua
    const n = head.readUInt16BE(4);
    const dir = Buffer.alloc(16 * n);
    fs.readSync(fd, dir, 0, dir.length, 12);
    let off = 0;
    let len = 0;
    for (let i = 0; i < n; i++) {
      if (dir.toString("latin1", i * 16, i * 16 + 4) === "name") {
        off = dir.readUInt32BE(i * 16 + 8);
        len = dir.readUInt32BE(i * 16 + 12);
        break;
      }
    }
    if (!off || len < 6 || len > 1024 * 1024) return null;
    const t = Buffer.alloc(len);
    fs.readSync(fd, t, 0, len, off);
    const count = t.readUInt16BE(2);
    const strOff = t.readUInt16BE(4);
    const found = {};
    for (let i = 0; i < count; i++) {
      const r = 6 + i * 12;
      if (r + 12 > t.length) break;
      const platform = t.readUInt16BE(r);
      const id = t.readUInt16BE(r + 6);
      if (id !== 1 && id !== 16) continue;
      const l = t.readUInt16BE(r + 8);
      const o = strOff + t.readUInt16BE(r + 10);
      if (o + l > t.length) continue;
      const raw = t.subarray(o, o + l);
      let s = "";
      if (platform === 3 || platform === 0) {
        for (let k = 0; k + 1 < raw.length; k += 2) s += String.fromCharCode(raw.readUInt16BE(k));
      } else s = raw.toString("latin1");
      s = s.trim();
      if (!s) continue;
      // ưu tiên bản Windows (platform 3), rồi tới Mac
      if (!found[id] || platform === 3) found[id] = s;
    }
    return found[16] || found[1] || null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

let cache = { key: "", families: null };

/**
 * Các họ font dùng được: [{ name, files: [đường dẫn], custom }]. customDir = thư mục font người dùng (có thể chưa tồn tại).
 * Nhớ kết quả theo (thư mục + giờ sửa) nên gọi nhiều lần không quét lại.
 */
function list(customDir) {
  const dirs = [
    { dir: SYSTEM_DIR, custom: false },
    { dir: customDir, custom: true },
  ].filter((d) => d.dir && fs.existsSync(d.dir));
  const key = dirs.map((d) => `${d.dir}|${fs.statSync(d.dir).mtimeMs}`).join(";");
  if (cache.families && cache.key === key) return cache.families;
  const map = new Map();
  for (const { dir, custom } of dirs) {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(ttf|otf)$/i.test(f)) continue;
      const file = path.join(dir, f);
      try {
        if (fs.statSync(file).size > MAX_FONT_BYTES) continue;
      } catch {
        continue;
      }
      const name = familyOf(file);
      if (!name) continue;
      const cur = map.get(name) || { name, files: [], custom: false };
      cur.files.push(file);
      cur.custom = cur.custom || custom;
      map.set(name, cur);
    }
  }
  const all = [...map.values()];
  const rank = (n) => {
    const i = RECOMMENDED.indexOf(n);
    return i < 0 ? 999 : i;
  };
  all.sort((a, b) => Number(b.custom) - Number(a.custom) || rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  cache = { key, families: all };
  return all;
}

/** Các file của 1 họ font (để chép vào thư mục tạm khi xuất); [] nếu máy không có */
const filesOf = (name, customDir) => list(customDir).find((f) => f.name === name)?.files || [];

module.exports = { list, filesOf, familyOf, RECOMMENDED };
