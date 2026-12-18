// PHỤ ĐỀ + CẮT KHOẢNG LẶNG (talking head): 1 video nói trước máy -> tự cắt chỗ im lặng, tự gõ phụ đề từ lời nói, người dùng sửa chữ /
// cắt bỏ câu nói / chọn font -> xuất MP4 có phụ đề (FFmpeg + libass, services/video-ass.js).
// 1. FFmpeg tách tiếng (mp3 mono nhỏ) + silencedetect (các khoảng lặng >= 0,2 giây; lưu thô, chỉnh ngưỡng "im lặng từ / chừa trước / chừa sau" ở giao diện).
// 2. Whisper của OpenAI (key OpenAI trong Cài đặt AI) cho từng từ + mốc giây -> gom thành câu phụ đề; từ đệm (ừm, ờ...) được đánh dấu để cắt.
// 3. Dự án phụ đề lưu file JSON (<thư mục video>\.cache\phu-de\<mã>.json); giao diện sửa rồi PUT lại.
// 4. Xuất: các đoạn giữ lại (không im lặng, không bị cắt) nối bằng concat demuxer + phụ đề đổi sang giờ video xuất ra -> video.render.
// Phân tích chạy nền, 1 việc 1 lúc (GET /api/video/subs/job). Không sửa video gốc.
const fs = require("fs");
const os = require("os");
const path = require("path");
const db = require("../config/db");
const video = require("./video");
const ass = require("./video-ass");
const fonts = require("./video-fonts");

const { VideoError } = video;
const MAX_DUR = 3600; // giây / video (mp3 32 kbps ~ 14 MB, dưới giới hạn 25 MB của Whisper)
const MAX_SENT = 3000;
const NOISE_DB = -32; // ngưỡng im lặng mặc định
const MIN_SILENCE = 0.2; // khoảng lặng ngắn nhất lưu lại
const WHISPER_USD_PER_MIN = 0.006;
const FILLERS = new Set(["ừm", "ừ", "ờ", "ờm", "ưm", "ừmm", "ừh", "ờh", "ừmmm", "hm", "hmm", "uhm", "uh", "um", "umm"]);
const SENTENCE_GAP = 0.5; // nghỉ dài hơn mức này -> sang câu mới
const SENTENCE_WORDS = 8;
const SENTENCE_DUR = 3.5;

const fail = (msg, status = 400) => {
  throw Object.assign(new VideoError(msg), { status });
};
const num = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const str = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const pretty = (n) => String(n || "").replace(/^\d{8}-\d{6}_/, "").replace(/\.[^.]+$/, "");

const DEFAULT_SETTINGS = {
  silence: { on: true, min: 0.4, before: 0.08, after: 0.15, noise: NOISE_DB }, // im lặng từ (giây), chừa trước / sau khi nói, ngưỡng dB
  cut_fillers: true,
  language: "vi",
};
const DEFAULT_VIEW = { aspect: "9:16", fit: "blur", quality: 1080, subs_on: true };

// ---------------- Đoạn giữ lại (hàm thuần, giao diện có bản y hệt: src/js/video-subs-core.js) ----------------
/**
 * Các đoạn video GIỮ LẠI [{ start, end }]: toàn video trừ (khoảng lặng đủ dài, đã chừa trước / sau khi nói)
 * trừ (từ đệm nếu bật) trừ (câu bị "cắt bỏ đoạn nói"). Đoạn ngắn hơn 0,2 giây bị bỏ.
 */
