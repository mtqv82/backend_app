// DUYỆT VIDEO THÔ: đưa các video quay thô lên (vlog, du lịch, sự kiện, review, bán hàng... thể loại nào cũng được), AI xem rồi
// cho biết video nào dùng được, đoạn nào đẹp, đoạn nào lỗi (rung, mờ, tối / cháy sáng, lệch khung, khuất chủ thể, tiếng nhỏ...)
// và nên QUAY LẠI thế nào, còn thiếu cảnh gì để dựng thành 1 video hoàn chỉnh.
// 1. FFmpeg đo thật: độ sáng theo thời gian (signalstats) + âm lượng (volumedetect) -> AI có số liệu, không chỉ đoán bằng mắt.
// 2. Lấy ảnh đều theo thời gian từng video (tổng tối đa MAX_FRAMES ảnh, vừa khung FRAME_SIZE).
// 3. Gửi ảnh + mốc giây + số đo cho AI (Claude / OpenAI / Gemini theo Cài đặt AI, như phân tích video mẫu).
//    AI trả kết quả qua công cụ "luu_danh_gia"; báo cáo giữ trong bộ nhớ + lưu file (.cache\danh-gia.json) để mở lại.
// 1 việc 1 lúc (GET /api/video/review). Ảnh tạm xóa khi xong. Không sửa / xóa video nào.
const fs = require("fs");
const path = require("path");
const video = require("./video");
const va = require("./video-analyze");

const { VideoError } = video;
const MAX_CLIPS = 8; // video mỗi lần duyệt
const MAX_CLIP_DUR = 300; // giây / video
const MAX_FRAMES = 36;
const MIN_FRAMES = 3; // ảnh tối thiểu mỗi video
const FRAME_GAP = 2.5; // giây giữa 2 ảnh (nếu còn chỗ)
const FRAME_SIZE = 640;
const DARK = 45; // độ sáng TB (0-255) dưới mức này = tối
const BRIGHT = 205; // trên mức này = cháy sáng
const VERDICTS = ["dùng được", "dùng một phần", "nên quay lại"];
const PROBLEMS = ["rung", "mờ / mất nét", "thiếu sáng", "cháy sáng", "lệch khung / cắt cụt", "khuất chủ thể", "nền lộn xộn", "tiếng nhỏ / ồn", "quá ngắn", "khác"];

const fail = (msg, status = 400) => {
  throw Object.assign(new VideoError(msg), { status });
};
const num = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const r1 = (v) => Math.round(v * 10) / 10;
const str = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const pretty = (n) => String(n || "").replace(/^\d{8}-\d{6}_/, "").replace(/\.[^.]+$/, "");
const orient = (w, h) => (w > h * 1.1 ? "ngang" : h > w * 1.1 ? "dọc" : "vuông");

// ---------------- 1. Số đo thật ----------------
/** Độ sáng từng giây: [{ t, y }] (y = 0..255) */
async function brightness(file, opts = {}) {
  const log = await video.run(["-i", file, "-an", "-sn", "-vf", "fps=1,scale=160:-2,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG", "-f", "null", "-"], opts);
  const out = [];
  let t = 0;
  for (const line of String(log).split(/\r?\n/)) {
    const a = /pts_time:\s*([\d.]+)/.exec(line);
    if (a) t = Number(a[1]);
    const b = /signalstats\.YAVG=([\d.]+)/.exec(line);
    if (b) out.push({ t, y: Number(b[1]) });
  }
  return out;
}

/** Âm lượng (dB): { mean, max } hoặc null nếu không có tiếng */
async function loudness(file, opts = {}) {
  const log = String(await video.run(["-i", file, "-vn", "-sn", "-af", "volumedetect", "-f", "null", "-"], opts));
  const m = /mean_volume:\s*(-?[\d.]+|-inf) dB/.exec(log);
  const x = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(log);
  if (!m || !x) return null;
  return { mean: m[1] === "-inf" ? -91 : Number(m[1]), max: x[1] === "-inf" ? -91 : Number(x[1]) };
}

/** Các đoạn liên tiếp (>= 1 giây) mà độ sáng thoả điều kiện -> [{ start, end }] */
function runs(series, test, dur) {
  const out = [];
  let from = null;
  series.forEach((p, i) => {
    const on = test(p.y);
    if (on && from === null) from = p.t;
    if ((!on || i === series.length - 1) && from !== null) {
      const end = on ? Math.min(dur, p.t + 1) : p.t;
      if (end - from >= 1) out.push({ start: r1(from), end: r1(end) });
      from = null;
    }
  });
  return out;
}

