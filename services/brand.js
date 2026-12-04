// Đoán hãng từ tên sản phẩm (khi ô Hãng để trống).
// VD: "Case đồng bộ Dell H61" -> Dell, "Fan led CM S5" -> Cooler Master, "i5 3470" (CPU) -> Intel

const norm = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase();

// Tên viết tắt / viết khác -> tên hãng chuẩn trong bảng brands
const ALIASES = {
  cm: "Cooler Master",
  "cooler master": "Cooler Master",
  coolermaster: "Cooler Master",
  wd: "Western Digital",
  gskill: "G.Skill",
  "g.skill": "G.Skill",
  "t-force": "TeamGroup",
  tforce: "TeamGroup",
  "team group": "TeamGroup",
  "e-dra": "Edra",
  idcooling: "ID-Cooling",
  "id cooling": "ID-Cooling",
  "lian-li": "Lian Li",
  idcooing: "ID-Cooling",
  coolmoon: "Coolmoon",
  giga: "Gigabyte",
  coloful: "Colorful",
  "galaxy rtx": "Galax",
  "galaxy gtx": "Galax",
  ryzen: "AMD",
  thinkpad: "Lenovo",
  probook: "HP",
  elitebook: "HP",
  latitude: "Dell",
  optiplex: "Dell",
  vostro: "Dell",
  inspiron: "Dell",
  macbook: "Apple",
  sony: "Sony",
  vaio: "Sony",
  ikea: "Ikea",
  rog: "Asus",
  tuf: "Asus",
};

// Hãng không dùng để đoán (tên quá chung, dễ khớp nhầm)
const SKIP = new Set(["khac"]);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * @param {string} name      tên sản phẩm
 * @param {string} category  danh mục (để đoán hãng CPU)
 * @param {string[]} brands  danh sách tên hãng có trong bảng brands
 * @returns {string} tên hãng, hoặc "" nếu không đoán được
 */
function detectBrand(name, category, brands) {
  const text = ` ${norm(name).replace(/[()[\],/+|]/g, " ")} `;
  const candidates = [];

  const consider = (needle, brand) => {
    const key = norm(needle).trim();
    if (!key || SKIP.has(key)) return;
    const m = new RegExp(`[^a-z0-9]${escapeRe(key)}(?=[^a-z0-9])`).exec(text);
    if (m) candidates.push({ brand, pos: m.index, len: key.length });
  };

  for (const b of brands) consider(b, b);
  for (const [alias, brand] of Object.entries(ALIASES)) consider(alias, brand);

  if (candidates.length) {
    // Hãng xuất hiện sớm nhất trong tên; trùng vị trí thì lấy tên dài hơn
    candidates.sort((a, b) => a.pos - b.pos || b.len - a.len);
    return candidates[0].brand;
  }

  // CPU không ghi hãng: i3/i5/i7, G2030, Pentium, Xeon... -> Intel; Ryzen/Athlon -> AMD
  if (norm(category) === "cpu") {
    if (/[^a-z0-9](i[3579]|g\d{3,4}|pentium|celeron|xeon|core)[^a-z]/.test(text)) return "Intel";
    if (/[^a-z0-9](ryzen|athlon|r[3579])[^a-z]/.test(text)) return "AMD";
  }
  return "";
}

/** Lấy danh sách hãng từ DB rồi đoán (dùng trong controller) */
async function detectBrandFromDb(conn, name, category) {
  const [rows] = await conn.query("SELECT name FROM brands");
  return detectBrand(name, category, rows.map((r) => r.name));
}

module.exports = { detectBrand, detectBrandFromDb };
