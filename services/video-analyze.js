// VIDEO LÀM THEO MẪU - BƯỚC 2: AI phân tích video mẫu -> mẫu (video_templates, source = AI)
// 1. FFmpeg tính độ khác giữa các khung liền nhau -> chỗ chuyển cảnh -> các cảnh của video mẫu.
// 2. Lấy ảnh từng cảnh (cảnh dài: cứ ~4 giây 1 ảnh), tối đa MAX_FRAMES ảnh, vừa khung 768px.
// 3. Gửi ảnh + mốc thời gian cho AI (Claude / OpenAI theo Cài đặt AI: tự chuyển bên khi lỗi, cộng chi phí ước tính).
//    AI trả kết quả qua công cụ "luu_mau": các cảnh cần quay (nội dung, góc máy, độ dài, hướng dẫn quay), chữ trên hình
//    (tên hãng / giá / SĐT... của video mẫu đổi thành {ten_shop}, {gia}, {sdt}...), khung hình, kiểu nhạc.
// 4. Lưu thành mẫu: source = AI, sample_file = video mẫu, mỗi cảnh nhớ đoạn tương ứng trong video mẫu (ref)
//    -> giao diện hiện ảnh "cảnh mẫu" để quay giống.
// AI chỉ XEM HÌNH (cả chữ trên hình), chưa nghe tiếng. Mẫu chỉ lưu cấu trúc, video mới không dùng hình / nhạc của video mẫu.
// 1 việc phân tích 1 lúc; trạng thái giữ trong bộ nhớ (GET /api/video/analyze). Ảnh tạm xóa khi xong.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const video = require("./video");
const tpl = require("./video-template");

const { VideoError, ASPECTS } = video;
const MAX_SAMPLE_DUR = 600; // giây
const MAX_SCENES = 30;
const MAX_FRAMES = 30;
const FRAME_SIZE = 768;
const SCENE_TH = 0.27; // độ khác giữa 2 khung liền nhau (0..1) để coi là chuyển cảnh
const MIN_SCENE = 0.5; // cảnh ngắn hơn (chớp sáng, máy tìm nhầm) gộp vào cảnh trước
const FRAME_GAP = 4; // cảnh dài: cứ ~4 giây thêm 1 ảnh (trong giới hạn MAX_FRAMES)
const FALLBACK_MIN = 12; // video dài hơn mức này mà không tìm được chỗ cắt nào -> chia theo thời gian
const FALLBACK_EVERY = 2; // giây mỗi đoạn nhỏ khi chia theo thời gian (chỉ để lấy ảnh dày; AI tự quyết ranh giới cảnh thật)
const SHOTS = ["Cận", "Cận tay cầm", "Trung", "Toàn", "Từ trên xuống", "Góc thấp", "Quay màn hình", "Mặt người nói"];

const fail = (msg, status = 400) => {
  throw Object.assign(new VideoError(msg), { status });
};
const r2 = (v) => Math.round(v * 100) / 100;
const s1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const num = (v, d = 0) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const str = (v, max) => String(v ?? "").replace(/\r/g, "").trim().slice(0, max);
const pretty = (n) => String(n || "").replace(/^\d{8}-\d{6}_/, "").replace(/\.[^.]+$/, "");

/** Khung hình gần nhất với kích thước video */
function closestAspect(w, h) {
  if (!w || !h) return "9:16";
  const r = Math.log(w / h);
  return Object.entries(ASPECTS).sort((a, b) => Math.abs(Math.log(a[1][0] / a[1][1]) - r) - Math.abs(Math.log(b[1][0] / b[1][1]) - r))[0][0];
}

// ---------------- 1. Chỗ chuyển cảnh ----------------
/**
 * Độ khác từng khung (bộ lọc scene của FFmpeg, trên bản thu nhỏ 180p) -> [{ t, score }] các khung vượt ngưỡng.
 * Đọc dần stderr (không giữ cả log: video dài có hàng chục nghìn khung). onPercent(0..1) theo vị trí đang đọc.
 */