/** Đo 1 video (độ sáng + âm lượng) -> { text, metrics } */
async function measure(c, opts = {}) {
  const keep = (e) => (e.aborted ? Promise.reject(e) : null);
  const [br, loud] = await Promise.all([brightness(c.path, opts).catch((e) => keep(e) || []), c.audio ? loudness(c.path, opts).catch(keep) : null]);
  return describeMetrics(c.info, br, loud);
}

/** Số đo của 1 video -> chữ cho AI + số liệu hiển thị */
function describeMetrics(info, br, loud) {
  const avg = br.length ? br.reduce((s, p) => s + p.y, 0) / br.length : null;
  const dark = runs(br, (y) => y < DARK, info.duration);
  const bright = runs(br, (y) => y > BRIGHT, info.duration);
  const fmt = (rs) => rs.map((r) => `${r.start}-${r.end}s`).join(", ");
  const lines = [];
  if (avg !== null) lines.push(`độ sáng trung bình ${Math.round(avg)}/255 (tốt khoảng ${DARK + 30}-${BRIGHT - 30})`);
  if (dark.length) lines.push(`đoạn TỐI: ${fmt(dark)}`);
  if (bright.length) lines.push(`đoạn CHÁY SÁNG: ${fmt(bright)}`);
  if (!info.audio) lines.push("không có tiếng");
  else if (loud) lines.push(`âm lượng trung bình ${loud.mean} dB, đỉnh ${loud.max} dB${loud.mean < -40 ? " (RẤT NHỎ)" : loud.max >= -0.5 ? " (có thể bị rè / vỡ tiếng)" : ""}`);
  return { text: lines.join("; "), metrics: { brightness: avg === null ? null : Math.round(avg), dark, bright, audio: info.audio ? loud : null } };
}

// ---------------- 2. Ảnh ----------------
/** Chia ngân sách ảnh cho các video theo độ dài, mỗi video ít nhất MIN_FRAMES; ảnh rải đều theo thời gian */
function planFrames(clips) {
  let want = clips.map((c) => clamp(Math.round(c.duration / FRAME_GAP), MIN_FRAMES, MAX_FRAMES));
  while (want.reduce((s, n) => s + n, 0) > MAX_FRAMES) {
    const k = want.indexOf(Math.max(...want));
    if (want[k] <= MIN_FRAMES) break;
    want[k]--;
  }
  const frames = [];
  clips.forEach((c, i) => {
    for (let j = 0; j < want[i]; j++) frames.push({ clip: i, file: c.path, t: r1(Math.min(c.duration - 0.1, (c.duration * (j + 0.5)) / want[i])) });
  });
  return frames;
}

