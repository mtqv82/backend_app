// AI LÀM VIDEO: người dùng đưa video thô + (tùy chọn) 1 mẫu đã phân tích từ video mẫu + 1 yêu cầu viết tự do
// ("làm video du lịch 45 giây, mở đầu cảnh toàn cảnh, nhạc nhẹ, chữ tiêu đề...") -> AI xem video thô, chọn đoạn, sắp thứ tự,
// thêm chữ / chuyển cảnh / nhạc -> trả về BẢN DỰNG (cùng định dạng với màn Dựng tay) để người dùng xem lại, chỉnh, rồi xuất.
// 1. FFmpeg đo độ sáng / âm lượng từng video thô (services/video-review.js) + lấy ảnh đều theo thời gian.
// 2. Gửi AI: yêu cầu + mẫu (nếu có: các cảnh cần theo) + video thô (số đo + ảnh có mốc giây) + nhạc trong thư viện.
// 3. AI gọi công cụ "dung_video"; kết quả được kiểm tra bằng video.normalize (cùng bộ kiểm tra lúc xuất) nên chắc chắn xuất được.
// Không tự xuất, không sửa / xóa file nào. 1 việc 1 lúc (GET /api/video/compose); ảnh tạm xóa khi xong.
const fs = require("fs");
const path = require("path");
const video = require("./video");
const va = require("./video-analyze");
const vr = require("./video-review");
const tpl = require("./video-template");

const { VideoError, ASPECTS } = video;
const MAX_CLIPS_IN = 12; // video thô mỗi lần
const MAX_CLIP_DUR = 600; // giây / video thô
const MAX_PROMPT = 3000;
const FRAME_SIZE = 576;
const TARGETS = [0, 15, 30, 45, 60, 90, 120]; // độ dài mong muốn (giây), 0 = AI tự chọn
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const TRANS_TYPES = [...Object.keys(video.TRANS), "mix", "none"];

const fail = (msg, status = 400) => {
  throw Object.assign(new VideoError(msg), { status });
};
const num = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;
const str = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const pretty = (n) => String(n || "").replace(/^\d{8}-\d{6}_/, "").replace(/\.[^.]+$/, "");