function detectCuts(file, duration, { signal, onPercent } = {}) {
  const bin = video.ffmpegPath();
  if (!bin) return Promise.reject(new VideoError("Chưa có FFmpeg. Trên máy chủ chạy: npm install ffmpeg-static@5"));
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ["-hide_banner", "-nostats", "-i", file, "-an", "-sn", "-dn", "-vf", "scale=-2:180,select='gte(scene,0)',metadata=mode=print:key=lavfi.scene_score", "-f", "null", "-"], {
      windowsHide: true,
    });
    const cuts = [];
    let t = 0;
    let buf = "";
    let tail = "";
    let lastPct = 0;
    p.stderr.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(buf[i] === "\r" ? i + 2 : i + 1);
        const a = /pts_time:\s*([\d.]+)/.exec(line);
        if (a) {
          t = Number(a[1]);
          const pct = duration ? Math.min(1, t / duration) : 0;
          if (pct - lastPct >= 0.02) onPercent?.((lastPct = pct));
          continue;
        }
        const b = /lavfi\.scene_score=([\d.]+)/.exec(line);
        if (b) {
          if (Number(b[1]) >= SCENE_TH && t > 0) cuts.push({ t, score: Number(b[1]) });
          continue;
        }
        tail = (tail + "\n" + line).slice(-3000);
      }
    });
    const kill = () => p.kill("SIGKILL");
    signal?.addEventListener("abort", kill);
    p.on("error", reject);
    p.on("close", (code) => {
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) return reject(Object.assign(new VideoError("Đã hủy."), { aborted: true }));
      if (code !== 0) return reject(new VideoError(`Không đọc được video mẫu: ${tail.trim().split("\n").slice(-1)[0] || `FFmpeg lỗi (mã ${code})`}`));
      resolve(cuts);
    });
  });
}

/** Mốc chuyển cảnh -> các cảnh [{ start, end }]: bỏ cảnh quá ngắn, tối đa MAX_SCENES (gộp cảnh ngắn nhất vào cảnh bên cạnh) */
function buildScenes(cuts, duration) {
  const pts = [0];
  for (const c of cuts) {
    const t = typeof c === "number" ? c : c.t;
    if (t - pts[pts.length - 1] >= MIN_SCENE && duration - t >= MIN_SCENE) pts.push(t);
  }
  pts.push(duration);
  let scenes = pts.slice(0, -1).map((s, i) => ({ start: r2(s), end: r2(pts[i + 1]) }));
  while (scenes.length > MAX_SCENES) {
    let k = 0;
    scenes.forEach((s, i) => s.end - s.start < scenes[k].end - scenes[k].start && (k = i));
    // gộp vào cảnh bên cạnh ngắn hơn
    const left = k > 0 ? scenes[k - 1].end - scenes[k - 1].start : Infinity;
    const right = k < scenes.length - 1 ? scenes[k + 1].end - scenes[k + 1].start : Infinity;
    const j = left <= right ? k - 1 : k + 1;
    const a = Math.min(j, k);
    scenes = [...scenes.slice(0, a), { start: scenes[a].start, end: scenes[a + 1].end }, ...scenes.slice(a + 2)];
  }
  return scenes;
}