// ---------------- 3. AI ----------------
const SYSTEM = `Bạn là quay phim kiêm biên tập video giàu kinh nghiệm. Người dùng đưa các VIDEO QUAY THÔ (thường tự quay bằng điện thoại) để dựng thành 1 video hoàn chỉnh và muốn biết cái nào dùng được, cái nào phải quay lại. Thể loại video bất kỳ: vlog, du lịch, ảnh cưới / couple, sự kiện, hướng dẫn, review, quảng cáo bán hàng... Bán hàng chỉ là 1 trong nhiều loại, KHÔNG mặc định là video bán hàng. Thể loại và mục đích lấy từ lời người dùng; không có thì tự suy ra từ nội dung hình ảnh (và nói rõ bạn đoán là thể loại gì ở phần tổng kết).
Bạn nhận: thông tin từng video, SỐ ĐO THẬT bằng máy (độ sáng, âm lượng; tin số đo hơn mắt thường) và ảnh chụp đều theo thời gian (có mốc giây). Bạn KHÔNG nghe được tiếng và không thấy chuyển động giữa các ảnh: rung / mờ do chuyển động chỉ nhận định khi ảnh rõ ràng cho thấy (nhòe, nghiêng, đường chân trời lệch); không chắc thì nói là "chưa chắc" thay vì khẳng định.

Việc của bạn: đánh giá rồi gọi công cụ luu_danh_gia ĐÚNG 1 LẦN. Không viết gì ngoài lệnh gọi công cụ.
Quy tắc:
- Mỗi video: verdict (${VERDICTS.join(" / ")}), score 1-10, summary (1-2 câu: quay gì, chất lượng ra sao).
- good_parts: các đoạn đẹp, dùng được ngay (start / end là giây trong video đó, note nói vì sao đẹp / hợp dùng làm gì).
- problems: từng lỗi cụ thể: start / end (giây), type (chọn 1: ${PROBLEMS.join(", ")}), detail nói rõ thấy gì ở ảnh nào / số đo nào. Không bịa lỗi; video tốt thì để mảng rỗng.
- reshoot: nếu verdict khác "dùng được": hướng dẫn quay lại CỤ THỂ cho người cầm điện thoại làm theo được (đặt máy / chủ thể ở đâu, ánh sáng, cầm máy hai tay hay dùng chân máy, quay ngang hay dọc, quay chậm lại, giữ mỗi góc mấy giây...). Video dùng được thì để chuỗi rỗng.
- missing_shots: để thành 1 video hoàn chỉnh đúng thể loại / mục đích đó thì CÒN THIẾU cảnh nào (vd cảnh mở đầu giới thiệu bối cảnh, cảnh toàn cảnh, cảnh cận chi tiết, cảnh chuyển tiếp, cảnh kết): title + how (cách quay). Chọn theo thể loại thật của video, đừng áp khuôn bán hàng. Đủ rồi thì mảng rỗng.
- order: gợi ý thứ tự ghép các đoạn đẹp thành video, theo mạch kể hợp thể loại: mở – thân – kết (file, start, end, why). Không đủ đoạn tốt thì để rỗng.
- overall: summary (2-3 câu cho cả bộ, nói rõ đây là thể loại gì) + ready (đủ dùng dựng ngay chưa).
- Viết tiếng Việt dễ hiểu cho nhân viên cửa hàng, ngắn gọn, không văn vẻ. Mốc giây phải nằm trong độ dài video. "file" phải đúng tên file trong danh sách.`;

const TOOL = {
  name: "luu_danh_gia",
  description: "Lưu kết quả đánh giá các video thô. Gọi đúng 1 lần.",
  input_schema: {
    type: "object",
    properties: {
      overall: {
        type: "object",
        properties: { summary: { type: "string" }, ready: { type: "boolean", description: "Đủ dùng để dựng video ngay chưa" } },
        required: ["summary", "ready"],
      },
      clips: {
        type: "array",
        items: {
          type: "object",
          properties: {
            file: { type: "string" },
            verdict: { type: "string", enum: VERDICTS },
            score: { type: "number", description: "1-10" },
            summary: { type: "string" },
            good_parts: {
              type: "array",
              items: { type: "object", properties: { start: { type: "number" }, end: { type: "number" }, note: { type: "string" } }, required: ["start", "end", "note"] },
            },
            problems: {
              type: "array",
              items: {
                type: "object",
                properties: { start: { type: "number" }, end: { type: "number" }, type: { type: "string", enum: PROBLEMS }, detail: { type: "string" } },
                required: ["start", "end", "type", "detail"],
              },
            },
            reshoot: { type: "string" },
          },
          required: ["file", "verdict", "score", "summary", "good_parts", "problems", "reshoot"],
        },
      },
      missing_shots: { type: "array", items: { type: "object", properties: { title: { type: "string" }, how: { type: "string" } }, required: ["title", "how"] } },
      order: {
        type: "array",
        items: { type: "object", properties: { file: { type: "string" }, start: { type: "number" }, end: { type: "number" }, why: { type: "string" } }, required: ["file", "start", "end", "why"] },
      },
    },
    required: ["overall", "clips", "missing_shots", "order"],
  },
};

function buildPrompt({ clips, frames, context }) {
  const lines = [`Có ${clips.length} video thô:`];
  clips.forEach((c, i) => {
    const mine = frames.map((f, k) => (f.clip === i ? k + 1 : 0)).filter(Boolean);
    lines.push(
      `${i + 1}. "${c.name}" — dài ${r1(c.duration)} giây, ${c.width}x${c.height} (quay ${orient(c.width, c.height)}). Số đo máy: ${c.measure.text || "không có"}. Ảnh số ${mine.join(", ")}.`,
    );
  });
  lines.push(`${frames.length} ảnh gửi kèm theo đúng thứ tự: ${frames.map((f, k) => `ảnh ${k + 1} (video ${f.clip + 1}) ở giây ${r1(f.t)}`).join("; ")}.`);
  if (context) lines.push(`Người dùng nói thêm (thể loại / mục đích video): "${context}"`);
  lines.push("Đánh giá rồi gọi công cụ luu_danh_gia.");
  return lines.join("\n");
}

