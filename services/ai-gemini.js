// Gọi Google Gemini qua lớp tương thích OpenAI của Google (Chat Completions): stream + vòng gọi công cụ,
// dùng chung bộ công cụ với Claude / OpenAI. Dùng SDK "openai" sẵn có, chỉ đổi địa chỉ và key.
// Key lấy ở aistudio.google.com → Get API key.
const OpenAI = require("openai").default || require("openai");
const { TOOLS, TOOL_LABELS, runTool } = require("./ai-tools");
const { SYSTEM, todayText, AiError, MAX_ROUNDS } = require("./ai-prompt");

const BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
const EFFORTS = ["", "none", "low", "medium", "high"]; // "" = để model tự chọn (không gửi)

const toChatTools = (tools) =>
  tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));
const CHAT_TOOLS = toChatTools(TOOLS);
const defaultLabel = (name) => TOOL_LABELS[name] || name;

let cached = { key: null, client: null };
function client(conf) {
  const key = conf.api_key || "";
  if (!key) throw new AiError("Chưa có API key Gemini.", "auth");
  if (cached.client && cached.key === key) return cached.client;
  cached = { key, client: new OpenAI({ apiKey: key, baseURL: BASE_URL }) };
  return cached.client;
}

function translate(err) {
  if (err instanceof AiError) return err;
  const msg = String(err?.message || "");
  if (err instanceof OpenAI.AuthenticationError || (err instanceof OpenAI.BadRequestError && /api key/i.test(msg)))
    return new AiError("API key Gemini không đúng hoặc đã bị thu hồi.", "auth");
  if (err instanceof OpenAI.PermissionDeniedError) return new AiError("API key Gemini không có quyền dùng model này (hoặc nước bạn chưa được hỗ trợ).", "auth");
  if (err instanceof OpenAI.NotFoundError) return new AiError("Không tìm thấy model Gemini này. Chọn model khác trong Cài đặt AI.", "other");
  if (err instanceof OpenAI.RateLimitError) {
    if (/quota|billing|exceeded your current/i.test(msg)) return new AiError("Tài khoản Gemini hết hạn mức (quota) hoặc chưa bật thanh toán.", "credit");
    return new AiError("Gemini đang vượt giới hạn gọi API.", "rate");
  }
  if (err instanceof OpenAI.BadRequestError) return new AiError("Gemini từ chối yêu cầu: " + msg.slice(0, 240), "other");
  if (err instanceof OpenAI.InternalServerError) return new AiError("Máy chủ Gemini đang quá tải.", "overload");
  if (err instanceof OpenAI.APIConnectionError) return new AiError("Không kết nối được tới Gemini (kiểm tra Internet của máy chủ).", "network");
  if (err instanceof OpenAI.APIError) return new AiError("Lỗi Gemini: " + msg.slice(0, 240), "other");
  return new AiError("Lỗi Gemini: " + msg.slice(0, 240), "other");
}

const costOf = (conf, input, output) => (input * (Number(conf.price_in) || 0) + output * (Number(conf.price_out) || 0)) / 1e6;

// Model không nhận "mức suy nghĩ" (reasoning_effort) -> bỏ tham số đó, gửi lại; nhớ theo model đến khi tắt server
const noEffort = new Set();
const EFFORT_NOTE = "Model này không dùng được mức suy nghĩ đã chọn nên đã bỏ qua (đổi trong Cài đặt AI).";
async function withEffort(conf, params, fn, onDrop) {
  if (noEffort.has(conf.model)) delete params.reasoning_effort;
  try {
    return await fn(params);
  } catch (err) {
    if (!(err instanceof OpenAI.BadRequestError) || !params.reasoning_effort || /api key/i.test(String(err.message))) throw err;
    delete params.reasoning_effort;
    noEffort.add(conf.model);
    if (onDrop) onDrop(EFFORT_NOTE);
    return await fn(params);
  }
}