/** "12, 20.5, 1:05" -> mốc giây (bỏ mốc ngoài video, sắp xếp, bỏ trùng). Rỗng / sai -> [] */
function parseMarks(text, duration) {
  const out = [];
  for (const tok of String(text ?? "").split(/[\s,;]+/).filter(Boolean)) {
    const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(tok);
    if (!m) continue;
    const t = (m[1] ? Number(m[1]) * 60 : 0) + Number(m[2]);
    if (t > 0 && t < duration) out.push(r2(t));
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/**
 * Cách chia cảnh: split = { mode: "auto" } (máy tự tìm chỗ cắt) | { mode: "marks", marks: "5, 12.5, 1:05" } (người dùng tự ghi mốc cắt)
 * | { mode: "even", every: 5 } (chia đều mỗi N giây). Tự động mà không tìm được chỗ cắt nào (quay 1 mạch, chuyển cảnh mượt)
 * thì chia theo thời gian để AI vẫn có nhiều đoạn để xem. -> { scenes, how }
 */
async function resolveScenes(file, duration, split, opts = {}) {
  const mode = split?.mode;
  if (mode === "marks") return { scenes: buildScenes(parseMarks(split.marks, duration), duration), how: "marks" };
  if (mode === "even") {
    const every = clamp(num(split.every, FALLBACK_EVERY), 2, 60);
    const marks = [];
    for (let t = every; t < duration - MIN_SCENE; t += every) marks.push(t);
    return { scenes: buildScenes(marks, duration), how: "even" };
  }
  const found = await scenesOf(file, duration, opts);
  if (found.length === 1 && duration >= FALLBACK_MIN) {
    const n = clamp(Math.round(duration / FALLBACK_EVERY), 2, MAX_SCENES);
    const marks = Array.from({ length: n - 1 }, (_, i) => (duration * (i + 1)) / n);
    return { scenes: buildScenes(marks, duration), how: "time" };
  }
  return { scenes: found, how: "auto" };
}

/** Ảnh cần lấy: mỗi cảnh ít nhất 1 ảnh (giữa cảnh); còn chỗ thì thêm cho cảnh dài (~FRAME_GAP giây 1 ảnh) */
function pickFrames(scenes) {
  const n = scenes.map(() => 1);
  let left = MAX_FRAMES - scenes.length;
  while (left > 0) {
    let k = -1;
    let best = FRAME_GAP;
    scenes.forEach((s, i) => {
      const gap = (s.end - s.start) / n[i];
      if (gap > best) (best = gap), (k = i);
    });
    if (k < 0) break;
    n[k]++;
    left--;
  }
  const frames = [];
  scenes.forEach((s, i) => {
    for (let j = 0; j < n[i]; j++) frames.push({ scene: i, t: r2(s.start + ((s.end - s.start) * (j + 0.5)) / n[i]) });
  });
  return frames;
}

/**
 * Các cảnh của 1 video (nhớ theo file + kích thước + giờ sửa: AI chọn lại cảnh không phải tìm lại).
 * -> [{ start, end }]
 */
const sceneCache = new Map();
async function scenesOf(file, duration, opts = {}) {
  let key = "";
  try {
    const st = fs.statSync(file);
    key = `${file}|${st.size}|${st.mtimeMs}`;
  } catch {}
  if (key && sceneCache.has(key)) return sceneCache.get(key);
  const scenes = buildScenes(await detectCuts(file, duration, opts), duration);
  if (key) {
    sceneCache.set(key, scenes);
    if (sceneCache.size > 300) sceneCache.delete(sceneCache.keys().next().value);
  }
  return scenes;
}

/** Lấy ảnh (3 ảnh 1 lúc) -> đường dẫn từng ảnh. Mỗi ảnh lấy từ f.file (nếu có) hoặc file; size = cạnh dài */
async function grabFrames(file, frames, dir, { signal, onPercent, size = FRAME_SIZE } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  let done = 0;
  const one = async (f, i) => {
    const out = path.join(dir, `anh-${String(i + 1).padStart(2, "0")}.jpg`);
    await video.run(["-y", "-ss", String(f.t), "-i", f.file || file, "-frames:v", "1", "-vf", `scale=${size}:${size}:force_original_aspect_ratio=decrease`, "-q:v", "4", "-f", "image2", out], {
      signal,
    });
    onPercent?.(++done / frames.length);
    return out;
  };
  const outs = new Array(frames.length);
  let next = 0;
  await Promise.all(
    [0, 1, 2].map(async () => {
      while (next < frames.length) {
        const i = next++;
        outs[i] = await one(frames[i], i);
      }
    }),
  );
  return outs;
}

// ---------------- 2. AI ----------------
const SYSTEM = `Bạn là đạo diễn / biên tập video ngắn bán hàng cho một cửa hàng máy tính, linh kiện PC ở Việt Nam.
Người dùng đưa một VIDEO MẪU (thường là video quảng cáo / review sản phẩm của đơn vị khác) và muốn tự quay một video TƯƠNG TỰ cho sản phẩm của cửa hàng mình.
Bạn nhận: thông tin video, danh sách cảnh (máy đã tự tìm chỗ chuyển cảnh, có mốc thời gian) và ảnh chụp từ các cảnh theo đúng thứ tự thời gian.

Việc của bạn: dựng MẪU QUAY = danh sách các cảnh cần quay, rồi gọi công cụ luu_mau ĐÚNG 1 LẦN. Không cần viết gì ngoài lệnh gọi công cụ.

Quy tắc:
- Mỗi cảnh của mẫu = 1 đoạn cần quay riêng. Thường 1 cảnh mẫu ứng với 1 cảnh máy đã tìm. Gộp các cảnh liền nhau nếu thật ra là cùng 1 cú máy (máy tìm nhầm do chớp sáng / chuyển động nhanh); tách 1 cảnh dài nếu bên trong rõ ràng là nhiều cú máy khác nhau.
- ref_start / ref_end: đoạn tương ứng trong video mẫu (giây). Các cảnh nối tiếp nhau theo thời gian, không chồng lên nhau, phủ hết video mẫu.
- dur: độ dài cảnh (giây, làm tròn 0.1), giữ đúng nhịp của video mẫu (thường bằng ref_end - ref_start).
- title: nội dung cảnh, ngắn, viết cho người quay hiểu (vd "Mở hộp: tay kéo nắp hộp", "Cận cảm biến dưới đáy chuột").
- shot: góc máy, chọn 1 trong: ${SHOTS.join(", ")} (cảnh khác hẳn thì ghi ngắn gọn).
- guide: hướng dẫn quay cụ thể để quay lại được cảnh tương tự: khung dọc / ngang, sản phẩm nằm đâu trong khung, máy đứng yên hay di chuyển (lia, đẩy vào, xoay quanh), tay làm gì, nền / ánh sáng / đạo cụ. 1-3 câu.
- texts: chữ hiện trên màn hình trong cảnh (đọc từ ảnh). Viết lại để dùng chung cho sản phẩm khác: tên sản phẩm -> {ten_sp}, giá -> {gia}, giá cũ / giá gạch -> {gia_cu}, khuyến mãi / quà tặng -> {khuyen_mai}, bảo hành -> {bao_hanh}, thông số / cấu hình -> {cau_hinh}, số điện thoại -> {sdt}, địa chỉ -> {dia_chi}, tên cửa hàng / thương hiệu của video mẫu -> {ten_shop}. Câu chung chung (vd "Siêu phẩm đã về!") giữ nguyên. Không chép logo / hình mờ. pos / size / color / bg ước lượng theo video mẫu; from / to tính bằng giây TỪ ĐẦU CẢNH (to = 0 là đến hết cảnh). Không có chữ thì để mảng rỗng.
- aspect: khung hình của video mẫu. fade: video mẫu có hiện dần ở đầu / tối dần ở cuối không.
- Hiệu ứng (bạn chỉ thấy ảnh rời nên chọn theo phong cách, không cần chắc chắn): trans = kiểu chuyển cảnh hợp nhịp video mẫu (none = cắt thẳng, hợp video cắt rất nhanh; fade = mờ chồng; black = qua đen; white = chớp trắng; slide = lướt ngang; up = lướt lên; zoom = phóng to; mix = đổi nhiều kiểu), trans_dur = giây (0.2-1, nhịp nhanh thì 0.25-0.35). motion của từng cảnh: cảnh tĩnh (sản phẩm đặt bàn, cận chi tiết) nên có chuyển động chậm cho đỡ đơ: in = zoom vào chậm, out = zoom ra, left / right = lia ngang; cảnh tay đang thao tác / máy đã di chuyển thì none. anim của chữ: fade = hiện dần, up = trượt lên, none = hiện ngay.
- music_mood: đoán kiểu nhạc nền hợp với nhịp cắt (bạn không nghe được tiếng), vd "sôi động, nhịp nhanh".
- name: tên mẫu ngắn mô tả kiểu video (không dùng tên thương hiệu của video mẫu). note: 1-2 câu tóm tắt phong cách (nhịp cắt, cách mở đầu / kết, cách dùng chữ).
- Viết tiếng Việt có dấu.`;

const TEXT_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string", description: "Chữ trên màn hình, đã đổi tên riêng / giá... thành {ten_sp}, {gia}..." },
    pos: { type: "string", enum: ["top", "center", "bottom"] },
    size: { type: "string", enum: ["s", "m", "l", "xl"] },
    color: { type: "string", description: "Màu chữ dạng #rrggbb" },
    bg: { type: "string", enum: ["none", "dark", "brand", "light"], description: "none = chữ có viền, dark = nền tối, brand = nền màu nổi, light = nền trắng" },
    from: { type: "number", description: "Hiện từ giây thứ ... tính từ đầu cảnh" },
    to: { type: "number", description: "Đến giây thứ ... tính từ đầu cảnh; 0 = đến hết cảnh" },
    anim: { type: "string", enum: ["none", ...video.ANIMS], description: "fade = hiện dần, up = trượt lên, none = hiện ngay" },
  },
  required: ["text"],
};
const TOOL = {
  name: "luu_mau",
  description: "Lưu mẫu quay (danh sách cảnh cần quay) dựng từ video mẫu. Gọi đúng 1 lần.",
  input_schema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Tên mẫu ngắn (tối đa 80 ký tự)" },
      note: { type: "string", description: "1-2 câu tóm tắt phong cách video mẫu" },
      aspect: { type: "string", enum: Object.keys(ASPECTS) },
      fade: { type: "boolean" },
      trans: { type: "string", enum: ["none", ...Object.keys(video.TRANS), "mix"], description: "Kiểu chuyển cảnh giữa các cảnh" },
      trans_dur: { type: "number", description: "Thời gian chuyển cảnh (giây, 0.2-1)" },
      music_mood: { type: "string" },
      slots: {
        type: "array",
        description: "Các cảnh cần quay, theo thứ tự",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            shot: { type: "string" },
            guide: { type: "string" },
            dur: { type: "number" },
            ref_start: { type: "number" },
            ref_end: { type: "number" },
            motion: { type: "string", enum: ["none", ...video.MOTIONS], description: "Chuyển động chậm khi dựng: in / out = zoom vào / ra, left / right = lia" },
            texts: { type: "array", items: TEXT_SCHEMA },
          },
          required: ["title", "shot", "guide", "dur", "ref_start", "ref_end", "texts"],
        },
      },
    },
    required: ["name", "note", "aspect", "music_mood", "slots"],
  },
};