const SYSTEM = `Bạn là biên tập video chuyên nghiệp (dựng video ngắn cho TikTok / Reels / YouTube Shorts / Facebook). Người dùng đưa VIDEO THÔ và một YÊU CẦU viết tự do; bạn dựng thành 1 video hoàn chỉnh bằng cách chọn đoạn từ video thô, sắp thứ tự, thêm chữ, chuyển cảnh, nhạc. Thể loại bất kỳ (vlog, du lịch, cưới / couple, sự kiện, hướng dẫn, review, bán hàng...); theo đúng YÊU CẦU của người dùng, không áp khuôn bán hàng.
Bạn nhận: yêu cầu; (nếu có) MẪU = cấu trúc các cảnh của 1 video mẫu mà người dùng muốn làm theo; các video thô với SỐ ĐO THẬT (độ sáng, âm lượng) và ảnh chụp đều theo thời gian (có mốc giây); danh sách nhạc có sẵn.
Gọi công cụ dung_video ĐÚNG 1 LẦN, không viết gì khác.
Quy tắc dựng:
- clips: danh sách đoạn theo thứ tự phát. file = đúng tên trong danh sách video thô; start / end = giây trong video thô đó (end > start, nằm trong độ dài video). Chọn đoạn ĐẸP, bỏ đoạn lỗi (tối, cháy sáng, mờ, rung, khuất chủ thể, đầu / cuối lúc bấm quay). Mỗi đoạn thường 1,5–6 giây; nhịp theo thể loại (vlog / TikTok nhanh, cưới / du lịch thong thả hơn). Không lặp lại cùng 1 đoạn. why = lý do chọn, 1 câu.
- Có MẪU: tùy "mức bám mẫu" ghi trong yêu cầu. THAM KHẢO (mặc định): mẫu chỉ là cảm hứng về bố cục, nhịp và phong cách; bạn được TỰ DO biên tập: thêm / bớt / gộp / đổi thứ tự cảnh, đổi độ dài, đổi cách mở và kết, thêm cảnh mẫu không có, miễn video cuối hợp với nội dung video thô thật và với yêu cầu của người dùng. Ưu tiên chất lượng và độ hợp lý hơn là giống mẫu. BÁM SÁT: giữ đúng thứ tự, nhịp và độ dài các cảnh của mẫu, mỗi cảnh mẫu chọn 1 đoạn hợp nhất. Cả hai trường hợp: chữ viết lại cho nội dung video này (không chép tên hãng / SĐT của video mẫu).
- Không có MẪU hoặc video thô không hợp mẫu: cứ dựng theo cách bạn thấy hay nhất, đừng gượng ép theo mẫu.
- Có ĐỘ DÀI MONG MUỐN: tổng độ dài các đoạn (đã trừ phần chồng chuyển cảnh, chia tốc độ) gần với mức đó (lệch tối đa 15%). Không có: tự chọn hợp thể loại, thường 20–60 giây. Không đủ đoạn tốt thì làm ngắn hơn và nói rõ trong notes, đừng kéo dài bằng đoạn xấu.
- texts: chữ trên màn hình (tiêu đề mở đầu, tên địa điểm, ý chính, lời kêu gọi cuối...). from / to tính bằng giây TRÊN VIDEO XUẤT RA (to = 0: hiện tới hết video). Tối đa khoảng 1 chữ mỗi 4–6 giây, ngắn gọn, tiếng Việt có dấu. Chỉ viết thông tin có trong yêu cầu của người dùng; KHÔNG bịa giá, SĐT, địa chỉ, tên thương hiệu. pos: top / center / bottom; size: s / m / l / xl; bg: none / dark / brand / light; anim: fade / up / none.
- trans: kiểu chuyển cảnh hợp thể loại (none = cắt thẳng cho nhịp nhanh; fade; black; white; slide; up; zoom; mix) + dur giây (0.2–1). motion từng đoạn: in / out (zoom chậm), left / right (lia), none; dùng cho cảnh tĩnh để đỡ đơ, không dùng cho cảnh đã di chuyển.
- aspect: nếu người dùng đã chọn khung hình thì giữ đúng; chưa thì chọn theo nơi đăng (dọc 9:16 cho TikTok / Reels, ngang 16:9 cho YouTube) và theo hướng quay của video thô.
- music: chọn 1 tên trong danh sách nhạc có sẵn nếu hợp (để rỗng nếu không có nhạc hợp / người dùng không muốn); music_vol 15–45. keep_audio: giữ tiếng gốc (true) hay tắt tiếng gốc (false, vd cảnh du lịch phủ nhạc).
- notes: 3–6 dòng tiếng Việt cho người dùng: đã dựng thế nào, đoạn nào chưa đẹp / còn thiếu cảnh gì và nên quay thêm thế nào. Nói thật những điểm hạn chế.
- name: tên video ngắn.`;

const TEXT_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string" },
    from: { type: "number" },
    to: { type: "number" },
    pos: { type: "string", enum: ["top", "center", "bottom"] },
    size: { type: "string", enum: ["s", "m", "l", "xl"] },
    bg: { type: "string", enum: ["none", "dark", "brand", "light"] },
    anim: { type: "string", enum: ["fade", "up", "none"] },
  },
  required: ["text", "from"],
};

const TOOL = {
  name: "dung_video",
  description: "Lưu bản dựng video. Gọi đúng 1 lần.",
  input_schema: {
    type: "object",
    properties: {
      name: { type: "string" },
      aspect: { type: "string", enum: Object.keys(ASPECTS) },
      clips: {
        type: "array",
        items: {
          type: "object",
          properties: {
            file: { type: "string" },
            start: { type: "number" },
            end: { type: "number" },
            motion: { type: "string", enum: ["in", "out", "left", "right", "none"] },
            why: { type: "string" },
          },
          required: ["file", "start", "end"],
        },
      },
      texts: { type: "array", items: TEXT_SCHEMA },
      trans: { type: "string", enum: TRANS_TYPES },
      trans_dur: { type: "number" },
      fade: { type: "boolean", description: "Hiện dần ở đầu, tối dần ở cuối" },
      music: { type: "string" },
      music_vol: { type: "number" },
      keep_audio: { type: "boolean" },
      speed: { type: "number", enum: SPEEDS },
      notes: { type: "string" },
    },
    required: ["name", "aspect", "clips", "texts", "trans", "notes"],
  },
};

