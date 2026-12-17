const fs = require("fs");
const path = require("path");
const multer = require("multer");
const video = require("../services/video");

const sendErr = (res, e) => {
  const known = e instanceof video.VideoError;
  if (!known) console.error("[Video]", e);
  res.status(known ? 400 : 500).json({ ok: false, error: known ? e.message : `Lỗi máy chủ: ${e.message}` });
};
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    sendErr(res, e);
  }
};

exports.status = wrap(async (req, res) => {
  const bin = video.ffmpegPath();
  res.json({ ok: true, ffmpeg: !!bin, dir: video.dir(), default_dir: video.DEFAULT_DIR, custom_dir: video.conf().dir, job: video.status() });
});

exports.saveConfig = wrap(async (req, res) => {
  const dir = await video.saveDir(req.body?.dir);
  res.json({ ok: true, dir });
});

exports.list = wrap(async (req, res) => {
  res.json({ ok: true, ...(await video.list()) });
});

// Tải lên: ?kind=goc (video) | nhac (nhạc). Ghi thẳng vào thư mục, tên tự đặt không trùng.
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      try {
        cb(null, video.sub(req.query.kind === "nhac" ? "nhac" : "goc"));
      } catch (e) {
        cb(e);
      }
    },
    filename: (req, file, cb) => {
      // multer đọc tên file theo latin1 -> đổi lại UTF-8 cho tên tiếng Việt
      const original = Buffer.from(file.originalname, "latin1").toString("utf8");
      cb(null, video.newName(req.query.kind === "nhac" ? "nhac" : "goc", original));
    },
  }),
  limits: { fileSize: 8 * 1024 ** 3, files: 20 },
  fileFilter: (req, file, cb) => {
    const ok = req.query.kind === "nhac" ? video.isAudio(file.originalname) : video.isVideo(file.originalname);
    cb(ok ? null : new video.VideoError(`"${file.originalname}" không phải ${req.query.kind === "nhac" ? "file nhạc" : "video"} được hỗ trợ.`), ok);
  },
}).array("files", 20);

exports.upload = async (req, res) => {
  // Kiểm tra chỗ trống trước khi nhận file (dung lượng tải lên + 500 MB dự phòng) để không đầy ổ giữa chừng
  try {
    await video.needSpace(Number(req.headers["content-length"] || 0) + 500 * 1024 ** 2, "tải lên");
  } catch (e) {
    return sendErr(res, e);
  }
  upload(req, res, async (err) => {
    if (err) return sendErr(res, err instanceof multer.MulterError ? new video.VideoError(`Tải lên lỗi: ${err.message}`) : err);
    const kind = req.query.kind === "nhac" ? "nhac" : "goc";
    const files = [];
    for (const f of req.files || []) {
      try {
        const info = await video.info(kind, f.filename);
        if (kind === "goc" && !info.width) throw new video.VideoError("không đọc được hình");
        if (kind === "nhac" && !info.audio) throw new video.VideoError("không đọc được tiếng");
        if (kind === "goc") await video.ensurePreview(kind, f.filename);
        files.push({ name: f.filename, ok: true });
      } catch (e) {
        fs.rmSync(f.path, { force: true });
        files.push({ name: f.originalname, ok: false, error: e.message });
      }
    }
    res.json({ ok: true, files });
  });
};

const KIND = (k) => (["goc", "nhac", "xuat"].includes(k) ? k : null);

/** Phát / tải file (hỗ trợ tua: Range) */
exports.file = wrap(async (req, res) => {
  const kind = KIND(req.params.kind);
  if (!kind) throw new video.VideoError("Loại file không hợp lệ.");
  const p = video.filePath(kind, req.params.name);
  if (req.query.download) return res.download(p, req.params.name);
  res.sendFile(p, { headers: { "Cache-Control": "no-cache" } });
});

/** Bản để xem trong trình duyệt: video gốc, hoặc bản xem trước nếu gốc là HEVC / .mkv ... */
exports.preview = wrap(async (req, res) => {
  const kind = KIND(req.params.kind);
  if (!kind || kind === "nhac") throw new video.VideoError("Loại file không hợp lệ.");
  const state = await video.ensurePreview(kind, req.params.name);
  if (state === "preparing") return res.status(409).json({ ok: false, preparing: true, error: "Đang chuẩn bị bản xem trước, chờ chút." });
  const p = state === "goc" ? video.filePath(kind, req.params.name) : video.previewPath(kind, req.params.name);
  res.sendFile(p, { headers: { "Cache-Control": "no-cache" } });
});

exports.thumb = wrap(async (req, res) => {
  const kind = KIND(req.params.kind);
  if (!kind) throw new video.VideoError("Loại file không hợp lệ.");
  await video.info(kind, req.params.name);
  const p = path.join(video.sub(".cache"), `${kind}__${req.params.name}.jpg`);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p, { headers: { "Cache-Control": "max-age=86400" } });
});

// 1 khung hình ở giây ?t= (ảnh "cảnh mẫu" của mẫu do AI phân tích video mẫu). ?w= cạnh dài (mặc định 360)
exports.frame = wrap(async (req, res) => {
  const kind = KIND(req.params.kind);
  if (kind !== "goc" && kind !== "xuat") throw new video.VideoError("Loại file không hợp lệ.");
  const p = await video.frameAt(kind, req.params.name, req.query.t, req.query.w);
  res.sendFile(p, { headers: { "Cache-Control": "max-age=86400" } });
});

exports.remove = wrap(async (req, res) => {
  const kind = KIND(req.params.kind);
  if (!kind) throw new video.VideoError("Loại file không hợp lệ.");
  // Video gốc / nhạc đang dùng trong mẫu hoặc dự án làm theo mẫu: không cho xóa (dự án sẽ hỏng)
  const used = await require("../services/video-template").fileUsage(kind, req.params.name);
  if (used.length) {
    const more = used.length > 3 ? ` và ${used.length - 3} chỗ khác` : "";
    throw new video.VideoError(`File đang dùng trong ${used.slice(0, 3).join(", ")}${more}. Đổi sang file khác ở đó trước rồi mới xóa.`);
  }
  video.remove(kind, req.params.name);
  res.json({ ok: true });
});

exports.render = wrap(async (req, res) => {
  res.json({ ok: true, job: await video.render(req.body || {}) });
});
exports.job = (req, res) => res.json({ ok: true, job: video.status(req.query.id ? String(req.query.id) : undefined) });
exports.cancel = (req, res) => {
  const id = req.body?.id ? String(req.body.id) : undefined;
  res.json({ ok: true, cancelled: video.cancel(id), job: video.status(id) });
};
