// VIDEO LÀM THEO MẪU
// - Mẫu tạo tay, hoặc do AI dựng từ video mẫu (services/video-analyze.js: source = AI, sample_file = video mẫu,
//   mỗi cảnh có ref = đoạn tương ứng trong video mẫu; dự án tạo từ mẫu chép theo để hiện ảnh "cảnh mẫu").
// - Mẫu (video_templates): danh sách cảnh cần quay (nội dung, góc máy, độ dài, hướng dẫn quay, chữ mẫu có thể chứa
//   {ten_sp}, {gia}...) + cài đặt chung (khung hình, logo, nhạc...). Mẫu chỉ lưu CẤU TRÚC, không lưu hình / nhạc của người khác.
// - Dự án (video_projects) tạo từ mẫu: chép các cảnh sang video_project_slots (sửa mẫu sau này không làm hỏng dự án cũ).
// - Mỗi cảnh: gắn clip (video gốc) + đoạn cắt + chữ -> máy chủ tự dựng bản xem trước 480p của RIÊNG cảnh đó
//   (hàng đợi, 1 việc 1 lúc). Cảnh nào chưa ưng thì sửa cảnh đó, chỉ dựng lại cảnh đó.
// - Mọi bản xem trước cùng thông số -> "Xem nháp cả video" nối thẳng các file (không dựng lại hình), có nhạc thì chỉ trộn tiếng.
// - Xuất bản cuối: chuyển các cảnh thành yêu cầu xuất của services/video.js (chất lượng cao, nhạc, fade...).
// Bản xem trước lưu ở <thư mục video>\.cache\du-an\: p<dự án>-s<cảnh>-<mã>.mp4, mã = băm thông số dựng
//   -> sửa rồi hoàn tác về bản trước thì file cũ còn đó, không phải dựng lại.
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const db = require("../config/db");
const video = require("./video");

const { VideoError, ASPECTS } = video;
const MAX_SLOTS = video.MAX_CLIPS;
const MAX_SLOT_TEXTS = 6;
const MAX_HISTORY = 10;
const MAX_VARS = 30;
const MIN_DUR = 0.3;
const MAX_DUR = 120;
const MIN_CLIP = 0.2;
const DRAFT_TRIES = 3;
const VAR_RE = /\{([a-z0-9_]{1,30})\}/gi;
// Tên dễ hiểu của chữ thay thế hay dùng; chữ khác hiện đúng tên trong ngoặc
const VAR_LABELS = {
  ten_sp: "Tên sản phẩm",
  gia: "Giá",
  gia_cu: "Giá cũ",
  khuyen_mai: "Khuyến mãi",
  bao_hanh: "Bảo hành",
  cau_hinh: "Cấu hình",
  sdt: "Số điện thoại",
  dia_chi: "Địa chỉ",
  ten_shop: "Tên cửa hàng",
};
const DEFAULT_SETTINGS = {
  aspect: "9:16",
  fit: "blur",
  logo: { on: true, corner: "tr", size: 12 },
  audio: { keep: true, orig_vol: 100, music: "", music_vol: 35 },
  fade: true,
  quality: 1080,
  trans: { type: "none", dur: 0.4 }, // chuyển cảnh giữa các cảnh (xem video.TRANS)
  more_aspects: [], // xuất thêm các khung hình này cùng lúc (vd 9:16 + 1:1)
};
const TRANS_TYPES = ["none", ...Object.keys(video.TRANS), "mix"];

const fail = (msg, status = 400, extra = {}) => {
  throw Object.assign(new VideoError(msg), { status }, extra);
};
const notFound = (what) => fail(`Không tìm thấy ${what}.`, 404);
const num = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const round = (v, k = 3) => Math.round(v * 10 ** k) / 10 ** k;
const str = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const iso = (d) => (d instanceof Date ? d.toISOString() : d || null);
const sha = (o) => crypto.createHash("sha1").update(JSON.stringify(o)).digest("hex").slice(0, 16);
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const parse = (s, d) => {
  try {
    return JSON.parse(s) ?? d;
  } catch {
    return d;
  }
};
const exists = (kind, name) => {
  try {
    video.filePath(kind, name);
    return true;
  } catch {
    return false;
  }
};

// ---------------- Chuẩn hóa dữ liệu từ giao diện ----------------
function normText(t) {
  const x = t || {};
  const from = Math.max(0, round(num(x.from), 2));
  const to = Math.max(0, round(num(x.to), 2));
  const out = {
    text: str(x.text, 300),
    pos: ["top", "center", "bottom"].includes(x.pos) ? x.pos : "bottom",
    size: ["s", "m", "l", "xl"].includes(x.size) ? x.size : "m",
    color: /^#[0-9a-f]{6}$/i.test(x.color) ? x.color.toLowerCase() : "#ffffff",
    bg: ["none", "dark", "brand", "light"].includes(x.bg) ? x.bg : "dark",
    from,
    to: to > from ? to : 0, // 0 = đến hết cảnh
  };
  // Hiệu ứng chữ: chỉ ghi khi có (chữ cũ không có -> không đổi, bản xem trước cũ vẫn dùng được)
  if (video.ANIMS.includes(x.anim)) out.anim = x.anim;
  return out;
}

/** Chuyển động chậm của cảnh: "" = đứng yên */
const normMotion = (m) => (video.MOTIONS.includes(m) ? m : "");

/** Chữ của 1 cảnh (thời gian tính từ đầu cảnh). Dòng trống bỏ đi. */
function normTexts(list) {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list)) fail("Chữ trên cảnh không hợp lệ.");
  const out = list.map(normText).filter((t) => t.text);
  if (out.length > MAX_SLOT_TEXTS) fail(`Mỗi cảnh tối đa ${MAX_SLOT_TEXTS} dòng chữ.`);
  return out;
}

/** Chữ thay thế: { ten_sp: "Chuột G102", ... } */
function normVars(raw, base = {}) {
  const out = { ...base };
  if (raw === undefined) return out;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("Chữ thay thế không hợp lệ.");
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).toLowerCase();
    if (!/^[a-z0-9_]{1,30}$/.test(key)) continue;
    out[key] = str(v, 200);
  }
  if (Object.keys(out).length > MAX_VARS) fail(`Tối đa ${MAX_VARS} chữ thay thế.`);
  return out;
}

