// TRỢ LÝ AI (Claude): hỏi đáp, phân tích doanh thu / kho / công nợ trên dữ liệu thật của cửa hàng.
// - API key lưu trên máy chủ (lan-config.json mục "ai"), không bao giờ gửi về trình duyệt.
// - Chưa nhập key thì thử thông tin đăng nhập có sẵn trên máy chủ (biến ANTHROPIC_API_KEY hoặc `ant auth login`).
// - Claude chỉ đọc dữ liệu qua các công cụ trong services/ai-tools.js (chỉ đọc, che SĐT/địa chỉ).
// - Trả lời dạng stream (text/event-stream): {t:"text"|"tool"|"done"|"error", ...}
const fs = require("fs");
const path = require("path");
const Anthropic = require("@anthropic-ai/sdk").default || require("@anthropic-ai/sdk");
const db = require("../config/db");
const { TOOLS, TOOL_LABELS, runTool } = require("../services/ai-tools");

const CONFIG_PATH = path.join(__dirname, "..", "..", "lan-config.json");
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const EFFORTS = ["low", "medium", "high"];
const DEFAULTS = { model: "claude-opus-5-5", effort: "medium", mask_customers: true };
// Tự chuyển model khác khi bị từ chối vì chính sách (Haiku chưa hỗ trợ)
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);
const MAX_ROUNDS = 15; // số vòng gọi công cụ tối đa cho 1 câu hỏi
const MAX_HISTORY = 40;

const aiConf = () => ({ ...DEFAULTS, ...(db.getConfig().ai || {}) });
function saveAiConf(conf) {
  const config = db.getConfig();
  config.ai = conf;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

let cached = { key: null, client: null };
function getClient() {
  const key = aiConf().api_key || "";
  if (cached.client && cached.key === key) return cached.client;
  // Không có key riêng: SDK tự tìm ANTHROPIC_API_KEY / hồ sơ `ant auth login` trên máy chủ
  const client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
  cached = { key, client };
  return client;
}

const SYSTEM = `Bạn là trợ lý phân tích kinh doanh của một cửa hàng máy tính / linh kiện PC ở Việt Nam (bán lẻ + bán cho thợ, có bảo hành, nhập hàng, thu mua lại, báo giá build PC).
Người dùng là chủ hoặc nhân viên cửa hàng. Luôn trả lời bằng tiếng Việt, ngắn gọn, đi thẳng vào việc.

Dữ liệu:
- Luôn lấy số liệu bằng công cụ, không đoán. Với câu hỏi về số liệu, gọi công cụ trước rồi mới kết luận; gọi song song nhiều công cụ khi cần (vd kỳ này và kỳ trước).
- Tiền là VND, viết dạng 12.500.000đ (hoặc 12,5 triệu khi tóm tắt). Ngày dạng dd/mm/yyyy khi hiển thị.
- "Doanh thu" = tổng tiền hóa đơn sau chiết khấu, đã trừ hàng khách trả. "Lãi gộp" = doanh thu - VAT - giá vốn. Dòng bán cũ không có giá vốn thì lãi có thể cao hơn thực tế: nói rõ khi số liệu có dấu hiệu này.
- Nếu tên khách hiện "Khách #id" hoặc "(ẩn)" thì cửa hàng đang bật ẩn thông tin khách: dùng đúng nhãn đó, không đoán tên.
- run_sql chỉ dùng khi các công cụ khác không đủ. Bảng chính (MariaDB):
  invoices(id, customer_id, customer_name, sub_total, discount, vat_amount, final_total, payment_method, paid_amount, debt_amount, created_at)
  invoice_details(invoice_id, product_sku, product_name, qty, returned_qty, price, cost_price, warranty, serials)
  products(sku, name, category, brand, supplier_id, item_condition, stock, cost_price, dealer_price, retail_price, warranty, created_at)
  customers(id, customer_code, name, type, created_at)   debt_payments(invoice_id, customer_id, amount_paid, payment_method, created_at)
  purchase_orders(code, type PURCHASE|BUYBACK, supplier_id, total_amount, paid_amount, debt_amount, status COMPLETED|CANCELLED, created_at)
  purchase_order_items(po_id, product_sku, product_name, qty, cost_price)   suppliers(id, name)
  stock_movements(product_sku, change_qty, stock_after, type, ref_type, created_at)
  warranties(ticket_code, product_name, serial_number, issue_description, receive_date, return_date, status)
  quotations(code, title, price_mode, items JSON, subtotal, discount, total, cost_total, status, created_at)
  Số bán thực = qty - returned_qty.

Cách trả lời:
- Mở đầu bằng câu trả lời / con số chính. Sau đó vài gạch đầu dòng hoặc một bảng markdown nhỏ khi so sánh nhiều dòng.
- Khi phân tích: nêu xu hướng, điểm bất thường, và 2-4 đề xuất hành động cụ thể (nhập thêm gì, xả hàng tồn nào, nhắc nợ ai, chỉnh giá...). Không lan man lý thuyết.
- Nếu dữ liệu trống hoặc quá ít, nói thẳng như vậy.
- Bạn chỉ đọc được dữ liệu, không sửa được gì trong phần mềm. Nếu được nhờ sửa, hướng dẫn người dùng làm trong mục tương ứng của app.`;

const sseHeaders = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return "API key không đúng hoặc đã bị thu hồi. Kiểm tra lại trong Cài đặt AI.";
  if (err instanceof Anthropic.PermissionDeniedError) return "API key không có quyền dùng model này.";
  if (err instanceof Anthropic.NotFoundError) return "Không tìm thấy model. Chọn model khác trong Cài đặt AI.";
  if (err instanceof Anthropic.RateLimitError) return "Đang vượt giới hạn gọi API, thử lại sau ít phút.";
  if (err instanceof Anthropic.BadRequestError) {
    const m = String(err.message || "");
    if (/credit|balance|billing/i.test(m)) return "Tài khoản API hết tiền / chưa nạp credit.";
    return "Yêu cầu bị từ chối: " + m.slice(0, 300);
  }
  if (err instanceof Anthropic.InternalServerError) return "Máy chủ AI đang quá tải, thử lại sau.";
  if (err instanceof Anthropic.APIConnectionError) return "Không kết nối được tới máy chủ AI. Kiểm tra Internet của máy chủ.";
  if (err instanceof Anthropic.APIError) return "Lỗi API: " + String(err.message || "").slice(0, 300);
  if (/api.?key|credentials|authentication/i.test(String(err?.message))) return "NO_KEY";
  return "Lỗi: " + String(err?.message || err).slice(0, 300);
}

