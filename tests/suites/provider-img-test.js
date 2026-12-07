// Test: ảnh gửi kèm đi đúng dạng tới Claude (khối image base64) và OpenAI Responses (input_image data URL).
// Máy chủ Claude + OpenAI GIẢ (localhost), SDK thật (ANTHROPIC_BASE_URL / OPENAI_BASE_URL). Không gọi API thật, không tốn tiền.
// node provider-img-test.js <rootDir>
const path = require("path");
const http = require("http");
const BACKEND = path.join(process.argv[2], "backend");
const key = require.resolve(path.join(BACKEND, "config", "db.js"));
require.cache[key] = { id: key, filename: key, loaded: true, exports: { query: async () => [[]], getConfig: () => ({}) } };
delete process.env.ANTHROPIC_API_KEY;

const reqs = [];
const server = http.createServer((req, res) => {
  let s = "";
  req.on("data", (c) => (s += c));
  req.on("end", () => {
    const b = JSON.parse(s || "{}");
    reqs.push({ url: req.url, body: b });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (req.url.startsWith("/v1/messages")) {
      const ev = (type, obj) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`);
      ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Đã xem ảnh" } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
      ev("message_stop", {});
      return res.end();
    }
    const output = [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Đã xem ảnh", annotations: [] }] }];
    const response = { id: "resp_1", object: "response", model: b.model, status: "completed", output, usage: { input_tokens: 10, output_tokens: 3 } };
    const ev = (obj) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
    ev({ type: "response.output_text.delta", delta: "Đã xem ảnh", item_id: "msg_1", output_index: 0, content_index: 0, sequence_number: 1 });
    ev({ type: "response.completed", response, sequence_number: 2 });
    res.end();
  });
});

const results = [];
const check = (name, ok, info) => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + JSON.stringify(info).slice(0, 700) : ""}`);
};
const S = JSON.stringify;

server.listen(0, "127.0.0.1", async () => {
  const port = server.address().port;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  const claude = require(path.join(BACKEND, "services", "ai-claude.js"));
  const openai = require(path.join(BACKEND, "services", "ai-openai.js"));
  const { todayText } = require(path.join(BACKEND, "services", "ai-prompt.js"));
  const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]).toString("base64");
  const history = () => [
    { role: "user", content: "Ảnh case này đẹp không?", images: [{ media_type: "image/jpeg", data: JPG }] },
    { role: "assistant", content: "Đẹp." },
    { role: "user", content: "Còn hàng không?" },
    { role: "assistant", content: "Còn." },
    { role: "user", content: "Viết bài đăng Facebook", images: [{ media_type: "image/png", data: PNG }, { media_type: "image/jpeg", data: JPG }] },
  ];
  const SYS = "LỜI DẶN TEST + BÀI MẪU";
  const go = async (p, conf) => {
    reqs.length = 0;
    const events = [];
    const r = await p.run({ conf: { api_key: "sk-fake-key-for-test-000000", ...conf }, history: history(), send: (e) => events.push(e), ctx: { mask: true }, signal: new AbortController().signal, system: SYS });
    return { r, text: events.filter((e) => e.t === "text").map((e) => e.d).join(""), body: reqs[0]?.body, n: reqs.length };
  };
  try {
    // ---------- Claude ----------
    let x = await go(claude, { model: "claude-opus-5-5" });
    const m = x.body?.messages || [];
    check("Claude: trả lời được, 1 lần gọi", x.text === "Đã xem ảnh" && x.n === 1, x);
    check("Claude: lời dặn (system) là bản truyền vào", x.body?.system === SYS || (Array.isArray(x.body?.system) && x.body.system[0]?.text === SYS), x.body?.system);
    check(
      "Claude: câu hỏi cũ có ảnh -> [ảnh, chữ]",
      S(m[0]) === S({ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG } }, { type: "text", text: "Ảnh case này đẹp không?" }] }),
      m[0],
    );
    check("Claude: câu hỏi cũ không ảnh / câu trả lời -> chữ thường", S(m[1]) === S({ role: "assistant", content: "Đẹp." }) && S(m[2]) === S({ role: "user", content: "Còn hàng không?" }), [m[1], m[2]]);
    const last = m[4]?.content || [];
    check(
      "Claude: câu hỏi cuối -> [ngày giờ, ảnh PNG, ảnh JPG, chữ]",
      last.length === 4 &&
        last[0].type === "text" && last[0].text === todayText() &&
        S(last[1]) === S({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }) &&
        S(last[2]) === S({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPG } }) &&
        S(last[3]) === S({ type: "text", text: "Viết bài đăng Facebook" }),
      last,
    );
    // Không ảnh: như cũ
    reqs.length = 0;
    await claude.run({ conf: { api_key: "sk-fake-key-for-test-000000", model: "claude-opus-5-5" }, history: [{ role: "user", content: "chào" }], send: () => {}, ctx: {}, signal: new AbortController().signal });
    check("Claude: không ảnh -> như cũ (ngày giờ + chữ)", S(reqs[0]?.body?.messages) === S([{ role: "user", content: [{ type: "text", text: todayText() }, { type: "text", text: "chào" }] }]), reqs[0]?.body?.messages);

    // ---------- OpenAI ----------
    x = await go(openai, { model: "gpt-5.5" });
    const inp = x.body?.input || [];
    check("OpenAI: trả lời được, lời dặn = instructions", x.text === "Đã xem ảnh" && x.body?.instructions === SYS, x);
    check(
      "OpenAI: câu hỏi cũ có ảnh -> input_text + input_image (data URL)",
      S(inp[0]) === S({ role: "user", content: [{ type: "input_text", text: "Ảnh case này đẹp không?" }, { type: "input_image", image_url: `data:image/jpeg;base64,${JPG}`, detail: "auto" }] }),
      inp[0],
    );
    check("OpenAI: câu không ảnh -> chữ thường", S(inp[1]) === S({ role: "assistant", content: "Đẹp." }) && S(inp[2]) === S({ role: "user", content: "Còn hàng không?" }), [inp[1], inp[2]]);
    const lo = inp[4]?.content || [];
    check(
      "OpenAI: câu hỏi cuối -> ngày giờ + chữ, rồi 2 ảnh đúng thứ tự",
      lo.length === 3 && lo[0].type === "input_text" && lo[0].text === `${todayText()}\nViết bài đăng Facebook` &&
        lo[1].image_url === `data:image/png;base64,${PNG}` && lo[2].image_url === `data:image/jpeg;base64,${JPG}`,
      lo,
    );
    reqs.length = 0;
    await openai.run({ conf: { api_key: "sk-fake-key-for-test-000000", model: "gpt-5.5" }, history: [{ role: "user", content: "chào" }], send: () => {}, ctx: {}, signal: new AbortController().signal });
    check("OpenAI: không ảnh -> như cũ (chuỗi)", S(reqs[0]?.body?.input) === S([{ role: "user", content: `${todayText()}\nchào` }]), reqs[0]?.body?.input);
  } catch (e) {
    check("Lỗi chạy test: " + e.message, false, e.stack);
  }
  const fail = results.filter((r) => !r).length;
  console.log(`\nẢNH -> AI: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  // Đóng máy chủ giả rồi để Node tự thoát (gọi process.exit khi fetch còn kết nối: Node trên Windows báo lỗi libuv)
  process.exitCode = fail ? 1 : 0;
  server.closeAllConnections();
  server.close();
});
