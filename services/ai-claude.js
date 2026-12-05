// Gọi Claude (Anthropic SDK): stream + vòng gọi công cụ
const Anthropic = require("@anthropic-ai/sdk").default || require("@anthropic-ai/sdk");
const { TOOLS, TOOL_LABELS, runTool } = require("./ai-tools");
const { SYSTEM, todayText, AiError, MAX_ROUNDS } = require("./ai-prompt");

const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
// USD / 1 triệu token: vào, ra, đọc cache
const PRICES = {
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
};
// Tự chuyển model dự phòng khi bị từ chối vì chính sách (Haiku chưa hỗ trợ)
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

let cached = { key: null, client: null };
function client(conf) {
  const key = conf.api_key || "";
  if (cached.client && cached.key === key) return cached.client;
  // Không có key: SDK tự tìm ANTHROPIC_API_KEY / hồ sơ `ant auth login` trên máy chủ
  cached = { key, client: key ? new Anthropic({ apiKey: key }) : new Anthropic() };
  return cached.client;
}

function translate(err) {
  if (err instanceof AiError) return err;
  if (err instanceof Anthropic.AuthenticationError) return new AiError("API key Claude không đúng hoặc đã bị thu hồi.", "auth");
  if (err instanceof Anthropic.PermissionDeniedError) return new AiError("API key Claude không có quyền dùng model này.", "auth");
  if (err instanceof Anthropic.NotFoundError) return new AiError("Không tìm thấy model Claude này.", "other");
  if (err instanceof Anthropic.RateLimitError) return new AiError("Claude đang vượt giới hạn gọi API.", "rate");
  if (err instanceof Anthropic.BadRequestError) {
    const m = String(err.message || "");
    if (/credit|balance|billing/i.test(m)) return new AiError("Tài khoản Claude hết tiền / chưa nạp credit.", "credit");
    return new AiError("Claude từ chối yêu cầu: " + m.slice(0, 200), "other");
  }
  if (err instanceof Anthropic.InternalServerError) return new AiError("Máy chủ Claude đang quá tải.", "overload");
  if (err instanceof Anthropic.APIConnectionError) return new AiError("Không kết nối được tới Claude (kiểm tra Internet của máy chủ).", "network");
  if (err instanceof Anthropic.APIError) return new AiError("Lỗi Claude: " + String(err.message || "").slice(0, 200), "other");
  if (/api.?key|credentials|authentication/i.test(String(err?.message))) return new AiError("Chưa có API key Claude.", "auth");
  return new AiError("Lỗi Claude: " + String(err?.message || err).slice(0, 200), "other");
}

// Sau khi chuyển model giữa chừng: bỏ các khối suy nghĩ / gọi công cụ nằm TRƯỚC khối "fallback" cuối
function echoContent(content) {
  const lastFb = content.map((b) => b.type).lastIndexOf("fallback");
  if (lastFb < 0) return content;
  return content.filter((b, i) => i >= lastFb || b.type === "text" || b.type === "fallback");
}

function costOf(model, u) {
  const [pin, pout, pcache] = PRICES[model] || PRICES["claude-opus-5-5"];
  return (u.uncached * pin + u.cache_write * pin * 1.25 + u.cache_read * pcache + u.output * pout) / 1e6;
}

const defaultLabel = (name) => TOOL_LABELS[name] || name;

/**
 * history: [{role, content: string}] -> { usage, model, cost }
 * system / tools / exec / labelOf / maxRounds: mặc định là Trợ lý AI (dữ liệu cửa hàng); mục khác (Tin tức) truyền bộ riêng.
 */