function buildPrompt({ prompt, opts, tplInfo, clips, frames, music }) {
  const L = [`YÊU CẦU CỦA NGƯỜI DÙNG: "${prompt}"`];
  L.push(`Khung hình: ${opts.aspect ? `người dùng đã chọn ${opts.aspect}` : "chưa chọn, bạn tự chọn"}. Độ dài mong muốn: ${opts.target ? `${opts.target} giây` : "không ghi, bạn tự chọn"}.`);
  if (tplInfo) {
    L.push(
      `MẪU "${tplInfo.name}" (${opts.follow === "strict" ? "mức bám mẫu: BÁM SÁT, giữ đúng cấu trúc này" : "mức bám mẫu: THAM KHẢO, chỉ lấy cảm hứng, được biên tập tự do cho hợp video"}; ${tplInfo.slots.length} cảnh${tplInfo.music_mood ? `, nhạc kiểu: ${tplInfo.music_mood}` : ""}):`,
    );
    tplInfo.slots.forEach((s, i) => {
      const tx = (s.texts || []).map((t) => `"${t.text}"`).join(", ");
      L.push(`  ${i + 1}. ${s.title}${s.shot ? ` [${s.shot}]` : ""} — ${r1(s.dur)} giây${s.guide ? ` — ${s.guide}` : ""}${tx ? ` — chữ: ${tx}` : ""}`);
    });
  }
  L.push(`Nhạc có sẵn: ${music.length ? music.map((m) => `"${m}"`).join(", ") : "không có"}.`);
  L.push(`${clips.length} VIDEO THÔ:`);
  clips.forEach((c, i) => {
    const mine = frames.map((f, k) => (f.clip === i ? k + 1 : 0)).filter(Boolean);
    L.push(`${i + 1}. "${c.name}" — ${r1(c.duration)} giây, ${c.width}x${c.height}. Số đo máy: ${c.measure.text || "không có"}. Ảnh số ${mine.join(", ")}.`);
  });
  L.push(`${frames.length} ảnh gửi kèm đúng thứ tự: ${frames.map((f, k) => `ảnh ${k + 1} (video ${f.clip + 1}) ở giây ${r1(f.t)}`).join("; ")}.`);
  L.push("Dựng video rồi gọi công cụ dung_video.");
  return L.join("\n");
}

/** Kết quả AI -> { spec (cho video.normalize / màn Dựng tay), used, notes }. Tên file / mốc giây / giá trị lạ đều được kiểm tra */
function toSpec(out, clips, opts, musicList) {
  const o = out && typeof out === "object" ? out : {};
  const byName = new Map(clips.map((c) => [c.name, c]));
  const used = [];
  for (const x of (Array.isArray(o.clips) ? o.clips : []).slice(0, video.MAX_CLIPS)) {
    const c = byName.get(str(x?.file, 255));
    if (!c) continue;
    const start = clamp(num(x.start, 0), 0, Math.max(0, c.duration - 0.3));
    const end = clamp(num(x.end, c.duration), start, c.duration);
    if (end - start < 0.3) continue;
    used.push({ file: c.name, start: r2(start), end: r2(end), motion: video.MOTIONS.includes(x.motion) ? x.motion : "", why: str(x.why, 200) });
  }
  if (!used.length) fail("AI không chọn được đoạn nào dùng được từ video thô. Thử lại, hoặc ghi rõ hơn yêu cầu / dùng video khác.", 502);
  const first = byName.get(used[0].file);
  const aspect = opts.aspect || (ASPECTS[o.aspect] ? o.aspect : first.width > first.height * 1.1 ? "16:9" : "9:16");
  const total = used.reduce((t, c) => t + (c.end - c.start), 0);
  const texts = (Array.isArray(o.texts) ? o.texts : [])
    .slice(0, 40)
    .map((t) => ({
      text: str(t?.text, 300),
      pos: t?.pos,
      size: t?.size,
      bg: t?.bg,
      color: "#ffffff",
      from: Math.max(0, r2(num(t?.from, 0))),
      to: num(t?.to, 0) > 0 ? r2(num(t.to)) : 0,
      anim: video.ANIMS.includes(t?.anim) ? t.anim : "",
    }))
    .filter((t) => t.text);
  const music = musicList.includes(str(o.music, 255)) ? str(o.music, 255) : "";
  const spec = {
    name: str(o.name, 80) || "Video AI",
    aspect,
    fit: "blur",
    quality: 1080,
    clips: used.map(({ file, start, end, motion }) => ({ file, start, end, motion })),
    texts,
    trans: { type: TRANS_TYPES.includes(o.trans) ? o.trans : "none", dur: clamp(num(o.trans_dur, 0.4), 0.2, 1) },
    logo: { on: false, corner: "tr", size: 12 },
    audio: { keep: o.keep_audio !== false, orig_vol: 100, music, music_vol: clamp(num(o.music_vol, 30), 0, 100) },
    speed: SPEEDS.includes(Number(o.speed)) ? Number(o.speed) : 1,
    fade: o.fade !== false,
  };
  return { spec, used, notes: str(o.notes, 1500), rawTotal: r1(total) };
}