/** Kết quả AI -> báo cáo đã kiểm tra: tên file đúng, mốc giây nằm trong video, giá trị lạ về mặc định */
function toReport(out, clips) {
  const o = out && typeof out === "object" ? out : {};
  const byName = new Map(clips.map((c) => [c.name, c]));
  const seg = (x, dur) => {
    const start = clamp(num(x.start, 0), 0, dur);
    const end = clamp(num(x.end, dur), start, dur);
    return { start: r1(start), end: r1(end) };
  };
  const results = clips.map((c) => {
    const x = (Array.isArray(o.clips) ? o.clips : []).find((k) => k && str(k.file, 255) === c.name) || {};
    const verdict = VERDICTS.includes(x.verdict) ? x.verdict : "dùng một phần";
    return {
      file: c.name,
      duration: r1(c.duration),
      width: c.width,
      height: c.height,
      verdict,
      score: clamp(Math.round(num(x.score, 5)), 1, 10),
      summary: str(x.summary, 400) || "AI chưa nhận xét video này.",
      good_parts: (Array.isArray(x.good_parts) ? x.good_parts : []).slice(0, 8).map((g) => ({ ...seg(g || {}, c.duration), note: str(g?.note, 300) })),
      problems: (Array.isArray(x.problems) ? x.problems : []).slice(0, 10).map((p) => ({
        ...seg(p || {}, c.duration),
        type: PROBLEMS.includes(p?.type) ? p.type : "khác",
        detail: str(p?.detail, 400),
      })),
      reshoot: verdict === "dùng được" ? str(x.reshoot, 800) : str(x.reshoot, 800) || "AI chưa ghi hướng dẫn quay lại.",
      metrics: c.measure.metrics,
    };
  });
  return {
    overall: { summary: str(o.overall?.summary, 600), ready: !!o.overall?.ready },
    clips: results,
    missing_shots: (Array.isArray(o.missing_shots) ? o.missing_shots : []).slice(0, 10).map((m) => ({ title: str(m?.title, 150), how: str(m?.how, 500) })).filter((m) => m.title),
    order: (Array.isArray(o.order) ? o.order : [])
      .filter((s) => s && byName.has(str(s.file, 255)))
      .slice(0, 30)
      .map((s) => ({ file: str(s.file, 255), ...seg(s, byName.get(str(s.file, 255)).duration), why: str(s.why, 300) })),
  };
}

// ---------------- 4. Việc duyệt (chạy nền) ----------------
const STAGES = { doc: "Đang đọc video", do: "Đang đo độ sáng, âm lượng", anh: "Đang lấy ảnh", ai: "AI đang xem và đánh giá", xong: "Đã xong" };
let job = null;
let seq = 0;
const tmpRoot = () => path.join(video.sub(".cache"), "duyet-video");
const savePath = () => path.join(video.sub(".cache"), "danh-gia.json");

function status() {
  if (!job) {
    try {
      const j = JSON.parse(fs.readFileSync(savePath(), "utf8"));
      return j && j.state === "done" ? j : null;
    } catch {
      return null;
    }
  }
  const { ac, t0, aiT0, ...pub } = job;
  return { ...pub, elapsed: Math.round(((job.ended || Date.now()) - t0) / 1000) };
}