function keepRanges(p) {
  const D = p.duration;
  const st = p.settings.silence;
  const cuts = [];
  if (st.on) {
    for (const s of p.silences) {
      if (s.end - s.start < st.min) continue;
      const a = s.start < 0.05 ? s.start : s.start + st.after; // im lặng ở đầu video: cắt luôn, không cần chừa
      const b = s.end > D - 0.05 ? s.end : s.end - st.before;
      if (b - a >= 0.05) cuts.push([a, b]);
    }
  }
  if (p.settings.cut_fillers) for (const f of p.fillers) cuts.push([f.start - 0.02, f.end + 0.02]);
  for (const s of p.sentences) if (s.cut) cuts.push([s.start, s.end]);
  cuts.sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const c of cuts) {
    const last = merged[merged.length - 1];
    if (last && c[0] <= last[1]) last[1] = Math.max(last[1], c[1]);
    else merged.push([c[0], c[1]]);
  }
  const keep = [];
  let pos = 0;
  for (const [a, b] of merged) {
    if (a - pos >= 0.2) keep.push({ start: r3(pos), end: r3(Math.min(a, D)) });
    pos = Math.max(pos, b);
  }
  if (D - pos >= 0.2) keep.push({ start: r3(pos), end: r3(D) });
  return keep;
}

/** Giờ video gốc -> giờ video xuất ra (qua các đoạn giữ lại). Rơi vào chỗ đã cắt thì lấy giờ tại mép chỗ cắt. */
function toOut(keep, t) {
  let acc = 0;
  for (const k of keep) {
    if (t < k.start) return acc; // nằm trong chỗ đã cắt trước đoạn này: lấy mép (cuối đoạn trước = đầu đoạn sau trong video xuất ra)
    if (t <= k.end) return acc + (t - k.start);
    acc += k.end - k.start;
  }
  return acc;
}

/** Dòng phụ đề theo giờ video xuất ra: bỏ câu ẩn / bị cắt / quá ngắn sau khi cắt */
function exportLines(p, keep) {
  const lines = [];
  for (const s of p.sentences) {
    if (s.hidden || s.cut || !String(s.text).trim()) continue;
    const a = toOut(keep, s.start);
    const b = toOut(keep, s.end);
    if (b - a < 0.25) continue;
    lines.push({ start: r3(a), end: r3(b), text: s.text });
  }
  return lines;
}

// ---------------- Whisper ----------------
/** Mặc định: Whisper của OpenAI. Test thay bằng hàm giả (setTranscriber). -> { words: [{ word, start, end }] } */
let transcriber = async (audioPath, { language, signal }) => {
  const key = db.getConfig().ai?.openai?.api_key || "";
  if (!key) fail("Chưa có API key OpenAI. Phụ đề tự động dùng Whisper của OpenAI: vào Trợ lý AI → API key & cài đặt để nhập key.", 400);
  const OpenAI = require("openai").default || require("openai");
  const client = new OpenAI({ apiKey: key });
  try {
    const r = await client.audio.transcriptions.create(
      { file: fs.createReadStream(audioPath), model: "whisper-1", response_format: "verbose_json", timestamp_granularities: ["word"], ...(language && language !== "auto" ? { language } : {}) },
      { signal },
    );
    return { words: (r.words || []).map((w) => ({ word: String(w.word || ""), start: Number(w.start), end: Number(w.end) })) };
  } catch (e) {
    if (signal?.aborted) throw Object.assign(new VideoError("Đã hủy."), { aborted: true });
    const m = String(e?.message || e);
    if (/401|Incorrect API key|invalid_api_key/i.test(m)) fail("API key OpenAI không đúng hoặc đã bị thu hồi.", 502);
    if (/insufficient_quota|quota|billing/i.test(m)) fail("Tài khoản OpenAI hết tiền / hết hạn mức.", 502);
    if (/connect|ENOTFOUND|ECONN|fetch failed/i.test(m)) fail("Không kết nối được tới OpenAI (kiểm tra Internet của máy chủ).", 502);
    fail(`Lỗi Whisper (OpenAI): ${m.slice(0, 240)}`, 502);
  }
};

