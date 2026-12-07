// Test: OpenAI báo "Unsupported parameter: 'reasoning.effort' ..." -> tự bỏ tham số, gửi lại, nhớ cho lần sau.
// Máy chủ OpenAI GIẢ (localhost), SDK openai thật (OPENAI_BASE_URL). Không gọi OpenAI thật, không tốn tiền.
// node openai-fix-test.js <rootDir>
const path = require("path");
const http = require("http");
const BACKEND = path.join(process.argv[2], "backend");
const key = require.resolve(path.join(BACKEND, "config", "db.js"));
require.cache[key] = { id: key, filename: key, loaded: true, exports: { query: async () => [[]], getConfig: () => ({}) } };

const reqs = [];
const err400 = (res, message, param, code = "unsupported_parameter") => {
  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message, type: "invalid_request_error", param, code } }));
};
const server = http.createServer((req, res) => {
  let s = "";
  req.on("data", (c) => (s += c));
  req.on("end", () => {
    const b = JSON.parse(s || "{}");
    reqs.push(b);
    const m = b.model;
    if (m === "bad") return err400(res, "Invalid value for 'input'.", "input", "invalid_value");
    if ((m === "gpt-4.1" || m === "gpt-4o") && b.reasoning) return err400(res, "Unsupported parameter: 'reasoning.effort' is not supported with this model.", "reasoning.effort");
    if ((m === "gpt-4.1" || m === "gpt-4o") && b.include) return err400(res, "Encrypted content is not supported with this model.", "include");
    if (m === "o3" && b.reasoning?.effort === "none")
      return err400(res, "Unsupported value: 'none' is not supported with this model. Supported values are: 'low', 'medium', and 'high'.", "reasoning.effort", "unsupported_value");
    const output = [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Xin chào", annotations: [] }] }];
    const response = { id: "resp_1", object: "response", model: m, status: "completed", output, usage: { input_tokens: 10, output_tokens: 2 } };
    if (!b.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(response));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const ev = (obj) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
    ev({ type: "response.output_text.delta", delta: "Xin ", item_id: "msg_1", output_index: 0, content_index: 0, sequence_number: 1 });
    ev({ type: "response.output_text.delta", delta: "chào", item_id: "msg_1", output_index: 0, content_index: 0, sequence_number: 2 });
    ev({ type: "response.completed", response, sequence_number: 3 });
    res.end();
  });
});

const results = [];
const check = (name, ok, info) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + JSON.stringify(info).slice(0, 500) : ""}`);
};

server.listen(0, "127.0.0.1", async () => {
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  const openai = require(path.join(BACKEND, "services", "ai-openai.js"));
  const run = async (conf) => {
    const events = [];
    reqs.length = 0;
    const r = await openai.run({ conf: { api_key: "sk-fake", ...conf }, history: [{ role: "user", content: "chào" }], send: (e) => events.push(e), ctx: {}, signal: new AbortController().signal });
    return { r, events, reqs: reqs.slice(), text: events.filter((e) => e.t === "text").map((e) => e.d).join(""), notes: events.filter((e) => e.t === "note").map((e) => e.d) };
  };
  try {
    // gpt-4.1 + mức suy nghĩ "high" (đúng lỗi người dùng gặp)
    let x = await run({ model: "gpt-4.1", effort: "high" });
    check("gpt-4.1 + effort: trả lời được (không còn lỗi 400)", x.text === "Xin chào", x);
    check("gpt-4.1: 3 lần gửi (bỏ reasoning, rồi bỏ include)", x.reqs.length === 3 && x.reqs[0].reasoning && x.reqs[1].include && !x.reqs[1].reasoning && !x.reqs[2].include && !x.reqs[2].reasoning, x.reqs.map((q) => Object.keys(q)));
    check("gpt-4.1: báo 1 ghi chú đã bỏ qua mức suy nghĩ", x.notes.length === 1 && /mức suy nghĩ/.test(x.notes[0]), x.notes);
    check("gpt-4.1: các tham số khác giữ nguyên (tools, store:false, instructions)", x.reqs[2].store === false && Array.isArray(x.reqs[2].tools) && x.reqs[2].tools.length > 0 && !!x.reqs[2].instructions);
    check("Chi phí / usage vẫn tính", x.r.usage.input === 10 && x.r.usage.output === 2);
    x = await run({ model: "gpt-4.1", effort: "high" });
    check("gpt-4.1 lần 2: nhớ rồi, gửi 1 lần, không ghi chú lại", x.reqs.length === 1 && !x.reqs[0].reasoning && !x.reqs[0].include && x.notes.length === 0 && x.text === "Xin chào", x.reqs.map((q) => Object.keys(q)));
    // o3: không nhận "none" nhưng nhận "high"; phải GIỮ include (cần cho model suy nghĩ khi store:false)
    x = await run({ model: "o3", effort: "none" });
    check("o3 + 'none': bỏ reasoning, GIỮ include", x.reqs.length === 2 && !x.reqs[1].reasoning && Array.isArray(x.reqs[1].include) && x.text === "Xin chào", x.reqs.map((q) => Object.keys(q)));
    x = await run({ model: "o3", effort: "high" });
    check("o3 + 'high': nhớ theo từng mức, vẫn gửi reasoning high", x.reqs.length === 1 && x.reqs[0].reasoning?.effort === "high" && x.notes.length === 0);
    x = await run({ model: "gpt-5", effort: "medium" });
    check("gpt-5 (hỗ trợ đủ): gửi 1 lần, có reasoning + include", x.reqs.length === 1 && x.reqs[0].reasoning?.effort === "medium" && x.reqs[0].include?.[0] === "reasoning.encrypted_content");
    x = await run({ model: "gpt-4o", effort: "" });
    check("gpt-4o không đặt mức suy nghĩ: chỉ bỏ include", x.reqs.length === 2 && !x.reqs[0].reasoning && !x.reqs[1].include && x.notes.length === 0, x.reqs.map((q) => Object.keys(q)));
    // Lỗi 400 khác: không thử lại, báo lỗi như cũ
    let e = null;
    reqs.length = 0;
    try {
      await openai.run({ conf: { api_key: "sk-fake", model: "bad", effort: "high" }, history: [{ role: "user", content: "x" }], send: () => {}, ctx: {}, signal: new AbortController().signal });
    } catch (err) {
      e = err;
    }
    check("Lỗi 400 khác: không thử lại, báo 'OpenAI từ chối yêu cầu'", e && /OpenAI từ chối yêu cầu: .*input/.test(e.message) && reqs.length === 1, { msg: e?.message, n: reqs.length });
    // Nút "Kiểm tra kết nối"
    reqs.length = 0;
    let t = await openai.test({ api_key: "sk-fake", model: "gpt-4o", effort: "low" });
    check("Kiểm tra kết nối gpt-4o + effort: OK + ghi chú đã bỏ qua", t.reply === "Xin chào" && /mức suy nghĩ/.test(t.note || "") && reqs.length === 2, { t, n: reqs.length });
    t = await openai.test({ api_key: "sk-fake", model: "gpt-5", effort: "low" });
    check("Kiểm tra kết nối gpt-5: không có ghi chú", t.reply === "Xin chào" && !t.note, t);
  } catch (err) {
    check("Lỗi chạy test: " + err.message, false, err.stack);
  }
  const fail = results.filter((r) => !r).length;
  console.log(`\nOPENAI: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  // Đóng máy chủ giả rồi để Node tự thoát (gọi process.exit khi fetch còn kết nối: Node trên Windows báo lỗi libuv)
  process.exitCode = fail ? 1 : 0;
  server.closeAllConnections();
  server.close();
});
