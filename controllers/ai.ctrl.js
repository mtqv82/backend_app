// TRỢ LÝ AI: hỏi đáp, phân tích doanh thu / kho / công nợ trên dữ liệu thật của cửa hàng.
// - Ba nhà cung cấp: Claude (Anthropic), OpenAI và Gemini (Google). Chọn 1 bên chính; bên chính lỗi / hết tiền / quá tải
//   thì tự chuyển sang bên còn lại có key (nếu bật "tự chuyển").
// - API key lưu trên máy chủ (lan-config.json mục "ai"), không bao giờ gửi về trình duyệt.
// - % còn lại: người dùng nhập số dư đã nạp ($), máy chủ cộng dồn chi phí ước tính theo token của từng câu hỏi.
//   (Claude / OpenAI không cho API key thường đọc số dư thật, nên đây là số ước tính.)
// - AI chỉ đọc dữ liệu qua services/ai-tools.js (chỉ đọc, che SĐT/địa chỉ).
// - Trả lời dạng stream (text/event-stream): {t:"text"|"tool"|"note"|"reset"|"switch"|"done"|"error", ...}
const fs = require("fs");
const path = require("path");
const db = require("../config/db");
const claude = require("../services/ai-claude");
const openai = require("../services/ai-openai");
const gemini = require("../services/ai-gemini");
const images = require("../services/ai-images");
const fb = require("../services/facebook");
const { SYSTEM, AiError } = require("../services/ai-prompt");

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const PROVIDERS = { claude, openai, gemini };
const NAMES = { claude: "Claude", openai: "OpenAI", gemini: "Gemini" };
const PNAMES = Object.keys(PROVIDERS);
const EFFORTS = ["low", "medium", "high"];
const MAX_HISTORY = 40;