const normWord = (w) => String(w).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Từ Whisper -> { sentences, fillers }. Từ đệm bị bỏ khỏi chữ, nhớ mốc để cắt. */
function groupWords(words) {
  const sentences = [];
  const fillers = [];
  let cur = null;
  const close = () => {
    if (cur && cur.words.length) {
      sentences.push({ start: r3(cur.words[0].start), end: r3(cur.words[cur.words.length - 1].end), text: cur.words.map((w) => w.word.trim()).join(" ") });
    }
    cur = null;
  };
  for (const w of words) {
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end) || !String(w.word).trim()) continue;
    if (FILLERS.has(normWord(w.word))) {
      fillers.push({ start: r3(w.start), end: r3(w.end) });
      if (cur && w.start - cur.words[cur.words.length - 1].end > 0.15) close(); // từ đệm giữa 2 khoảng nghỉ: tách câu
      continue;
    }
    if (cur) {
      const last = cur.words[cur.words.length - 1];
      if (w.start - last.end >= SENTENCE_GAP || cur.words.length >= SENTENCE_WORDS || w.end - cur.words[0].start > SENTENCE_DUR || /[.?!]$/.test(last.word.trim())) close();
    }
    if (!cur) cur = { words: [] };
    cur.words.push(w);
  }
  close();
  return { sentences: sentences.map((s, i) => ({ id: i + 1, ...s, text: str(s.text, 300), cut: false, hidden: false })), fillers };
}

// ---------------- FFmpeg ----------------
/** Khoảng lặng: [{ start, end }] (giây), ngắn nhất MIN_SILENCE */
async function detectSilence(file, duration, noise, opts = {}) {
  const log = String(await video.run(["-i", file, "-vn", "-sn", "-af", `silencedetect=noise=${clamp(num(noise, NOISE_DB), -60, -10)}dB:d=${MIN_SILENCE}`, "-f", "null", "-"], opts));
  const out = [];
  let start = null;
  for (const line of log.split(/\r?\n/)) {
    const a = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (a) start = Math.max(0, Number(a[1]));
    const b = /silence_end:\s*([\d.]+)/.exec(line);
    if (b && start !== null) {
      out.push({ start: r3(start), end: r3(Math.min(duration, Number(b[1]))) });
      start = null;
    }
  }
  if (start !== null && duration - start >= MIN_SILENCE) out.push({ start: r3(start), end: r3(duration) }); // lặng tới hết video
  return out;
}

// ---------------- Lưu dự án ----------------
const dirOf = () => {
  const d = path.join(video.sub(".cache"), "phu-de");
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const fileOf = (id) => {
  if (!/^[a-z0-9]{6,20}$/.test(String(id))) fail("Mã dự án phụ đề không hợp lệ.", 404);
  return path.join(dirOf(), `${id}.json`);
};

function load(id) {
  const f = fileOf(id);
  if (!fs.existsSync(f)) fail("Không tìm thấy dự án phụ đề.", 404);
  return JSON.parse(fs.readFileSync(f, "utf8"));
}
function save(p) {
  p.updated = new Date().toISOString();
  const f = fileOf(p.id);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(p));
  fs.renameSync(`${f}.tmp`, f);
  return p;
}

const normSettings = (s, base = DEFAULT_SETTINGS) => {
  const x = s && typeof s === "object" ? s : {};
  const sl = x.silence && typeof x.silence === "object" ? x.silence : {};
  const b = base.silence;
  return {
    silence: {
      on: sl.on === undefined ? b.on : !!sl.on,
      min: clamp(num(sl.min, b.min), 0.2, 3),
      before: clamp(num(sl.before, b.before), 0, 1),
      after: clamp(num(sl.after, b.after), 0, 1),
      noise: clamp(num(sl.noise, b.noise), -60, -10),
    },
    cut_fillers: x.cut_fillers === undefined ? base.cut_fillers : !!x.cut_fillers,
    language: ["vi", "en", "auto"].includes(x.language) ? x.language : base.language,
  };
};
const normView = (v, base = DEFAULT_VIEW) => {
  const x = v && typeof v === "object" ? v : {};
  return {
    aspect: video.ASPECTS[x.aspect] ? x.aspect : base.aspect,
    fit: ["blur", "pad", "crop"].includes(x.fit) ? x.fit : base.fit,
    quality: [480, 720, 1080].includes(Number(x.quality)) ? Number(x.quality) : base.quality,
    subs_on: x.subs_on === undefined ? base.subs_on : !!x.subs_on,
  };
};
const normSentences = (list, D) => {
  const seen = new Set();
  let next = 1 + Math.max(0, ...(Array.isArray(list) ? list : []).map((s) => num(s?.id)));
  return (Array.isArray(list) ? list : []).slice(0, MAX_SENT).map((s) => {
    let id = Math.floor(num(s?.id));
    if (id < 1 || seen.has(id)) id = next++;
    seen.add(id);
    const start = clamp(num(s?.start), 0, D);
    const end = clamp(num(s?.end, start + 1), start, D);
    return { id, start: r3(start), end: r3(end), text: str(s?.text, 300), cut: !!s?.cut, hidden: !!s?.hidden };
  });
};

