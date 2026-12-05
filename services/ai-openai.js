// Gọi OpenAI qua Responses API (SDK openai): stream + vòng gọi công cụ, dùng chung bộ công cụ với Claude.
// Dùng Responses vì các model mới không cho dùng công cụ + suy nghĩ qua Chat Completions.
// store:false -> OpenAI không lưu hội thoại; phần suy nghĩ được gửi kèm dạng mã hóa (reasoning.encrypted_content).
const OpenAI = require("openai").default || require("openai");
const { TOOLS, TOOL_LABELS, runTool } = require("./ai-tools");
const { SYSTEM, todayText, AiError, MAX_ROUNDS } = require("./ai-prompt");

const RESP_TOOLS = TOOLS.map((t) => ({
  type: "function",
  name: t.name,
  description: t.description,
  parameters: t.input_schema,
  strict: false,
}));
const EFFORTS = ["", "none", "low", "medium", "high"]; // "" = để model tự chọn (không gửi)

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
  if (err instanceof OpenAI.BadRequestError) return new AiError("OpenAI từ chối yêu cầu: " + String(err.message || "").slice(0, 240), "other");
  if (err instanceof OpenAI.InternalServerError) return new AiError("Máy chủ OpenAI đang quá tải.", "overload");
  if (err instanceof OpenAI.APIConnectionError) return new AiError("Không kết nối được tới OpenAI (kiểm tra Internet của máy chủ).", "network");
  if (err instanceof OpenAI.APIError) return new AiError("Lỗi OpenAI: " + String(err.message || "").slice(0, 240), "other");
  return new AiError("Lỗi OpenAI: " + String(err?.message || err).slice(0, 240), "other");
}

const costOf = (conf, input, output) => (input * (Number(conf.price_in) || 0) + output * (Number(conf.price_out) || 0)) / 1e6;

/** Chạy 1 lượt Responses (stream). Trả về response cuối cùng. */
async function streamOnce(c, params, send, signal) {
  const stream = await c.responses.create({ ...params, stream: true }, { signal });
  let final = null;
  for await (const ev of stream) {
    switch (ev.type) {
      case "response.output_text.delta":
        send({ t: "text", d: ev.delta });
        break;
      case "response.refusal.delta":
        break;
      case "response.completed":
      case "response.incomplete":
        final = ev.response;
        break;
      case "response.failed":
        throw new AiError("OpenAI lỗi: " + (ev.response?.error?.message || "không rõ"), "overload");
      case "error":
        throw new AiError("OpenAI lỗi: " + (ev.message || ev.code || "không rõ"), "other");
    }
  }
  if (!final) throw new AiError("OpenAI ngắt kết nối giữa chừng.", "network");
  return final;
}

async function run({ conf, history, send, ctx, signal }) {
  if (!conf.model) throw new AiError("Chưa chọn model OpenAI trong Cài đặt AI.", "other");
  const c = client(conf);
  const input = history.map((m, i) =>
    i === history.length - 1 ? { role: "user", content: `${todayText()}\n${m.content}` } : { role: m.role, content: m.content },
  );
  const base = {
    model: conf.model,
    instructions: SYSTEM,
    tools: RESP_TOOLS,
    store: false,
    include: ["reasoning.encrypted_content"],
  };
  if (conf.effort) base.reasoning = { effort: conf.effort };
  const u = { input: 0, output: 0 };
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const resp = await streamOnce(c, { ...base, input }, send, signal);
      u.input += resp.usage?.input_tokens || 0;
      u.output += resp.usage?.output_tokens || 0;

      const output = resp.output || [];
      const refused = output.some((it) => it.type === "message" && (it.content || []).some((p) => p.type === "refusal"));
      const calls = output.filter((it) => it.type === "function_call");
      const cut = resp.status === "incomplete" ? resp.incomplete_details?.reason : null;
      if (cut === "content_filter" || (refused && !calls.length)) throw new AiError("OpenAI từ chối trả lời câu này.", "refusal");
      if (!calls.length) {
        if (cut) send({ t: "note", d: "Câu trả lời quá dài nên bị cắt." });
        break;
      }
      if (cut) throw new AiError("Yêu cầu công cụ bị cắt giữa chừng, hãy hỏi lại ngắn hơn.");

      // Gửi lại toàn bộ output (gồm suy nghĩ đã mã hóa + lệnh gọi công cụ) rồi thêm kết quả
      input.push(...output);
      const results = await Promise.all(
        calls.map(async (call) => {
          send({ t: "tool", label: TOOL_LABELS[call.name] || call.name });
          let out;
          try {
            out = await runTool(call.name, call.arguments ? JSON.parse(call.arguments) : {}, ctx);
          } catch (e) {
            out = `Lỗi: ${e.message}`;
          }
          return { type: "function_call_output", call_id: call.call_id, output: out };
        }),
      );
      input.push(...results);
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
    const params = { model: conf.model, input: "Trả lời đúng một từ: OK", store: false };
    if (conf.effort) params.reasoning = { effort: conf.effort };
    const r = await client(conf).responses.create(params, { timeout: 30000, maxRetries: 0 });
    return { model: r.model, reply: String(r.output_text || "").trim().slice(0, 50) };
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
      .filter((m) => !/(audio|realtime|tts|transcribe|image|embedding|search|instruct|moderation)/i.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .map((m) => m.id);
  } catch (err) {
    throw translate(err);
  }
}

const resetClient = () => (cached = { key: null, client: null });

module.exports = { run, test, listModels, resetClient, EFFORTS };