/** Một lượt stream: gom chữ + các lệnh gọi công cụ (mỗi lệnh bắt đầu khi có function.name) */
async function streamOnce(c, params, send, signal) {
  const stream = await c.chat.completions.create({ ...params, stream: true, stream_options: { include_usage: true } }, { signal });
  let text = "";
  let finish = null;
  let usage = null;
  const calls = [];
  for await (const ch of stream) {
    if (ch.usage) usage = ch.usage;
    const choice = ch.choices?.[0];
    if (!choice) continue;
    const d = choice.delta || {};
    if (d.content) {
      text += d.content;
      send({ t: "text", d: d.content });
    }
    for (const tc of d.tool_calls || []) {
      if (tc.function?.name || !calls.length) calls.push({ id: tc.id || "", name: "", args: "", extra: null });
      const cur = calls[calls.length - 1];
      if (tc.id && !cur.id) cur.id = tc.id;
      if (tc.function?.name) cur.name = tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      if (tc.extra_content) cur.extra = tc.extra_content; // Gemini 3: "thought_signature" phải gửi lại nguyên văn
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  return { text, calls: calls.filter((x) => x.name), finish, usage };
}

// system / tools / exec / labelOf / maxRounds: như ai-claude.js (mặc định = Trợ lý AI)
async function run({ conf, history, send, ctx, signal, system = SYSTEM, tools = TOOLS, exec = runTool, labelOf = defaultLabel, maxRounds = MAX_ROUNDS }) {
  if (!conf.model) throw new AiError("Chưa chọn model Gemini trong Cài đặt AI.", "other");
  const c = client(conf);
  const messages = [{ role: "system", content: system }];
  history.forEach((m, i) => {
    const text = i === history.length - 1 ? `${todayText()}\n${m.content}` : m.content;
    if (m.role !== "user" || !m.images?.length) return messages.push({ role: m.role, content: text });
    messages.push({
      role: "user",
      content: [
        { type: "text", text },
        ...m.images.map((img) => ({ type: "image_url", image_url: { url: `data:${img.media_type};base64,${img.data}` } })),
      ],
    });
  });
  const base = { model: conf.model, tools: tools === TOOLS ? CHAT_TOOLS : toChatTools(tools) };
  if (conf.effort) base.reasoning_effort = conf.effort;
  const u = { input: 0, output: 0 };
  try {
    for (let round = 0; round < maxRounds; round++) {
      const r = await withEffort(conf, base, (params) => streamOnce(c, { ...params, messages }, send, signal), (d) => send({ t: "note", d }));
      u.input += r.usage?.prompt_tokens || 0;
      u.output += r.usage?.completion_tokens || 0;

      if (r.finish === "content_filter" && !r.calls.length && !r.text) throw new AiError("Gemini từ chối trả lời câu này.", "refusal");
      if (!r.calls.length) {
        if (r.finish === "length") send({ t: "note", d: "Câu trả lời quá dài nên bị cắt." });
        break;
      }
      if (r.finish === "length") throw new AiError("Yêu cầu công cụ bị cắt giữa chừng, hãy hỏi lại ngắn hơn.");

      const calls = r.calls.map((x, i) => ({ ...x, id: x.id || `call_${round}_${i}` }));
      messages.push({
        role: "assistant",
        content: r.text || null,
        tool_calls: calls.map((x) => ({
          id: x.id,
          type: "function",
          function: { name: x.name, arguments: x.args || "{}" },
          ...(x.extra ? { extra_content: x.extra } : {}),
        })),
      });
      const results = await Promise.all(
        calls.map(async (call) => {
          let args = {};
          try {
            args = call.args ? JSON.parse(call.args) : {};
          } catch {}
          send({ t: "tool", label: labelOf(call.name, args) });
          let out;
          try {
            out = await exec(call.name, args, ctx);
          } catch (e) {
            out = `Lỗi: ${e.message}`;
          }
          return { role: "tool", tool_call_id: call.id, content: typeof out === "string" ? out : JSON.stringify(out) };
        }),
      );
      messages.push(...results);
      if (round === maxRounds - 1) send({ t: "note", d: "Đã tra cứu quá nhiều bước, dừng lại." });
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    throw translate(err);
  }
  return { model: conf.model, usage: u, cost: costOf(conf, u.input, u.output) };
}

async function test(conf) {
  try {
    if (!conf.model) throw new AiError("Chưa chọn model Gemini.", "other");
    const params = { model: conf.model, messages: [{ role: "user", content: "Trả lời đúng một từ: OK" }] };
    if (conf.effort) params.reasoning_effort = conf.effort;
    let note = null;
    const r = await withEffort(conf, params, (p) => client(conf).chat.completions.create(p, { timeout: 30000, maxRetries: 0 }), (d) => (note = d));
    if (conf.effort && !params.reasoning_effort) note = EFFORT_NOTE; // đã biết từ trước
    return { model: r.model || conf.model, reply: String(r.choices?.[0]?.message?.content || "").trim().slice(0, 50), ...(note ? { note } : {}) };
  } catch (err) {
    throw translate(err);
  }
}

// Danh sách model chat của tài khoản (bản mới trước)
async function listModels(conf) {
  try {
    const out = [];
    for await (const m of client(conf).models.list({}, { timeout: 15000 })) out.push(String(m.id).replace(/^models\//, ""));
    return out
      .filter((id) => /^gemini-/i.test(id))
      .filter((id) => !/(embedding|aqa|imagen|tts|audio|live|image|vision|learnlm|robotics|computer-use)/i.test(id))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  } catch (err) {
    throw translate(err);
  }
}

const resetClient = () => (cached = { key: null, client: null });

module.exports = { run, test, listModels, resetClient, EFFORTS };