/** Thông tin ngắn cho danh sách */
const brief = (p) => ({ id: p.id, name: p.name, file: p.file, duration: p.duration, sentences: p.sentences.length, updated: p.updated, created: p.created });

function list() {
  const out = [];
  for (const f of fs.readdirSync(dirOf())) {
    if (!f.endsWith(".json")) continue;
    try {
      out.push(brief(JSON.parse(fs.readFileSync(path.join(dirOf(), f), "utf8"))));
    } catch {}
  }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

/** Giao diện sửa: nhận từng phần (name, settings, view, style, sentences) -> lưu */
function update(id, body) {
  const p = load(id);
  const b = body || {};
  if ("name" in b) p.name = str(b.name, 120) || p.name;
  if ("settings" in b) p.settings = normSettings(b.settings, p.settings);
  if ("view" in b) p.view = normView(b.view, p.view);
  if ("style" in b) p.style = ass.normStyle(b.style);
  if ("sentences" in b) p.sentences = normSentences(b.sentences, p.duration);
  return save(p);
}

function remove(id) {
  fs.rmSync(fileOf(id), { force: true });
}

/** Dò lại khoảng lặng với ngưỡng dB khác (kéo "Mức cắt") */
async function redetectSilence(id, noise) {
  const p = load(id);
  const st = normSettings({ silence: { ...p.settings.silence, noise } }, p.settings);
  p.settings = st;
  p.silences = await detectSilence(video.filePath("goc", p.file), p.duration, st.silence.noise);
  return save(p);
}

// ---------------- Xuất ----------------
/** Bản dựng gửi video.render: các đoạn giữ lại + phụ đề (giờ video xuất ra) */
function exportSpec(p) {
  const keep = keepRanges(p);
  if (!keep.length) fail("Không còn đoạn nào để xuất (đã cắt hết). Giảm mức cắt hoặc bỏ chọn các câu đã cắt.");
  const lines = p.view.subs_on ? exportLines(p, keep) : [];
  return {
    name: p.name || pretty(p.file),
    clips: [{ file: p.file, start: 0, end: p.duration }],
    ranges: keep,
    aspect: p.view.aspect,
    fit: p.view.fit,
    quality: p.view.quality,
    logo: { on: false },
    audio: { keep: true, orig_vol: 100, music: "", music_vol: 0 },
    fade: false,
    speed: 1,
    subs: lines.length ? { lines, style: p.style } : undefined,
  };
}

async function exportProject(id) {
  const p = load(id);
  return video.render(exportSpec(p));
}

// ---------------- AI sửa lỗi + nhấn từ khóa ----------------
const POLISH_SYSTEM = `Bạn là biên tập phụ đề tiếng Việt cho video ngắn (TikTok / Reels). Bạn nhận danh sách câu phụ đề do máy nghe ra (có thể sai chính tả, sai từ đồng âm, thiếu dấu).
Việc của bạn: gọi công cụ luu_phu_de ĐÚNG 1 LẦN, trả lại MỌI câu (đúng id):
- Sửa lỗi nghe nhầm / chính tả / thiếu dấu cho đúng ý người nói; KHÔNG viết lại ý, không thêm / bớt ý, không đổi thứ tự, giữ giọng nói tự nhiên.
- Nếu được yêu cầu nhấn từ khóa: bọc 1–3 từ QUAN TRỌNG nhất của MỖI câu (từ khóa, con số, tên riêng, cảm xúc mạnh) giữa 2 dấu *, vd "nhưng mà chưa *phải* là kiếm tiền". Không nhấn cả câu, câu ngắn có thể không nhấn.
- Không dùng dấu * cho mục đích khác. Không viết gì ngoài lệnh gọi công cụ.`;

const POLISH_TOOL = {
  name: "luu_phu_de",
  description: "Lưu danh sách câu phụ đề đã sửa. Gọi đúng 1 lần.",
  input_schema: {
    type: "object",
    properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "number" }, text: { type: "string" } }, required: ["id", "text"] } } },
    required: ["items"],
  },
};

