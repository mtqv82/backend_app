// Cài đặt → Telegram (services/telegram.js). Máy tính nào trong LAN cũng chỉnh được (dùng chung, chưa phân quyền).
// Token không bao giờ trả về nguyên vẹn, chỉ trả dạng che bớt.
const telegram = require("../services/telegram");
const report = require("../services/error-report");

const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: e.message });

exports.status = (req, res) => res.json({ ok: true, ...telegram.status() });

// PUT /api/telegram  { token?, chat_id?, enabled?, send_4xx? }  (token để trống = giữ token cũ)
exports.save = async (req, res) => {
  try {
    const b = req.body || {};
    const patch = {};
    const token = String(b.token || "").trim();
    if (token) {
      if (!/^\d+:[\w-]{20,}$/.test(token)) throw new Error("Token không đúng dạng (vd 123456789:AAH...).");
      await telegram.botInfo(token); // kiểm tra token thật trước khi lưu
      patch.token = token;
    }
    if (b.chat_id !== undefined) {
      const id = String(b.chat_id).trim();
      if (id && !/^-?\d+$/.test(id)) throw new Error("Chat ID phải là số (nhóm thường bắt đầu bằng dấu -).");
      patch.chat_id = id;
    }
    if (b.enabled !== undefined) patch.enabled = !!b.enabled;
    if (b.send_4xx !== undefined) patch.send_4xx = !!b.send_4xx;
    telegram.saveConf(patch);
    report.sendCrashLog();
    res.json({ ok: true, ...telegram.status() });
  } catch (e) {
    fail(res, e);
  }
};

// POST /api/telegram/detect  { token? } -> các nhóm / người vừa nhắn cho bot
exports.detect = async (req, res) => {
  try {
    const token = String(req.body?.token || "").trim() || undefined;
    const chats = await telegram.detectChats(token);
    res.json({ ok: true, chats });
  } catch (e) {
    fail(res, e);
  }
};

// POST /api/telegram/test -> gửi 1 tin thử
exports.test = async (req, res) => {
  try {
    const c = telegram.conf();
    if (!c.token || !c.chat_id) throw new Error("Chưa nhập đủ token và nơi nhận.");
    await telegram.sendNow(`✅ Tin thử từ phần mềm Quốc Vượng PC\nBáo lỗi sẽ được gửi vào đây.`);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
};