function buildPrompt({ file, info, scenes, frames, hint, how = "auto" }) {
  const fr = (i) => frames.map((f, k) => (f.scene === i ? k + 1 : 0)).filter(Boolean);
  const lines = [
    `Video mẫu: "${pretty(file)}" — dài ${s1(info.duration)} giây, ${info.width}x${info.height} (gần khung ${closestAspect(info.width, info.height)}), ${info.audio ? "có tiếng" : "không có tiếng"}.`,
    {
      auto: `Máy tìm được ${scenes.length} cảnh (giây):`,
      marks: `Người dùng tự ghi mốc cắt, chia thành ${scenes.length} cảnh (giây):`,
      even: `Người dùng chọn chia đều thành ${scenes.length} đoạn (giây), KHÔNG phải chỗ cắt thật:`,
      time: `Máy KHÔNG tìm được chỗ cắt nào (video quay liền mạch hoặc chuyển cảnh mượt). Máy chỉ chia tạm ${scenes.length} đoạn nhỏ đều nhau (giây) để lấy ảnh; đây KHÔNG phải cảnh thật. HÃY TỰ XÁC ĐỊNH CẢNH THẬT: xem lần lượt các ảnh, cảnh mới bắt đầu khi hành động / tư thế / vị trí nhân vật / góc máy / phông nền đổi rõ rệt; gộp các đoạn liên tiếp cùng 1 hành động thành 1 cảnh (ref_start / ref_end phải trùng mốc đầu / cuối đoạn). Mỗi cảnh chỉ chứa 1 hành động, không để hành động của cảnh sau lọt vào cảnh trước:`,
    }[how],
    ...scenes.map((s, i) => `${i + 1}. ${s1(s.start)} - ${s1(s.end)} (${s1(s.end - s.start)} giây) — ảnh ${fr(i).join(", ")}`),
    `${frames.length} ảnh gửi kèm theo đúng thứ tự: ${frames.map((f, k) => `ảnh ${k + 1} ở giây ${s1(f.t)}`).join("; ")}.`,
  ];
  if (hint) lines.push(`Người dùng nói thêm: "${hint}"`);
  lines.push("Dựng mẫu quay rồi gọi công cụ luu_mau.");
  return lines.join("\n");
}