/** AI sửa lỗi nghe nhầm (+ nhấn từ khóa nếu emphasize). Trả về { project, cost, changed } */
async function polish(id, { emphasize = true } = {}) {
  const p = load(id);
  const target = p.sentences.filter((s) => !s.cut && s.text.trim());
  if (!target.length) fail("Chưa có câu phụ đề nào để sửa.");
  const ai = require("../controllers/ai.ctrl");
  if (!ai.aiSummary().ready) fail("Chưa có API key AI. Vào Trợ lý AI → API key & cài đặt để nhập key.");
  let result = null;
  const r = await ai.runAi({
    history: [{ role: "user", content: `${emphasize ? "Sửa lỗi VÀ nhấn từ khóa." : "Chỉ sửa lỗi, KHÔNG nhấn từ khóa."}\nCác câu:\n${target.map((s) => `${s.id}. ${s.text.replace(/\*/g, "")}`).join("\n")}` }],
    system: POLISH_SYSTEM,
    tools: [POLISH_TOOL],
    exec: async (name, input) => {
      if (name !== POLISH_TOOL.name) throw new Error("Công cụ không có.");
      result = input;
      return "Đã nhận.";
    },
    labelOf: () => "Đang sửa phụ đề",
    maxRounds: 1,
  });
  if (!result) fail("AI chưa trả về phụ đề đã sửa. Bấm lại.", 502);
  const byId = new Map((Array.isArray(result.items) ? result.items : []).map((x) => [Math.floor(num(x?.id)), str(x?.text, 300)]));
  let changed = 0;
  for (const s of p.sentences) {
    const t = byId.get(s.id);
    if (!t) continue;
    const clean = emphasize ? t : t.replace(/\*/g, "");
    if (clean && clean !== s.text) {
      s.text = clean;
      changed++;
    }
  }
  save(p);
  return { project: p, cost: Math.round((r.cost || 0) * 10000) / 10000, changed };
}

// ---------------- Việc phân tích (chạy nền) ----------------
const STAGES = { doc: "Đang đọc video", tach: "Đang tách tiếng", lang: "Đang tìm chỗ im lặng", nghe: "Whisper đang nghe và gõ chữ", luu: "Đang lưu", xong: "Đã xong" };
let job = null;
let seq = 0;

function status() {
  if (!job) return null;
  const { ac, t0, ...pub } = job;
  return { ...pub, elapsed: Math.round(((job.ended || Date.now()) - t0) / 1000) };
}

/** body { file, settings?, name? } -> trạng thái việc; xong thì job.project_id */
async function start(body) {
  if (job?.state === "running") fail("Đang phân tích 1 video khác, chờ xong đã.", 409);
  const file = str(body?.file, 255);
  if (!file) fail("Chọn video cần làm phụ đề.");
  const info = await video.info("goc", file);
  if (!info.width) fail("File này không có hình.");
  if (!info.audio) fail("Video này không có tiếng nên không gõ được phụ đề.");
  if (!info.duration) fail("Không đọc được độ dài video.");
  if (info.duration > MAX_DUR) fail(`Video dài ${Math.round(info.duration / 60)} phút; chỉ làm phụ đề tối đa ${MAX_DUR / 60} phút. Cắt bớt rồi thử lại.`);
  const settings = normSettings(body?.settings);
  const view = normView(body?.view);
  if (!body?.view?.aspect || body.view.aspect === "auto") view.aspect = info.height >= info.width ? "9:16" : "16:9"; // không chọn khung: theo chiều video gốc
  job = {
    id: `${Date.now().toString(36)}${++seq}`,
    state: "running",
    stage: "doc",
    text: STAGES.doc,
    percent: 2,
    file,
    project_id: null,
    sentences: 0,
    cost: 0,
    error: "",
    started: new Date().toISOString(),
    ended: null,
    ac: new AbortController(),
    t0: Date.now(),
  };
  const me = job;
  run(me, info, settings, view, str(body?.name, 120)).catch(() => {});
  return status();
}

