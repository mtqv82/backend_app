// VIDEO: cắt / ghép video thô, thêm chữ (tiêu đề, giá...), logo cửa hàng, nhạc nền, đổi khung hình -> xuất MP4.
// Dùng FFmpeg (gói npm ffmpeg-static, có sẵn ffmpeg.exe), chạy ngay trên máy chủ, không gửi video ra ngoài.
// Thư mục lưu (lan-config.json mục "video": { dir }), mặc định <thư mục phần mềm>\video:
//   goc\   video gốc tải lên        nhac\  nhạc nền        xuat\  video đã xuất
//   .cache\ ảnh thu nhỏ, thông tin video, bản xem trước (video quay bằng HEVC/H.265 trình duyệt không phát được)
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const db = require("../config/db");

const ROOT = path.join(__dirname, "..", "..");
const KINDS = { goc: "video gốc", nhac: "nhạc", xuat: "video đã xuất" };
const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|webm|avi|3gp|mts|m2ts|ts|wmv|flv)$/i;
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|opus|flac|wma)$/i;
const PLAYABLE = new Set(["h264", "vp8", "vp9", "av1"]); // trình duyệt phát thẳng được
const DEFAULT_FONT = "C:\\Windows\\Fonts\\arialbd.ttf";
const LOGO = path.join(ROOT, "src", "assets", "logo.png");
const MAX_CLIPS = 60; // video làm theo mẫu cắt nhanh có thể vài chục cảnh
const MAX_TEXTS = 60;
const MAX_RANGES = 2000; // đoạn cắt từ 1 video (màn Phụ đề)
const MAX_SUB_LINES = 3000; // dòng phụ đề
const ENCODERS = ["cpu", "nvenc", "qsv", "amf"];
const MAX_QUEUE = 10; // tối đa 10 việc xuất đang chờ
const ASPECTS = { "16:9": [16, 9], "9:16": [9, 16], "1:1": [1, 1], "4:5": [4, 5] };
// Chuyển cảnh giữa các đoạn (FFmpeg xfade, 2 đoạn chồng lên nhau d giây). mix = đổi kiểu lần lượt
const TRANS = { fade: "fade", black: "fadeblack", white: "fadewhite", slide: "slideleft", up: "slideup", zoom: "zoomin" };
const TRANS_MIX = ["slideleft", "zoomin", "slideup", "fade"];
// Chuyển động chậm trong 1 đoạn (máy đứng yên trông như đang đẩy vào / lia): in / out = zoom vào / ra, left / right = lia
const MOTIONS = ["in", "out", "left", "right"];
const MOTION_ZOOM = 0.1; // zoom thêm 10% trong cả đoạn
// Chữ: fade = hiện dần, up = trượt lên + hiện dần (cả 2 mờ dần khi hết, nếu chữ hết trước cuối video)
const ANIMS = ["fade", "up"];

/**
 * Chuyển cảnh thực tế giữa các đoạn dài `lens` giây: { type, ds } (ds[k] = số giây chồng giữa đoạn k và k+1, 0 = cắt thẳng).
 * Mỗi chỗ nối chồng tối đa 1/3 đoạn ngắn hơn (đoạn giữa còn ít nhất 1/3 không bị chồng); dưới 0,1 giây thì cắt thẳng.
 */
function transPlan(lens, trans) {
  const type = trans && (TRANS[trans.type] || trans.type === "mix") ? trans.type : "none";
  const ds = lens.slice(1).map(() => 0);
  if (type === "none") return { type, ds };
  const want = clamp(num(trans.dur, 0.4), 0.2, 1);
  for (let k = 0; k < ds.length; k++) {
    const d = Math.floor(Math.min(want, lens[k] / 3, lens[k + 1] / 3) * 100) / 100;
    ds[k] = d >= 0.1 ? d : 0;
  }
  return { type, ds };
}

/**
 * Zoom / lia chậm trong 1 đoạn dài dur giây (30 hình / giây): filter perspective nội suy dưới 1 điểm ảnh -> chuyển động mượt,
 * không giật như zoompan. Khung lấy luôn nằm trong hình (không lộ viền đen).
 */
function motionFilter(motion, dur) {
  const n = Math.max(1, Math.round(dur * 30) - 1);
  const P = `min(1,in/${n})`;
  let x0;
  let y0;
  let ww;
  let hh;
  if (motion === "in" || motion === "out") {
    const z = `(1+${MOTION_ZOOM}*${motion === "in" ? P : `(1-${P})`})`;
    ww = `W/${z}`;
    hh = `H/${z}`;
    x0 = `(W-${ww})/2`;
    y0 = `(H-${hh})/2`;
  } else {
    const z = (1 + MOTION_ZOOM * 1.2).toFixed(2);
    ww = `W/${z}`;
    hh = `H/${z}`;
    x0 = `(W-${ww})*${motion === "right" ? P : `(1-${P})`}`;
    y0 = `(H-${hh})/2`;
  }
  const c = (x, y) => [`'${x}'`, `'${y}'`];
  const [a, b] = c(x0, y0);
  const [e, f] = c(`${x0}+${ww}`, y0);
  const [g, h] = c(x0, `${y0}+${hh}`);
  const [i, j] = c(`${x0}+${ww}`, `${y0}+${hh}`);
  return `perspective=x0=${a}:y0=${b}:x1=${e}:y1=${f}:x2=${g}:y2=${h}:x3=${i}:y3=${j}:interpolation=cubic:eval=frame,format=yuv420p`;
}

/** Biểu thức chọn các đoạn [a, b) theo giây t; chia đôi thành cây cho hàng nghìn đoạn không bị lồng quá sâu */
function keepExpr(list) {
  if (list.length === 1) return `gte(t,${(list[0][0] - 0.001).toFixed(3)})*lt(t,${(list[0][1] - 0.001).toFixed(3)})`;
  const mid = list.length >> 1;
  return `(${keepExpr(list.slice(0, mid))}+${keepExpr(list.slice(mid))})`;
}

/** Có cắt nhiều đoạn: biểu thức rất dài (quá giới hạn dòng lệnh Windows) -> ghi đồ thị lọc ra file */
function graphArgs(p, g) {
  if (!p.clips.some((c) => c.ranges)) return ["-filter_complex", g.join(";")];
  p.files.push({ name: "graph.txt", content: g.join(";\n") });
  return ["-filter_complex_script", "graph.txt"];
}