/** Cài đặt chung (khung hình, logo, nhạc...). Thiếu mục nào lấy theo `base`. checkMusic: nhạc phải có trong thư viện */
function normSettings(raw, base = DEFAULT_SETTINGS, { checkMusic = true } = {}) {
  const s = raw && typeof raw === "object" ? raw : {};
  const b = {
    ...DEFAULT_SETTINGS,
    ...base,
    logo: { ...DEFAULT_SETTINGS.logo, ...base.logo },
    audio: { ...DEFAULT_SETTINGS.audio, ...base.audio },
    trans: { ...DEFAULT_SETTINGS.trans, ...base.trans },
  };
  const logo = { ...b.logo, ...(s.logo || {}) };
  const audio = { ...b.audio, ...(s.audio || {}) };
  const trans = { ...b.trans, ...(s.trans && typeof s.trans === "object" ? s.trans : {}) };
  const music = str(audio.music, 255);
  if (music && checkMusic && !exists("nhac", music)) fail(`Không tìm thấy nhạc "${music}" trong thư viện nhạc.`);
  const aspect = ASPECTS[s.aspect] ? s.aspect : ASPECTS[b.aspect] ? b.aspect : "9:16";
  const more = Array.isArray(s.more_aspects) ? s.more_aspects : Array.isArray(b.more_aspects) ? b.more_aspects : [];
  return {
    aspect,
    fit: ["blur", "pad", "crop"].includes(s.fit) ? s.fit : ["blur", "pad", "crop"].includes(b.fit) ? b.fit : "blur",
    logo: {
      on: logo.on !== false,
      corner: ["tl", "tr", "bl", "br"].includes(logo.corner) ? logo.corner : "tr",
      size: clamp(Math.round(num(logo.size, 12)), 5, 30),
    },
    audio: {
      keep: audio.keep !== false,
      orig_vol: clamp(Math.round(num(audio.orig_vol, 100)), 0, 200),
      music,
      music_vol: clamp(Math.round(num(audio.music_vol, 35)), 0, 200),
    },
    fade: s.fade === undefined ? b.fade !== false : !!s.fade,
    quality: [480, 720, 1080].includes(Number(s.quality)) ? Number(s.quality) : [480, 720, 1080].includes(Number(b.quality)) ? Number(b.quality) : 1080,
    trans: {
      type: TRANS_TYPES.includes(trans.type) ? trans.type : "none",
      dur: clamp(Math.round(num(trans.dur, 0.4) * 20) / 20, 0.2, 1),
    },
    // Khung xuất thêm: khác khung chính, không trùng, theo thứ tự cố định
    more_aspects: Object.keys(ASPECTS).filter((a) => a !== aspect && more.includes(a)),
  };
}

/** Đoạn tương ứng trong video mẫu (giây) -> { start, end } | null */
function normRef(r) {
  if (!r || typeof r !== "object") return null;
  const start = round(clamp(num(r.start, NaN), 0, 36000), 2);
  const end = round(clamp(num(r.end, NaN), 0, 36000), 2);
  return Number.isFinite(start) && Number.isFinite(end) && end - start >= 0.05 ? { start, end } : null;
}

function normSlot(x, i) {
  const s = x || {};
  return {
    title: str(s.title, 255) || `Cảnh ${i + 1}`,
    shot: str(s.shot, 50),
    guide: str(s.guide, 1000),
    dur: clamp(round(num(s.dur, 3), 2), MIN_DUR, MAX_DUR),
    texts: normTexts(s.texts),
    ref: normRef(s.ref), // mẫu do AI phân tích: cảnh này ứng với đoạn nào của video mẫu
    motion: normMotion(s.motion),
  };
}

/** Nội dung mẫu: { settings, music_mood, slots: [...] } */
function normSpec(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  if (!Array.isArray(s.slots) || !s.slots.length) fail("Mẫu cần ít nhất 1 cảnh.");
  if (s.slots.length > MAX_SLOTS) fail(`Mẫu tối đa ${MAX_SLOTS} cảnh.`);
  return {
    settings: normSettings(s.settings),
    music_mood: str(s.music_mood, 200),
    slots: s.slots.map(normSlot),
  };
}

/** Các chữ thay thế dùng trong chữ của các cảnh, theo thứ tự xuất hiện: [{ key, label }] */
function varsOf(slots) {
  const keys = [];
  for (const s of slots || []) {
    for (const t of s.texts || []) {
      for (const m of String(t.text || "").matchAll(VAR_RE)) {
        const k = m[1].toLowerCase();
        if (!keys.includes(k)) keys.push(k);
      }
    }
  }
  return keys.map((key) => ({ key, label: VAR_LABELS[key] || key }));
}

/** Thay {ten_sp}... bằng chữ đã điền. Chưa điền thì để nguyên (xem trước thấy ngay chỗ còn thiếu) */
const fill = (text, vars) =>
  String(text || "").replace(VAR_RE, (m, k) => {
    const v = str(vars?.[k.toLowerCase()], 200);
    return v || m;
  });