async function run(me, info, settings, view, wantName) {
  const signal = me.ac.signal;
  const set = (stage, percent, extra = {}) => Object.assign(me, { stage, text: STAGES[stage], percent: Math.round(percent), ...extra });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qv-subs-"));
  try {
    const src = video.filePath("goc", me.file);
    set("tach", 5);
    const mp3 = path.join(tmp, "tieng.mp3");
    await video.run(["-y", "-i", src, "-vn", "-sn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "32k", mp3], { signal });
    set("lang", 25);
    const silences = await detectSilence(src, info.duration, settings.silence.noise, { signal });
    set("nghe", 40);
    const tick = setInterval(() => {
      if (me.stage === "nghe") me.percent = Math.round(40 + 52 * (1 - Math.exp(-(Date.now() - me.t0) / Math.max(15000, info.duration * 450))));
    }, 1000);
    let heard;
    try {
      heard = await transcriber(mp3, { language: settings.language, signal });
    } finally {
      clearInterval(tick);
    }
    const { sentences, fillers } = groupWords(heard.words || []);
    if (!sentences.length) fail("Không nghe ra lời nói nào trong video này (hoặc ngôn ngữ chọn chưa đúng).", 422);
    set("luu", 95);
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const p = save({
      id,
      name: wantName || pretty(me.file),
      file: me.file,
      duration: info.duration,
      width: info.width,
      height: info.height,
      created: new Date().toISOString(),
      settings,
      view,
      style: ass.normStyle({}),
      silences,
      fillers,
      sentences: normSentences(sentences, info.duration),
      analysis: { provider: "openai", words: (heard.words || []).length },
    });
    Object.assign(me, { state: "done", stage: "xong", text: STAGES.xong, percent: 100, project_id: p.id, sentences: p.sentences.length, cost: Math.round((info.duration / 60) * WHISPER_USD_PER_MIN * 10000) / 10000, ended: Date.now() });
  } catch (e) {
    const aborted = signal.aborted || e.aborted;
    Object.assign(me, { state: aborted ? "cancelled" : "error", error: aborted ? "Đã hủy." : e.message, ended: Date.now() });
    if (!aborted && !(e instanceof VideoError) && !/^[A-ZĐ]/.test(String(e.message))) console.error("[Video phụ đề]", e);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function cancel() {
  if (job?.state !== "running") return false;
  job.ac.abort();
  return true;
}

const fontDir = () => path.join(video.dir(), "fonts");
const fontList = () => fonts.list(fontDir()).map((f) => ({ name: f.name, custom: f.custom, files: f.custom ? f.files.map((x) => path.basename(x)) : [] }));
/** File font tùy chọn của người dùng (để giao diện nạp xem trước); chỉ trong thư mục fonts, chặn ../ */
function customFontPath(name) {
  const n = String(name || "");
  if (!n || n !== path.basename(n) || !/\.(ttf|otf)$/i.test(n)) fail("Tên font không hợp lệ.");
  const p = path.join(fontDir(), n);
  if (!fs.existsSync(p)) fail("Không tìm thấy font.", 404);
  return p;
}

module.exports = {
  start,
  status,
  cancel,
  list,
  load,
  update,
  remove,
  redetectSilence,
  exportProject,
  exportSpec,
  polish,
  fontList,
  customFontPath,
  keepRanges,
  MAX_DUR,
  DEFAULT_SETTINGS,
  DEFAULT_VIEW,
  setTranscriber: (fn) => (transcriber = fn),
  // cho test
  _groupWords: groupWords,
  _detectSilence: detectSilence,
  _exportLines: exportLines,
  _toOut: toOut,
};
