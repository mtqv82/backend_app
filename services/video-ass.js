// Tạo file phụ đề ASS (FFmpeg vẽ bằng bộ lọc `ass` / libass) từ các dòng chữ + kiểu chữ của màn "Phụ đề".
// Hàm thuần (không đụng đĩa / mạng) để test dễ. Kích thước chữ tính theo cạnh NGẮN của khung hình (size 43 = 43 điểm trên khung 1080).
// Chữ dạng "nhưng mà chưa *phải* là kiếm": phần giữa 2 dấu * dùng Font 2 (từ được nhấn), còn lại Font 1.

const DEFAULT_STYLE = {
  pos: "bottom", // top | center | bottom
  margin: 12, // % chiều cao khung, cách mép (top / bottom)
  f1: { font: "Arial", size: 43, color: "#ffffff", bold: true, italic: false, upper: false, outline: 3, outlineColor: "#000000" },
  f2: { font: "Arial", size: 50, color: "#ffd400", bold: true, italic: false, upper: false, outline: 3, outlineColor: "#000000" },
};

const clampN = (v, a, b, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(b, Math.max(a, n)) : d;
};
const hex = (v, d) => (/^#[0-9a-f]{6}$/i.test(String(v)) ? String(v).toLowerCase() : d);

/** Kiểu chữ người dùng gửi -> kiểu đã kiểm tra (giá trị lạ về mặc định) */
function normStyle(s) {
  const x = s && typeof s === "object" ? s : {};
  const one = (f, d) => {
    const o = f && typeof f === "object" ? f : {};
    return {
      font: String(o.font || d.font).slice(0, 80),
      size: clampN(o.size, 12, 140, d.size),
      color: hex(o.color, d.color),
      bold: o.bold === undefined ? d.bold : !!o.bold,
      italic: o.italic === undefined ? d.italic : !!o.italic,
      upper: o.upper === undefined ? d.upper : !!o.upper,
      outline: clampN(o.outline, 0, 12, d.outline),
      outlineColor: hex(o.outlineColor, d.outlineColor),
    };
  };
  return {
    pos: ["top", "center", "bottom"].includes(x.pos) ? x.pos : DEFAULT_STYLE.pos,
    margin: clampN(x.margin, 0, 40, DEFAULT_STYLE.margin),
    f1: one(x.f1, DEFAULT_STYLE.f1),
    f2: one(x.f2, DEFAULT_STYLE.f2),
  };
}

/** "#rrggbb" -> "&H00BBGGRR" (thứ tự màu của ASS) */
const assColor = (h) => `&H00${h.slice(5, 7)}${h.slice(3, 5)}${h.slice(1, 3)}`.toUpperCase();

/** giây -> "H:MM:SS.cc" */
function assTime(t) {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

/** Bỏ ký tự làm hỏng cú pháp ASS: { } \ ; xuống dòng -> \N */
const clean = (t) => String(t).replace(/[{}\\]/g, "").replace(/\r/g, "").replace(/\n/g, "\\N");

/** Tách "a *b c* d" -> [{ t: "a ", f2: false }, { t: "b c", f2: true }, { t: " d", f2: false }]. Dấu * lẻ thì phần cuối coi như đã đóng. */
function splitMarks(text) {
  const parts = [];
  String(text)
    .split("*")
    .forEach((seg, i) => seg && parts.push({ t: seg, f2: i % 2 === 1 }));
  return parts;
}

/** Hệ số đổi "điểm chữ" (em) -> cỡ chữ của ASS (tính theo chiều cao dòng chữ, lớn hơn em khoảng 12%) */
const ASS_EM = 1.12;

/**
 * Nội dung file .ass.
 * lines: [{ start, end, text }] (giây, theo giờ VIDEO XUẤT RA); W x H: kích thước video xuất ra.
 */
function buildAss(lines, style, W, H) {
  const st = normStyle(style);
  const short = Math.min(W, H);
  const k = short / 1080;
  const sty = (name, f) =>
    [
      name,
      f.font,
      Math.round(f.size * k * ASS_EM),
      assColor(f.color),
      assColor(f.color),
      assColor(f.outlineColor),
      "&H80000000",
      f.bold ? -1 : 0,
      f.italic ? -1 : 0,
      0,
      0,
      100,
      100,
      0,
      0,
      1,
      +(f.outline * k).toFixed(1),
      0,
      st.pos === "top" ? 8 : st.pos === "center" ? 5 : 2,
      Math.round(W * 0.06),
      Math.round(W * 0.06),
      st.pos === "center" ? 0 : Math.round((st.margin / 100) * H),
      1,
    ].join(",");
  const out = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: ${sty("F1", st.f1)}`,
    `Style: ${sty("F2", st.f2)}`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  for (const ln of lines) {
    if (!(ln.end > ln.start)) continue;
    const text = splitMarks(ln.text)
      .map((p) => {
        const f = p.f2 ? st.f2 : st.f1;
        const t = clean(f.upper ? p.t.toUpperCase() : p.t);
        return p.f2 ? `{\\rF2}${t}{\\rF1}` : t;
      })
      .join("")
      .trim();
    if (!text) continue;
    out.push(`Dialogue: 0,${assTime(ln.start)},${assTime(ln.end)},F1,,0,0,0,,${text}`);
  }
  return out.join("\n") + "\n";
}

/** Tên font (không trùng) dùng trong kiểu chữ: để máy chủ chép đúng file font vào thư mục tạm */
const fontsOf = (style) => {
  const st = normStyle(style);
  return [...new Set([st.f1.font, st.f2.font])];
};

module.exports = { DEFAULT_STYLE, normStyle, buildAss, assTime, assColor, splitMarks, fontsOf, ASS_EM };