/** Kết quả AI -> nội dung mẫu (spec) đã kiểm tra. Mốc ref kẹp trong video mẫu; độ dài lấy theo ref nếu AI không ghi */
function toSpec(out, info) {
  const o = out && typeof out === "object" ? out : {};
  const D = info.duration || 0;
  const slots = (Array.isArray(o.slots) ? o.slots : []).slice(0, tpl.MAX_SLOTS).map((s, i) => {
    const x = s && typeof s === "object" ? s : {};
    const start = clamp(num(x.ref_start, NaN), 0, D);
    const end = clamp(num(x.ref_end, NaN), 0, D);
    const ref = Number.isFinite(start) && Number.isFinite(end) && end - start >= 0.05 ? { start: r2(start), end: r2(end) } : null;
    return {
      title: str(x.title, 255) || `Cảnh ${i + 1}`,
      shot: str(x.shot, 50),
      guide: str(x.guide, 1000),
      dur: num(x.dur, 0) > 0 ? num(x.dur) : ref ? ref.end - ref.start : 3,
      texts: Array.isArray(x.texts) ? x.texts.slice(0, tpl.MAX_SLOT_TEXTS) : [],
      ref,
      motion: x.motion,
    };
  });
  if (!slots.length) fail("AI không chia được cảnh nào từ video mẫu. Thử lại hoặc dùng video khác.", 502);
  const aspect = ASPECTS[o.aspect] ? o.aspect : closestAspect(info.width, info.height);
  return {
    name: str(o.name, 150),
    note: str(o.note, 500),
    spec: tpl._normSpec({
      settings: { ...tpl.DEFAULT_SETTINGS, aspect, fade: o.fade === undefined ? true : !!o.fade, trans: { type: o.trans, dur: o.trans_dur } },
      music_mood: str(o.music_mood, 200),
      slots,
    }),
  };
}

