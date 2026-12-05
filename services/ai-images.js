// Ảnh gửi kèm Trợ lý AI (để AI xem + đăng kèm bài Facebook). Lưu ở uploads/ai-posts/<tên ngẫu nhiên>.jpg|png|webp
// - Trình duyệt đã thu nhỏ (tối đa 2048px) và đổi sang JPEG trước khi gửi (bỏ luôn thông tin GPS trong ảnh).
// - Tên file do máy chủ tạo; mọi tên nhận từ trình duyệt đều phải khớp NAME_RE (không có / \ ..).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const NAME_RE = /^[a-z0-9]{8,40}\.(jpg|png|webp)$/;
const MIME = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_FILES = 10; // mỗi lần tải lên / mỗi bài đăng
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FOR_AI = 12; // tổng số ảnh gửi AI trong 1 câu hỏi (ảnh mới nhất trước)

const self = {
  DIR: path.join(__dirname, "..", "..", "uploads", "ai-posts"), // test đổi được
  NAME_RE,
  MAX_FILES,
  MAX_BYTES,
  MAX_FOR_AI,
  validName: (n) => typeof n === "string" && NAME_RE.test(n),
  pathOf: (n) => path.join(self.DIR, n),
  mimeOf: (n) => MIME[n.split(".").pop()],

  /** Loại ảnh theo nội dung file (không tin đuôi file / mimetype trình duyệt gửi) */
  sniff(buf) {
    if (!buf || buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
    if (buf.subarray(0, 8).equals(PNG_SIG)) return "png";
    if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "webp";
    return null;
  },

  /** Lưu các ảnh (Buffer) -> tên file */
  async save(buffers) {
    const kinds = buffers.map((b) => self.sniff(b));
    if (kinds.some((k) => !k)) throw new Error("Chỉ nhận ảnh JPG, PNG hoặc WEBP.");
    await fs.promises.mkdir(self.DIR, { recursive: true });
    const names = [];
    for (let i = 0; i < buffers.length; i++) {
      const name = `${Date.now().toString(36)}${crypto.randomBytes(6).toString("hex")}.${kinds[i]}`;
      await fs.promises.writeFile(self.pathOf(name), buffers[i]);
      names.push(name);
    }
    return names;
  },

  async remove(names) {
    let n = 0;
    for (const name of names) {
      if (!self.validName(name)) continue;
      try {
        await fs.promises.unlink(self.pathOf(name));
        n++;
      } catch {
        /* đã xóa rồi */
      }
    }
    return n;
  },

  /**
   * Đổi tên ảnh trong lịch sử chat thành dữ liệu cho AI: m.images = [{ media_type, data(base64) }].
   * Ảnh mới nhất trước, tối đa MAX_FOR_AI ảnh; ảnh không còn trên máy chủ thì ghi chú vào câu hỏi.
   */
  async attach(history) {
    let left = MAX_FOR_AI;
    for (let i = history.length - 1; i >= 0; i--) {
      const m = history[i];
      if (!m.images) continue;
      const names = m.images;
      const out = [];
      let missing = 0;
      for (const name of names) {
        if (left <= 0) break;
        try {
          const data = await fs.promises.readFile(self.pathOf(name));
          out.push({ media_type: self.mimeOf(name), data: data.toString("base64") });
          left--;
        } catch {
          missing++;
        }
      }
      const skipped = names.length - out.length - missing;
      const notes = [];
      if (missing) notes.push(`${missing} ảnh gửi kèm đã bị xóa khỏi máy chủ`);
      if (skipped) notes.push(`${skipped} ảnh cũ không gửi lại để tiết kiệm`);
      if (notes.length) m.content += `\n(${notes.join("; ")})`;
      if (out.length) m.images = out;
      else delete m.images;
    }
    return history;
  },
};

module.exports = self;