// ---------- Cấu hình ----------
function aiConf() {
  const raw = db.getConfig().ai || {};
  // Bản cũ chỉ có Claude: { api_key, model, effort }
  const legacy = {};
  if (!raw.claude) for (const k of ["api_key", "model", "effort"]) if (raw[k]) legacy[k] = raw[k];
  return {
    primary: PNAMES.includes(raw.primary) ? raw.primary : "claude",
    failover: raw.failover !== false,
    mask_customers: raw.mask_customers !== false,
    claude: { model: "claude-opus-5-5", effort: "medium", balance_usd: 0, spent_usd: 0, ...legacy, ...(raw.claude || {}) },
    openai: { model: "", effort: "", price_in: 0, price_out: 0, balance_usd: 0, spent_usd: 0, ...(raw.openai || {}) },
    gemini: { model: "gemini-2.5-flash", effort: "", price_in: 0, price_out: 0, balance_usd: 0, spent_usd: 0, ...(raw.gemini || {}) },
    // Fanpage + mẫu bài đăng (controllers/ai-post.ctrl.js). Phải trả về ở đây để lưu cài đặt AI không làm mất.
    facebook: raw.facebook && typeof raw.facebook === "object" ? raw.facebook : {},
    fb_template: typeof raw.fb_template === "string" ? raw.fb_template : "",
    fb_extra_templates: Array.isArray(raw.fb_extra_templates) ? raw.fb_extra_templates : [],
    fb_use: typeof raw.fb_use === "string" ? raw.fb_use : "main",
  };
}
function saveAiConf(conf) {
  const config = db.getConfig();
  for (const p of PNAMES) {
    for (const k of Object.keys(conf[p])) if (conf[p][k] === undefined || conf[p][k] === "") delete conf[p][k];
  }
  config.ai = conf;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

const hasKey = (p, c) => !!c[p].api_key || (p === "claude" && !!process.env.ANTHROPIC_API_KEY);
/** Thứ tự thử: bên chính (nếu có key) rồi các bên còn lại có key (khi bật "tự chuyển"); bên chính chưa có key thì dùng bên khác có key */
function providerOrder(conf) {
  const others = PNAMES.filter((x) => x !== conf.primary && hasKey(x, conf));
  if (!hasKey(conf.primary, conf)) return others.length ? (conf.failover ? others : [others[0]]) : [conf.primary];
  return conf.failover ? [conf.primary, ...others] : [conf.primary];
}
const anyKey = (conf) => PNAMES.some((x) => hasKey(x, conf));
function balanceInfo(pc) {
  const bal = Number(pc.balance_usd) || 0;
  const spent = Number(pc.spent_usd) || 0;
  return {
    balance_usd: bal,
    spent_usd: Math.round(spent * 10000) / 10000,
    remaining_usd: bal ? Math.max(bal - spent, 0) : null,
    remaining_pct: bal ? Math.max(Math.round(((bal - spent) / bal) * 1000) / 10, 0) : null,
  };
}

function publicConf() {
  const c = aiConf();
  const pub = (p, extra) => ({
    has_key: !!c[p].api_key,
    key_hint: c[p].api_key ? "…" + String(c[p].api_key).slice(-4) : "",
    env_key: p === "claude" && !c[p].api_key && !!process.env.ANTHROPIC_API_KEY,
    model: c[p].model,
    ...balanceInfo(c[p]),
    ...extra,
  });
  return {
    primary: c.primary,
    failover: c.failover,
    mask_customers: c.mask_customers,
    claude: pub("claude", { effort: c.claude.effort, models: claude.MODELS }),
    openai: pub("openai", { effort: c.openai.effort || "", price_in: Number(c.openai.price_in) || 0, price_out: Number(c.openai.price_out) || 0 }),
    gemini: pub("gemini", { effort: c.gemini.effort || "", price_in: Number(c.gemini.price_in) || 0, price_out: Number(c.gemini.price_out) || 0 }),
  };
}

exports.getConfig = (req, res) => res.json(publicConf());

exports.saveConfig = (req, res) => {
  const b = req.body || {};
  const c = aiConf();
  const money = (v) => Math.min(Math.max(Number(v) || 0, 0), 1e6);
  try {
    if (b.primary !== undefined) c.primary = PNAMES.includes(b.primary) ? b.primary : "claude";
    if (b.failover !== undefined) c.failover = !!b.failover;
    if (b.mask_customers !== undefined) c.mask_customers = !!b.mask_customers;
    for (const p of PNAMES) {
      const x = b[p];
      if (!x || typeof x !== "object") continue;
      if (typeof x.api_key === "string") {
        const k = x.api_key.trim();
        if (k && (k.length < 20 || /\s/.test(k))) return res.status(400).json({ error: `API key ${NAMES[p]} không hợp lệ.` });
        c[p].api_key = k; // chuỗi rỗng = xóa key
      }
      if (x.model !== undefined) {
        if (p === "claude" && !claude.MODELS.includes(x.model)) return res.status(400).json({ error: "Model Claude không hợp lệ." });
        if (p !== "claude" && (typeof x.model !== "string" || !/^[\w.:-]{0,80}$/.test(x.model)))
          return res.status(400).json({ error: `Model ${NAMES[p]} không hợp lệ.` });
        c[p].model = x.model;
      }
      if (p === "claude" && x.effort !== undefined) {
        if (!EFFORTS.includes(x.effort)) return res.status(400).json({ error: "Mức suy nghĩ không hợp lệ." });
        c.claude.effort = x.effort;
      }
      if (p !== "claude") {
        if (x.effort !== undefined) {
          if (!PROVIDERS[p].EFFORTS.includes(x.effort)) return res.status(400).json({ error: `Mức suy nghĩ ${NAMES[p]} không hợp lệ.` });
          c[p].effort = x.effort;
        }
        if (x.price_in !== undefined) c[p].price_in = money(x.price_in);
        if (x.price_out !== undefined) c[p].price_out = money(x.price_out);
      }
      // Nhập số dư mới (vừa nạp tiền) -> đếm lại chi phí từ 0
      if (x.balance_usd !== undefined && money(x.balance_usd) !== Number(c[p].balance_usd || 0)) {
        c[p].balance_usd = money(x.balance_usd);
        c[p].spent_usd = 0;
      }
      if (x.reset_spent) c[p].spent_usd = 0;
    }
    delete c.api_key;
    delete c.model;
    delete c.effort;
    saveAiConf(c);
    claude.resetClient();
    openai.resetClient();
    gemini.resetClient();
    res.json(publicConf());
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};

/** Thử key của 1 bên: { provider } */
exports.test = async (req, res) => {
  const p = PNAMES.includes(req.body?.provider) ? req.body.provider : "claude";
  try {
    const r = await PROVIDERS[p].test(aiConf()[p]);
    res.json({ ok: true, provider: p, ...r });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

/** Danh sách model của tài khoản (?provider=openai | gemini; mặc định openai) */
exports.models = async (req, res) => {
  try {
    const p = req.query?.provider === "gemini" ? "gemini" : "openai";
    res.json({ models: await PROVIDERS[p].listModels(aiConf()[p]) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

// ---------- Chat (stream) ----------
// Lịch sử từ trình duyệt: lời thoại dạng chữ (+ tên ảnh gửi kèm của câu hỏi), bắt đầu bằng user, xen kẽ user/assistant
function cleanHistory(raw) {
  if (!Array.isArray(raw)) return null;
  const msgs = raw
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-MAX_HISTORY)
    .map((m) => {
      const out = { role: m.role, content: m.content.slice(0, 20000) };
      const imgs = m.role === "user" && Array.isArray(m.images) ? m.images.filter(images.validName).slice(0, images.MAX_FILES) : [];
      if (imgs.length) out.images = imgs;
      return out;
    });
  const out = [];
  for (const m of msgs) {
    if (!out.length && m.role !== "user") continue;
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1] = m;
    else out.push(m);
  }
  return out.length && out[out.length - 1].role === "user" ? out : null;
}

function addSpent(provider, cost) {
  if (!(cost > 0)) return;
  try {
    const c = aiConf();
    c[provider].spent_usd = (Number(c[provider].spent_usd) || 0) + cost;
    saveAiConf(c);
  } catch (err) {
    console.error("[AI] Không ghi được chi phí:", err.message);
  }
}

/**
 * Chạy AI (bên chính; lỗi / hết tiền / quá tải thì tự chuyển bên kia) và stream về trình duyệt (text/event-stream).
 * Dùng chung cho Trợ lý AI (chat) và mục Tin tức & Phân tích.
 * opts: { history, system?, tools?, exec?, labelOf?, maxRounds?, ctx?,
 *         onDone?({ provider, model, text, usage, cost }) -> object gửi kèm sự kiện "done" (vd { id } vừa lưu) }
 */
async function streamAnswer(req, res, opts) {
  const { history, onDone, ctx: extraCtx, ...runOpts } = opts;
  const conf = aiConf();
  // Bên chính chưa có key mà bên khác có: dùng thẳng bên khác, không báo "chuyển bên" mỗi câu
  const order = providerOrder(conf);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const ctrl = new AbortController();
  const ctx = { mask: conf.mask_customers, ...(extraCtx || {}), signal: ctrl.signal };
  let wrote = false;
  let answer = ""; // toàn bộ chữ trả lời (để lưu lại)
  const send = (obj) => {
    if (obj.t === "text" || obj.t === "tool") wrote = true;
    if (obj.t === "text") answer += obj.d;
    if (!ctrl.signal.aborted) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  res.on("close", () => ctrl.abort());

  const errors = [];
  for (let i = 0; i < order.length; i++) {
    const p = order[i];
    if (p !== "claude" && !conf[p].api_key) {
      errors.push(`${NAMES[p]}: chưa có API key`);
      continue;
    }
    if (i > 0) {
      // Bỏ phần trả lời dở của bên trước, chạy lại cả câu ở bên này
      if (wrote) send({ t: "reset" });
      wrote = false;
      answer = "";
      send({ t: "switch", provider: p, d: `${errors[errors.length - 1]} → chuyển sang ${NAMES[p]}.` });
    }
    try {
      const r = await PROVIDERS[p].run({ conf: conf[p], history, send, ctx, signal: ctrl.signal, ...runOpts });
      addSpent(p, r.cost);
      const bal = balanceInfo(aiConf()[p]);
      let extra = {};
      if (onDone) {
        try {
          extra = (await onDone({ provider: p, model: r.model, text: answer, usage: r.usage, cost: r.cost })) || {};
        } catch (err) {
          send({ t: "note", d: "Không lưu được kết quả: " + err.message });
        }
      }
      send({ t: "done", provider: p, model: r.model, usage: r.usage, cost: r.cost, remaining_pct: bal.remaining_pct, ...extra });
      return res.end();
    } catch (err) {
      if (ctrl.signal.aborted) return;
      errors.push(`${NAMES[p]}: ${err.message}`);
      // Câu bị từ chối vì nội dung: bên kia thường cũng vậy nhưng vẫn thử (nếu có)
    }
  }
  const hint = !anyKey(conf) ? " Vào Trợ lý AI → API key & cài đặt để nhập key." : "";
  send({ t: "error", msg: errors.join(" | ") + hint });
  res.end();
}

/**
 * Chạy AI cho việc chạy nền (không stream ra trình duyệt), vd phân tích video mẫu (services/video-analyze.js).
 * Giống streamAnswer: bên chính lỗi / hết tiền / quá tải thì tự chuyển bên kia, cộng chi phí ước tính.
 * opts: { history, system, tools, exec, labelOf, maxRounds, onEvent?(ev), signal (AbortSignal) }
 * -> { provider, model, usage, cost }; lỗi cả 2 bên -> AiError (thông báo tiếng Việt)
 */
async function runAi({ onEvent = () => {}, signal, ...runOpts }) {
  const conf = aiConf();
  const order = providerOrder(conf);
  const errors = [];
  for (let i = 0; i < order.length; i++) {
    const p = order[i];
    if (p !== "claude" && !conf[p].api_key) {
      errors.push(`${NAMES[p]}: chưa có API key`);
      continue;
    }
    if (i > 0) onEvent({ t: "switch", provider: p, d: `${errors[errors.length - 1]} → chuyển sang ${NAMES[p]}.` });
    try {
      const r = await PROVIDERS[p].run({ conf: conf[p], send: onEvent, ctx: { mask: conf.mask_customers, signal }, signal, ...runOpts });
      addSpent(p, r.cost);
      return { provider: p, ...r };
    } catch (err) {
      if (signal?.aborted) throw err;
      errors.push(`${NAMES[p]}: ${err.message}`);
    }
  }
  const hint = !anyKey(conf) ? " Vào Trợ lý AI → API key & cài đặt để nhập key." : "";
  throw new AiError(errors.join(" | ") + hint);
}

exports.chat = async (req, res) => {
  const history = cleanHistory(req.body?.messages);
  if (!history) return res.status(400).json({ error: "Thiếu câu hỏi." });
  await images.attach(history); // tên ảnh -> dữ liệu ảnh cho AI xem
  // Lời dặn chung + cách viết bài Facebook theo mẫu của cửa hàng
  const system = `${SYSTEM}\n\n${fb.templatePrompt(aiConf(), history)}`;
  return streamAnswer(req, res, { history, system });
};

/** Tóm tắt cấu hình AI cho mục khác (không lộ key) */
function aiSummary() {
  const c = aiConf();
  const use = providerOrder({ ...c, failover: false })[0];
  return { ready: anyKey(c), provider: use, model: c[use].model || "" };
}

exports.streamAnswer = streamAnswer;
exports.runAi = runAi;
exports.aiSummary = aiSummary;
exports.aiConf = aiConf;
exports.saveAiConf = saveAiConf;