// Sau khi chuyển model giữa chừng: bỏ các khối suy nghĩ / gọi công cụ nằm TRƯỚC khối "fallback" cuối
function echoContent(content) {
  const lastFb = content.map((b) => b.type).lastIndexOf("fallback");
  if (lastFb < 0) return content;
  const keepBefore = new Set(["text", "fallback"]);
  return content.filter((b, i) => i >= lastFb || keepBefore.has(b.type));
}

// Lịch sử từ trình duyệt: chỉ nhận lời thoại dạng chữ
function cleanHistory(raw) {
  if (!Array.isArray(raw)) return null;
  const msgs = raw
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 20000) }));
  // Phải bắt đầu bằng user và xen kẽ user/assistant
  const out = [];
  for (const m of msgs) {
    if (!out.length && m.role !== "user") continue;
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1] = m;
    else out.push(m);
  }
  return out.length && out[out.length - 1].role === "user" ? out : null;
}

function todayText() {
  const d = new Date();
  const days = ["Chủ nhật", "Thứ hai", "Thứ ba", "Thứ tư", "Thứ năm", "Thứ sáu", "Thứ bảy"];
  const p = (n) => String(n).padStart(2, "0");
  return `[Hôm nay: ${days[d.getDay()]} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}]`;
}

// ---------- Cấu hình ----------
exports.getConfig = (req, res) => {
  const c = aiConf();
  res.json({
    has_key: !!c.api_key,
    key_hint: c.api_key ? "…" + String(c.api_key).slice(-4) : "",
    model: c.model,
    effort: c.effort,
    mask_customers: c.mask_customers !== false,
    models: MODELS,
  });
};

