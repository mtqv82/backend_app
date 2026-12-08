// VIDEO LÀM THEO MẪU - BƯỚC 3: AI làm giúp dự án
// 1. Lấy chữ từ sản phẩm trong kho: tên, giá lẻ, bảo hành + tên cửa hàng / SĐT / địa chỉ (Cài đặt) -> {ten_sp}, {gia}...
//    (không cần AI, không tốn tiền; không bao giờ trả giá vốn).
// 2. AI xếp clip: các clip đã quay cho dự án (kho clip) -> FFmpeg tìm chỗ chuyển cảnh trong từng clip, lấy ảnh từng đoạn
//    -> AI xem ảnh + "cảnh mẫu" (ảnh video mẫu nếu mẫu do AI dựng) -> chọn clip + đoạn đẹp nhất cho từng cảnh, ghi lý do;
//    cảnh không có clip hợp thì nói nên quay gì. Áp vào dự án như người dùng tự gắn clip: lưu bản cũ để hoàn tác,
//    bản xem trước từng cảnh tự dựng, trạng thái "chờ duyệt". Đoạn AI chọn được dời cho nằm gọn trong 1 cảnh quay
//    (không dính chỗ chuyển cảnh) nếu được.
//    "AI chọn lại" 1 cảnh (kèm ghi chú cần sửa) chỉ làm lại cảnh đó.
//    AI điền chữ còn trống suy ra được (cấu hình ngắn gọn, tên sản phẩm đọc trên hộp...), KHÔNG bịa giá / khuyến mãi / SĐT.
// 1 việc 1 lúc (giữ trong bộ nhớ, GET /api/video/assist). Ảnh tạm xóa khi xong.
const fs = require("fs");
const path = require("path");
const db = require("../config/db");
const video = require("./video");
const tpl = require("./video-template");
const va = require("./video-analyze");

const { VideoError } = video;
const MAX_AI_CLIPS = 30; // clip gửi AI mỗi lần
const MAX_CLIP_FRAMES = 40; // ảnh của các clip
const MAX_REF_FRAMES = 12; // ảnh cảnh mẫu
const FRAME_SIZE = 512;
const FRAME_GAP = 1.5; // đoạn dài: cứ ~1,5 giây / ảnh là đủ
const VAR_LABELS = tpl.VAR_LABELS;
// Chữ AI KHÔNG được tự điền (phải lấy từ dữ liệu thật hoặc người dùng gõ)
const NO_AI_VARS = new Set(["gia", "gia_cu", "khuyen_mai", "bao_hanh", "sdt", "dia_chi", "ten_shop"]);

const fail = (msg, status = 400) => {
  throw Object.assign(new VideoError(msg), { status });
};
const num = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const r2 = (v) => Math.round(v * 100) / 100;
const s1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const str = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const pretty = (n) => String(n || "").replace(/^\d{8}-\d{6}_/, "").replace(/\.[^.]+$/, "");
const vnd = (n) => `${Math.round(Number(n) || 0).toLocaleString("vi-VN").replace(/,/g, ".")}đ`;
const orient = (w, h) => (!w || !h ? "" : w > h * 1.1 ? "ngang" : h > w * 1.1 ? "dọc" : "vuông");