// ---------------- 3. Việc phân tích (chạy nền) ----------------
const STAGES = {
  doc: "Đang đọc video mẫu",
  canh: "Đang tìm chỗ chuyển cảnh",
  anh: "Đang lấy ảnh từng cảnh",
  ai: "AI đang xem ảnh và chia cảnh",
  luu: "Đang lưu mẫu",
};
let job = null; // việc gần nhất (đang chạy / xong / lỗi / hủy)
let seq = 0;

const tmpRoot = () => path.join(video.sub(".cache"), "phan-tich");

/** Trạng thái gửi giao diện (không gửi AbortController / mốc nội bộ) */
function status() {
  if (!job) return null;
  const { ac, t0, aiT0, ...pub } = job;
  return { ...pub, elapsed: Math.round(((job.ended || Date.now()) - t0) / 1000) };
}

/**
 * Bắt đầu phân tích: body { file (video gốc), hint?, name? } -> trạng thái việc.
 * opts.onDone(template) khi lưu xong (báo các máy khác)
 */
async function start(body, { onDone } = {}) {
  if (job?.state === "running") fail("Đang phân tích 1 video mẫu khác, chờ xong đã.", 409);
  const file = str(body?.file, 255);
  if (!file) fail("Chọn video mẫu.");
  const info = await video.info("goc", file); // báo lỗi nếu không có file
  if (!info.width) fail("File này không có hình.");
  if (!info.duration) fail("Không đọc được độ dài video mẫu.");
  if (info.duration > MAX_SAMPLE_DUR) fail(`Video mẫu dài ${Math.round(info.duration)} giây; chỉ phân tích video tối đa ${MAX_SAMPLE_DUR / 60} phút. Cắt bớt rồi thử lại.`);
  const sp = body?.split && typeof body.split === "object" ? body.split : {};
  const split = { mode: ["marks", "even"].includes(sp.mode) ? sp.mode : "auto", marks: str(sp.marks, 500), every: clamp(num(sp.every, FALLBACK_EVERY), 2, 60) };
  if (split.mode === "marks" && !parseMarks(split.marks, info.duration).length) fail(`Chưa có mốc cắt hợp lệ. Ghi các mốc giây trong khoảng 0–${Math.round(info.duration)}, cách nhau bằng dấu phẩy (vd 5, 12.5, 1:05).`);
  const ai = require("../controllers/ai.ctrl");
  if (!ai.aiSummary().ready) fail("Chưa có API key AI. Vào Trợ lý AI → API key & cài đặt để nhập key.");

  const id = `${Date.now().toString(36)}${++seq}`;
  job = {
    id,
    state: "running",
    stage: "doc",
    text: STAGES.doc,
    percent: 2,
    file,
    hint: str(body?.hint, 1000),
    split,
    how: "",
    scenes: 0,
    frames: 0,
    provider: "",
    model: "",
    cost: 0,
    template_id: null,
    template_name: "",
    slots: 0,
    error: "",
    started: new Date().toISOString(),
    ended: null,
    ac: new AbortController(),
    t0: Date.now(),
  };
  const me = job;
  run(me, info, str(body?.name, 150), ai, onDone).catch(() => {});
  return status();
}