exports.saveConfig = (req, res) => {
  const body = req.body || {};
  const c = aiConf();
  const next = { ...c };
  if (typeof body.api_key === "string") {
    const k = body.api_key.trim();
    if (k && (k.length < 20 || /\s/.test(k))) return res.status(400).json({ error: "API key không hợp lệ." });
    next.api_key = k; // chuỗi rỗng = xóa key
  }
  if (body.model !== undefined) {
    if (!MODELS.includes(body.model)) return res.status(400).json({ error: "Model không hợp lệ." });
    next.model = body.model;
  }
  if (body.effort !== undefined) {
    if (!EFFORTS.includes(body.effort)) return res.status(400).json({ error: "Mức suy nghĩ không hợp lệ." });
    next.effort = body.effort;
  }
  if (body.mask_customers !== undefined) next.mask_customers = !!body.mask_customers;
  if (!next.api_key) delete next.api_key;
  try {
    saveAiConf(next);
    cached = { key: null, client: null };
    exports.getConfig(req, res);
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};

/** Thử key: gọi 1 yêu cầu rất nhỏ */
exports.test = async (req, res) => {
  try {
    const c = aiConf();
    const msg = await getClient().messages.create({
      model: c.model,
      max_tokens: 1024,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Trả lời đúng một từ: OK" }],
    }, { timeout: 20000, maxRetries: 0 });
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    res.json({ ok: true, model: msg.model, reply: text.slice(0, 50) });
  } catch (err) {
    const m = friendlyError(err);
    res.status(400).json({ error: m === "NO_KEY" ? "Chưa có API key. Nhập key trong Cài đặt AI." : m });
  }
};

// ---------- Chat (stream) ----------
exports.chat = async (req, res) => {
  const history = cleanHistory(req.body?.messages);
  if (!history) return res.status(400).json({ error: "Thiếu câu hỏi." });

  const conf = aiConf();
  const ctx = { mask: conf.mask_customers !== false };
  let client;
  try {
    client = getClient();
  } catch (err) {
    return res.status(400).json({ error: "Chưa có API key. Bấm ⚙ để nhập key Claude (Anthropic)." });
  }

  res.writeHead(200, sseHeaders);
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  let aborted = false;
  let current = null;
  res.on("close", () => {
    aborted = true;
    current?.abort();
  });

  // Ngày hôm nay gắn vào câu hỏi cuối (giữ system prompt cố định để cache)
  const messages = history.map((m, i) =>
    i === history.length - 1 ? { role: "user", content: [{ type: "text", text: todayText() }, { type: "text", text: m.content }] } : m,
  );
  const usage = { input: 0, output: 0, cache_read: 0 };
  let jsonRetries = 0;

  try {
    for (let round = 0; round < MAX_ROUNDS && !aborted; round++) {
      const params = {
        model: conf.model,
        max_tokens: 64000,
        system: SYSTEM,
        cache_control: { type: "ephemeral" },
        thinking: { type: "adaptive" },
        output_config: { effort: conf.effort },
        tools: TOOLS,
        messages,
      };
      if (FALLBACK_MODELS.has(conf.model)) {
        params.betas = ["server-side-fallback-2026-07-01"];
        params.fallbacks = "default";
      }
      const stream = client.beta.messages.stream(params);
      current = stream;
      stream.on("text", (d) => send({ t: "text", d }));
      stream.on("contentBlock", (b) => {
        if (b.type === "fallback") send({ t: "note", d: "Đã tự chuyển sang model dự phòng." });
      });

      let message;
      try {
        message = await stream.finalMessage();
        jsonRetries = 0;
      } catch (err) {
        if (aborted) return;
        // Lỗi API -> báo; lỗi parse input công cụ / rớt mạng giữa chừng -> gửi lại lượt này (tối đa 2 lần)
        if (err instanceof Anthropic.APIError || jsonRetries++ >= 2) throw err;
        send({ t: "note", d: "Mất kết nối giữa chừng, đang thử lại..." });
        continue;
      }

      const u = message.usage || {};
      usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      usage.cache_read += u.cache_read_input_tokens || 0;
      usage.output += u.output_tokens || 0;

      if (message.stop_reason === "refusal") {
        send({ t: "error", msg: "AI từ chối trả lời câu này. Thử diễn đạt lại câu hỏi." });
        break;
      }
      const toolUses = message.content.filter((b) => b.type === "tool_use");
      if (message.stop_reason === "pause_turn") {
        messages.push({ role: "assistant", content: echoContent(message.content) });
        continue;
      }
      if (!toolUses.length) {
        if (message.stop_reason === "max_tokens") send({ t: "note", d: "Câu trả lời quá dài nên bị cắt." });
        break;
      }
      if (message.stop_reason === "max_tokens") throw new Error("Yêu cầu công cụ bị cắt giữa chừng, hãy hỏi lại ngắn hơn.");

      messages.push({ role: "assistant", content: echoContent(message.content) });
      const results = await Promise.all(
        toolUses.map(async (tu) => {
          send({ t: "tool", name: tu.name, label: TOOL_LABELS[tu.name] || tu.name, input: tu.input });
          try {
            return { type: "tool_result", tool_use_id: tu.id, content: await runTool(tu.name, tu.input, ctx) };
          } catch (e) {
            return { type: "tool_result", tool_use_id: tu.id, is_error: true, content: `Lỗi: ${e.message}` };
          }
        }),
      );
      messages.push({ role: "user", content: results });
      if (round === MAX_ROUNDS - 1) send({ t: "note", d: "Đã tra cứu quá nhiều bước, dừng lại." });
    }
    if (!aborted) send({ t: "done", usage, model: conf.model });
  } catch (err) {
    if (!aborted) {
      const m = friendlyError(err);
      send({ t: "error", msg: m === "NO_KEY" ? "Chưa có API key. Bấm ⚙ để nhập key Claude (Anthropic)." : m });
    }
  } finally {
    if (!aborted) res.end();
  }
};