// ---------------- 1. Sản phẩm -> chữ thay thế ----------------
/** Tìm sản phẩm (tên / mã / hãng, nhiều từ = phải có đủ các từ). Không trả giá vốn. */
async function searchProducts(q) {
  const words = str(q, 100).split(/\s+/).filter(Boolean).slice(0, 5);
  const like = (w) => `%${w.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
  const where = words.map(() => "(name LIKE ? OR sku LIKE ? OR brand LIKE ?)").join(" AND ");
  const [rows] = await db.query(
    `SELECT id, sku, name, brand, category, retail_price, warranty, stock FROM products ${where ? `WHERE ${where}` : ""}
     ORDER BY (stock > 0) DESC, updated_at DESC, id DESC LIMIT 30`,
    words.flatMap((w) => [like(w), like(w), like(w)]),
  );
  return rows.map((r) => ({ ...r, retail_price: Number(r.retail_price || 0) }));
}

async function storeVars() {
  const [[s]] = await db.query("SELECT name, address, phoneSales, phoneWarranty FROM store_settings WHERE id = 1");
  const out = { ten_shop: str(s?.name, 200), sdt: str(s?.phoneSales || s?.phoneWarranty, 200), dia_chi: str(s?.address, 200) };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}
const productVars = (pr) =>
  Object.fromEntries(
    Object.entries({ ten_sp: str(pr.name, 200), gia: Number(pr.retail_price) > 0 ? vnd(pr.retail_price) : "", bao_hanh: str(pr.warranty, 200) }).filter(([, v]) => v),
  );

/**
 * Gắn sản phẩm cho dự án + điền chữ: tên, giá, bảo hành (ghi đè: đã chọn sản phẩm thì lấy theo sản phẩm);
 * tên cửa hàng / SĐT / địa chỉ chỉ điền khi đang trống. productId rỗng = bỏ gắn sản phẩm (giữ chữ đã điền).
 */
async function setProduct(pid, productId) {
  const ctx = await tpl.loadProject(pid);
  if (!ctx) fail("Không tìm thấy dự án.", 404);
  const id = Number(productId) || 0;
  if (!id) {
    await db.query("UPDATE video_projects SET product_id = NULL WHERE id = ?", [ctx.p.id]);
    return { project: await tpl.getProject(ctx.p.id), filled: [] };
  }
  const [[pr]] = await db.query("SELECT id, name, retail_price, warranty FROM products WHERE id = ?", [id]);
  if (!pr) fail("Không tìm thấy sản phẩm.", 404);
  const vars = productVars(pr);
  for (const [k, v] of Object.entries(await storeVars())) if (!ctx.settings.vars[k]?.trim()) vars[k] = v;
  await db.query("UPDATE video_projects SET product_id = ? WHERE id = ?", [pr.id, ctx.p.id]);
  const used = new Set(tpl.varsOf(ctx.slots).map((v) => v.key));
  const project = await tpl.updateProject(ctx.p.id, { vars });
  return { project, filled: Object.keys(vars).filter((k) => used.has(k)) };
}

// ---------------- 2. Ảnh gửi AI ----------------
/**
 * Chia ảnh cho các đoạn (cảnh quay) của mọi clip: clip nào cũng có ít nhất 1 ảnh (đoạn dài nhất),
 * rồi ưu tiên đoạn chưa có ảnh (dài trước), sau đó đoạn dài thêm ảnh (~FRAME_GAP giây / ảnh). -> [{ ci, si, t }]
 */
function allocFrames(clips, budget = MAX_CLIP_FRAMES) {
  const units = [];
  clips.forEach((c, ci) => c.scenes.forEach((s, si) => units.push({ ci, si, start: s.start, end: s.end, len: s.end - s.start, n: 0 })));
  let left = budget;
  clips.forEach((c, ci) => {
    const mine = units.filter((u) => u.ci === ci);
    if (!mine.length || left <= 0) return;
    mine.sort((a, b) => b.len - a.len)[0].n = 1;
    left--;
  });
  while (left > 0) {
    let best = null;
    let score = 0;
    for (const u of units) {
      const sc = u.n === 0 ? (u.len >= 0.4 ? 1000 + u.len : 0) : u.len / (u.n + 1) >= FRAME_GAP ? u.len / u.n : 0;
      if (sc > score) (score = sc), (best = u);
    }
    if (!best) break;
    best.n++;
    left--;
  }
  const frames = [];
  for (const u of units) for (let j = 0; j < u.n; j++) frames.push({ ci: u.ci, si: u.si, t: r2(u.start + (u.len * (j + 0.5)) / u.n) });
  return frames.sort((a, b) => a.ci - b.ci || a.t - b.t);
}

/** Điểm đầu đoạn dài len: kẹp trong clip; nằm gọn trong 1 cảnh quay nếu cảnh đó đủ dài */
function fitStart(clip, start, len) {
  const D = clip.duration;
  let st = clamp(start, 0, Math.max(0, D - len));
  const sc = clip.scenes.find((s) => st >= s.start - 1e-6 && st < s.end) || clip.scenes[clip.scenes.length - 1];
  if (sc && sc.end - sc.start >= len - 1e-6 && st + len > sc.end + 1e-6) st = Math.max(sc.start, sc.end - len);
  return r2(clamp(st, 0, Math.max(0, D - len)));
}

// ---------------- 3. AI ----------------
const SYSTEM = `Bạn là biên tập viên video ngắn bán hàng cho một cửa hàng máy tính, linh kiện PC ở Việt Nam.
Cửa hàng đang làm 1 video theo MẪU (danh sách cảnh: nội dung, góc máy, độ dài, hướng dẫn quay, chữ trên hình) và đã quay một số CLIP thô.
Bạn nhận: các cảnh cần xếp (có thể kèm ảnh "cảnh mẫu" lấy từ video mẫu), các clip (máy đã chia mỗi clip thành các đoạn theo chỗ chuyển cảnh, có mốc giây)
và ảnh chụp từ các clip theo đúng thứ tự ghi trong tin nhắn.

Việc của bạn: với MỖI cảnh cần xếp, chọn 1 clip và điểm bắt đầu (giây, tính trong clip) của đoạn đẹp nhất dài bằng độ dài cảnh, rồi gọi công cụ xep_clip ĐÚNG 1 LẦN.

Cách chọn:
- Đúng nội dung + góc máy của cảnh (so với tên cảnh, hướng dẫn quay, ảnh cảnh mẫu nếu có).
- Hình rõ nét, đủ sáng, sản phẩm nhìn rõ, không bị tay / vật che, máy không rung lắc mạnh, không có đoạn chuyển cảnh giữa chừng (đoạn nên nằm gọn trong 1 đoạn của clip).
- Ưu tiên clip cùng chiều với khung video (dọc / ngang).
- Không dùng lại cùng 1 khoảnh khắc cho 2 cảnh; 1 clip dài có thể dùng cho nhiều cảnh nếu lấy các đoạn khác nhau.
- Cảnh "chọn lại" (người dùng chưa ưng, có ghi chú) phải chọn đoạn KHÁC đoạn đang dùng và sửa đúng điều người dùng chê.
- Không có clip nào hợp với cảnh thì KHÔNG ép: đưa cảnh đó vào "thieu" và nói ngắn gọn nên quay gì.
- ly_do: 1 câu ngắn tiếng Việt, nói vì sao chọn đoạn này (vd "Cận tay cầm chuột, đủ sáng, máy đứng yên").
- chu: chỉ điền các chữ còn trống được liệt kê, khi CHẮC CHẮN từ ảnh (vd tên sản phẩm in trên hộp) hoặc thông tin sản phẩm (vd cấu hình viết gọn dưới 60 ký tự).
  Không bịa giá, giá cũ, khuyến mãi, bảo hành, số điện thoại, địa chỉ, tên cửa hàng. Không chắc thì bỏ trống.
- Viết tiếng Việt có dấu.`;

const TOOL = {
  name: "xep_clip",
  description: "Lưu cách xếp clip vào các cảnh. Gọi đúng 1 lần.",
  input_schema: {
    type: "object",
    properties: {
      chon: {
        type: "array",
        description: "Cảnh đã chọn được clip",
        items: {
          type: "object",
          properties: {
            canh: { type: "integer", description: "Số cảnh (như trong danh sách)" },
            clip: { type: "string", description: "Mã clip, vd C1" },
            bat_dau: { type: "number", description: "Giây bắt đầu trong clip" },
            ly_do: { type: "string" },
          },
          required: ["canh", "clip", "bat_dau", "ly_do"],
        },
      },
      thieu: {
        type: "array",
        description: "Cảnh không có clip hợp",
        items: { type: "object", properties: { canh: { type: "integer" }, nen_quay: { type: "string" } }, required: ["canh", "nen_quay"] },
      },
      chu: { type: "object", description: "Chữ còn trống AI điền được: { khóa: nội dung }", additionalProperties: { type: "string" } },
    },
    required: ["chon", "thieu"],
  },
};

function buildPrompt({ ctx, product, targets, clips, frames, refs, wantVars, hint }) {
  const no = (s) => s.idx + 1;
  const imgNo = new Map(); // khóa -> số ảnh
  let k = 0;
  for (const r of refs) imgNo.set(`ref:${r.sid}`, ++k);
  frames.forEach((f, i) => imgNo.set(`f:${i}`, ++k));
  const tSet = new Set(targets.map((s) => s.id));
  const L = [];
  L.push(`Dự án "${ctx.p.name}"${ctx.p.template_name ? ` theo mẫu "${ctx.p.template_name}"` : ""}, khung ${ctx.settings.aspect} (${orient(...video.ASPECTS[ctx.settings.aspect]) || ""}).`);
  if (product) {
    L.push(
      `Sản phẩm: ${product.name}${product.brand ? ` (hãng ${product.brand})` : ""}${product.category ? `, loại ${product.category}` : ""}` +
        `${product.retail_price ? `, giá lẻ ${vnd(product.retail_price)}` : ""}${product.warranty ? `, bảo hành ${product.warranty}` : ""}.` +
        `${product.note ? ` Ghi chú / thông số: ${str(product.note, 600).replace(/\n+/g, "; ")}` : ""}`,
    );
  } else L.push("Chưa chọn sản phẩm trong kho.");
  L.push("", `CẢNH CẦN XẾP (${targets.length}):`);
  for (const s of targets) {
    const texts = s.texts.map((t) => `"${t.text}"`).join(", ");
    let line = `- Cảnh ${no(s)} "${s.title}"${s.shot ? ` · góc ${s.shot}` : ""} · dài ${s1(s.dur)} giây${s.guide ? ` · hướng dẫn: ${s.guide}` : ""}${texts ? ` · chữ trên hình: ${texts}` : ""}`;
    if (imgNo.has(`ref:${s.id}`)) line += ` · cảnh mẫu: ảnh ${imgNo.get(`ref:${s.id}`)}`;
    if (s.clip_file) {
      const code = clips.find((c) => c.name === s.clip_file)?.code;
      line += ` · CHỌN LẠI: đang dùng ${code || `"${pretty(s.clip_file)}"`} ${s1(s.start)}–${s1(s.end)}`;
      if (s.note) line += `, người dùng ghi: "${s.note}"`;
    }
    L.push(line);
  }
  const others = ctx.slots.filter((s) => !tSet.has(s.id) && s.clip_file);
  if (others.length) {
    L.push("", "Cảnh khác đã có clip (giữ nguyên, tránh dùng lại đúng các đoạn này):");
    for (const s of others) L.push(`- Cảnh ${no(s)} "${s.title}": ${clips.find((c) => c.name === s.clip_file)?.code || `"${pretty(s.clip_file)}"`} ${s1(s.start)}–${s1(s.end)}`);
  }
  L.push("", `CLIP ĐÃ QUAY (${clips.length}):`);
  clips.forEach((c, ci) => {
    const fr = frames.map((f, i) => (f.ci === ci ? `ảnh ${imgNo.get(`f:${i}`)} (giây ${s1(f.t)})` : "")).filter(Boolean);
    L.push(
      `- ${c.code} "${pretty(c.name)}": dài ${s1(c.duration)} giây, ${c.width}x${c.height} ${orient(c.width, c.height)}; ` +
        `đoạn: ${c.scenes.map((s) => `${s1(s.start)}–${s1(s.end)}`).join(", ")}; ${fr.length ? fr.join(", ") : "không có ảnh"}`,
    );
  });
  L.push("", `ẢNH GỬI KÈM (${k}) theo thứ tự:`);
  for (const r of refs) L.push(`ảnh ${imgNo.get(`ref:${r.sid}`)} = cảnh mẫu của Cảnh ${r.no} (video mẫu, KHÔNG phải clip để chọn)`);
  frames.forEach((f, i) => L.push(`ảnh ${imgNo.get(`f:${i}`)} = ${clips[f.ci].code} giây ${s1(f.t)}`));
  if (wantVars.length) L.push("", `Chữ còn trống (điền vào "chu" nếu chắc chắn): ${wantVars.map((v) => `${v.key} (${v.label})`).join(", ")}`);
  if (hint) L.push("", `Người dùng dặn thêm: "${hint}"`);
  L.push("", "Xếp clip rồi gọi công cụ xep_clip.");
  return L.join("\n");
}

// ---------------- 4. Việc AI xếp clip (chạy nền) ----------------
const STAGES = {
  doc: "Đang đọc các clip",
  canh: "Đang tìm chỗ chuyển cảnh trong từng clip",
  anh: "Đang lấy ảnh từng đoạn",
  ai: "AI đang xem ảnh và chọn đoạn",
  luu: "Đang gắn clip vào cảnh",
};
let job = null;
let seq = 0;
const tmpRoot = () => path.join(video.sub(".cache"), "phan-tich");

function status() {
  if (!job) return null;
  const { ac, t0, aiT0, ...pub } = job;
  return { ...pub, elapsed: Math.round(((job.ended || Date.now()) - t0) / 1000) };
}

/**
 * body: { files?: [video gốc] (= kho clip của dự án, lưu lại), mode: "empty" (cảnh chưa có clip, mặc định)
 *         | "all" (mọi cảnh chưa duyệt) | "redo" (slot_ids), slot_ids?: [id], hint? }
 */
async function start(pid, body, { onDone } = {}) {
  if (job?.state === "running") fail("AI đang xếp clip cho 1 việc khác, chờ xong đã.", 409);
  const b = body || {};
  const ctx = await tpl.loadProject(pid);
  if (!ctx) fail("Không tìm thấy dự án.", 404);
  const pool = await tpl.setPool(ctx.p.id, Array.isArray(b.files) ? b.files : null);
  const names = pool.filter((n) => n !== ctx.p.sample_file);
  if (!names.length) fail("Chưa có clip nào. Tải lên hoặc chọn các clip đã quay cho video này.");
  if (names.length > MAX_AI_CLIPS) fail(`Mỗi lần AI xem tối đa ${MAX_AI_CLIPS} clip. Bỏ chọn bớt clip không dùng.`);

  const ids = Array.isArray(b.slot_ids) ? b.slot_ids.map(Number).filter(Boolean) : [];
  const mode = ids.length ? "redo" : b.mode === "all" ? "all" : "empty";
  const targets =
    mode === "redo" ? ctx.slots.filter((s) => ids.includes(s.id)) : mode === "all" ? ctx.slots.filter((s) => s.status !== "OK") : ctx.slots.filter((s) => !s.clip_file);
  if (!targets.length) {
    fail(mode === "empty" ? "Cảnh nào cũng đã có clip. Chọn \"Xếp lại mọi cảnh chưa duyệt\", hoặc bấm \"AI chọn lại\" ở cảnh chưa ưng." : "Không có cảnh nào cần xếp (cảnh đã duyệt được giữ nguyên).");
  }
  const ai = require("../controllers/ai.ctrl");
  if (!ai.aiSummary().ready) fail("Chưa có API key AI. Vào Trợ lý AI → API key & cài đặt để nhập key.");

  job = {
    id: `${Date.now().toString(36)}a${++seq}`,
    pid: ctx.p.id,
    project_name: ctx.p.name,
    mode,
    slot_ids: targets.map((s) => s.id),
    slot_nos: targets.map((s) => s.idx + 1),
    hint: str(b.hint, 1000),
    state: "running",
    stage: "doc",
    text: STAGES.doc,
    percent: 2,
    clips: names.length,
    scenes: 0,
    frames: 0,
    refs: 0,
    provider: "",
    model: "",
    cost: 0,
    assigned: [],
    missing: [],
    vars: [],
    failed: [],
    error: "",
    started: new Date().toISOString(),
    ended: null,
    ac: new AbortController(),
    t0: Date.now(),
  };
  run(job, names, ai, onDone).catch(() => {});
  return status();
}

async function run(me, names, ai, onDone) {
  const signal = me.ac.signal;
  const dir = path.join(tmpRoot(), me.id);
  const set = (stage, percent, extra = {}) => Object.assign(me, { stage, text: STAGES[stage], percent: Math.round(percent), ...extra });
  try {
    // Đọc clip + tìm chỗ chuyển cảnh
    const clips = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const info = await video.info("goc", name);
      if (!info.width || !info.duration) continue;
      set("canh", 5 + (i / names.length) * 30, { text: `${STAGES.canh} (${i + 1}/${names.length})` });
      const scenes = await va.scenesOf(video.filePath("goc", name), info.duration, {
        signal,
        onPercent: (p) => (me.percent = Math.round(5 + ((i + p) / names.length) * 30)),
      });
      clips.push({ code: "", name, duration: info.duration, width: info.width, height: info.height, scenes });
    }
    if (signal.aborted) throw Object.assign(new VideoError("Đã hủy."), { aborted: true });
    if (!clips.length) fail("Không đọc được clip nào.");
    clips.forEach((c, i) => (c.code = `C${i + 1}`));

    // Ảnh: cảnh mẫu (nếu có) + các đoạn của clip
    const ctx = await tpl.loadProject(me.pid);
    if (!ctx) fail("Dự án đã bị xóa.", 404);
    const targets = ctx.slots.filter((s) => me.slot_ids.includes(s.id));
    if (!targets.length) fail("Các cảnh cần xếp đã bị xóa.");
    const sample = ctx.p.sample_file && fs.existsSync(safePath(ctx.p.sample_file)) ? video.filePath("goc", ctx.p.sample_file) : null;
    const refs = sample
      ? targets
          .filter((s) => s.ref)
          .slice(0, MAX_REF_FRAMES)
          .map((s) => ({ sid: s.id, no: s.idx + 1, file: sample, t: r2((s.ref.start + s.ref.end) / 2) }))
      : [];
    const frames = allocFrames(clips);
    const shots = [...refs.map((r) => ({ file: r.file, t: r.t })), ...frames.map((f) => ({ file: video.filePath("goc", clips[f.ci].name), t: f.t }))];
    set("anh", 35, { scenes: clips.reduce((t, c) => t + c.scenes.length, 0), frames: frames.length, refs: refs.length });
    const files = await va.grabFrames(null, shots, dir, { signal, size: FRAME_SIZE, onPercent: (p) => (me.percent = Math.round(35 + p * 15)) });

    // Chữ còn trống: điền chữ cửa hàng (không cần AI), phần còn lại AI điền nếu chắc
    const used = tpl.varsOf(ctx.slots);
    const product = ctx.p.product_id ? await productRow(ctx.p.product_id) : null;
    const fixed = {};
    for (const [k, v] of Object.entries(await storeVars())) if (used.some((u) => u.key === k) && !ctx.settings.vars[k]?.trim()) fixed[k] = v;
    if (product) for (const [k, v] of Object.entries(productVars(product))) if (used.some((u) => u.key === k) && !ctx.settings.vars[k]?.trim()) fixed[k] = v;
    const wantVars = used.filter((u) => !NO_AI_VARS.has(u.key) && !ctx.settings.vars[u.key]?.trim() && !fixed[u.key]);

    set("ai", 50, { text: `AI đang xem ${files.length} ảnh và chọn đoạn` });
    me.aiT0 = Date.now();
    const tick = setInterval(() => {
      if (me.stage === "ai") me.percent = Math.round(50 + 42 * (1 - Math.exp(-(Date.now() - me.aiT0) / 40000)));
    }, 1000);
    let result = null;
    let r;
    try {
      r = await ai.runAi({
        history: [
          {
            role: "user",
            content: buildPrompt({ ctx, product, targets, clips, frames, refs, wantVars, hint: me.hint }),
            images: files.map((f) => ({ media_type: "image/jpeg", data: fs.readFileSync(f).toString("base64") })),
          },
        ],
        system: SYSTEM,
        tools: [TOOL],
        exec: async (name, input) => {
          if (name !== TOOL.name) throw new Error("Công cụ không có.");
          result = input;
          return "Đã nhận.";
        },
        labelOf: () => "Đang xếp clip",
        maxRounds: 1,
        onEvent: (ev) => {
          if (ev.t === "switch") me.text = `${ev.d} AI đang xem ảnh`;
        },
        signal,
      });
    } finally {
      clearInterval(tick);
    }
    Object.assign(me, { provider: r.provider, model: r.model || "", cost: Math.round((r.cost || 0) * 10000) / 10000 });
    if (!result || typeof result !== "object") fail("AI chưa trả về cách xếp clip. Bấm làm lại.", 502);

    // Áp vào dự án
    set("luu", 94);
    await apply(me, result, { ctx, targets, clips, fixed, wantVars });
    Object.assign(me, { state: "done", stage: "xong", text: "Đã xếp clip", percent: 100, ended: Date.now() });
    try {
      onDone?.(me.pid);
    } catch {}
  } catch (e) {
    const aborted = signal.aborted || e.aborted;
    Object.assign(me, { state: aborted ? "cancelled" : "error", error: aborted ? "Đã hủy." : e.message, ended: Date.now() });
    if (!aborted && !(e instanceof VideoError) && !/^[A-ZĐ]/.test(String(e.message))) console.error("[Video AI xếp clip]", e);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const safePath = (name) => {
  try {
    return video.filePath("goc", name);
  } catch {
    return "";
  }
};
async function productRow(id) {
  const [[pr]] = await db.query("SELECT id, sku, name, brand, category, retail_price, warranty, note FROM products WHERE id = ?", [id]);
  return pr ? { ...pr, retail_price: Number(pr.retail_price || 0) } : null;
}

/** Kết quả AI -> gắn clip từng cảnh (qua updateSlot: lưu bản cũ để hoàn tác, tự dựng xem trước) + điền chữ */
async function apply(me, out, { ctx, targets, clips, fixed, wantVars }) {
  const byNo = new Map(targets.map((s) => [s.idx + 1, s]));
  const byCode = new Map(clips.map((c) => [c.code, c]));
  // AI có thể ghi "Cảnh 2" / "c1 (quay hộp)": lấy số / mã trong chuỗi
  const slotNo = (v) => Number(String(v ?? "").match(/\d+/)?.[0] ?? -1);
  const clipCode = (v) => String(v ?? "").match(/c\s*(\d+)/i)?.[1];
  const done = new Set();
  for (const a of Array.isArray(out.chon) ? out.chon : []) {
    const s = byNo.get(slotNo(a?.canh));
    const c = byCode.get(`C${clipCode(a?.clip)}`);
    if (!s || !c || done.has(s.id)) continue;
    const len = Math.min(s.dur, c.duration);
    if (len < 0.2) continue;
    const start = fitStart(c, num(a.bat_dau, 0), len);
    const end = r2(Math.min(c.duration, start + len));
    const why = str(a.ly_do, 400);
    try {
      await tpl.updateSlot(me.pid, s.id, { clip_file: c.name, start, end }, { aiNote: why ? `AI: ${why}` : "AI chọn đoạn này" });
      done.add(s.id);
      me.assigned.push({ no: s.idx + 1, title: s.title, clip: c.name, start, end, reason: why });
    } catch (e) {
      me.failed.push({ no: s.idx + 1, title: s.title, error: e.message });
    }
  }
  const why = new Map((Array.isArray(out.thieu) ? out.thieu : []).map((m) => [slotNo(m?.canh), str(m?.nen_quay, 400)]));
  for (const s of targets) {
    if (done.has(s.id)) continue;
    const need = why.get(s.idx + 1) || "";
    const note = s.clip_file ? `AI: không tìm được đoạn khác hợp hơn${need ? ` — ${need}` : ""}` : `AI: chưa có clip hợp${need ? ` — nên quay: ${need}` : ""}`;
    try {
      await tpl.updateSlot(me.pid, s.id, {}, { aiNote: note });
    } catch {}
    me.missing.push({ no: s.idx + 1, title: s.title, reason: need });
  }
  // Chữ: chữ cửa hàng / sản phẩm (dữ liệu thật) + chữ AI điền (chỉ các ô được phép, đang trống)
  const vars = { ...fixed };
  const want = new Set(wantVars.map((v) => v.key));
  const aiVars = out.chu && typeof out.chu === "object" && !Array.isArray(out.chu) ? out.chu : {};
  for (const [k, v] of Object.entries(aiVars)) {
    const key = String(k).toLowerCase();
    if (want.has(key) && str(v, 200)) vars[key] = str(v, 200);
  }
  if (Object.keys(vars).length) {
    await tpl.updateProject(me.pid, { vars });
    me.vars = Object.keys(vars).map((k) => ({ key: k, label: VAR_LABELS[k] || k, value: vars[k], by: k in fixed ? "data" : "ai" }));
  }
}

function cancel() {
  if (job?.state !== "running") return false;
  job.ac.abort();
  return true;
}

module.exports = {
  searchProducts,
  setProduct,
  start,
  status,
  cancel,
  MAX_AI_CLIPS,
  // cho test
  _allocFrames: allocFrames,
  _fitStart: fitStart,
  _buildPrompt: buildPrompt,
  _TOOL: TOOL,
  _SYSTEM: SYSTEM,
};
