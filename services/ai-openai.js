// Gọi OpenAI (Chat Completions, SDK openai): stream + vòng gọi công cụ, dùng chung bộ công cụ với Claude
const OpenAI = require("openai").default || require("openai");
const { TOOLS, TOOL_LABELS, runTool } = require("./ai-tools");
const { SYSTEM, todayText, AiError, MAX_ROUNDS } = require("./ai-prompt");

const OA_TOOLS = TOOLS.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: t.input_schema },
}));

let cached = { key: null, client: null };
function client(conf) {
  const key = conf.api_key || "";
  if (!key) throw new AiError("Chưa có API key OpenAI.", "auth");
  if (cached.client && cached.key === key) return cached.client;
  cached = { key, client: new OpenAI({ apiKey: key }) };
  return cached.client;
}

function translate(err) {
  if (err instanceof AiError) return err;
  if (err instanceof OpenAI.AuthenticationError) return new AiError("API key OpenAI không đúng hoặc đã bị thu hồi.", "auth");
  if (err instanceof OpenAI.PermissionDeniedError) return new AiError("API key OpenAI không có quyền dùng model này.", "auth");
  if (err instanceof OpenAI.NotFoundError) return new AiError("Không tìm thấy model OpenAI này. Chọn model khác trong Cài đặt AI.", "other");
  if (err instanceof OpenAI.RateLimitError) {
    if (err.code === "insufficient_quota" || /quota|billing/i.test(String(err.message)))
      return new AiError("Tài khoản OpenAI hết tiền / hết hạn mức.", "credit");
    return new AiError("OpenAI đang vượt giới hạn gọi API.", "rate");
  }
  if (err instanceof OpenAI.BadRequestError) return new AiError("OpenAI từ chối yêu cầu: " + String(err.message || "").slice(0, 200), "other");
  if (err instanceof OpenAI.InternalServerError) return new AiError("Máy chủ OpenAI đang quá tải.", "overload");
  if (err instanceof OpenAI.APIConnectionError) return new AiError("Không kết nối được tới OpenAI (kiểm tra Internet của máy chủ).", "network");
  if (err instanceof OpenAI.APIError) return new AiError("Lỗi OpenAI: " + String(err.message || "").slice(0, 200), "other");
  return new AiError("Lỗi OpenAI: " + String(err?.message || err).slice(0, 200), "other");
}

const costOf = (conf, input, output) => (input * (Number(conf.price_in) || 0) + output * (Number(conf.price_out) || 0)) / 1e6;

async function run({ conf, history, send, ctx, signal }) {
  if (!conf.model) throw new AiError("Chưa chọn model OpenAI trong Cài đặt AI.", "other");
  const c = client(conf);
  const messages = [
    { role: "system", content: SYSTEM },
    ...history.map((m, i) => (i === history.length - 1 ? { role: "user", content: `${todayText()}\n${m.content}` } : m)),
  ];
  const u = { input: 0, output: 0 };
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const stream = await c.chat.completions.create(
        { model: conf.model, messages, tools: OA_TOOLS, stream: true, stream_options: { include_usage: true } },
        { signal },
      );
      let text = "";
      let finish = null;
      const calls = [];
      for await (const chunk of stream) {
        if (chunk.usage) {
          u.input += chunk.usage.prompt_tokens || 0;
          u.output += chunk.usage.completion_tokens || 0;
        }
        const ch = chunk.choices?.[0];
        if (!ch) continue;
        const d = ch.delta || {};
        if (d.content) {
          text += d.content;
          send({ t: "text", d: d.content });
        }
        for (const tc of d.tool_calls || []) {
          const call = (calls[tc.index] ||= { id: "", name: "", args: "" });
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.name = tc.function.name;
          if (tc.function?.arguments) call.args += tc.function.arguments;
        }
        if (d.refusal) throw new AiError("OpenAI từ chối trả lời câu này.", "refusal");
        if (ch.finish_reason) finish = ch.finish_reason;
      }
      const list = calls.filter(Boolean);
      if (finish === "content_filter") throw new AiError("OpenAI chặn câu trả lời này (bộ lọc nội dung).", "refusal");
      if (!list.length) {
        if (finish === "length") send({ t: "note", d: "Câu trả lời quá dài nên bị cắt." });
        break;
      }
      if (finish === "length") throw new AiError("Yêu cầu công cụ bị cắt giữa chừng, hãy hỏi lại ngắn hơn.");

      messages.push({
        role: "assistant",
        content: text || null,
        tool_calls: list.map((x) => ({ id: x.id, type: "function", function: { name: x.name, arguments: x.args } })),
      });
      const results = await Promise.all(
        list.map(async (x) => {
          send({ t: "tool", label: TOOL_LABELS[x.name] || x.name });
          let content;
          try {
            content = await runTool(x.name, x.args ? JSON.parse(x.args) : {}, ctx);
          } catch (e) {
            content = `Lỗi: ${e.message}`;
          }
          return { role: "tool", tool_call_id: x.id, content };
        }),
      );
      messages.push(...results);
      if (round === MAX_ROUNDS - 1) send({ t: "note", d: "Đã tra cứu quá nhiều bước, dừng lại." });
    }
  } catch (err) {
    if (signal.aborted) throw err;
    throw translate(err);
  }
  return { model: conf.model, usage: u, cost: costOf(conf, u.input, u.output) };
}

async function test(conf) {
  try {
    if (!conf.model) throw new AiError("Chưa chọn model OpenAI.", "other");
    const r = await client(conf).chat.completions.create(
      { model: conf.model, messages: [{ role: "user", content: "Trả lời đúng một từ: OK" }] },
      { timeout: 20000, maxRetries: 0 },
    );
    return { model: r.model, reply: String(r.choices?.[0]?.message?.content || "").trim().slice(0, 50) };
  } catch (err) {
    throw translate(err);
  }
}

// Danh sách model chat của tài khoản (mới nhất trước)
async function listModels(conf) {
  try {
    const out = [];
    for await (const m of client(conf).models.list({}, { timeout: 15000 })) out.push(m);
    return out
      .filter((m) => /^(gpt-|o\d|chatgpt-)/i.test(m.id))
      .filter((m) => !/(audio|realtime|tts|transcribe|image|embedding|search|instruct|moderation|codex)/i.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .map((m) => m.id);
  } catch (err) {
    throw translate(err);
  }
}

const resetClient = () => (cached = { key: null, client: null });

module.exports = { run, test, listModels, resetClient };