/**
 * Nối các đoạn hình vs[] + tiếng as[] (dài lens giây) theo kế hoạch chuyển cảnh plan -> nhãn ra [vOut] [aOut].
 * Không có chuyển cảnh: concat như cũ. Có: xfade (hình) + acrossfade (tiếng) từng chỗ nối; chỗ nối d = 0 thì concat 2 đoạn.
 */
function joinGraph(vs, as, lens, plan, vOut, aOut) {
  const n = vs.length;
  if (n < 2 || !plan || !plan.ds.some((d) => d > 0)) {
    return [`${vs.map((v, i) => `[${v}][${as[i]}]`).join("")}concat=n=${n}:v=1:a=1[${vOut}][${aOut}]`];
  }
  const g = [];
  let cv = vs[0];
  let ca = as[0];
  let acc = lens[0];
  let used = 0;
  for (let k = 1; k < n; k++) {
    const d = plan.ds[k - 1];
    const ov = k === n - 1 ? vOut : `xv${k}`;
    const oa = k === n - 1 ? aOut : `xa${k}`;
    if (d > 0) {
      const tr = plan.type === "mix" ? TRANS_MIX[used++ % TRANS_MIX.length] : TRANS[plan.type];
      g.push(`[${cv}][${vs[k]}]xfade=transition=${tr}:duration=${d.toFixed(3)}:offset=${(acc - d).toFixed(3)}[${ov}]`, `[${ca}][${as[k]}]acrossfade=d=${d.toFixed(3)}[${oa}]`);
      acc += lens[k] - d;
    } else {
      g.push(`[${cv}][${vs[k]}]concat=n=2:v=1:a=0[${ov}]`, `[${ca}][${as[k]}]concat=n=2:v=0:a=1[${oa}]`);
      acc += lens[k];
    }
    cv = ov;
    ca = oa;
  }
  return g;
}

class VideoError extends Error {}
const fail = (msg) => {
  throw new VideoError(msg);
};
const pad = (n) => String(n).padStart(2, "0");
const stamp = (d = new Date()) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Tên file an toàn: bỏ dấu, chỉ giữ chữ / số / - _ . */
function safeName(name, fallback = "video") {
  const ext = path.extname(String(name || "")).toLowerCase();
  const base = path
    .basename(String(name || ""), ext)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return { base: base || fallback, ext };
}

