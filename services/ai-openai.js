// Gọi OpenAI qua Responses API (SDK openai): stream + vòng gọi công cụ, dùng chung bộ công cụ với Claude.
// Dùng Responses vì các model mới không cho dùng công cụ + suy nghĩ qua Chat Completions.
// store:false -> OpenAI không lưu hội thoại; phần suy nghĩ được gửi kèm dạng mã hóa (reasoning.encrypted_content).
const OpenAI = require("openai").default || require("openai");
const { TOOLS, TOOL_LABELS, runTool } = require("./ai-tools");
const { SYSTEM, todayText, AiError, MAX_ROUNDS } = require("./ai-prompt");

const toResp = (tools) =>
  tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
    strict: false,
  }));
const RESP_TOOLS = toResp(TOOLS);
const defaultLabel = (name) => TOOL_LABELS[name] || name;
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

// Model không nhận 1 số tham số: vd gpt-4.1 / gpt-4o không có "mức suy nghĩ" (reasoning.effort), model cũ không nhận "none",
// model không suy nghĩ không nhận include reasoning.encrypted_content. OpenAI trả 400 ngay (không tính tiền)
// -> bỏ đúng tham số đó, gửi lại; nhớ theo model + mức suy nghĩ (đến khi tắt server) để lần sau không bị từ chối nữa.
const unsupported = new Map(); // "model|effort" -> Set("reasoning" | "include")
const DROP_NOTE = {
  reasoning: "Model này không dùng được mức suy nghĩ đã chọn nên đã bỏ qua (đổi trong Cài đặt AI).",
  include: null,
};
function rejectedParam(err) {
  if (!(err instanceof OpenAI.BadRequestError)) return null;
  const p = String(err.param || "");
  const m = String(err.message || "");
  if (/^reasoning/.test(p) || /'reasoning(\.effort)?'/.test(m)) return "reasoning";
  if (/^include/.test(p) || /encrypted_content|'include'/.test(m)) return "include";
  return null;
}
/** fn(params); bị từ chối vì tham số không hỗ trợ thì xóa tham số đó khỏi params (dùng tiếp cho các vòng sau) và gọi lại */
async function withSupported(conf, params, fn, onDrop) {
  const key = `${conf.model}|${conf.effort || ""}`;
  for (const k of unsupported.get(key) || []) delete params[k];
  for (let i = 0; ; i++) {
    try {
      return await fn(params);
    } catch (err) {
      const k = rejectedParam(err);
      if (!k || !(k in params) || i >= 2) throw err;
      delete params[k];
      if (!unsupported.has(key)) unsupported.set(key, new Set());
      unsupported.get(key).add(k);
      if (onDrop && DROP_NOTE[k]) onDrop(DROP_NOTE[k]);
    }
  }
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

// system / tools / exec / labelOf / maxRounds: như ai-claude.js (mặc định = Trợ lý AI)
async function run({ conf, history, send, ctx, signal, system = SYSTEM, tools = TOOLS, exec = runTool, labelOf = defaultLabel, maxRounds = MAX_ROUNDS }) {
  if (!conf.model) throw new AiError("Chưa chọn model OpenAI trong Cài đặt AI.", "other");
  const c = client(conf);
  // Câu hỏi có ảnh gửi kèm (m.images = [{ media_type, data }]) -> input_text + input_image
  const input = history.map((m, i) => {
    const text = i === history.length - 1 ? `${todayText()}\n${m.content}` : m.content;
    if (m.role !== "user" || !m.images?.length) return { role: m.role, content: text };
    return {
      role: "user",
      content: [
        { type: "input_text", text },
        ...m.images.map((img) => ({ type: "input_image", image_url: `data:${img.media_type};base64,${img.data}`, detail: "auto" })),
      ],
    };
  });
  const base = {
    model: conf.model,
    instructions: system,
    tools: tools === TOOLS ? RESP_TOOLS : toResp(tools),
    store: false,
    include: ["reasoning.encrypted_content"],
  };
  if (conf.effort) base.reasoning = { effort: conf.effort };
  const u = { input: 0, output: 0 };
  try {
    for (let round = 0; round < maxRounds; round++) {
      const resp = await withSupported(conf, base, (params) => streamOnce(c, { ...params, input }, send, signal), (d) => send({ t: "note", d }));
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
          let args = {};
          try {
            args = call.arguments ? JSON.parse(call.arguments) : {};
          } catch {}
          send({ t: "tool", label: labelOf(call.name, args) });
          let out;
          try {
            out = await exec(call.name, call.arguments ? JSON.parse(call.arguments) : {}, ctx);
          } catch (e) {
            out = `Lỗi: ${e.message}`;
          }
          return { type: "function_call_output", call_id: call.call_id, output: out };
        }),
      );
      input.push(...results);
      if (round === maxRounds - 1) send({ t: "note", d: "Đã tra cứu quá nhiều bước, dừng lại." });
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
    let note = null;
    const r = await withSupported(conf, params, (p) => client(conf).responses.create(p, { timeout: 30000, maxRetries: 0 }), (d) => (note = d));
    if (conf.effort && !params.reasoning) note = DROP_NOTE.reasoning; // đã biết từ trước
    return { model: r.model, reply: String(r.output_text || "").trim().slice(0, 50), ...(note ? { note } : {}) };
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

module.exports = { run, test, listModels, resetClient, EFFORTS, _unsupported: unsupported };
