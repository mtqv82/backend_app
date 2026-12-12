// Chuông thông báo (services/notify.js): danh sách theo từng máy, đã đọc, đã xử lý, ai đã đọc, gửi thông báo cho mọi máy.
const notify = require("../services/notify");

const fail = (res, e) => res.status(e.status || 500).json({ ok: false, error: e.message });

// GET /api/notifications
exports.list = async (req, res) => {
  try {
    res.json({ ok: true, ...(await notify.list(notify.readerOf(req))) });
  } catch (e) {
    fail(res, e);
  }
};

// POST /api/notifications/read  { ids: [..] | "all" }
exports.read = async (req, res) => {
  try {
    const ids = req.body?.ids === "all" ? "all" : Array.isArray(req.body?.ids) ? req.body.ids : [];
    const n = await notify.markRead(notify.readerOf(req), ids);
    res.json({ ok: true, marked: n });
  } catch (e) {
    fail(res, e);
  }
};

// POST /api/notifications/:id/handle
exports.handle = async (req, res) => {
  try {
    const row = await notify.handle(notify.readerOf(req), req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: "Không tìm thấy thông báo." });
    res.json({ ok: true, item: row });
  } catch (e) {
    fail(res, e);
  }
};

// GET /api/notifications/:id/readers
exports.readers = async (req, res) => {
  try {
    const r = await notify.readers(req.params.id);
    if (!r) return res.status(404).json({ ok: false, error: "Không tìm thấy thông báo." });
    res.json({ ok: true, ...r });
  } catch (e) {
    fail(res, e);
  }
};

// POST /api/notifications  { title, body?, level? }  — nhắn cho mọi máy (vd. "Hết giấy in bill")
exports.create = async (req, res) => {
  try {
    const title = String(req.body?.title || "").trim();
    if (!title) return res.status(400).json({ ok: false, error: "Nhập nội dung thông báo." });
    if (title.length > 255) return res.status(400).json({ ok: false, error: "Tiêu đề tối đa 255 ký tự." });
    const level = notify.LEVELS.includes(req.body?.level) ? req.body.level : "info";
    const row = await notify.notify({
      level,
      type: "tin-nhan",
      title,
      body: String(req.body?.body || "").trim().slice(0, 2000),
      by: notify.readerOf(req).name,
    });
    if (!row) return res.status(500).json({ ok: false, error: "Không lưu được thông báo." });
    await notify.markRead(notify.readerOf(req), [row.id]); // máy gửi coi như đã đọc
    res.json({ ok: true, item: row });
  } catch (e) {
    fail(res, e);
  }
};