async function run(me, info, wantName, ai, onDone) {
  const signal = me.ac.signal;
  const dir = path.join(tmpRoot(), me.id);
  const set = (stage, percent, extra = {}) => Object.assign(me, { stage, text: STAGES[stage], percent: Math.round(percent), ...extra });
  try {
    const file = video.filePath("goc", me.file);
    set("canh", 5);
    const { scenes, how } = await resolveScenes(file, info.duration, me.split, { signal, onPercent: (p) => set("canh", 5 + p * 35) });
    me.how = how;
    const frames = pickFrames(scenes);
    set("anh", 40, { scenes: scenes.length, frames: frames.length });
    const files = await grabFrames(file, frames, dir, { signal, onPercent: (p) => set("anh", 40 + p * 15) });

    set("ai", 55, { text: `AI đang xem ${frames.length} ảnh và chia cảnh` });
    me.aiT0 = Date.now();
    const tick = setInterval(() => {
      if (me.stage === "ai") me.percent = Math.round(55 + 40 * (1 - Math.exp(-(Date.now() - me.aiT0) / 45000)));
    }, 1000);
    const images = files.map((f) => ({ media_type: "image/jpeg", data: fs.readFileSync(f).toString("base64") }));
    let result = null;
    let r;
    try {
      r = await ai.runAi({
        history: [{ role: "user", content: buildPrompt({ file: me.file, info, scenes, frames, hint: me.hint, how }), images }],
        system: SYSTEM,
        tools: [TOOL],
        exec: async (name, input) => {
          if (name !== TOOL.name) throw new Error("Công cụ không có.");
          result = input;
          return "Đã nhận mẫu.";
        },
        labelOf: () => "Đang ghi mẫu",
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
    if (!result) fail("AI chưa trả về mẫu (không gọi công cụ lưu mẫu). Bấm phân tích lại.", 502);

    set("luu", 96);
    const out = toSpec(result, info);
    const t = await tpl.createTemplate({
      name: wantName || out.name || `Mẫu theo ${pretty(me.file)}`.slice(0, 150),
      note: out.note,
      spec: out.spec,
      source: "AI",
      sample_file: me.file,
    });
    Object.assign(me, { state: "done", stage: "xong", text: "Đã tạo mẫu", percent: 100, template_id: t.id, template_name: t.name, slots: t.slots, ended: Date.now() });
    try {
      onDone?.(t);
    } catch {}
  } catch (e) {
    const aborted = signal.aborted || e.aborted;
    Object.assign(me, { state: aborted ? "cancelled" : "error", error: aborted ? "Đã hủy." : e.message, ended: Date.now() });
    if (!aborted && !(e instanceof VideoError) && !/^[A-ZĐ]/.test(String(e.message))) console.error("[Video AI]", e);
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
  MAX_SAMPLE_DUR,
  MAX_FRAMES,
  // dùng lại ở services/video-assist.js (AI xếp clip)
  scenesOf,
  grabFrames,
  SHOTS,
  // cho test
  _detectCuts: detectCuts,
  _parseMarks: parseMarks,
  _resolveScenes: resolveScenes,
  _buildScenes: buildScenes,
  _pickFrames: pickFrames,
  _buildPrompt: buildPrompt,
  _toSpec: toSpec,
  _closestAspect: closestAspect,
  _TOOL: TOOL,
  _SYSTEM: SYSTEM,
};