async function run({ conf, history, send, ctx, signal, system = SYSTEM, tools = TOOLS, exec = runTool, labelOf = defaultLabel, maxRounds = MAX_ROUNDS }) {
  const c = client(conf);
  const model = conf.model || MODELS[0];
  // Câu hỏi có ảnh gửi kèm (m.images = [{ media_type, data }]): ảnh đặt trước chữ
  const messages = history.map((m, i) => {
    const last = i === history.length - 1;
    if (m.role !== "user" || (!last && !m.images?.length)) return { role: m.role, content: m.content };
    const content = last ? [{ type: "text", text: todayText() }] : [];
    for (const img of m.images || []) content.push({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } });
    content.push({ type: "text", text: m.content });
    return { role: "user", content };
  });
  const u = { uncached: 0, cache_write: 0, cache_read: 0, output: 0 };
  let retries = 0;
  try {
    for (let round = 0; round < maxRounds; round++) {
      const params = {
        model,
        max_tokens: 64000,
        system,
        cache_control: { type: "ephemeral" },
        thinking: { type: "adaptive" },
        output_config: { effort: conf.effort || "medium" },
        tools,
        messages,
      };
      if (FALLBACK_MODELS.has(model)) {
        params.betas = ["server-side-fallback-2026-07-01"];
        params.fallbacks = "default";
      }
      const stream = c.beta.messages.stream(params, { signal });
      let started = false;
      stream.on("streamEvent", () => (started = true));
      stream.on("text", (d) => send({ t: "text", d }));
      stream.on("contentBlock", (b) => {
        if (b.type === "fallback") send({ t: "note", d: "Claude đã tự chuyển sang model dự phòng." });
      });

      let message;
      try {
        message = await stream.finalMessage();
        retries = 0;
      } catch (err) {
        if (signal.aborted) throw err;
        // Lỗi API -> báo; lỗi đọc input công cụ / rớt mạng giữa chừng -> gửi lại lượt này (tối đa 2 lần)
        // Thiếu key / sai cấu hình: báo ngay để chuyển bên, không thử lại
        // Chỉ thử lại khi luồng đã chạy rồi bị đứt; lỗi ngay từ đầu (thiếu key, cấu hình...) thì báo luôn để chuyển bên
        if (!started || err instanceof Anthropic.APIError || /api.?key|credential|auth/i.test(String(err?.message)) || retries++ >= 2) throw err;
        send({ t: "note", d: "Mất kết nối giữa chừng, đang thử lại..." });
        continue;
      }

      const mu = message.usage || {};
      u.uncached += mu.input_tokens || 0;
      u.cache_write += mu.cache_creation_input_tokens || 0;
      u.cache_read += mu.cache_read_input_tokens || 0;
      u.output += mu.output_tokens || 0;

      if (message.stop_reason === "refusal") throw new AiError("Claude từ chối trả lời câu này.", "refusal");
      if (message.stop_reason === "pause_turn") {
        messages.push({ role: "assistant", content: echoContent(message.content) });
        continue;
      }
      const toolUses = message.content.filter((b) => b.type === "tool_use");
      if (!toolUses.length) {
        if (message.stop_reason === "max_tokens") send({ t: "note", d: "Câu trả lời quá dài nên bị cắt." });
        break;
      }
      if (message.stop_reason === "max_tokens") throw new AiError("Yêu cầu công cụ bị cắt giữa chừng, hãy hỏi lại ngắn hơn.");

      messages.push({ role: "assistant", content: echoContent(message.content) });
      const results = await Promise.all(
        toolUses.map(async (tu) => {
          send({ t: "tool", label: labelOf(tu.name, tu.input) });
          try {
            return { type: "tool_result", tool_use_id: tu.id, content: await exec(tu.name, tu.input, ctx) };
          } catch (e) {
            return { type: "tool_result", tool_use_id: tu.id, is_error: true, content: `Lỗi: ${e.message}` };
          }
        }),
      );
      messages.push({ role: "user", content: results });
      if (round === maxRounds - 1) send({ t: "note", d: "Đã tra cứu quá nhiều bước, dừng lại." });
    }
  } catch (err) {
    if (signal.aborted) throw err;
    throw translate(err);
  }
  return {
    model,
    usage: { input: u.uncached + u.cache_write + u.cache_read, output: u.output },
    cost: costOf(model, u),
  };
}

async function test(conf) {
  try {
    const msg = await client(conf).messages.create(
      {
        model: conf.model || MODELS[0],
        max_tokens: 1024,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: "Trả lời đúng một từ: OK" }],
      },
      { timeout: 20000, maxRetries: 0 },
    );
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    return { model: msg.model, reply: text.slice(0, 50) };
  } catch (err) {
    throw translate(err);
  }
}

const resetClient = () => (cached = { key: null, client: null });

module.exports = { run, test, MODELS, PRICES, resetClient };
