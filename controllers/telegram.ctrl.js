// Cài đặt → Telegram (services/telegram.js). Máy tính nào trong LAN cũng chỉnh được (dùng chung, chưa phân quyền).
// Token không bao giờ trả về nguyên vẹn, chỉ trả dạng che bớt.
const telegram = require("../services/telegram");
const report = require("../services/error-report");
const bot = require("../services/telegram-bot");
const { isLocalReq } = require("../middlewares/auth");

const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: e.message });

const view = (req) => ({ ...telegram.status(), bot: bot.state(), on_server: isLocalReq(req) });

exports.status = (req, res) => res.json({ ok: true, ...view(req) });

// PUT /api/telegram  { token?, chat_id?, enabled?, send_4xx?, commands?, owners? }  (token để trống = giữ token cũ)
// commands (cho ra lệnh) + owners (ID chủ cửa hàng): chỉ đổi được trên chính máy chủ.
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
    if (b.commands !== undefined || b.owners !== undefined) {
      if (!isLocalReq(req)) {
        const e = new Error("Bật lệnh Telegram / ID chủ cửa hàng chỉ đổi được trên máy chủ.");
        return fail(res, e, 403);
      }
      if (b.commands !== undefined) patch.commands = !!b.commands;
      if (b.owners !== undefined) {
        const list = (Array.isArray(b.owners) ? b.owners : String(b.owners).split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
        const badId = list.find((x) => !/^\d{3,20}$/.test(x));
        if (badId) throw new Error(`ID Telegram "${badId}" không đúng (chỉ gồm số; nhắn /id cho bot để biết ID).`);
        patch.owners = [...new Set(list)].slice(0, 10);
      }
    }
    telegram.saveConf(patch);
    report.sendCrashLog();
    res.json({ ok: true, ...view(req) });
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