const self = {
  CONFIG_PATH: path.join(ROOT, "lan-config.json"),
  DEFAULT_DIR: path.join(ROOT, "video"),
  KINDS,
  job: null, // việc đang xuất (chỉ 1 việc 1 lúc, xuất video rất nặng máy)
  last: null, // việc xuất gần nhất (đã xong / lỗi / hủy)
  preparing: new Set(), // file đang làm bản xem trước

  ffmpegPath() {
    if (process.env.QV_FFMPEG) return process.env.QV_FFMPEG;
    try {
      // Bản Electron đóng gói: ffmpeg.exe nằm ở app.asar.unpacked (không chạy được file trong app.asar)
      const p = String(require("ffmpeg-static") || "").replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
      if (p && fs.existsSync(p)) return p;
    } catch {}
    return null;
  },

  // ---------- Thư mục ----------
  conf() {
    const v = db.getConfig().video || {};
    return {
      dir: typeof v.dir === "string" ? v.dir : "",
      font: typeof v.font === "string" ? v.font.trim() : "", // lan-config.json "video": { "font": "C:\\Windows\\Fonts\\tahomabd.ttf" }
      encoder: ENCODERS.includes(v.encoder) || v.encoder === "auto" ? v.encoder : "auto", // lan-config.json "video": { "encoder": "auto" | "cpu" | "nvenc" | "qsv" | "amf" }
      keepDays: Math.max(0, Math.floor(num(v.keepDays, 0))), // tự xóa video đã xuất sau N ngày (0 = giữ mãi)
    };
  },
  /** Font chữ trên video: lan-config.json (video.font) > biến QV_VIDEO_FONT > Arial Bold của Windows */
  fontPath: () => self.conf().font || process.env.QV_VIDEO_FONT || DEFAULT_FONT,

  // ---------- Bộ mã hóa (CPU hoặc card đồ họa) ----------
  /** Tham số mã hóa hình H.264 cho từng loại: chất lượng gần bằng CPU (crf 21), nhanh hơn nhiều lần khi dùng card đồ họa */
  videoArgs(enc, preview) {
    if (preview || enc === "cpu" || !ENCODERS.includes(enc)) {
      return ["-c:v", "libx264", "-preset", preview ? "ultrafast" : "veryfast", "-crf", preview ? "28" : "21", "-profile:v", "high"];
    }
    if (enc === "nvenc") return ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "22", "-b:v", "0", "-profile:v", "high"];
    if (enc === "qsv") return ["-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "22", "-profile:v", "high"];
    return ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "21", "-qp_p", "23", "-profile:v", "high"]; // amf
  },
  /** Thử mã hóa 1 khung hình nhỏ để biết card đồ họa này dùng được loại nào */
  async tryEncoder(enc) {
    try {
      await self.run(["-f", "lavfi", "-i", "color=c=black:s=320x240:d=0.3", "-pix_fmt", "yuv420p", ...self.videoArgs(enc, false).filter((x) => x !== "-profile:v" && x !== "high"), "-f", "null", "-"]);
      return true;
    } catch {
      return false;
    }
  },
  /** Chọn bộ mã hóa theo cấu hình: "auto" = card đồ họa nếu dùng được (nvenc > qsv > amf), không thì CPU. Kết quả dò được nhớ lại. */
  async pickEncoder() {
    const want = self.conf().encoder;
    if (want === "cpu") return "cpu";
    if (self.badEncoders.has(want)) return "cpu";
    if (want !== "auto") return want;
    if (!self.autoEncoder) {
      self.autoEncoder = (async () => {
        for (const e of ["nvenc", "qsv", "amf"]) if (await self.tryEncoder(e)) return e;
        return "cpu";
      })();
    }
    const e = await self.autoEncoder;
    return self.badEncoders.has(e) ? "cpu" : e;
  },
  autoEncoder: null,
  badEncoders: new Set(), // loại đã thử mà lỗi lúc xuất thật -> không dùng nữa tới khi khởi động lại

  // ---------- Ổ đĩa + dọn rác ----------
  /** Số byte còn trống ở ổ chứa thư mục video; null = không đọc được (thì không chặn) */
  async freeBytes() {
    try {
      const d = self.dir();
      fs.mkdirSync(d, { recursive: true });
      const st = await fs.promises.statfs(d);
      return Number(st.bavail) * Number(st.bsize);
    } catch {
      return null;
    }
  },
  /** Báo lỗi dễ hiểu nếu ổ không đủ `need` byte trống */
  async needSpace(need, what) {
    const free = await self.freeBytes();
    if (free !== null && free < need) {
      fail(`Ổ đĩa lưu video không đủ chỗ ${what}: còn trống ${fmtBytes(free)}, cần khoảng ${fmtBytes(need)}. Xóa bớt video cũ hoặc đổi thư mục lưu sang ổ khác.`);
    }
  },
  /**
   * Dọn khi máy chủ khởi động (lúc này chưa có việc nào chạy): file dở *.part.* do máy tắt giữa chừng,
   * thư mục tạm qv-video-*, và (nếu bật keepDays) video đã xuất quá N ngày. Trả về số mục đã dọn.
   */
  cleanup() {
    let n = 0;
    const rm = (p) => {
      try {
        fs.rmSync(p, { recursive: true, force: true });
        n++;
      } catch {}
    };
    const PART = /\.part\.[a-z0-9]+$/i;
    try {
      for (const kind of ["xuat", "goc", "nhac", ".cache", ".cache/khung"]) {
        const d = path.join(self.dir(), kind);
        if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (PART.test(f)) rm(path.join(d, f));
      }
      for (const f of fs.readdirSync(os.tmpdir())) if (/^qv-video-[A-Za-z0-9]{6}$/.test(f)) rm(path.join(os.tmpdir(), f));
      const days = self.conf().keepDays;
      if (days > 0) {
        const old = Date.now() - days * 86400000;
        for (const f of fs.readdirSync(self.sub("xuat"))) {
          if (VIDEO_EXT.test(f) && fs.statSync(path.join(self.sub("xuat"), f)).mtimeMs < old) {
            self.remove("xuat", f);
            n++;
          }
        }
      }
    } catch (e) {
      console.error(`[Video] Dọn file tạm lỗi: ${e.message}`);
    }
    if (n) console.log(`[Video] Đã dọn ${n} file/thư mục tạm hoặc video đã xuất quá hạn.`);
    return n;
  },
  dir: () => self.conf().dir || self.DEFAULT_DIR,
  sub(kind) {
    if (!KINDS[kind] && kind !== ".cache") fail("Loại file không hợp lệ.");
    const d = path.join(self.dir(), kind);
    fs.mkdirSync(d, { recursive: true });
    return d;
  },
  async saveDir(raw) {
    const s = String(raw || "").trim();
    if (s) {
      if (!path.isAbsolute(s)) fail("Nhập đường dẫn đầy đủ trên máy chủ, ví dụ E:\\Video_QuocVuong");
      try {
        await fs.promises.mkdir(s, { recursive: true });
        const probe = path.join(s, `.qv-test-${Date.now()}`);
        await fs.promises.writeFile(probe, "ok");
        await fs.promises.unlink(probe);
      } catch (e) {
        fail(`Không ghi được vào thư mục này (${e.code || e.message}). Kiểm tra ổ đĩa đã cắm / còn chỗ.`);
      }
    }
    const config = db.getConfig();
    config.video = { ...(config.video || {}), dir: s };
    fs.writeFileSync(self.CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
    return self.dir();
  },

  /** Đường dẫn file trong thư mục loại `kind`; chặn ../ */
  filePath(kind, name) {
    const n = String(name || "");
    if (!n || n !== path.basename(n) || n.startsWith(".") || /[\\/:*?"<>|]/.test(n)) fail("Tên file không hợp lệ.");
    const p = path.join(self.sub(kind), n);
    if (!fs.existsSync(p)) fail(`Không tìm thấy ${KINDS[kind]}: ${n}`);
    return p;
  },
  /** Tên mới không trùng: <ngày-giờ>_<tên>.<đuôi> */
  newName(kind, original, forceExt) {
    const { base, ext } = safeName(original);
    const e = forceExt || ext || ".mp4";
    let name = `${stamp()}_${base}${e}`;
    for (let i = 2; fs.existsSync(path.join(self.sub(kind), name)); i++) name = `${stamp()}_${base}-${i}${e}`;
    return name;
  },
  isVideo: (n) => VIDEO_EXT.test(n),
  isAudio: (n) => AUDIO_EXT.test(n),

  // ---------- FFmpeg ----------
  run(args, { cwd, onLine, signal } = {}) {
    const bin = self.ffmpegPath();
    if (!bin) return Promise.reject(new VideoError("Chưa có FFmpeg. Trên máy chủ chạy: npm install ffmpeg-static@5"));
    return new Promise((resolve, reject) => {
      const p = spawn(bin, ["-hide_banner", ...args], { cwd, windowsHide: true });
      let err = "";
      let buf = "";
      p.stderr.on("data", (d) => {
        err += d;
        if (err.length > 200000) err = err.slice(-100000);
      });
      p.stdout.on("data", (d) => {
        if (!onLine) return;
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          onLine(buf.slice(0, i).trim());
          buf = buf.slice(i + 1);
        }
      });
      const kill = () => p.kill("SIGKILL");
      signal?.addEventListener("abort", kill);
      p.on("error", reject);
      p.on("close", (code) => {
        signal?.removeEventListener("abort", kill);
        if (signal?.aborted) return reject(Object.assign(new VideoError("Đã hủy."), { aborted: true }));
        code === 0 ? resolve(err) : reject(Object.assign(new VideoError(lastError(err) || `FFmpeg lỗi (mã ${code})`), { log: err }));
      });
    });
  },

  /** Đọc thông tin video / nhạc bằng `ffmpeg -i` (không cần ffprobe) */
  async probe(file) {
    let out = "";
    try {
      await self.run(["-i", file]);
    } catch (e) {
      out = e.log || "";
    }
    return parseProbe(out);
  },

  /** Thông tin + ảnh thu nhỏ (lưu sẵn trong .cache) */
  async info(kind, name) {
    const file = self.filePath(kind, name);
    const cache = self.sub(".cache");
    const jf = path.join(cache, `${kind}__${name}.json`);
    const st = fs.statSync(file);
    try {
      const j = JSON.parse(fs.readFileSync(jf, "utf8"));
      if (j.size === st.size && j.mtime === st.mtimeMs) return j;
    } catch {}
    const p = await self.probe(file);
    const j = { ...p, size: st.size, mtime: st.mtimeMs };
    if (kind !== "nhac" && p.width) {
      const thumb = path.join(cache, `${kind}__${name}.jpg`);
      const at = p.duration > 2 ? Math.min(1, p.duration / 3) : 0;
      await self.run(["-y", "-ss", String(at), "-i", file, "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "4", thumb]).catch(() => {});
      j.thumb = fs.existsSync(thumb);
      j.preview = PLAYABLE.has(p.vcodec) && !/\.(mkv|avi|wmv|flv|mts|m2ts|ts|3gp)$/i.test(name) ? "goc" : "proxy";
    }
    fs.writeFileSync(jf, JSON.stringify(j));
    return j;
  },
  previewPath(kind, name) {
    return path.join(self.sub(".cache"), `${kind}__${name}.preview.mp4`);
  },
  /** Video trình duyệt không phát được (HEVC iPhone, .mkv...) -> làm bản xem trước 540p H.264 */
  async ensurePreview(kind, name) {
    const info = await self.info(kind, name);
    if (info.preview !== "proxy") return "goc";
    const out = self.previewPath(kind, name);
    if (fs.existsSync(out)) return "ready";
    const key = `${kind}/${name}`;
    if (self.preparing.has(key)) return "preparing";
    self.preparing.add(key);
    const tmp = out.replace(/\.mp4$/, ".part.mp4");
    self
      .run(["-y", "-i", self.filePath(kind, name), "-vf", "scale=-2:'min(540,ih)',format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
        "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-movflags", "+faststart", tmp])
      .then(() => fs.renameSync(tmp, out))
      .catch((e) => console.error(`[Video] Không làm được bản xem trước ${name}: ${e.message}`))
      .finally(() => self.preparing.delete(key));
    return "preparing";
  },

  /**
   * Ảnh 1 khung hình ở giây t (vừa khung size x size), lưu sẵn trong .cache\khung -> đường dẫn file JPEG.
   * Dùng cho ảnh "cảnh mẫu" của mẫu do AI phân tích (mỗi cảnh: 1 khung trong video mẫu).
   */
  async frameAt(kind, name, t, size = 360) {
    const info = await self.info(kind, name);
    if (!info.width) fail("File này không có hình.");
    // Làm tròn XUỐNG 0,1 giây và chừa 0,2 giây cuối: tua tới đúng hết video thì FFmpeg không ra khung nào
    const at = Math.floor(clamp(num(t), 0, Math.max(0, (info.duration || 0) - 0.2)) * 10) / 10;
    const sz = clamp(Math.round(num(size, 360)), 64, 1280);
    const dir = path.join(self.sub(".cache"), "khung");
    fs.mkdirSync(dir, { recursive: true });
    const key = require("crypto").createHash("sha1").update(`${kind}/${name}|${info.size}|${info.mtime}`).digest("hex").slice(0, 16);
    const out = path.join(dir, `${key}-${at}-${sz}.jpg`);
    if (fs.existsSync(out)) return out;
    if (!self.framing.has(out)) {
      const tmp = out.replace(/\.jpg$/, ".part.jpg");
      self.framing.set(
        out,
        self
          .run(["-y", "-ss", String(at), "-i", self.filePath(kind, name), "-frames:v", "1", "-vf", `scale=${sz}:${sz}:force_original_aspect_ratio=decrease`, "-q:v", "4", "-f", "image2", tmp])
          .then(() => fs.renameSync(tmp, out))
          .finally(() => self.framing.delete(out)),
      );
    }
    await self.framing.get(out);
    return out;
  },
  framing: new Map(), // ảnh khung đang làm -> Promise (nhiều thẻ cùng xin 1 ảnh thì làm 1 lần)

  async list() {
    const res = {};
    for (const kind of Object.keys(KINDS)) {
      const d = self.sub(kind);
      const names = fs
        .readdirSync(d)
        .filter((n) => !n.startsWith(".") && !n.endsWith(".part.mp4") && (kind === "nhac" ? AUDIO_EXT.test(n) : VIDEO_EXT.test(n)));
      const items = [];
      for (const name of names) {
        try {
          const i = await self.info(kind, name);
          let preview = i.preview;
          if (preview === "proxy") preview = fs.existsSync(self.previewPath(kind, name)) ? "ready" : self.preparing.has(`${kind}/${name}`) ? "preparing" : "none";
          items.push({ name, size: i.size, mtime: i.mtime, duration: i.duration, width: i.width, height: i.height, audio: i.audio, thumb: !!i.thumb, preview });
        } catch (e) {
          items.push({ name, error: e.message });
        }
      }
      items.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      res[kind] = items;
    }
    return res;
  },

  remove(kind, name) {
    const p = self.filePath(kind, name);
    fs.unlinkSync(p);
    const cache = self.sub(".cache");
    for (const s of [".json", ".jpg", ".preview.mp4"]) fs.rmSync(path.join(cache, `${kind}__${name}${s}`), { force: true });
  },

  // ---------- XUẤT VIDEO ----------
  /** Kiểm tra + chuẩn hóa yêu cầu xuất (từ giao diện) */
  async normalize(spec) {
    const s = spec || {};
    const clips = [];
    if (!Array.isArray(s.clips) || !s.clips.length) fail("Chưa có đoạn video nào.");
    if (s.clips.length > MAX_CLIPS) fail(`Tối đa ${MAX_CLIPS} đoạn video.`);
    for (const c of s.clips) {
      const file = self.filePath("goc", c.file);
      const info = await self.info("goc", c.file);
      if (!info.width) fail(`"${c.file}" không phải video đọc được.`);
      const dur = info.duration || 0;
      const start = clamp(num(c.start), 0, Math.max(0, dur - 0.1));
      const end = clamp(num(c.end, dur) || dur, 0, dur || num(c.end));
      if (end - start < 0.2) fail(`Đoạn "${c.file}" quá ngắn (cần ít nhất 0,2 giây).`);
      clips.push({ file, name: c.file, start, end, dur: end - start, info, motion: MOTIONS.includes(c.motion) ? c.motion : "" });
    }
    // Cắt nhiều đoạn từ 1 video (cắt khoảng lặng / bỏ câu nói ở màn Phụ đề): ranges = [{ start, end }] theo thứ tự, nối liền
    if (Array.isArray(s.ranges) && s.ranges.length) {
      if (clips.length !== 1) fail("Cắt nhiều đoạn chỉ dùng được với 1 video.");
      const c0 = clips[0];
      const rs = [];
      for (const r of s.ranges.slice(0, MAX_RANGES).map((r) => ({ start: clamp(num(r?.start), 0, c0.info.duration || 0), end: clamp(num(r?.end), 0, c0.info.duration || 0) })).sort((a, b) => a.start - b.start)) {
        if (r.end - r.start < 0.1) continue;
        const prev = rs[rs.length - 1];
        if (prev && r.start <= prev.end + 0.001) prev.end = Math.max(prev.end, r.end);
        else rs.push(r);
      }
      if (!rs.length) fail("Không còn đoạn nào để xuất (đã cắt hết).");
      Object.assign(c0, { ranges: rs, start: rs[0].start, end: rs[rs.length - 1].end, dur: rs.reduce((t, r) => t + (r.end - r.start), 0) });
    }
    const trans = transPlan(clips.map((c) => c.dur), s.trans);
    const total = clips.reduce((t, c) => t + c.dur, 0) - trans.ds.reduce((t, d) => t + d, 0);
    const speed = [0.5, 0.75, 1, 1.25, 1.5, 2].includes(Number(s.speed)) ? Number(s.speed) : 1;
    const outTotal = total / speed; // giờ của chữ tính trên video xuất ra (đã đổi tốc độ), giống đồng hồ trong giao diện

    // preview: bản xem trước 1 cảnh (video làm theo mẫu): 480p, nén nhanh. Mọi cảnh cùng thông số -> nối thẳng được (không dựng lại)
    const preview = s.preview === true;
    const q = preview ? 480 : [480, 720, 1080].includes(Number(s.quality)) ? Number(s.quality) : 1080;
    let W;
    let H;
    const aspect = ASPECTS[s.aspect] ? s.aspect : "source";
    if (aspect === "source") {
      const { width: w, height: h } = clips[0].info;
      const k = q / Math.min(w, h);
      W = even(w * Math.min(1, k));
      H = even(h * Math.min(1, k));
    } else {
      const [a, b] = ASPECTS[aspect];
      W = even(a <= b ? q : (q * a) / b);
      H = even(a <= b ? (q * b) / a : q);
    }

    const texts = (Array.isArray(s.texts) ? s.texts : [])
      .map((t) => ({
        text: String(t.text || "").replace(/\r/g, "").trim().slice(0, 300),
        pos: ["top", "center", "bottom"].includes(t.pos) ? t.pos : "bottom",
        size: ["s", "m", "l", "xl"].includes(t.size) ? t.size : "m",
        color: /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : "#ffffff",
        bg: ["none", "dark", "brand", "light"].includes(t.bg) ? t.bg : "dark",
        from: Math.max(0, num(t.from)),
        to: num(t.to) > 0 ? num(t.to) : 0,
        anim: ANIMS.includes(t.anim) ? t.anim : "",
      }))
      .filter((t) => t.text && (!t.to || t.to > t.from) && t.from < outTotal)
      .slice(0, MAX_TEXTS);

    let music = null;
    if (s.audio?.music) {
      const file = self.filePath("nhac", s.audio.music);
      const info = await self.info("nhac", s.audio.music);
      if (!info.audio) fail("File nhạc không đọc được.");
      music = file;
    }
    const corners = ["tl", "tr", "bl", "br"];
    return {
      preview,
      clips,
      total,
      trans,
      W,
      H,
      fit: ["blur", "pad", "crop"].includes(s.fit) ? s.fit : "blur",
      texts,
      logo: s.logo?.on && fs.existsSync(LOGO) ? { corner: corners.includes(s.logo.corner) ? s.logo.corner : "tr", size: clamp(num(s.logo.size, 12), 5, 30) } : null,
      keep: s.audio?.keep !== false,
      origVol: clamp(num(s.audio?.orig_vol, 100), 0, 200) / 100,
      music,
      musicVol: clamp(num(s.audio?.music_vol, 35), 0, 200) / 100,
      fade: !!s.fade,
      subs: self.normSubs(s.subs, outTotal),
      speed,
      name: String(s.name || "").trim().slice(0, 80),
    };
  },

  /**
   * Phụ đề (màn Phụ đề): { lines: [{ start, end, text }] (giờ video xuất ra), style } -> đã kiểm tra + tìm file font của máy.
   * Font không có trên máy chủ -> báo lỗi rõ (không âm thầm đổi font).
   */
  normSubs(subs, outTotal) {
    if (!subs || !Array.isArray(subs.lines) || !subs.lines.length) return null;
    const ass = require("./video-ass");
    const fonts = require("./video-fonts");
    const style = ass.normStyle(subs.style);
    const lines = subs.lines
      .slice(0, MAX_SUB_LINES)
      .map((l) => ({ start: Math.max(0, num(l?.start)), end: num(l?.end), text: String(l?.text || "").replace(/\r/g, "").trim().slice(0, 300) }))
      .filter((l) => l.text && l.end > l.start && l.start < outTotal)
      .map((l) => ({ ...l, end: Math.min(l.end, outTotal) }));
    if (!lines.length) return null;
    const files = [];
    for (const name of ass.fontsOf(style)) {
      const f = fonts.filesOf(name, path.join(self.dir(), "fonts"));
      if (!f.length) fail(`Máy chủ không có font "${name}". Chọn font khác ở mục Kiểu phụ đề, hoặc chép file font (.ttf) vào ${path.join(self.dir(), "fonts")}.`);
      files.push(...f);
    }
    return { lines, style, fontFiles: [...new Set(files)] };
  },

  /** Dựng lệnh FFmpeg. Chữ ghi ra file t<i>.txt + font.ttf trong thư mục tạm (cwd) -> không phải thoát ký tự đường dẫn */
  buildArgs(p, out) {
    const args = ["-y"];
    const g = []; // các đoạn filter_complex
    const { W, H } = p;
    p.files = []; // file phụ ghi vào thư mục tạm khi xuất (danh sách cắt đoạn, phụ đề)
    p.clips.forEach((c, i) => {
      if (c.ranges) {
        // Nhiều đoạn của 1 video: đọc 1 lần từ đầu đoạn đầu tới cuối đoạn cuối, lọc select / aselect giữ đúng từng đoạn.
        // (Không dùng concat demuxer inpoint/outpoint: nó chỉ cắt được ở khung khóa, video quay thật sẽ dư hình và lệch phụ đề.)
        args.push("-ss", c.start.toFixed(3), "-t", (c.end - c.start).toFixed(3), "-i", c.file);
      } else args.push("-ss", c.start.toFixed(3), "-t", c.dur.toFixed(3), "-i", c.file);
    });
    let idx = p.clips.length;
    const logoIdx = p.logo ? idx++ : -1;
    if (p.logo) args.push("-i", LOGO);
    const musicIdx = p.music ? idx++ : -1;
    if (p.music) args.push("-stream_loop", "-1", "-i", p.music);

    const base = `setsar=1,fps=30,format=yuv420p`;
    p.clips.forEach((c, i) => {
      let vin = `${i}:v`; // hình vào của clip này
      let ain = `${i}:a`;
      let apre = "";
      if (c.ranges) {
        const expr = keepExpr(c.ranges.map((r) => [r.start - c.start, r.end - c.start]));
        vin = `cv${i}`;
        g.push(`[${i}:v]fps=30,select='${expr}',setpts=N/30/TB[${vin}]`);
        apre = `aresample=48000:async=1:first_pts=0,asetnsamples=n=480:p=0,aselect='${expr}',asetpts=N/SR/TB,`;
      }
      if (p.fit === "pad") g.push(`[${vin}]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,${base}[v${i}]`);
      else if (p.fit === "crop") g.push(`[${vin}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},${base}[v${i}]`);
      else {
        // Nền mờ: chính video đó phóng to + làm mờ (làm ở cỡ nhỏ cho nhanh), video thật nằm giữa
        const w4 = even(W / 4);
        const h4 = even(H / 4);
        g.push(
          `[${vin}]split=2[bg${i}][fg${i}]`,
          `[bg${i}]scale=${w4}:${h4}:force_original_aspect_ratio=increase,crop=${w4}:${h4},boxblur=8:2,eq=brightness=-0.12,scale=${W}:${H}[bb${i}]`,
          `[fg${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff${i}]`,
          `[bb${i}][ff${i}]overlay=(W-w)/2:(H-h)/2,${base}[v${i}]`,
        );
      }
      if (c.motion) g.push(`[v${i}]${motionFilter(c.motion, c.dur)}[v${i}m]`);
      const d = c.dur.toFixed(3);
      if (p.keep && c.info.audio) g.push(`[${ain}]${apre}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${p.origVol},apad,atrim=0:${d}[a${i}]`);
      else g.push(`anullsrc=r=48000:cl=stereo,atrim=0:${d},aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
    });
    const vin = p.clips.map((c, i) => (c.motion ? `v${i}m` : `v${i}`));
    g.push(...joinGraph(vin, p.clips.map((_, i) => `a${i}`), p.clips.map((c) => c.dur), p.trans, "vc", "ac"));

    let v = "vc";
    let a = "ac";
    const total = p.total / p.speed;
    if (p.speed !== 1) {
      g.push(`[${v}]setpts=PTS/${p.speed}[vs]`, `[${a}]atempo=${p.speed}[as]`);
      v = "vs";
      a = "as";
    }

    // Chữ: cỡ chữ theo cạnh ngắn của khung; tự xuống dòng theo bề ngang
    const short = Math.min(W, H);
    const SIZE = { s: 0.05, m: 0.065, l: 0.085, xl: 0.11 };
    const BG = { none: null, dark: "0x000000@0.55", brand: "0x1e3a8a@0.85", light: "0xffffff@0.85" };
    // Chữ ở trên: logo cũng ở trên thì đẩy chữ xuống dưới logo cho khỏi đè
    const topY = p.logo && p.logo.corner.startsWith("t") ? Math.round(short * 0.035 + (short * p.logo.size) / 100 + H * 0.02) : Math.round(H * 0.07);
    p.texts.forEach((t, i) => {
      const fs_ = Math.round(short * SIZE[t.size]);
      const lines = wrap(t.text, Math.max(8, Math.floor((W * 0.86) / (fs_ * 0.56))));
      t.file = `t${i}.txt`;
      t.content = lines.join("\n");
      const pb = Math.round(fs_ * 0.35);
      let y = t.pos === "top" ? `${topY + pb}` : t.pos === "center" ? "(h-text_h)/2" : `h-text_h-${Math.round(H * 0.09) + pb}`;
      const to = t.to ? Math.min(t.to, total) : total + 1;
      const opt = [
        "fontfile=font.ttf",
        `textfile=${t.file}`,
        "expansion=none",
        `fontsize=${fs_}`,
        `fontcolor=0x${t.color.slice(1)}`,
        "text_align=C",
        `line_spacing=${Math.round(fs_ * 0.25)}`,
        "x=(w-text_w)/2",
      ];
      if (t.anim) {
        // Hiện dần trong A giây (trượt lên: thêm đi lên từ dưới, chậm dần); hết trước cuối video thì mờ dần B giây
        const len = Math.min(to, total) - t.from;
        const A = Math.min(t.anim === "up" ? 0.45 : 0.35, len / 3).toFixed(2);
        const B = t.to && t.to < total - 0.05 ? Math.min(0.25, len / 4).toFixed(2) : "";
        const k = `clip((t-${t.from.toFixed(2)})/${A},0,1)`;
        opt.push(`alpha='${k}${B ? `*clip((${to.toFixed(2)}-t)/${B},0,1)` : ""}'`);
        if (t.anim === "up") y = `(${y})+${Math.round(fs_ * 0.9)}*pow(1-${k},2)`;
      }
      opt.push(`y='${y}'`, `enable='between(t,${t.from.toFixed(2)},${to.toFixed(2)})'`);
      if (BG[t.bg]) opt.push("box=1", `boxcolor=${BG[t.bg]}`, `boxborderw=${pb}`);
      else opt.push(`borderw=${Math.max(2, Math.round(fs_ / 14))}`, "bordercolor=0x000000@0.8");
      g.push(`[${v}]drawtext=${opt.join(":")}[vt${i}]`);
      v = `vt${i}`;
    });

    if (p.subs) {
      g.push(`[${v}]ass=sub.ass:fontsdir=fonts[vsub]`);
      v = "vsub";
    }
    if (p.logo) {
      const lh = even((short * p.logo.size) / 100);
      const m = Math.round(short * 0.035);
      const x = p.logo.corner.endsWith("l") ? `${m}` : `W-w-${m}`;
      const y = p.logo.corner.startsWith("t") ? `${m}` : `H-h-${m}`;
      g.push(`[${logoIdx}:v]scale=-2:${lh},format=rgba,colorchannelmixer=aa=0.92[lg]`, `[${v}][lg]overlay=${x}:${y}:format=auto[vl]`);
      v = "vl";
    }
    if (p.music) {
      g.push(
        `[${musicIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${p.musicVol}[mu]`,
        `[${a}][mu]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[am]`,
      );
      a = "am";
    }
    if (p.fade && total > 1.5) {
      const fd = Math.min(0.6, total / 4).toFixed(2);
      const st = (total - Number(fd)).toFixed(2);
      g.push(`[${v}]fade=t=in:st=0:d=${fd},fade=t=out:st=${st}:d=${fd}[vf]`, `[${a}]afade=t=in:st=0:d=${fd},afade=t=out:st=${st}:d=${fd}[af]`);
      v = "vf";
      a = "af";
    }
    // Cắt đúng độ dài (nhạc lặp vô hạn, chữ cuối...)
    g.push(`[${v}]format=yuv420p[vout]`, `[${a}]atrim=0:${total.toFixed(3)}[aout]`);

    args.push(
      ...graphArgs(p, g),
      "-map", "[vout]", "-map", "[aout]",
      ...self.videoArgs(p.enc, p.preview), "-r", "30",
      "-c:a", "aac", "-b:a", p.preview ? "128k" : "160k", "-ar", "48000", "-ac", "2",
      "-movflags", "+faststart",
      "-t", total.toFixed(3),
      "-progress", "pipe:1", "-nostats",
      out,
    );
    return { args, total };
  },

  /**
   * Dựng bản đã chuẩn hóa (normalize) ra file `out`: chữ + font chép vào thư mục tạm, chạy FFmpeg, dọn thư mục tạm.
   * Dùng cho xuất video (render) và bản xem trước từng cảnh (video làm theo mẫu).
   */
  async encode(p, out, { signal, onPercent } = {}) {
    // Card đồ họa: lỗi (driver, card bận...) thì tự xuất lại bằng CPU, người dùng không phải làm gì
    const enc = p.preview ? "cpu" : await self.pickEncoder();
    if (enc !== "cpu") {
      try {
        const total = await self.encodeWith({ ...p, enc }, out, { signal, onPercent });
        p.usedEncoder = enc;
        return total;
      } catch (e) {
        if (e.aborted) throw e;
        self.badEncoders.add(enc);
        fs.rmSync(out, { force: true });
        console.warn(`[Video] Mã hóa bằng ${enc} lỗi, xuất lại bằng CPU: ${e.message}`);
        onPercent?.(0);
      }
    }
    p.usedEncoder = "cpu";
    return self.encodeWith({ ...p, enc: "cpu" }, out, { signal, onPercent });
  },
  async encodeWith(p, out, { signal, onPercent } = {}) {
    const { args, total } = self.buildArgs(p, out);
    if (p.texts.length && !fs.existsSync(self.fontPath())) fail(`Không thấy font chữ ${self.fontPath()}`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qv-video-"));
    try {
      if (p.texts.length) {
        fs.copyFileSync(self.fontPath(), path.join(tmp, "font.ttf"));
        p.texts.forEach((t) => fs.writeFileSync(path.join(tmp, t.file), t.content, "utf8"));
      }
      for (const f of p.files || []) fs.writeFileSync(path.join(tmp, f.name), f.content, "utf8");
      if (p.subs) {
        fs.writeFileSync(path.join(tmp, "sub.ass"), require("./video-ass").buildAss(p.subs.lines, p.subs.style, p.W, p.H), "utf8");
        fs.mkdirSync(path.join(tmp, "fonts"));
        for (const f of p.subs.fontFiles) fs.copyFileSync(f, path.join(tmp, "fonts", path.basename(f)));
      }
      await self.run(args, {
        cwd: tmp,
        signal,
        onLine: (line) => {
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
          if (m && onPercent) onPercent(clamp((Number(m[1]) / 1e6 / total) * 100, 0, 99.5));
        },
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return total;
  },

  /**
   * Xếp việc xuất vào hàng đợi (máy chỉ xuất 1 video 1 lúc, việc sau chờ tới lượt); trả về trạng thái việc đó (theo dõi bằng status(id)).
   * onDone(job): gọi khi xuất xong (vd dự án làm theo mẫu ghi lại tên file đã xuất).
   * onEnd(job): gọi sau cùng (xong / lỗi / hủy), lúc máy đã rảnh để xuất việc khác (xuất nhiều khung hình nối tiếp).
   */
  async render(spec, { onDone, onEnd, notify = true } = {}) {
    if (self.queue.length >= MAX_QUEUE) fail(`Hàng đợi xuất đã đầy (${MAX_QUEUE} việc), chờ bớt rồi thử lại.`);
    const p = await self.normalize(spec);
    if (p.texts.length && !fs.existsSync(self.fontPath())) fail(`Không thấy font chữ ${self.fontPath()}`);
    // Ước lượng: ~2 MB mỗi giây video (bitrate cao nhất) + 300 MB dự phòng
    await self.needSpace(300 * 1024 ** 2 + (p.total / p.speed) * 2 * 1024 ** 2, "xuất video");
    const outName = self.newName("xuat", `${p.name || "video"}.mp4`, ".mp4");
    for (const q of [self.job, ...self.queue]) if (q && q.name === outName) fail("Vừa xếp 2 việc cùng tên, thử lại sau vài giây.");
    const ac = new AbortController();
    const job = { id: stamp() + Math.random().toString(36).slice(2, 6), name: outName, total: p.total / p.speed, percent: 0, state: "queued", queued: Date.now(), ac, p, onDone, onEnd, notify };
    self.queue.push(job);
    self.pump();
    return self.status(job.id);
  },

  /** Máy rảnh thì chạy việc đầu hàng đợi */
  pump() {
    if (self.job || !self.queue.length) return;
    const job = self.queue.shift();
    const { p, onDone, onEnd, notify } = job;
    const outDir = self.sub("xuat");
    const part = path.join(outDir, job.name.replace(/\.mp4$/, ".part.mp4"));
    Object.assign(job, { state: "running", started: Date.now() });
    self.job = job;
    self
      .encode(p, part, { signal: job.ac.signal, onPercent: (v) => (job.percent = v) })
      .then(async () => {
        fs.renameSync(part, path.join(outDir, job.name));
        Object.assign(job, { state: "done", percent: 100, encoder: p.usedEncoder });
        if (onDone) await Promise.resolve(onDone(job)).catch((e) => console.error(`[Video] Xuất xong nhưng không ghi được kết quả: ${e.message}`));
      })
      .catch((e) => {
        fs.rmSync(part, { force: true });
        Object.assign(job, { state: e.aborted ? "cancelled" : "error", error: e.message });
        if (!e.aborted) console.error(`[Video] Xuất lỗi: ${e.message}\n${String(e.log || "").slice(-1500)}`);
      })
      .finally(() => {
        self.finish(job);
        self.job = null;
        if (notify && !p.preview) self.notifyJob(job);
        // onEnd chạy sau khi đã nhả máy; việc kế tiếp (nếu có) chạy sau onEnd để việc nối tiếp của cùng lô (khung hình khác) vào hàng đợi trước
        Promise.resolve()
          .then(() => onEnd && onEnd(job))
          .catch((e) => console.error(`[Video] Lỗi sau khi xuất: ${e.message}`))
          .finally(() => self.pump());
      });
  },

  /** Ghi nhận việc đã kết thúc (xong / lỗi / hủy): nhớ để xem lại theo mã, lưu ra đĩa */
  finish(job) {
    job.ended = Date.now();
    delete job.p;
    delete job.onDone;
    delete job.onEnd;
    self.last = job;
    self.recent.set(job.id, job);
    while (self.recent.size > 30) self.recent.delete(self.recent.keys().next().value);
    self.saveLast(job);
  },
  queue: [], // việc đang chờ tới lượt
  recent: new Map(), // việc đã kết thúc gần đây (mã -> việc), để máy nào xếp việc thì xem được kết quả của chính việc đó
  /** Lưu việc xuất gần nhất ra đĩa: khởi động lại máy chủ vẫn còn kết quả để xem */
  saveLast(job) {
    try {
      const { ac, ...rest } = job;
      fs.writeFileSync(path.join(self.sub(".cache"), "last-job.json"), JSON.stringify(rest));
    } catch {}
  },
  loadLast() {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(self.sub(".cache"), "last-job.json"), "utf8"));
      return j && j.state && j.state !== "running" ? j : null;
    } catch {
      return null;
    }
  },
  /** Xuất xong / lỗi -> thông báo (chuông + Telegram). Hủy thì không báo. */
  notifyJob(job) {
    if (job.state === "cancelled") return;
    const ok = job.state === "done";
    const sec = Math.round(((job.ended || Date.now()) - job.started) / 1000);
    require("./notify")
      .notify({
        level: ok ? "info" : "warning",
        type: "video",
        title: ok ? `Xuất video xong: ${job.name}` : `Xuất video lỗi: ${job.name}`,
        body: ok ? `Mất ${Math.floor(sec / 60)} phút ${sec % 60} giây${job.encoder && job.encoder !== "cpu" ? ` (card đồ họa ${job.encoder})` : ""}.` : String(job.error || "").slice(0, 300),
        telegram: true,
      })
      .catch(() => {});
  },
  /**
   * Hủy việc xuất. id = việc cụ thể: đang chờ thì rút khỏi hàng đợi, đang chạy thì dừng; không id = dừng việc đang chạy.
   */
  cancel(id) {
    const q = id ? self.queue.findIndex((j) => j.id === id) : -1;
    if (q >= 0) {
      const [job] = self.queue.splice(q, 1);
      const { onEnd } = job;
      Object.assign(job, { state: "cancelled", error: "Đã hủy." });
      self.finish(job);
      if (onEnd) Promise.resolve().then(() => onEnd(job)).catch(() => {});
      return true;
    }
    if (id && (!self.job || self.job.id !== id)) return false; // việc đó đã xong / không có
    // Báo cả việc xuất nối tiếp (nhiều khung hình): bấm Hủy đúng lúc giữa 2 file thì không xuất file tiếp
    for (const f of self.onCancel) {
      try {
        f();
      } catch {}
    }
    if (!self.job) return false;
    self.job.ac.abort();
    return true;
  },
  onCancel: new Set(),
  /** Trạng thái 1 việc (theo mã), hoặc không mã: việc đang chạy / việc vừa xong gần nhất. queued = số việc đang chờ. */
  status(id) {
    let j;
    if (id) j = (self.job && self.job.id === id && self.job) || self.queue.find((x) => x.id === id) || self.recent.get(id);
    else j = self.job || self.last || (self.last = self.loadLast());
    if (!j) return { state: "idle", queued: self.queue.length };
    const { ac, p, onDone, onEnd, notify, ...rest } = j;
    const out = { ...rest, queued: self.queue.length };
    if (j.state === "queued") {
      out.ahead = (self.job ? 1 : 0) + self.queue.indexOf(j); // số việc phải chờ trước nó
      return out;
    }
    const sec = ((j.ended || Date.now()) - j.started) / 1000;
    return { ...out, elapsed: Math.round(sec), eta: j.state === "running" && j.percent > 3 ? Math.round((sec * (100 - j.percent)) / j.percent) : null };
  },
};

function fmtBytes(n) {
  return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`;
}

/** Ngắt dòng theo từ, giữ các dòng người dùng tự xuống */
function wrap(text, max) {
  const out = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const w of para.split(/\s+/).filter(Boolean)) {
      if (line && (line + " " + w).length > max) {
        out.push(line);
        line = w;
      } else line = line ? `${line} ${w}` : w;
    }
    out.push(line);
  }
  return out.slice(0, 6);
}

function parseProbe(out) {
  const r = { duration: 0, width: 0, height: 0, vcodec: "", audio: false, rotation: 0 };
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(out);
  if (d) r.duration = Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) / 1000;
  const v = /Stream #\d+:\d+[^:]*: Video: (\w+)[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(out);
  if (v && !/attached pic/.test(v[0])) {
    r.vcodec = v[1].toLowerCase();
    r.width = Number(v[2]);
    r.height = Number(v[3]);
  }
  const rot = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(out) || /rotate\s*:\s*(-?\d+)/.exec(out);
  if (rot) r.rotation = Math.round(Number(rot[1]));
  if (Math.abs(r.rotation) % 180 === 90) [r.width, r.height] = [r.height, r.width]; // FFmpeg tự xoay khi dựng
  r.audio = /Stream #\d+:\d+[^:]*: Audio:/.test(out);
  return r;
}

function lastError(log) {
  const lines = String(log || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const bad = lines.filter((l) => /error|invalid|no such|not found|cannot|failed|unable/i.test(l));
  return (bad.slice(-2).join(" · ") || lines.slice(-1)[0] || "").slice(0, 300);
}

self.VideoError = VideoError;
self.ASPECTS = ASPECTS;
self.MAX_CLIPS = MAX_CLIPS;
self.TRANS = TRANS;
self.MOTIONS = MOTIONS;
self.ANIMS = ANIMS;
self.transPlan = transPlan;
self.joinGraph = joinGraph;
self._motionFilter = motionFilter;
self._parseProbe = parseProbe;
self._wrap = wrap;
module.exports = self;