// ---------------- Việc làm video (chạy nền) ----------------
const STAGES = { doc: "Đang đọc video thô", do: "Đang đo độ sáng, âm lượng", anh: "Đang lấy ảnh", ai: "AI đang dựng video", xong: "Đã dựng xong" };
let job = null;
let seq = 0;
const tmpRoot = () => path.join(video.sub(".cache"), "ai-lam-video");
const savePath = () => path.join(video.sub(".cache"), "ai-lam-video.json");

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

const musicList = () => fs.readdirSync(video.sub("nhac")).filter((n) => !n.startsWith(".") && video.isAudio(n)).sort();

/** body { prompt, files: [video thô], template_id?, aspect?, target? } */
async function start(body) {
  if (job?.state === "running") fail("Đang dựng 1 video khác, chờ xong đã.", 409);
  const prompt = str(body?.prompt, MAX_PROMPT);
  if (prompt.length < 3) fail("Nhập yêu cầu cho AI (vd: làm video du lịch 45 giây, mở đầu cảnh toàn cảnh, chữ tiêu đề lớn).");
  const names = [...new Set((Array.isArray(body?.files) ? body.files : []).map((n) => str(n, 255)).filter(Boolean))];
  if (!names.length) fail("Chọn ít nhất 1 video thô để AI dựng.");
  if (names.length > MAX_CLIPS_IN) fail(`Mỗi lần chọn tối đa ${MAX_CLIPS_IN} video thô.`);
  const clips = [];
  for (const name of names) {
    const info = await video.info("goc", name);
    if (!info.width) fail(`"${pretty(name)}" không phải video đọc được.`);
    if (!info.duration) fail(`Không đọc được độ dài "${pretty(name)}".`);
    if (info.duration > MAX_CLIP_DUR) fail(`"${pretty(name)}" dài ${Math.round(info.duration)} giây; chỉ dùng video thô tối đa ${MAX_CLIP_DUR / 60} phút. Cắt bớt rồi thử lại.`);
    clips.push({ name, path: video.filePath("goc", name), duration: info.duration, width: info.width, height: info.height, audio: info.audio, info });
  }
  let tplInfo = null;
  if (body?.template_id) {
    const t = await tpl.getTemplate(body.template_id);
    tplInfo = { id: t.id, name: t.name, music_mood: t.spec.music_mood, slots: t.spec.slots };
    if (!tplInfo.slots.length) fail("Mẫu này chưa có cảnh nào.");
  }
  const opts = { aspect: ASPECTS[body?.aspect] ? body.aspect : "", target: TARGETS.includes(Number(body?.target)) ? Number(body.target) : 0, follow: body?.follow === "strict" ? "strict" : "loose" };
  const ai = require("../controllers/ai.ctrl");
  if (!ai.aiSummary().ready) fail("Chưa có API key AI. Vào Trợ lý AI → API key & cài đặt để nhập key.");
  job = {
    id: `${Date.now().toString(36)}${++seq}`,
    state: "running",
    stage: "doc",
    text: STAGES.doc,
    percent: 2,
    prompt,
    files: names,
    template_id: tplInfo?.id ?? null,
    template_name: tplInfo?.name || "",
    options: opts,
    provider: "",
    model: "",
    cost: 0,
    result: null,
    error: "",
    started: new Date().toISOString(),
    ended: null,
    ac: new AbortController(),
    t0: Date.now(),
  };
  const me = job;
  run(me, clips, tplInfo, opts, ai).catch(() => {});
  return status();
}