/** body { files: [tên video gốc], context? } -> trạng thái việc */
async function start(body) {
  if (job?.state === "running") fail("Đang duyệt video khác, chờ xong đã.", 409);
  const names = [...new Set((Array.isArray(body?.files) ? body.files : []).map((n) => str(n, 255)).filter(Boolean))];
  if (!names.length) fail("Chọn ít nhất 1 video để duyệt.");
  if (names.length > MAX_CLIPS) fail(`Mỗi lần duyệt tối đa ${MAX_CLIPS} video.`);
  const clips = [];
  for (const name of names) {
    const info = await video.info("goc", name);
    if (!info.width) fail(`"${pretty(name)}" không phải video đọc được.`);
    if (!info.duration) fail(`Không đọc được độ dài "${pretty(name)}".`);
    if (info.duration > MAX_CLIP_DUR) fail(`"${pretty(name)}" dài ${Math.round(info.duration)} giây; chỉ duyệt video tối đa ${MAX_CLIP_DUR / 60} phút. Cắt bớt rồi thử lại.`);
    clips.push({ name, path: video.filePath("goc", name), duration: info.duration, width: info.width, height: info.height, audio: info.audio, info });
  }
  const ai = require("../controllers/ai.ctrl");
  if (!ai.aiSummary().ready) fail("Chưa có API key AI. Vào Trợ lý AI → API key & cài đặt để nhập key.");
  job = {
    id: `${Date.now().toString(36)}${++seq}`,
    state: "running",
    stage: "doc",
    text: STAGES.doc,
    percent: 2,
    files: names,
    context: str(body?.context, 1000),
    provider: "",
    model: "",
    cost: 0,
    report: null,
    error: "",
    started: new Date().toISOString(),
    ended: null,
    ac: new AbortController(),
    t0: Date.now(),
  };
  const me = job;
  run(me, clips, ai).catch(() => {});
  return status();
}

async function run(me, clips, ai) {
  const signal = me.ac.signal;
  const dir = path.join(tmpRoot(), me.id);
  const set = (stage, percent, extra = {}) => Object.assign(me, { stage, text: STAGES[stage], percent: Math.round(percent), ...extra });
  try {
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      set("do", 5 + (i / clips.length) * 30, { text: `${STAGES.do} (${i + 1}/${clips.length})` });
      c.measure = await measure(c, { signal });
    }
    const frames = planFrames(clips);
    set("anh", 35);
    const files = await va.grabFrames(null, frames, dir, { signal, onPercent: (p) => set("anh", 35 + p * 20), size: FRAME_SIZE });

    set("ai", 55, { text: `AI đang xem ${frames.length} ảnh của ${clips.length} video` });
    me.aiT0 = Date.now();
    const tick = setInterval(() => {
      if (me.stage === "ai") me.percent = Math.round(55 + 40 * (1 - Math.exp(-(Date.now() - me.aiT0) / 40000)));
    }, 1000);
    const images = files.map((f) => ({ media_type: "image/jpeg", data: fs.readFileSync(f).toString("base64") }));
    let result = null;
    let r;
    try {
      r = await ai.runAi({
        history: [{ role: "user", content: buildPrompt({ clips, frames, context: me.context }), images }],
        system: SYSTEM,
        tools: [TOOL],
        exec: async (name, input) => {
          if (name !== TOOL.name) throw new Error("Công cụ không có.");
          result = input;
          return "Đã nhận đánh giá.";
        },
        labelOf: () => "Đang ghi đánh giá",
        maxRounds: 1,
        onEvent: (ev) => {
          if (ev.t === "switch") me.text = `${ev.d} AI đang xem ${frames.length} ảnh`;
        },
        signal,
      });
    } finally {
      clearInterval(tick);
    }
    Object.assign(me, { provider: r.provider, model: r.model || "", cost: Math.round((r.cost || 0) * 10000) / 10000 });
    if (!result) fail("AI chưa trả về đánh giá (không gọi công cụ lưu). Bấm duyệt lại.", 502);
    const report = toReport(result, clips);
    Object.assign(me, { state: "done", stage: "xong", text: STAGES.xong, percent: 100, report, ended: Date.now() });
    try {
      const { ac, t0, aiT0, ...pub } = me;
      fs.writeFileSync(savePath(), JSON.stringify({ ...pub, elapsed: Math.round((me.ended - t0) / 1000) }));
    } catch {}
  } catch (e) {
    const aborted = signal.aborted || e.aborted;
    Object.assign(me, { state: aborted ? "cancelled" : "error", error: aborted ? "Đã hủy." : e.message, ended: Date.now() });
    if (!aborted && !(e instanceof VideoError) && !/^[A-ZĐ]/.test(String(e.message))) console.error("[Video duyệt]", e);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function cancel() {
  if (job?.state !== "running") return false;
  job.ac.abort();
  return true;
}

module.exports = {
  start,
  status,
  cancel,
  MAX_CLIPS,
  MAX_CLIP_DUR,
  // dùng lại ở services/video-compose.js (AI làm video)
  measure,
  planFrames,
  // cho test
  _runs: runs,
  _describeMetrics: describeMetrics,
  _planFrames: planFrames,
  _buildPrompt: buildPrompt,
  _toReport: toReport,
  _brightness: brightness,
  _loudness: loudness,
  _TOOL: TOOL,
};
