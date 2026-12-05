// Cài đặt → Sao lưu (services/backup.js).
// Xem tình trạng, sao lưu ngay, đổi thư mục / giờ tự sao lưu: máy tính nào trong LAN cũng làm được (điện thoại không vào được /api/backup).
// Khôi phục: chỉ trên máy chủ, vì thay toàn bộ dữ liệu của mọi máy.
const os = require("os");
const backup = require("../services/backup");

/** Yêu cầu gửi từ chính máy chủ (giống isLoopback trong middlewares/auth.js) */
exports.isLocal = (req) => {
  const addr = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  if (addr === "127.0.0.1" || addr === "::1") return true;
  return Object.values(os.networkInterfaces())
    .flat()
    .some((i) => i && i.address === addr);
};

const busy = () => Object.assign(new Error("Đang sao lưu / khôi phục, chờ xong rồi thử lại."), { code: "BUSY" });
const fail = (res, e, code = 400) => res.status(e.code === "BUSY" ? 409 : code).json({ ok: false, error: e.message });

exports.status = async (req, res) => {
  try {
    res.json({ ok: true, local: exports.isLocal(req), ...(await backup.status()) });
  } catch (e) {
    fail(res, e, 500);
  }
};

exports.drives = async (req, res) => {
  res.json({ ok: true, drives: await backup.drives() });
};

/** Sao lưu ngay: chạy nền, giao diện hỏi tình trạng tới khi xong */
exports.run = (req, res) => {
  try {
    backup.start("bam-tay");
    res.json({ ok: true, started: true });
  } catch (e) {
    fail(res, e);
  }
};

/** { dir?: "" = thư mục mặc định, enabled?: boolean, time?: "22:00" }. Đổi thư mục: chép bản cũ sang + sao lưu ngay vào thư mục mới. */
exports.settings = async (req, res) => {
  try {
    const b = req.body || {};
    const next = { ...backup.conf() };
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== "boolean") throw new Error("Giá trị bật / tắt tự sao lưu không hợp lệ.");
      next.enabled = b.enabled;
    }
    if (b.time !== undefined) {
      if (!backup.validTime(b.time)) throw new Error("Giờ sao lưu không hợp lệ (dạng 22:00).");
      next.time = b.time;
    }
    let fromDir = null;
    if (b.dir !== undefined) {
      const raw = String(b.dir ?? "").trim();
      const dir = await backup.checkDir(raw || backup.DEFAULT_DIR);
      next.dir = backup.samePath(dir, backup.DEFAULT_DIR) ? "" : dir;
      if (!backup.samePath(dir, backup.dir())) fromDir = backup.dir();
    }
    if (fromDir && backup.state.running) throw busy();
    backup.saveConf(next);
    if (fromDir) backup.start("bam-tay", fromDir);
    res.json({ ok: true, moved: !!fromDir, local: exports.isLocal(req), ...(await backup.status()) });
  } catch (e) {
    fail(res, e);
  }
};

/** { file, confirm: true }: khôi phục từ 1 bản sao lưu (chỉ trên máy chủ). Báo các máy khác chờ, xong thì tải lại. */
exports.restore = async (req, res) => {
  if (!exports.isLocal(req)) {
    return res.status(403).json({ ok: false, error: "Khôi phục chỉ làm được trên máy chủ (máy chạy phần mềm máy chủ), không làm từ máy khác trong mạng." });
  }
  const file = typeof req.body?.file === "string" ? req.body.file : "";
  if (!file || req.body?.confirm !== true) return res.status(400).json({ ok: false, error: "Thiếu bản sao lưu cần khôi phục." });
  if (backup.state.running) return fail(res, busy());
  const io = req.app.get("io");
  io?.emit("backup:restoring", { file });
  try {
    const r = await backup.restore(file);
    io?.emit("backup:restored", { file: r.file, at: r.at });
    res.json({ ok: true, ...r });
  } catch (e) {
    io?.emit("backup:restore-failed", { file, error: e.message });
    fail(res, e, 500);
  }
};