async function run(me, clips, tplInfo, opts, ai) {
  const signal = me.ac.signal;
  const dir = path.join(tmpRoot(), me.id);
  const set = (stage, percent, extra = {}) => Object.assign(me, { stage, text: STAGES[stage], percent: Math.round(percent), ...extra });
  try {
    for (let i = 0; i < clips.length; i++) {
      set("do", 5 + (i / clips.length) * 25, { text: `${STAGES.do} (${i + 1}/${clips.length})` });
      clips[i].measure = await vr.measure(clips[i], { signal });
    }
    const frames = vr.planFrames(clips);
    set("anh", 30);
    const files = await va.grabFrames(null, frames, dir, { signal, onPercent: (p) => set("anh", 30 + p * 20), size: FRAME_SIZE });

    set("ai", 50, { text: `AI đang xem ${frames.length} ảnh của ${clips.length} video và dựng` });
    me.aiT0 = Date.now();
    const tick = setInterval(() => {
      if (me.stage === "ai") me.percent = Math.round(50 + 45 * (1 - Math.exp(-(Date.now() - me.aiT0) / 45000)));
    }, 1000);
    const music = musicList();
    const images = files.map((f) => ({ media_type: "image/jpeg", data: fs.readFileSync(f).toString("base64") }));
    let result = null;
    let r;
    try {
      r = await ai.runAi({
        history: [{ role: "user", content: buildPrompt({ prompt: me.prompt, opts, tplInfo, clips, frames, music }), images }],
        system: SYSTEM,
        tools: [TOOL],
        exec: async (name, input) => {
          if (name !== TOOL.name) throw new Error("Công cụ không có.");
          result = input;
          return "Đã nhận bản dựng.";
        },
        labelOf: () => "Đang ghi bản dựng",
        maxRounds: 1,
        onEvent: (ev) => {
          if (ev.t === "switch") me.text = `${ev.d} AI đang dựng video`;
        },
        signal,
      });
    } finally {
      clearInterval(tick);
    }
    Object.assign(me, { provider: r.provider, model: r.model || "", cost: Math.round((r.cost || 0) * 10000) / 10000 });
    if (!result) fail("AI chưa trả về bản dựng (không gọi công cụ lưu). Bấm dựng lại.", 502);
    const out = toSpec(result, clips, opts, music);
    const norm = await video.normalize(out.spec); // cùng bộ kiểm tra lúc xuất: sai thì báo lỗi ngay, không để người dùng gặp lúc bấm xuất
    const total = norm.total / norm.speed;
    Object.assign(me, { state: "done", stage: "xong", text: STAGES.xong, percent: 100, result: { spec: out.spec, used: out.used, notes: out.notes, total: r1(total) }, ended: Date.now() });
    try {
      const { ac, t0, aiT0, ...pub } = me;
      fs.writeFileSync(savePath(), JSON.stringify({ ...pub, elapsed: Math.round((me.ended - t0) / 1000) }));
    } catch {}
  } catch (e) {
    const aborted = signal.aborted || e.aborted;
    Object.assign(me, { state: aborted ? "cancelled" : "error", error: aborted ? "Đã hủy." : e.message, ended: Date.now() });
    if (!aborted && !(e instanceof VideoError) && !/^[A-ZĐ]/.test(String(e.message))) console.error("[Video AI làm video]", e);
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
  MAX_CLIPS_IN,
  MAX_CLIP_DUR,
  MAX_PROMPT,
  TARGETS,
  // cho test
  _toSpec: toSpec,
  _buildPrompt: buildPrompt,
  _TOOL: TOOL,
};