// ---------------- Mẫu ----------------
function templateOut(r) {
  const spec = parse(r.spec, {});
  const slots = Array.isArray(spec.slots) ? spec.slots : [];
  return {
    id: r.id,
    name: r.name,
    note: r.note || "",
    source: r.source,
    sample_file: r.sample_file || "",
    aspect: spec.settings?.aspect || DEFAULT_SETTINGS.aspect,
    slots: slots.length,
    total: round(slots.reduce((t, s) => t + num(s.dur), 0), 2),
    projects: Number(r.projects || 0),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

async function listTemplates() {
  const [rows] = await db.query(
    `SELECT t.*, (SELECT COUNT(*) FROM video_projects p WHERE p.template_id = t.id) projects
     FROM video_templates t ORDER BY t.updated_at DESC, t.id DESC`,
  );
  return rows.map(templateOut);
}

async function getTemplate(id) {
  const tid = toId(id);
  const [[r]] = tid
    ? await db.query("SELECT t.*, (SELECT COUNT(*) FROM video_projects p WHERE p.template_id = t.id) projects FROM video_templates t WHERE t.id = ?", [tid])
    : [[null]];
  if (!r) notFound("mẫu");
  const raw = parse(r.spec, {});
  const sampleMissing = !!r.sample_file && !exists("goc", r.sample_file);
  // Nhạc trong mẫu đã bị xóa khỏi thư viện: vẫn mở được mẫu, không báo lỗi
  const spec = {
    settings: normSettings(raw.settings, DEFAULT_SETTINGS, { checkMusic: false }),
    music_mood: str(raw.music_mood, 200),
    slots: (Array.isArray(raw.slots) ? raw.slots : []).map(normSlot),
  };
  return { ...templateOut(r), sample_missing: sampleMissing, spec, vars: varsOf(spec.slots) };
}

function readTemplateBody(body) {
  const b = body || {};
  const name = str(b.name, 150);
  if (!name) fail("Nhập tên mẫu.");
  const sample = str(b.sample_file, 255);
  if (sample && !exists("goc", sample)) fail(`Không tìm thấy video mẫu "${sample}".`);
  // hasSample = false: không gửi sample_file -> sửa mẫu giữ nguyên video mẫu cũ
  return { name, note: str(b.note, 500) || null, spec: normSpec(b.spec), sample_file: sample || null, hasSample: "sample_file" in b };
}

async function createTemplate(body) {
  const t = readTemplateBody(body);
  const source = String(body?.source || "").toUpperCase() === "AI" ? "AI" : "MANUAL";
  const [r] = await db.query("INSERT INTO video_templates (name, note, spec, sample_file, source) VALUES (?,?,?,?,?)", [
    t.name,
    t.note,
    JSON.stringify(t.spec),
    t.sample_file,
    source,
  ]);
  return getTemplate(r.insertId);
}

async function updateTemplate(id, body) {
  const tid = toId(id);
  const t = readTemplateBody(body);
  const [r] = !tid
    ? [{ affectedRows: 0 }]
    : t.hasSample
      ? await db.query("UPDATE video_templates SET name = ?, note = ?, spec = ?, sample_file = ? WHERE id = ?", [t.name, t.note, JSON.stringify(t.spec), t.sample_file, tid])
      : await db.query("UPDATE video_templates SET name = ?, note = ?, spec = ? WHERE id = ?", [t.name, t.note, JSON.stringify(t.spec), tid]);
  if (!r.affectedRows) notFound("mẫu");
  return getTemplate(tid);
}

/** Xóa mẫu: dự án đã làm theo mẫu vẫn giữ nguyên (template_id -> NULL) */
async function deleteTemplate(id) {
  const tid = toId(id);
  const [r] = tid ? await db.query("DELETE FROM video_templates WHERE id = ?", [tid]) : [{ affectedRows: 0 }];
  if (!r.affectedRows) notFound("mẫu");
}

async function copyTemplate(id) {
  const t = await getTemplate(id);
  const [r] = await db.query("INSERT INTO video_templates (name, note, spec, sample_file, source) VALUES (?,?,?,?,?)", [
    `${t.name} (bản sao)`.slice(0, 150),
    t.note || null,
    JSON.stringify(t.spec),
    t.sample_file || null,
    t.source,
  ]);
  return getTemplate(r.insertId);
}

// ---------------- Dự án ----------------
const previewDir = () => {
  const d = path.join(video.sub(".cache"), "du-an");
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const slotFile = (pid, sid, key) => path.join(previewDir(), `p${pid}-s${sid}-${key}.mp4`);
const draftFile = (pid, key) => path.join(previewDir(), `p${pid}-nhap-${key}.mp4`);

function readSettings(p) {
  const raw = parse(p.settings, {});
  return { ...normSettings(raw, DEFAULT_SETTINGS, { checkMusic: false }), vars: normVars(raw.vars && typeof raw.vars === "object" ? raw.vars : {}) };
}

function readSlot(s) {
  return {
    id: s.id,
    idx: s.idx,
    title: s.title,
    shot: s.shot || "",
    guide: s.guide || "",
    dur: Number(s.dur),
    clip_file: s.clip_file || null,
    start: Number(s.clip_start),
    end: Number(s.clip_end),
    texts: parse(s.texts, []),
    motion: normMotion(s.motion),
    status: s.status,
    note: s.note || "",
    ai_note: s.ai_note || "",
    history: parse(s.history, []),
    ref: s.ref_start !== null && s.ref_start !== undefined ? normRef({ start: s.ref_start, end: s.ref_end }) : null,
  };
}

/** Dự án + các cảnh (đã đọc JSON) */
async function loadProject(pid) {
  const id = toId(pid);
  const [[p]] = id ? await db.query("SELECT * FROM video_projects WHERE id = ?", [id]) : [[null]];
  if (!p) return null;
  const [rows] = await db.query("SELECT * FROM video_project_slots WHERE project_id = ? ORDER BY idx, id", [id]);
  return { p, settings: readSettings(p), slots: rows.map(readSlot) };
}

/** Chữ của cảnh đã thay {ten_sp}... */
const filledTexts = (slot, vars) => slot.texts.map((t) => ({ ...t, text: fill(t.text, vars) }));

/** Yêu cầu dựng bản xem trước 1 cảnh (đưa cho services/video.js) */
function previewSpec(settings, slot) {
  return {
    preview: true,
    // motion chỉ ghi khi có: cảnh đứng yên giữ nguyên mã bản xem trước cũ
    clips: [{ file: slot.clip_file, start: slot.start, end: slot.end, ...(slot.motion ? { motion: slot.motion } : {}) }],
    texts: filledTexts(slot, settings.vars),
    aspect: settings.aspect,
    fit: settings.fit,
    logo: settings.logo,
    audio: { keep: settings.audio.keep, orig_vol: settings.audio.orig_vol },
    fade: false,
    speed: 1,
  };
}
/** Mã bản xem trước: đổi bất cứ gì ảnh hưởng hình / tiếng của cảnh thì đổi mã */
const previewKey = (settings, slot) => sha({ v: 1, ...previewSpec(settings, slot) });

/** Chuyển cảnh thực tế giữa các cảnh có clip (độ dài chồng từng chỗ nối, xem video.transPlan) */
const planOf = (ctx, used) => video.transPlan(used.map((s) => s.end - s.start), ctx.settings.trans);

function draftKey(ctx) {
  const used = ctx.slots.filter((s) => s.clip_file);
  const a = ctx.settings.audio;
  const plan = planOf(ctx, used);
  return sha({
    v: 1,
    slots: used.map((s) => [s.id, previewKey(ctx.settings, s)]),
    music: a.music,
    mv: a.music_vol,
    ...(plan.ds.some((d) => d > 0) ? { tr: [plan.type, plan.ds] } : {}),
  });
}

// ---------- Hàng đợi dựng (bản xem trước từng cảnh + bản nháp cả video), 1 việc 1 lúc ----------
const Q = {
  tasks: [], // { type: "slot", pid, sid } | { type: "draft", pid, tries }
  running: null, // việc đang chạy (+ key khi đã tính)
  errors: new Map(), // "p:s" | "p:draft" -> { key, error }
  idle: [], // chờ hàng đợi rảnh (test)
};
const sameTask = (a, b) => a.type === b.type && a.pid === b.pid && (a.type !== "slot" || a.sid === b.sid);

function enqueue(task) {
  if (!Q.tasks.some((t) => sameTask(t, task))) Q.tasks.push(task);
  setImmediate(pump);
}

async function pump() {
  if (Q.running) return;
  const task = Q.tasks.shift();
  if (!task) {
    Q.idle.splice(0).forEach((r) => r());
    return;
  }
  Q.running = task;
  try {
    if (task.type === "slot") await runSlot(task);
    else await runDraft(task);
  } catch (e) {
    console.error(`[Video mẫu] Lỗi dựng: ${e.message}`);
  } finally {
    Q.running = null;
    // Dự án bị xóa trong lúc đang dựng: giờ FFmpeg đã đóng file -> xóa nốt (kể cả file vừa dựng xong)
    if (leftovers.size) sweepLeftovers();
    setImmediate(pump);
  }
}

/** Chờ hàng đợi xong hết (dùng trong test) */
function whenIdle() {
  if (!Q.running && !Q.tasks.length) return Promise.resolve();
  return new Promise((r) => Q.idle.push(r));
}

async function runSlot(task) {
  const ctx = await loadProject(task.pid);
  const slot = ctx?.slots.find((s) => s.id === task.sid);
  const ek = `${task.pid}:${task.sid}`;
  if (!slot || !slot.clip_file) return Q.errors.delete(ek);
  const key = previewKey(ctx.settings, slot);
  const file = slotFile(task.pid, task.sid, key);
  if (fs.existsSync(file)) return Q.errors.delete(ek);
  task.key = key;
  const part = file.replace(/\.mp4$/, ".part.mp4");
  try {
    const p = await video.normalize(previewSpec(ctx.settings, slot));
    await video.encode(p, part);
    fs.renameSync(part, file);
    Q.errors.delete(ek);
  } catch (e) {
    fs.rmSync(part, { force: true });
    Q.errors.set(ek, { key, error: e.message });
  }
}

/** Lệnh FFmpeg bản nháp có chuyển cảnh: các bản xem trước (cùng cỡ 480p, 30 hình/giây) nối bằng xfade + acrossfade, trộn nhạc */
function draftTransArgs(files, lens, plan, music, musicVol, out) {
  const args = ["-y"];
  files.forEach((f) => args.push("-i", f));
  const g = [];
  files.forEach((f, i) => {
    const d = lens[i].toFixed(3);
    g.push(
      `[${i}:v]fps=30,format=yuv420p,setsar=1,trim=0:${d},setpts=PTS-STARTPTS[v${i}]`,
      `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${d},asetpts=PTS-STARTPTS[a${i}]`,
    );
  });
  g.push(...video.joinGraph(files.map((f, i) => `v${i}`), files.map((f, i) => `a${i}`), lens, plan, "vc", "ac"));
  let a = "ac";
  if (music) {
    args.push("-stream_loop", "-1", "-i", music);
    g.push(
      `[${files.length}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${musicVol / 100}[mu]`,
      "[ac][mu]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[am]",
    );
    a = "am";
  }
  const total = lens.reduce((t, x) => t + x, 0) - plan.ds.reduce((t, x) => t + x, 0);
  args.push(
    "-filter_complex", g.join(";"), "-map", "[vc]", "-map", `[${a}]`,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-r", "30",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
    "-t", total.toFixed(3), "-movflags", "+faststart", out,
  );
  return args;
}

async function runDraft(task) {
  const ek = `${task.pid}:draft`;
  const ctx = await loadProject(task.pid);
  if (!ctx) return Q.errors.delete(ek);
  const used = ctx.slots.filter((s) => s.clip_file);
  const key = draftKey(ctx);
  const out = draftFile(task.pid, key);
  if (!used.length || fs.existsSync(out)) return Q.errors.delete(ek);
  task.key = key;
  const files = used.map((s) => {
    const k = previewKey(ctx.settings, s);
    return { s, key: k, file: slotFile(task.pid, s.id, k) };
  });
  const missing = files.filter((x) => !fs.existsSync(x.file));
  if (missing.length) {
    const bad = missing.find((x) => Q.errors.get(`${task.pid}:${x.s.id}`)?.key === x.key);
    if (bad || (task.tries || 0) >= DRAFT_TRIES) {
      const why = bad ? Q.errors.get(`${task.pid}:${bad.s.id}`).error : "chưa dựng xong bản xem trước";
      return Q.errors.set(ek, { key, error: `Cảnh ${(bad || missing[0]).s.idx + 1}: ${why}` });
    }
    // Có cảnh vừa sửa sau lúc bấm xem nháp: dựng cảnh đó trước rồi mới nối
    for (const x of missing) enqueue({ type: "slot", pid: task.pid, sid: x.s.id });
    Q.tasks.push({ type: "draft", pid: task.pid, tries: (task.tries || 0) + 1 });
    return;
  }
  const part = out.replace(/\.mp4$/, ".part.mp4");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qv-video-nhap-"));
  const plan = planOf(ctx, used);
  const a = ctx.settings.audio;
  const music = a.music && exists("nhac", a.music) ? video.filePath("nhac", a.music) : null;
  try {
    if (plan.ds.some((d) => d > 0)) {
      // Có chuyển cảnh: dựng lại hình từ các bản xem trước (480p, nén nhanh) để thấy chuyển cảnh như bản cuối
      await video.run(draftTransArgs(files.map((x) => x.file), used.map((s) => s.end - s.start), plan, music, a.music_vol, part), { cwd: tmp });
      fs.renameSync(part, out);
      Q.errors.delete(ek);
      return;
    }
    const list = path.join(tmp, "list.txt");
    fs.writeFileSync(list, files.map((x) => `file '${x.file.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
    const total = used.reduce((t, s) => t + (s.end - s.start), 0);
    const args = ["-y", "-f", "concat", "-safe", "0", "-i", list];
    if (music) {
      // Hình chép thẳng, chỉ trộn lại tiếng với nhạc nền
      args.push(
        "-stream_loop", "-1", "-i", music,
        "-filter_complex",
        `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${a.music_vol / 100}[mu];` +
          "[0:a][mu]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[am]",
        "-map", "0:v", "-map", "[am]", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-t", total.toFixed(3),
      );
    } else args.push("-c", "copy");
    args.push("-movflags", "+faststart", part);
    await video.run(args, { cwd: tmp });
    fs.renameSync(part, out);
    Q.errors.delete(ek);
  } catch (e) {
    fs.rmSync(part, { force: true });
    Q.errors.set(ek, { key, error: e.message });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Trạng thái bản xem trước 1 cảnh: empty | ready | running | queued | error | none (chưa dựng) */
function previewState(pid, settings, slot) {
  if (!slot.clip_file) return { state: "empty" };
  const key = previewKey(settings, slot);
  if (fs.existsSync(slotFile(pid, slot.id, key))) return { state: "ready", key };
  const r = Q.running;
  const mine = r?.type === "slot" && r.pid === pid && r.sid === slot.id;
  if (mine && r.key === key) return { state: "running", key };
  if ((mine && !r.key) || Q.tasks.some((t) => t.type === "slot" && t.pid === pid && t.sid === slot.id)) return { state: "queued", key };
  const err = Q.errors.get(`${pid}:${slot.id}`);
  if (err?.key === key) return { state: "error", key, error: err.error };
  return { state: "none", key };
}

function draftState(ctx) {
  const pid = ctx.p.id;
  if (!ctx.slots.some((s) => s.clip_file)) return { state: "empty" };
  const key = draftKey(ctx);
  if (fs.existsSync(draftFile(pid, key))) return { state: "ready", key };
  const r = Q.running;
  if (r?.type === "draft" && r.pid === pid && (r.key === key || !r.key)) return { state: "running", key };
  if (Q.tasks.some((t) => t.type === "draft" && t.pid === pid)) return { state: "queued", key };
  const err = Q.errors.get(`${pid}:draft`);
  if (err?.key === key) return { state: "error", key, error: err.error };
  return { state: "none", key };
}

const exporting = new Map(); // pid -> lô xuất gần nhất (xem exportProject; services/video.js chỉ chạy 1 việc xuất 1 lúc)

/** Kho clip của dự án (clip đã quay, AI chọn đoạn xếp vào cảnh): bỏ file đã bị xóa khỏi thư viện */
const MAX_POOL = 60;
function readPool(p) {
  const a = parse(p.clip_pool, []);
  return (Array.isArray(a) ? a : []).filter((n) => typeof n === "string" && exists("goc", n));
}
async function poolOut(p) {
  const out = [];
  for (const name of readPool(p)) {
    try {
      const i = await video.info("goc", name);
      if (i.width) out.push({ name, duration: i.duration, width: i.width, height: i.height, thumb: !!i.thumb });
    } catch {}
  }
  return out;
}
/**
 * Kho clip của dự án. names = mảng tên video gốc -> lưu đúng danh sách đó (bỏ trùng, kiểm tra có file);
 * names = null -> chỉ đọc. Trả danh sách hiện tại.
 */
async function setPool(pid, names = null) {
  const id = toId(pid);
  const [[p]] = id ? await db.query("SELECT clip_pool FROM video_projects WHERE id = ?", [id]) : [[null]];
  if (!p) notFound("dự án");
  if (names === null) return readPool(p);
  if (!Array.isArray(names)) fail("Danh sách clip không hợp lệ.");
  const keep = [];
  for (const raw of names) {
    const n = str(raw, 255);
    if (!n || keep.includes(n)) continue;
    if (!exists("goc", n)) fail(`Không tìm thấy video "${n}".`);
    keep.push(n);
  }
  if (keep.length > MAX_POOL) fail(`Tối đa ${MAX_POOL} clip cho 1 dự án.`);
  await db.query("UPDATE video_projects SET clip_pool = ? WHERE id = ?", [JSON.stringify(keep), id]);
  return keep;
}

/** Sản phẩm gắn với dự án (giá lẻ, bảo hành...; không trả giá vốn) */
async function productOut(id) {
  if (!id) return null;
  const [[r]] = await db.query("SELECT id, sku, name, brand, category, retail_price, warranty, stock FROM products WHERE id = ?", [id]);
  return r ? { ...r, retail_price: Number(r.retail_price || 0) } : null;
}

async function getProject(pid) {
  const ctx = await loadProject(pid);
  if (!ctx) notFound("dự án");
  const { p, settings, slots } = ctx;
  const used = slots.filter((s) => s.clip_file);
  const out = {
    id: p.id,
    name: p.name,
    template_id: p.template_id,
    template_name: p.template_name,
    status: p.status,
    output_file: p.output_file && exists("xuat", p.output_file) ? p.output_file : "",
    // Lần xuất gần nhất: mỗi khung hình 1 file (file đã bị xóa khỏi thư viện thì bỏ)
    outputs: parse(p.output_files, []).filter((o) => o && typeof o.file === "string" && exists("xuat", o.file)),
    sample_file: p.sample_file && exists("goc", p.sample_file) ? p.sample_file : "",
    pool: await poolOut(p),
    product: await productOut(p.product_id),
    settings,
    vars: varsOf(slots).map((v) => ({ ...v, value: settings.vars[v.key] || "" })),
    // Độ dài video: các cảnh chồng nhau ở chỗ chuyển cảnh
    total: round(used.reduce((t, s) => t + (s.end - s.start), 0) - planOf(ctx, used).ds.reduce((t, d) => t + d, 0), 2),
    created_at: iso(p.created_at),
    updated_at: iso(p.updated_at),
    slots: [],
    draft: draftState(ctx),
    job: exporting.has(p.id) ? batchStatus(exporting.get(p.id)) : null,
  };
  if (!out.outputs.length && out.output_file) out.outputs = [{ aspect: settings.aspect, file: out.output_file }];
  for (const s of slots) {
    const o = {
      id: s.id,
      idx: s.idx,
      title: s.title,
      shot: s.shot,
      guide: s.guide,
      dur: s.dur,
      clip_file: s.clip_file,
      clip_missing: false,
      clip_duration: null,
      start: s.start,
      end: s.end,
      len: s.clip_file ? round(s.end - s.start, 3) : 0,
      texts: s.texts,
      motion: s.motion,
      status: s.status,
      note: s.note,
      ai_note: s.ai_note,
      can_undo: s.history.length > 0,
      preview: previewState(p.id, settings, s),
      ref: s.ref,
    };
    if (s.clip_file) {
      // Độ dài video gốc (để kéo điểm cắt): đọc từ .cache, nhanh
      try {
        const i = await video.info("goc", s.clip_file);
        Object.assign(o, { clip_duration: i.duration, clip_width: i.width, clip_height: i.height });
      } catch {
        o.clip_missing = true;
      }
    }
    out.slots.push(o);
  }
  return out;
}

async function listProjects() {
  const [rows] = await db.query(
    `SELECT p.id, p.name, p.template_id, p.template_name, p.status, p.output_file, p.settings, p.created_at, p.updated_at,
            COALESCE(a.slots, 0) slots, COALESCE(a.filled, 0) filled, COALESCE(a.approved, 0) approved, COALESCE(a.total, 0) total,
            (SELECT s.clip_file FROM video_project_slots s WHERE s.project_id = p.id AND s.clip_file IS NOT NULL ORDER BY s.idx, s.id LIMIT 1) cover
     FROM video_projects p
     LEFT JOIN (
       SELECT project_id, COUNT(*) slots, SUM(clip_file IS NOT NULL) filled, SUM(status = 'OK') approved,
              SUM(CASE WHEN clip_file IS NOT NULL THEN clip_end - clip_start ELSE 0 END) total
       FROM video_project_slots GROUP BY project_id
     ) a ON a.project_id = p.id
     ORDER BY p.updated_at DESC, p.id DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    template_id: r.template_id,
    template_name: r.template_name,
    status: r.status,
    aspect: readSettings(r).aspect,
    output_file: r.output_file && exists("xuat", r.output_file) ? r.output_file : "",
    slots: Number(r.slots),
    filled: Number(r.filled),
    approved: Number(r.approved),
    total: round(Number(r.total), 2),
    cover: r.cover || "",
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  }));
}

async function withTx(fn) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const r = await fn(conn);
    await conn.commit();
    return r;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

const pad = (n) => String(n).padStart(2, "0");

/** Tạo dự án từ mẫu: chép các cảnh + cài đặt của mẫu. Trả về { id, warnings } */
async function createProject(body) {
  const tid = toId(body?.template_id);
  if (!tid) fail("Chọn mẫu để làm.");
  const t = await getTemplate(tid);
  const warnings = [];
  const settings = { ...t.spec.settings };
  if (settings.audio.music && !exists("nhac", settings.audio.music)) {
    warnings.push(`Nhạc "${settings.audio.music}" của mẫu không còn trong thư viện, đã bỏ nhạc.`);
    settings.audio = { ...settings.audio, music: "" };
  }
  settings.vars = Object.fromEntries(t.vars.map((v) => [v.key, ""]));
  const d = new Date();
  const name = str(body?.name, 150) || `${t.name} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`.slice(0, 150);
  const id = await withTx(async (conn) => {
    const sample = t.sample_file && !t.sample_missing ? t.sample_file : null;
    const [r] = await conn.query("INSERT INTO video_projects (template_id, template_name, name, settings, sample_file) VALUES (?,?,?,?,?)", [
      t.id,
      t.name,
      name,
      JSON.stringify(settings),
      sample,
    ]);
    const pid = r.insertId;
    // Cảnh mẫu (đoạn trong video mẫu) chép theo, để thẻ cảnh hiện "quay giống cảnh này"
    const rows = t.spec.slots.map((s, i) => [
      pid, i, s.title, s.shot || null, s.guide || null, s.dur, JSON.stringify(s.texts),
      sample && s.ref ? s.ref.start : null, sample && s.ref ? s.ref.end : null, s.motion || null,
    ]);
    await conn.query("INSERT INTO video_project_slots (project_id, idx, title, shot, guide, dur, texts, ref_start, ref_end, motion) VALUES ?", [rows]);
    return pid;
  });
  return { id, warnings };
}

/** Đổi tên / cài đặt chung / chữ thay thế. Bản xem trước bị ảnh hưởng thì tự dựng lại */
async function updateProject(pid, body) {
  const b = body || {};
  const ctx = await loadProject(pid);
  if (!ctx) notFound("dự án");
  const fields = {};
  if ("name" in b) {
    const name = str(b.name, 150);
    if (!name) fail("Nhập tên dự án.");
    fields.name = name;
  }
  if ("settings" in b || "vars" in b) {
    const raw = b.settings && typeof b.settings === "object" ? b.settings : {};
    // Chỉ kiểm tra nhạc khi đổi nhạc (nhạc cũ bị xóa khỏi thư viện vẫn lưu được cài đặt khác)
    const settings = normSettings(raw, ctx.settings, { checkMusic: !!(raw.audio && "music" in raw.audio) });
    settings.vars = normVars(b.vars !== undefined ? b.vars : raw.vars, ctx.settings.vars);
    fields.settings = JSON.stringify(settings);
  }
  if (Object.keys(fields).length) {
    await db.query(`UPDATE video_projects SET ${Object.keys(fields).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...Object.values(fields), ctx.p.id]);
    queueOutdated(ctx.p.id, await loadProject(ctx.p.id));
  }
  return getProject(ctx.p.id);
}

/** Đưa vào hàng đợi các cảnh có clip mà chưa có bản xem trước đúng thông số hiện tại */
function queueOutdated(pid, ctx, onlyIds = null) {
  let n = 0;
  for (const s of ctx.slots) {
    if (!s.clip_file || (onlyIds && !onlyIds.includes(s.id))) continue;
    const st = previewState(pid, ctx.settings, s).state;
    if (st === "ready" || st === "queued" || st === "running") continue;
    // Cảnh lỗi chỉ dựng lại khi chọn đích danh (tránh lặp lỗi mãi)
    if (st === "error" && !onlyIds) continue;
    enqueue({ type: "slot", pid, sid: s.id });
    n++;
  }
  return n;
}

// Xóa file của dự án đã xóa. Windows không cho xóa file đang mở (FFmpeg đang dựng dở cảnh đó -> EPERM/EBUSY):
// bỏ qua file đó, ghi nhớ tiền tố rồi xóa lại sau khi việc dựng xong (pump) và mỗi LEFTOVER_MS.
const leftovers = new Set();
const LEFTOVER_MS = 60 * 1000;
let leftoverTimer = null;

function removeFiles(prefix) {
  let dir;
  try {
    dir = previewDir();
  } catch {
    return true;
  }
  let clean = true;
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith(prefix)) continue;
    try {
      fs.rmSync(path.join(dir, f), { force: true });
    } catch (e) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      clean = false;
    }
  }
  return clean;
}

function sweepLeftovers() {
  for (const prefix of [...leftovers]) {
    // Việc đang dựng thuộc dự án này: còn có thể ghi thêm file -> giữ lại, xóa tiếp khi việc đó xong
    const busy = Q.running && prefix === `p${Q.running.pid}-`;
    try {
      if (removeFiles(prefix) && !busy) leftovers.delete(prefix);
    } catch {
      leftovers.delete(prefix);
    }
  }
  if (leftovers.size && !leftoverTimer) {
    leftoverTimer = setTimeout(() => {
      leftoverTimer = null;
      sweepLeftovers();
    }, LEFTOVER_MS);
    leftoverTimer.unref?.();
  }
}

function removeProjectFiles(prefix) {
  leftovers.add(prefix);
  sweepLeftovers();
}

async function deleteProject(pid) {
  const id = toId(pid);
  const [r] = id ? await db.query("DELETE FROM video_projects WHERE id = ?", [id]) : [{ affectedRows: 0 }];
  if (!r.affectedRows) notFound("dự án");
  Q.tasks = Q.tasks.filter((t) => t.pid !== id);
  for (const k of [...Q.errors.keys()]) if (k.startsWith(`${id}:`)) Q.errors.delete(k);
  exporting.delete(id);
  removeProjectFiles(`p${id}-`);
}

// ---------- Cảnh ----------
async function lockSlot(conn, pid, sid) {
  const [[s]] =
    toId(pid) && toId(sid)
      ? await conn.query("SELECT * FROM video_project_slots WHERE id = ? AND project_id = ? FOR UPDATE", [toId(sid), toId(pid)])
      : [[null]];
  if (!s) notFound("cảnh");
  return readSlot(s);
}

const touch = (conn, pid) => conn.query("UPDATE video_projects SET updated_at = NOW() WHERE id = ?", [pid]);

/**
 * Sửa 1 cảnh: clip_file, start, end, texts (đổi hình / chữ -> lưu bản cũ để hoàn tác, trạng thái về "chờ duyệt"),
 * status (OK = duyệt, REDO = cần sửa, READY), note, title, shot, guide, dur.
 * opts.aiNote: AI xếp clip ghi vì sao chọn đoạn này (người dùng tự đổi clip / đoạn cắt thì ghi chú AI bị xóa).
 */
async function updateSlot(pid, sid, body, opts = {}) {
  const b = body || {};
  const r = await withTx(async (conn) => {
    const s = await lockSlot(conn, pid, sid);
    const cur = { clip_file: s.clip_file, start: s.start, end: s.end, texts: s.texts, motion: s.motion };
    const next = { ...cur };
    if ("clip_file" in b) {
      const f = b.clip_file ? str(b.clip_file, 255) : null;
      if (f && f !== cur.clip_file) {
        if (!exists("goc", f)) fail(`Không tìm thấy video "${f}".`);
        const info = await video.info("goc", f);
        if (!info.width) fail(`"${f}" không phải video đọc được.`);
        // Clip mới: lấy từ đầu, dài bằng cảnh của mẫu (clip ngắn hơn thì lấy hết)
        Object.assign(next, { clip_file: f, start: 0, end: round(Math.min(info.duration || s.dur, s.dur)) });
      } else if (!f) Object.assign(next, { clip_file: null, start: 0, end: 0 });
    }
    if (next.clip_file && ("start" in b || "end" in b)) {
      const D = (await video.info("goc", next.clip_file)).duration || 0;
      let st = "start" in b ? num(b.start, NaN) : next.start;
      let en = "end" in b ? num(b.end, NaN) : next.end;
      if (!Number.isFinite(st) || !Number.isFinite(en)) fail("Điểm cắt không hợp lệ.");
      // Không tự dời điểm đầu: đoạn quá ngắn thì báo, để người dùng tự chọn lại
      st = clamp(st, 0, D);
      en = clamp(en, 0, D);
      if (en - st < MIN_CLIP - 1e-9) fail("Đoạn cắt quá ngắn (cần ít nhất 0,2 giây).");
      next.start = round(st);
      next.end = round(en);
    }
    if ("texts" in b) next.texts = normTexts(b.texts);
    if ("motion" in b) next.motion = normMotion(b.motion);
    const changed =
      cur.clip_file !== next.clip_file ||
      cur.start !== next.start ||
      cur.end !== next.end ||
      cur.motion !== next.motion ||
      JSON.stringify(cur.texts) !== JSON.stringify(next.texts);

    let status = changed ? (next.clip_file ? "READY" : "EMPTY") : s.status;
    if ("status" in b) {
      const want = String(b.status || "").toUpperCase();
      if (!["READY", "OK", "REDO"].includes(want)) fail("Trạng thái không hợp lệ.");
      if (!next.clip_file) fail("Cảnh chưa có clip, chưa duyệt được.");
      status = want;
    }
    if (!next.clip_file) status = "EMPTY";

    const f = { clip_file: next.clip_file, clip_start: next.start, clip_end: next.end, texts: JSON.stringify(next.texts), motion: next.motion || null, status };
    if ("note" in b) f.note = str(b.note, 500) || null;
    if ("title" in b) f.title = str(b.title, 255) || s.title;
    if ("shot" in b) f.shot = str(b.shot, 50) || null;
    if ("guide" in b) f.guide = str(b.guide, 1000) || null;
    if ("dur" in b) f.dur = clamp(round(num(b.dur, s.dur), 2), MIN_DUR, MAX_DUR);
    if (opts.aiNote !== undefined) f.ai_note = str(opts.aiNote, 500) || null;
    else if (changed && (cur.clip_file !== next.clip_file || cur.start !== next.start || cur.end !== next.end)) f.ai_note = null;
    if (changed) f.history = JSON.stringify([...s.history, { ...cur, at: new Date().toISOString() }].slice(-MAX_HISTORY));
    await conn.query(`UPDATE video_project_slots SET ${Object.keys(f).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...Object.values(f), s.id]);
    await touch(conn, toId(pid));
    return { changed, clip: next.clip_file };
  });
  if (r.changed && r.clip) enqueue({ type: "slot", pid: toId(pid), sid: toId(sid) });
  return getProject(pid);
}

/** Quay lại bản trước của cảnh (clip, đoạn cắt, chữ) */
async function undoSlot(pid, sid) {
  const r = await withTx(async (conn) => {
    const s = await lockSlot(conn, pid, sid);
    const prev = s.history[s.history.length - 1];
    if (!prev) fail("Cảnh này chưa có bản trước để hoàn tác.");
    if (prev.clip_file && !exists("goc", prev.clip_file)) fail(`Bản trước dùng video "${prev.clip_file}" đã bị xóa.`);
    await conn.query(
      "UPDATE video_project_slots SET clip_file = ?, clip_start = ?, clip_end = ?, texts = ?, motion = ?, status = ?, history = ?, ai_note = NULL WHERE id = ?",
      [
        prev.clip_file || null,
        num(prev.start),
        num(prev.end),
        JSON.stringify(normTexts(prev.texts)),
        normMotion(prev.motion) || null,
        prev.clip_file ? "READY" : "EMPTY",
        JSON.stringify(s.history.slice(0, -1)),
        s.id,
      ],
    );
    await touch(conn, toId(pid));
    return { clip: prev.clip_file };
  });
  if (r.clip) enqueue({ type: "slot", pid: toId(pid), sid: toId(sid) });
  return getProject(pid);
}

async function renumber(conn, pid) {
  const [rows] = await conn.query("SELECT id, idx FROM video_project_slots WHERE project_id = ? ORDER BY idx, id", [pid]);
  for (let i = 0; i < rows.length; i++) if (rows[i].idx !== i) await conn.query("UPDATE video_project_slots SET idx = ? WHERE id = ?", [i, rows[i].id]);
}

/** Thêm cảnh (sau cảnh after_id, không có thì thêm cuối) */
async function addSlot(pid, body) {
  const id = toId(pid);
  await withTx(async (conn) => {
    const [[p]] = id ? await conn.query("SELECT id FROM video_projects WHERE id = ? FOR UPDATE", [id]) : [[null]];
    if (!p) notFound("dự án");
    const [rows] = await conn.query("SELECT id, idx FROM video_project_slots WHERE project_id = ? ORDER BY idx, id", [id]);
    if (rows.length >= MAX_SLOTS) fail(`Tối đa ${MAX_SLOTS} cảnh.`);
    const after = rows.find((x) => x.id === toId(body?.after_id));
    const at = after ? rows.indexOf(after) + 1 : rows.length;
    const s = normSlot({ title: body?.title, dur: body?.dur, guide: body?.guide, shot: body?.shot }, at);
    await renumber(conn, id);
    await conn.query("UPDATE video_project_slots SET idx = idx + 1 WHERE project_id = ? AND idx >= ?", [id, at]);
    await conn.query("INSERT INTO video_project_slots (project_id, idx, title, shot, guide, dur, texts) VALUES (?,?,?,?,?,?, '[]')", [
      id,
      at,
      s.title,
      s.shot || null,
      s.guide || null,
      s.dur,
    ]);
    await touch(conn, id);
  });
  return getProject(id);
}

async function deleteSlot(pid, sid) {
  const id = toId(pid);
  await withTx(async (conn) => {
    const s = await lockSlot(conn, pid, sid);
    const [[{ n }]] = await conn.query("SELECT COUNT(*) n FROM video_project_slots WHERE project_id = ?", [id]);
    if (Number(n) <= 1) fail("Dự án cần ít nhất 1 cảnh.");
    await conn.query("DELETE FROM video_project_slots WHERE id = ?", [s.id]);
    await renumber(conn, id);
    await touch(conn, id);
  });
  Q.tasks = Q.tasks.filter((t) => !(t.type === "slot" && t.pid === id && t.sid === toId(sid)));
  Q.errors.delete(`${id}:${toId(sid)}`);
  removeFiles(`p${id}-s${toId(sid)}-`);
  return getProject(id);
}

/** Đổi chỗ cảnh với cảnh trước (dir < 0) / sau (dir > 0) */
async function moveSlot(pid, sid, dir) {
  const id = toId(pid);
  const d = Number(dir) < 0 ? -1 : 1;
  await withTx(async (conn) => {
    const s = await lockSlot(conn, pid, sid);
    await renumber(conn, id);
    const [rows] = await conn.query("SELECT id FROM video_project_slots WHERE project_id = ? ORDER BY idx, id", [id]);
    const i = rows.findIndex((x) => x.id === s.id);
    const j = i + d;
    if (j < 0 || j >= rows.length) return;
    await conn.query("UPDATE video_project_slots SET idx = ? WHERE id = ?", [j, rows[i].id]);
    await conn.query("UPDATE video_project_slots SET idx = ? WHERE id = ?", [i, rows[j].id]);
    await touch(conn, id);
  });
  return getProject(id);
}

/** Dựng bản xem trước: slot_ids = các cảnh chọn (dựng lại cả cảnh lỗi); bỏ trống = mọi cảnh chưa có bản đúng */
async function queuePreviews(pid, body) {
  const ctx = await loadProject(pid);
  if (!ctx) notFound("dự án");
  const ids = Array.isArray(body?.slot_ids) ? body.slot_ids.map(toId).filter(Boolean) : null;
  if (ids) for (const sid of ids) Q.errors.delete(`${ctx.p.id}:${sid}`);
  const queued = queueOutdated(ctx.p.id, ctx, ids);
  return { queued, project: await getProject(ctx.p.id) };
}

/** File xem trước của cảnh. key: bản cụ thể; bỏ trống = bản đúng thông số hiện tại */
async function slotPreviewFile(pid, sid, key) {
  const ctx = await loadProject(pid);
  const slot = ctx?.slots.find((s) => s.id === toId(sid));
  if (!slot) notFound("cảnh");
  const k = /^[0-9a-f]{16}$/.test(String(key || "")) ? key : slot.clip_file ? previewKey(ctx.settings, slot) : "";
  const f = k ? slotFile(ctx.p.id, slot.id, k) : "";
  if (!f || !fs.existsSync(f)) fail("Cảnh này chưa có bản xem trước.", 404);
  return f;
}

/** Xem nháp cả video: dựng các cảnh còn thiếu rồi nối. Trả về dự án (kèm trạng thái bản nháp) */
async function requestDraft(pid) {
  const ctx = await loadProject(pid);
  if (!ctx) notFound("dự án");
  if (!ctx.slots.some((s) => s.clip_file)) fail("Chưa có cảnh nào có clip.");
  const st = draftState(ctx).state;
  if (st === "ready" || st === "running" || st === "queued") return getProject(ctx.p.id);
  // Bấm lại sau khi lỗi: thử lại cả các cảnh lỗi
  Q.errors.delete(`${ctx.p.id}:draft`);
  for (const s of ctx.slots) if (s.clip_file) Q.errors.delete(`${ctx.p.id}:${s.id}`);
  queueOutdated(ctx.p.id, ctx);
  enqueue({ type: "draft", pid: ctx.p.id, tries: 0 });
  return getProject(ctx.p.id);
}

async function draftPath(pid, key) {
  const ctx = await loadProject(pid);
  if (!ctx) notFound("dự án");
  const k = /^[0-9a-f]{16}$/.test(String(key || "")) ? key : draftKey(ctx);
  const f = draftFile(ctx.p.id, k);
  if (!fs.existsSync(f)) fail("Chưa có bản nháp.", 404);
  return f;
}

/**
 * Yêu cầu xuất bản cuối (cho services/video.js): các cảnh nối nhau, chữ đổi sang thời gian của cả video.
 * Có chuyển cảnh: cảnh sau bắt đầu sớm hơn d giây (chồng lên cuối cảnh trước); chữ "đến hết cảnh" tắt ở giữa lúc chuyển.
 * aspect / suffix: xuất thêm khung hình khác (xuất nhiều khung cùng lúc), tên file thêm đuôi khung hình.
 */
function exportSpec(ctx, { skipEmpty = false, aspect = "", suffix = false } = {}) {
  const { settings, slots, p } = ctx;
  const empty = slots.filter((s) => !s.clip_file);
  if (empty.length && !skipEmpty) {
    fail(`Cảnh ${empty.map((s) => s.idx + 1).join(", ")} chưa có clip.`, 400, { code: "EMPTY_SLOTS", empty: empty.map((s) => s.id) });
  }
  const used = slots.filter((s) => s.clip_file);
  if (!used.length) fail("Chưa có cảnh nào có clip.");
  const gone = used.filter((s) => !exists("goc", s.clip_file));
  if (gone.length) fail(`Cảnh ${gone.map((s) => s.idx + 1).join(", ")}: video gốc đã bị xóa, chọn clip khác.`);
  const missing = varsOf(used).filter((v) => !str(settings.vars[v.key], 200));
  if (missing.length) fail(`Chưa điền: ${missing.map((v) => v.label).join(", ")}.`, 400, { code: "MISSING_VARS", vars: missing.map((v) => v.key) });

  const clips = [];
  const texts = [];
  const plan = planOf(ctx, used);
  let off = 0;
  used.forEach((s, k) => {
    const len = s.end - s.start;
    const dNext = plan.ds[k] || 0;
    clips.push({ file: s.clip_file, start: s.start, end: s.end, ...(s.motion ? { motion: s.motion } : {}) });
    for (const t of filledTexts(s, settings.vars)) {
      if (t.from >= len) continue;
      const end = t.to ? Math.min(t.to, len) : len - dNext / 2;
      texts.push({ ...t, from: round(off + t.from), to: round(off + Math.max(t.from + 0.1, end)) });
    }
    off += len - dNext;
  });
  const a = ASPECTS[aspect] ? aspect : settings.aspect;
  return {
    clips,
    texts,
    trans: settings.trans,
    aspect: a,
    fit: settings.fit,
    logo: settings.logo,
    audio: settings.audio,
    fade: settings.fade,
    quality: settings.quality,
    speed: 1,
    name: suffix ? `${p.name} ${a.replace(":", "x")}` : p.name,
  };
}

/**
 * Xuất bản cuối: khung chính + các khung xuất thêm (settings.more_aspects), nối tiếp nhau (máy chỉ xuất 1 video 1 lúc).
 * Lô xuất của dự án: { ids, aspects, step, files, state, error, skipEmpty, stop }
 */
async function exportProject(pid, body) {
  const ctx = await loadProject(pid);
  if (!ctx) notFound("dự án");
  const skipEmpty = body?.skip_empty === true;
  exportSpec(ctx, { skipEmpty }); // kiểm tra trước: cảnh trống, chữ chưa điền...
  const id = ctx.p.id;
  if (exporting.get(id)?.state === "running") fail("Đang xuất video của dự án này, chờ xong rồi thử lại.", 409); // máy khác đang xuất dở: xuất thêm dự án KHÁC thì xếp hàng chờ
  const aspects = [ctx.settings.aspect, ...ctx.settings.more_aspects];
  const b = { ids: [], aspects, step: 0, files: [], state: "running", error: "", skipEmpty, stop: false };
  await exportStep(id, b); // máy đang bận xuất -> báo lỗi, lô cũ (nếu đang chạy) giữ nguyên
  exporting.set(id, b);
  return batchStatus(b);
}

async function exportStep(pid, b) {
  const ctx = await loadProject(pid);
  if (!ctx) fail("Dự án đã bị xóa.", 404);
  const aspect = b.aspects[b.step];
  const spec = exportSpec(ctx, { skipEmpty: b.skipEmpty, aspect, suffix: b.aspects.length > 1 });
  const job = await video.render(spec, {
    notify: false, // báo 1 lần khi cả lô xong (bên dưới), không báo từng khung
    onDone: async (j) => {
      b.files.push({ aspect, file: j.name });
      await db.query("UPDATE video_projects SET status = 'DONE', output_file = ?, output_files = ? WHERE id = ?", [b.files[0].file, JSON.stringify(b.files), pid]);
    },
    onEnd: (j) => {
      if (exporting.has(pid) && exporting.get(pid) !== b) return; // đã có lô mới hơn
      if (j.state !== "done") {
        video.notifyJob(j);
        return Object.assign(b, { state: j.state, error: j.error || "" });
      }
      b.step++;
      if (b.step >= b.aspects.length) {
        video.notifyJob({ ...j, name: b.files.length > 1 ? `${b.files.length} file (${b.files.map((f) => f.file).join(", ")})` : j.name });
        return (b.state = "done");
      }
      if (b.stop) return Object.assign(b, { state: "cancelled", error: "Đã hủy." });
      exportStep(pid, b).catch((e) => Object.assign(b, { state: "error", error: e.message }));
    },
  });
  b.ids.push(job.id);
}

/** Trạng thái lô xuất cho giao diện: như việc xuất của services/video.js (+ đang xuất file thứ mấy / khung nào) */
function batchStatus(b) {
  const lastId = b.ids[b.ids.length - 1];
  const st = lastId ? video.status(lastId) : { state: "idle" };
  const cur = st.id && st.id === lastId ? st : null;
  const i = Math.min(b.step, b.aspects.length - 1);
  const out = { state: b.state, job_id: lastId || null, step: i + 1, of: b.aspects.length, aspect: b.aspects[i], files: b.files };
  if (b.state === "running") Object.assign(out, { percent: cur?.state === "running" ? cur.percent : 0, eta: cur?.state === "running" ? cur.eta : null, ahead: cur?.state === "queued" ? cur.ahead : 0 });
  else if (b.state !== "done") out.error = b.error;
  return out;
}
// Bấm Hủy (services/video.js): lô đang chạy không xuất tiếp file sau
video.onCancel.add(() => {
  for (const b of exporting.values()) if (b.state === "running") b.stop = true;
});

/** Mẫu / dự án đang dùng file này (để chặn xóa video gốc / nhạc đang dùng) */
async function fileUsage(kind, name) {
  const out = [];
  if (kind === "goc") {
    const [rows] = await db.query(
      "SELECT DISTINCT p.name, s.idx FROM video_project_slots s JOIN video_projects p ON p.id = s.project_id WHERE s.clip_file = ? ORDER BY p.name, s.idx",
      [name],
    );
    for (const r of rows) out.push(`dự án "${r.name}" (cảnh ${r.idx + 1})`);
    const [tpl] = await db.query("SELECT name FROM video_templates WHERE sample_file = ?", [name]);
    for (const r of tpl) out.push(`mẫu "${r.name}" (video mẫu)`);
  } else if (kind === "nhac") {
    // Tên file đã an toàn (chữ, số, - _ .), JSON.stringify không đổi gì; chỉ thoát ký tự đặc biệt của LIKE
    const like = `%${JSON.stringify(`${name}`).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const [tpl] = await db.query("SELECT name FROM video_templates WHERE spec LIKE ?", [like]);
    for (const r of tpl) out.push(`mẫu "${r.name}"`);
    const [pr] = await db.query("SELECT name FROM video_projects WHERE settings LIKE ?", [like]);
    for (const r of pr) out.push(`dự án "${r.name}"`);
  }
  return out;
}

module.exports = {
  DEFAULT_SETTINGS,
  VAR_LABELS,
  MAX_SLOTS,
  MAX_SLOT_TEXTS,
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  copyTemplate,
  listProjects,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  updateSlot,
  undoSlot,
  addSlot,
  deleteSlot,
  moveSlot,
  queuePreviews,
  slotPreviewFile,
  requestDraft,
  draftPath,
  exportProject,
  exportSpec,
  fileUsage,
  whenIdle,
  // AI xếp clip (services/video-assist.js)
  loadProject,
  setPool,
  productOut,
  varsOf,
  // cho test
  _normSpec: normSpec,
  _varsOf: varsOf,
  _fill: fill,
  _Q: Q,
};
