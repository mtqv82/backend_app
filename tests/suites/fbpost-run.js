// Test "Trợ lý AI: bài đăng Facebook + ảnh gửi kèm": máy chủ (API) rồi giao diện Electron.
// - Facebook GIẢ (máy chủ Graph API giả ở localhost qua QV_FB_GRAPH): KHÔNG gọi Facebook thật, không đăng lên trang thật.
// - AI GIẢ (ai-claude / ai-openai thay bằng bản giả): KHÔNG gọi Claude / OpenAI thật, không tốn tiền.
// - Ảnh lưu vào thư mục tạm (images.DIR), KHÔNG đụng uploads/ai-posts thật.
// - controllers/ai.ctrl.js THẬT nhưng nạp với fs giả: KHÔNG ghi lan-config.json thật.
// - Giao diện cần các trang khác chạy: database tạm qv_sync_fbpost_tmp (syncSchema), xoá khi xong.
// node fbpost-run.js <rootDir> <outDir> [--no-ui]
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { spawn } = require("child_process");

const ROOT = process.argv[2];
const OUT = process.argv[3];
const NO_UI = process.argv.includes("--no-ui");
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_fbpost_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
fs.mkdirSync(OUT, { recursive: true });
const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.readFileSync(REAL_CONFIG, "utf8");
const REAL_UPLOADS = path.join(ROOT, "uploads", "ai-posts");
const realUploadsBefore = fs.existsSync(REAL_UPLOADS) ? fs.readdirSync(REAL_UPLOADS).sort().join("|") : null;
const IMG_DIR = path.join(OUT, "ai-posts-test");
fs.rmSync(IMG_DIR, { recursive: true, force: true });
delete process.env.ANTHROPIC_API_KEY;

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cors = require(path.join(ROOT, "node_modules", "cors"));
const multer = require(path.join(ROOT, "node_modules", "multer"));
const cfg = require("../lib/test-db").config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
let admin = null;
let pool = null;

const S = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (x) => JSON.parse(JSON.stringify(x ?? null));
const sha = (b) => crypto.createHash("sha1").update(b).digest("hex");

// ---------- Kết quả ----------
const results = [];
const check = (name, ok, info) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + (typeof info === "string" ? info : S(info)).slice(0, 900) : ""}`);
};

// ---------- Facebook GIẢ ----------
const APP_ID = "1234567890123";
const APP_SECRET = "0123456789abcdef0123456789abcdef";
const USER_TOKEN = "EAAuser" + "u".repeat(40);
const LONG_TOKEN = "EAAlong" + "l".repeat(40);
const PAGE = {
  "111": { name: "Máy Tính Quốc Vượng", token: "EAApage1" + "a".repeat(40), tasks: ["ANALYZE", "ADVERTISE", "MODERATE", "CREATE_CONTENT", "MANAGE"] },
  "222": { name: "Quốc Vượng Gaming", token: "EAApage2" + "b".repeat(40), tasks: ["CREATE_CONTENT", "MODERATE"] },
  "333": { name: "Trang chỉ xem số liệu", token: "EAApage3" + "c".repeat(40), tasks: ["ANALYZE"] },
};
const pageOfToken = (t) => Object.keys(PAGE).find((id) => PAGE[id].token === t);
const proofOf = (t) => crypto.createHmac("sha256", APP_SECRET).update(t).digest("hex");
const G = { mode: "ok", calls: [], pages: ["111", "222", "333"], delay: 0, n: 0 };
const fbErr = (res, status, error) => res.status(status).json({ error: { type: "OAuthException", fbtrace_id: "Atest", ...error } });

function fakeGraph() {
  const g = express();
  g.use(express.urlencoded({ extended: false, limit: "5mb" }));
  g.use(async (req, res, next) => {
    if (G.delay) await sleep(G.delay);
    if (G.mode === "drop") return req.socket.destroy();
    if (G.mode === "html") return res.status(502).type("html").send("<html>Bad Gateway</html>");
    next();
  });
  // Mọi lỗi theo chế độ G.mode (áp dụng cho đăng bài)
  const modeErr = (res) => {
    if (G.mode === "token") return fbErr(res, 400, { code: 190, error_subcode: 460, message: "Error validating access token: The session has been invalidated because the user changed their password." }), true;
    if (G.mode === "perm") return fbErr(res, 403, { code: 200, message: "(#200) Requires pages_manage_posts permission" }), true;
    if (G.mode === "rate") return fbErr(res, 400, { code: 4, message: "(#4) Application request limit reached" }), true;
    if (G.mode === "spam") return fbErr(res, 400, { code: 368, message: "It looks like you were misusing this feature by going too fast." }), true;
    if (G.mode === "badproof") return fbErr(res, 400, { code: 100, type: "GraphMethodException", message: "Invalid appsecret_proof provided in the API argument" }), true;
    return false;
  };
  const proofState = (q) => (q.appsecret_proof == null ? "none" : q.appsecret_proof === proofOf(q.access_token) ? "ok" : "bad");

  g.get("/oauth/access_token", (req, res) => {
    G.calls.push({ ep: "exchange", q: { ...req.query } });
    const q = req.query;
    if (q.client_id !== APP_ID) return fbErr(res, 400, { code: 101, message: "Error validating application. Invalid application ID." });
    if (q.client_secret !== APP_SECRET) return fbErr(res, 400, { code: 1, message: "Error validating client secret." });
    if (q.grant_type !== "fb_exchange_token") return fbErr(res, 400, { code: 100, message: "Unsupported grant_type" });
    if (String(q.fb_exchange_token).startsWith("EAAexpired")) return fbErr(res, 400, { code: 190, error_subcode: 463, message: "Error validating access token: Session has expired." });
    if (q.fb_exchange_token !== USER_TOKEN) return fbErr(res, 400, { code: 190, message: "Invalid OAuth access token - Cannot parse access token" });
    res.json({ access_token: LONG_TOKEN, token_type: "bearer", expires_in: 5183944 });
  });
  g.get("/me/accounts", (req, res) => {
    const q = req.query;
    G.calls.push({ ep: "accounts", q: { ...q }, proof: proofState(q) });
    if (G.mode === "badproof" && q.appsecret_proof) return modeErr(res);
    if (pageOfToken(q.access_token)) return fbErr(res, 400, { code: 100, message: "(#100) Tried accessing nonexisting field (accounts) on node type (Page)" });
    if (q.access_token !== USER_TOKEN && q.access_token !== LONG_TOKEN) return fbErr(res, 400, { code: 190, message: "Invalid OAuth access token - Cannot parse access token" });
    if (q.appsecret_proof && q.appsecret_proof !== proofOf(q.access_token)) return fbErr(res, 400, { code: 100, type: "GraphMethodException", message: "Invalid appsecret_proof provided in the API argument" });
    res.json({
      data: G.pages.map((id) => ({ id, name: PAGE[id].name, access_token: PAGE[id].token, category: "Computer Store", tasks: PAGE[id].tasks })),
      paging: { cursors: { before: "a", after: "b" } },
    });
  });
  g.get("/me", (req, res) => {
    const q = req.query;
    G.calls.push({ ep: "me", q: { ...q }, proof: proofState(q) });
    if (G.mode === "badproof" && q.appsecret_proof) return modeErr(res);
    const id = pageOfToken(q.access_token);
    if (!id) return fbErr(res, 400, { code: 190, message: "Invalid OAuth access token" });
    res.json({ id, name: PAGE[id].name });
  });
  const up = multer({ storage: multer.memoryStorage() }).any();
  g.post("/:page/photos", up, (req, res) => {
    const b = req.body || {};
    const f = (req.files || [])[0];
    G.calls.push({
      ep: "photo", page: req.params.page, body: { ...b }, proof: proofState(b),
      file: f ? { field: f.fieldname, name: f.originalname, type: f.mimetype, size: f.size, sha: sha(f.buffer) } : null, nfiles: (req.files || []).length,
    });
    if (modeErr(res)) return;
    if (G.mode === "photofail" && G.calls.filter((c) => c.ep === "photo").length >= 2) return fbErr(res, 400, { code: 324, message: "(#324) Missing or invalid image file" });
    if (pageOfToken(b.access_token) !== req.params.page) return fbErr(res, 400, { code: 190, message: "Invalid OAuth access token" });
    if (!f) return fbErr(res, 400, { code: 324, message: "(#324) Requires upload file" });
    res.json({ id: "9000" + ++G.n });
  });
  g.post("/:page/feed", (req, res) => {
    const b = req.body || {};
    const media = Object.keys(b).filter((k) => k.startsWith("attached_media")).sort().map((k) => [k, b[k]]);
    G.calls.push({ ep: "feed", page: req.params.page, message: b.message, media, proof: proofState(b), keys: Object.keys(b).sort() });
    if (modeErr(res)) return;
    if (pageOfToken(b.access_token) !== req.params.page) return fbErr(res, 400, { code: 190, message: "Invalid OAuth access token" });
    res.json({ id: `${req.params.page}_${77000 + G.n}` });
  });
  return g;
}

// ---------- AI GIẢ ----------
const fake = { queue: [], calls: [] };
const POST1 = [
  "🔥 PC GAMING RGB – **CHIẾN MỌI TỰA GAME**, GIÁ CHỈ 15,9 TRIỆU! 🔥",
  "Bạn cần bộ máy chơi game mượt, lên hình đẹp?",
  "🎮 CẤU HÌNH CHI TIẾT:",
  "- CPU: Intel Core i5 12400F",
  "- VGA: Gigabyte RTX 4060 8GB",
  "- RAM: 16GB DDR4 3200",
  "💥 GIÁ SALE: 15.900.000Đ",
  "🏪 MÁY TÍNH QUỐC VƯỢNG",
  "📞 Hotline/Zalo: 0943.17.13.19 – 0904.115.222",
  "#MayTinhQuocVuong #PCGaming #RTX4060",
].join("\n");
const POST2 = "⚡ PHƯƠNG ÁN 2: BẢN TIẾT KIỆM 12,5 TRIỆU ⚡\n- VGA: GTX 1660 Super\n#MayTinhQuocVuong";
function fakeRun(provider) {
  return async (o) => {
    const sc = fake.queue.shift() || "chat";
    fake.calls.push({
      provider, sc, system: o.system || null,
      history: o.history.map((m) => ({ role: m.role, content: m.content, ...(m.images ? { images: m.images.map((i) => ({ media_type: i.media_type, len: i.data.length, sha: sha(Buffer.from(i.data, "base64")) })) } : {}) })),
    });
    const say = async (s, step = 18, delay = 15) => {
      for (let i = 0; i < s.length; i += step) {
        if (o.signal?.aborted) throw new Error("aborted");
        o.send({ t: "text", d: s.slice(i, i + step) });
        await sleep(delay);
      }
    };
    if (sc === "post") await say("Đây là bài đăng theo mẫu của cửa hàng:\n\n```facebook\n" + POST1 + "\n```\n\nGhi chú: giá đã gồm VAT.", 30, 25);
    else if (sc === "post2") await say("Hai phương án:\n```facebook\n" + POST1 + "\n```\nHoặc rẻ hơn:\n```fb\n" + POST2 + "\n```", 60, 10);
    else await say("Chào bạn! Doanh thu hôm nay **12.500.000đ**.");
    return { model: o.conf.model || "claude-opus-5-5", usage: { input: 1200, output: 300 }, cost: 0.0042 };
  };
}

(async () => {
  let server, graphSrv;
  let code = 1;
  try {
    // 1) Facebook giả chạy trước: services/facebook.js đọc QV_FB_GRAPH khi nạp
    graphSrv = await new Promise((r) => {
      const s = fakeGraph().listen(0, "127.0.0.1", () => r(s));
    });
    process.env.QV_FB_GRAPH = `http://127.0.0.1:${graphSrv.address().port}/v26.0`;
    // Facebook giả gắn ở gốc: bỏ /v26.0 trong đường dẫn
    graphSrv.removeAllListeners("request");
    const gApp = fakeGraph();
    graphSrv.on("request", (req, res) => {
      req.url = req.url.replace(/^\/v26\.0/, "");
      gApp(req, res);
    });

    // 2) Cấu hình giả + db giả + AI giả
    const fakeConfig = {
      server: { api_port: 0 },
      mysql: { ...cfg, database: DB },
      ai: { primary: "claude", failover: true, mask_customers: true, claude: { api_key: "sk-ant-fake-test-key", model: "claude-opus-5-5", effort: "medium" }, openai: {} },
    };
    const fakeDb = {
      query: (...a) => (pool ? pool.query(...a) : Promise.reject(new Error("không có database ở chế độ --no-ui"))),
      getConnection: () => pool.getConnection(),
      getConfig: () => fakeConfig,
    };
    const stub = (rel, exportsObj) => {
      const key = require.resolve(path.join(BACKEND, rel));
      require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
    };
    stub("config/db.js", fakeDb);
    stub("middlewares/upload.js", { single: () => (req, res, next) => next(), array: () => (req, res, next) => next() });
    stub("services/ai-claude.js", { run: fakeRun("claude"), test: async () => ({ model: "claude-opus-5-5", reply: "ok" }), MODELS: ["claude-opus-5-5", "claude-sonnet-5-5"], PRICES: {}, resetClient() {} });
    stub("services/ai-openai.js", { run: fakeRun("openai"), test: async () => ({ model: "gpt-test", reply: "ok" }), listModels: async () => [], resetClient() {}, EFFORTS: ["", "low", "medium", "high"] });

    // 3) Ảnh -> thư mục tạm
    const images = require(path.join(BACKEND, "services", "ai-images.js"));
    const defaultDir = images.DIR;
    images.DIR = IMG_DIR;
    const fb = require(path.join(BACKEND, "services", "facebook.js"));
    const { SYSTEM } = require(path.join(BACKEND, "services", "ai-prompt.js"));

    // 4) ai.ctrl.js thật, nạp với fs giả
    const aiWrites = [];
    {
      const file = path.join(BACKEND, "controllers", "ai.ctrl.js");
      const src = fs.readFileSync(file, "utf8");
      const fakeFs = {
        ...fs,
        writeFileSync: (p, data) => {
          aiWrites.push({ path: p, data: String(data) });
          fs.writeFileSync(path.join(OUT, "fake-lan-config-fb.json"), data);
        },
      };
      const fakeDir = path.join(OUT, "fake", "backend", "controllers");
      const req = (id) => (id === "fs" ? fakeFs : id.startsWith(".") ? require(path.resolve(path.dirname(file), id)) : require(id));
      const m = { id: file, filename: file, loaded: true, exports: {} };
      new Function("require", "module", "exports", "__dirname", "__filename", src)(req, m, m.exports, fakeDir, path.join(fakeDir, "ai.ctrl.js"));
      require.cache[file] = m;
    }
    const lastWrite = () => JSON.parse(aiWrites[aiWrites.length - 1]?.data || "{}");

    // 5) Máy chủ test (giống server.js)
    const app = express();
    app.use(cors());
    app.use("/api/ai/chat", express.json({ limit: "2mb" }));
    app.use("/api/ai/fb", express.json({ limit: "1mb" }));
    app.use(express.json());
    app.use("/uploads/ai-posts", express.static(IMG_DIR));
    app.get("/api/app-lock/status", (req, res) => res.json({ has_password: true, idle_minutes: 0 }));
    app.post("/api/app-lock/unlock", (req, res) => res.json({ ok: true }));
    app.get("/api/auth/info", (req, res) => res.json({ ok: true, pc_key: "TEST-KEY-1234", mobile_pin: "246810" }));
    app.get("/api/cost-lock/status", (req, res) => res.json({ has_password: true, reveal_minutes: 2 }));
    app.post("/t/fake", (req, res) => {
      const b = req.body || {};
      if (Array.isArray(b.queue)) fake.queue = b.queue;
      if ("mode" in b) G.mode = b.mode;
      if ("delay" in b) G.delay = b.delay;
      if ("pages" in b) G.pages = b.pages;
      res.json({ ok: true });
    });
    app.get("/t/state", (req, res) =>
      res.json({ graph: G.calls, ai: fake.calls.map((c) => ({ ...c, system: c.system ? c.system.slice(-300) : null })), files: fs.existsSync(IMG_DIR) ? fs.readdirSync(IMG_DIR).sort() : [] }),
    );
    app.get("/t/tokens", (req, res) => res.json({ USER_TOKEN, APP_ID, APP_SECRET, PAGE }));
    const R = (f) => require(path.join(BACKEND, "routes", f));
    app.use("/api/ai", R("ai.routes"));
    const withDb = !NO_UI;
    if (withDb) {
      admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
      await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
      const log = console.log;
      console.log = () => {};
      try {
        await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true });
      } finally {
        console.log = log;
      }
      pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });
      for (const [p, f] of [
        ["products", "product.routes"], ["categories", "category.routes"], ["brands", "brand.routes"], ["customers", "customer.routes"],
        ["checkout", "checkout.route"], ["invoices", "invoice.route"], ["warranties", "warranty.route"], ["settings", "settings.routes"],
        ["system", "system.routes"], ["suppliers", "supplier.routes"], ["purchases", "purchase.routes"], ["debts", "debt.routes"],
        ["dashboard", "dashboard.routes"], ["quotations", "quotation.routes"], ["news", "news.routes"],
      ]) app.use(`/api/${p}`, R(f));
    }
    app.set("io", { emit() {}, engine: { clientsCount: 0 } });
    server = await new Promise((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    const API = `http://127.0.0.1:${server.address().port}`;
    console.log("Máy chủ test:", API, "· Facebook giả:", process.env.QV_FB_GRAPH);

    const api = async (method, p, body, raw) => {
      const r = await fetch(API + "/api/ai" + p, {
        method,
        ...(raw ? { body: raw } : body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      const text = await r.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* không phải JSON */
      }
      return { status: r.status, json, text };
    };
    const chat = async (messages) => {
      const r = await fetch(API + "/api/ai/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages }) });
      const t = await r.text();
      return { status: r.status, events: t.split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))) };
    };
    const lastAi = () => fake.calls[fake.calls.length - 1];
    const graphCalls = (ep) => G.calls.filter((c) => c.ep === ep);
    const resetGraph = () => {
      G.calls.length = 0;
      G.mode = "ok";
      G.delay = 0;
      G.pages = ["111", "222", "333"];
    };

    // ================== ĐƠN VỊ ==================
    check("server.js: /uploads phục vụ đúng thư mục ảnh (uploads/ai-posts)", path.resolve(defaultDir) === path.join(ROOT, "uploads", "ai-posts"), defaultDir);
    const serverSrc = fs.readFileSync(path.join(BACKEND, "server.js"), "utf8");
    check(
      "server.js: /uploads cần mã kết nối (requireUploadAuth), /api/ai/fb nhận thân 1mb",
      serverSrc.includes('app.use("/uploads", requireUploadAuth, express.static(path.join(__dirname, "../uploads")))') && serverSrc.includes('app.use("/api/ai/fb", express.json({ limit: "1mb" }))'),
    );
    const jpg = (n, size = 3000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(size), Buffer.from([n & 255])]);
    const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(500)]);
    const webp = () => Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBPVP8 "), crypto.randomBytes(300)]);
    check("sniff: jpg / png / webp / khác", S([images.sniff(jpg(1)), images.sniff(png()), images.sniff(webp()), images.sniff(Buffer.from("GIF89a-----------")), images.sniff(Buffer.from("ab"))]) === S(["jpg", "png", "webp", null, null]));
    check(
      "validName: chặn ../, \\, chữ hoa, đuôi lạ",
      ["abcdefgh12.jpg", "m1abc2def3ab12cd34ef.webp"].every(images.validName) &&
        !["../lan-config.json", "..\\x.jpg", "a/b12345678.jpg", "ABCDEFGH12.jpg", "abcdefgh12.gif", "short.jpg", "abcdefgh12.jpg.exe", 5, null].some(images.validName),
    );
    check("fbPrompt: mặc định chứa bài mẫu của cửa hàng + khối ```facebook", fb.fbPrompt("").includes(fb.DEFAULT_TEMPLATE) && fb.fbPrompt("  ").includes("```facebook") && fb.fbPrompt().includes("không bao giờ đưa giá vốn"));
    check("fbPrompt: mẫu riêng thay mẫu gốc", fb.fbPrompt("MẪU RIÊNG ABC").includes('"""\nMẪU RIÊNG ABC\n"""') && !fb.fbPrompt("MẪU RIÊNG ABC").includes(fb.DEFAULT_TEMPLATE));
    check(
      "Mẫu gốc: giữ địa chỉ + hotline, bỏ dấu ** (Facebook không có chữ đậm)",
      fb.DEFAULT_TEMPLATE.includes("📍 156 Ngô Tất Tố, P. Thiên Trường, Nam Định.") && fb.DEFAULT_TEMPLATE.includes("0943.17.13.19 – 0904.115.222") && !fb.DEFAULT_TEMPLATE.includes("**"),
    );
    const tr = (e, st = 400) => {
      const x = fb.translate(e, st);
      return [x.kind, x.message];
    };
    check("translate: 190/460 -> token, nói rõ đổi mật khẩu", S(tr({ code: 190, error_subcode: 460 })[0]) === '"token"' && tr({ code: 190, error_subcode: 460 })[1].includes("mật khẩu Facebook vừa đổi"));
    check("translate: 190/463 -> hết hạn", tr({ code: 190, error_subcode: 463 })[1].includes("hết hạn"));
    check("translate: 200 / 10 -> thiếu quyền (nêu tên quyền)", tr({ code: 200 })[0] === "perm" && tr({ code: 10 })[0] === "perm" && tr({ code: 200 })[1].includes("pages_manage_posts"));
    check("translate: 4/17/32/613 -> rate", [4, 17, 32, 613].every((c) => tr({ code: c })[0] === "rate"));
    check("translate: 368 -> spam", tr({ code: 368 })[0] === "spam");
    check("translate: sai appsecret_proof -> nói rõ App Secret không khớp", tr({ code: 100, message: "Invalid appsecret_proof provided in the API argument" })[1].startsWith("App Secret không khớp"));
    check("translate: sai client secret / App ID -> app", tr({ code: 1, message: "Error validating client secret." })[0] === "app" && tr({ code: 101 })[0] === "app");
    check("translate: lỗi khác -> kèm nội dung gốc / HTTP", tr({ code: 1, message: "Something odd" })[1] === "Facebook báo lỗi: Something odd" && tr(undefined, 502)[1] === "Facebook báo lỗi: HTTP 502");

    // ================== ẢNH: TẢI LÊN / XOÁ ==================
    const form = (bufs, field = "images") => {
      const f = new FormData();
      bufs.forEach((b, i) => f.append(field, new Blob([b], { type: "image/jpeg" }), `anh-${i + 1}.jpg`));
      return f;
    };
    const A = [jpg(1), png(), webp()];
    let r = await api("POST", "/images", undefined, form(A));
    const names3 = r.json?.names || [];
    check("Tải 3 ảnh (jpg/png/webp) -> 3 tên hợp lệ, đuôi theo nội dung", r.status === 200 && names3.length === 3 && names3.every(images.validName) && S(names3.map((n) => n.split(".").pop())) === S(["jpg", "png", "webp"]), r.json);
    check("Ảnh lưu đúng nội dung vào thư mục tạm", names3.every((n, i) => sha(fs.readFileSync(path.join(IMG_DIR, n))) === sha(A[i])));
    const g1 = await fetch(`${API}/uploads/ai-posts/${names3[0]}`);
    check("Xem ảnh qua /uploads/ai-posts/<tên>", g1.status === 200 && sha(Buffer.from(await g1.arrayBuffer())) === sha(A[0]));
    r = await api("POST", "/images", undefined, form([jpg(2), Buffer.from("<?php echo 1; ?> not an image")]));
    check("File không phải ảnh (giả đuôi .jpg) -> 400, không lưu ảnh nào", r.status === 400 && r.json?.error === "Chỉ nhận ảnh JPG, PNG hoặc WEBP." && fs.readdirSync(IMG_DIR).length === 3, r.json);
    r = await api("POST", "/images", undefined, form(Array.from({ length: 11 }, (_, i) => jpg(i, 50))));
    check("11 ảnh 1 lần -> 400 'Tối đa 10 ảnh'", r.status === 400 && r.json?.error === "Tối đa 10 ảnh mỗi lần.", r.json);
    r = await api("POST", "/images", undefined, form([jpg(3, 8 * 1024 * 1024 + 10)]));
    check("Ảnh > 8MB -> 400 'quá lớn'", r.status === 400 && r.json?.error === "Ảnh quá lớn (tối đa 8 MB mỗi ảnh).", r.json);
    r = await api("POST", "/images", undefined, new FormData());
    check("Không có ảnh -> 400", r.status === 400 && r.json?.error === "Chưa chọn ảnh.", r.json);
    r = await api("POST", "/images", undefined, form([jpg(4)], "file"));
    check("Sai tên trường -> 400 (không lưu)", r.status === 400, r.json);
    check("Sau các lần lỗi: thư mục vẫn chỉ 3 ảnh", fs.readdirSync(IMG_DIR).length === 3, fs.readdirSync(IMG_DIR));

    // Bẫy: file nằm ngoài thư mục ảnh
    const bait = path.join(OUT, "bait.jpg");
    fs.writeFileSync(bait, "x");
    r = await api("DELETE", "/images", { names: ["../bait.jpg", "..\\bait.jpg", "../../lan-config.json", names3[2], "zzzzzzzz00.jpg", 5] });
    check("Xoá ảnh: chỉ xoá tên hợp lệ có thật (1), bỏ qua ../ và file không có", r.status === 200 && r.json?.deleted === 1 && !fs.existsSync(path.join(IMG_DIR, names3[2])) && fs.existsSync(bait), r.json);
    r = await api("DELETE", "/images", {});
    check("Xoá ảnh: thân trống -> 0", r.status === 200 && r.json?.deleted === 0);
    fs.rmSync(bait);

    // ================== CHAT: AI XEM ẢNH ==================
    const [nJ, nP] = names3;
    fake.queue = ["post"];
    let c = await chat([{ role: "user", content: "Viết bài đăng Facebook", images: [nJ, nP] }]);
    let h = lastAi().history;
    check("Chat: stream xong (done)", c.status === 200 && c.events.some((e) => e.t === "done"), c.events.slice(-2));
    check(
      "Chat: AI nhận 2 ảnh đúng loại + đúng nội dung, chữ giữ nguyên",
      h.length === 1 && h[0].content === "Viết bài đăng Facebook" && S(h[0].images?.map((i) => [i.media_type, i.sha])) === S([["image/jpeg", sha(A[0])], ["image/png", sha(A[1])]]),
      h,
    );
    const sys = lastAi().system || "";
    check("Chat: lời dặn = lời dặn chung + cách viết bài Facebook + BÀI MẪU gốc", sys.startsWith(SYSTEM) && sys.includes("BÀI MẪU:") && sys.includes(fb.DEFAULT_TEMPLATE), sys.slice(-200));

    fake.queue = ["chat"];
    await chat([
      { role: "user", content: "Ảnh này?", images: ["../../lan-config.json", nJ, 5, null, "ABCDEFGH12.jpg"] },
      { role: "assistant", content: "Đẹp", images: [nP] },
      { role: "user", content: "Tiếp", images: [nP, "zzzzzzzz00.jpg"] },
    ]);
    h = lastAi().history;
    check("Chat: tên ảnh sai (../, không phải chuỗi, chữ hoa) bị bỏ", S(h[0].images?.map((i) => i.sha)) === S([sha(A[0])]) && h[0].content === "Ảnh này?", h[0]);
    check("Chat: câu trả lời (assistant) không mang ảnh", !h[1].images && h[1].content === "Đẹp", h[1]);
    check("Chat: ảnh đã bị xoá khỏi máy chủ -> ghi chú cho AI", h[2].images?.length === 1 && h[2].content === "Tiếp\n(1 ảnh gửi kèm đã bị xóa khỏi máy chủ)", h[2]);

    // Tối đa 12 ảnh gửi AI, ảnh mới nhất trước
    r = await api("POST", "/images", undefined, form(Array.from({ length: 10 }, (_, i) => jpg(10 + i, 200))));
    const ten = r.json.names;
    r = await api("POST", "/images", undefined, form(Array.from({ length: 5 }, (_, i) => jpg(30 + i, 200))));
    const five = r.json.names;
    fake.queue = ["chat"];
    await chat([
      { role: "user", content: "Cũ nhất", images: [nJ, nP] },
      { role: "assistant", content: "a" },
      { role: "user", content: "Giữa", images: ten },
      { role: "assistant", content: "b" },
      { role: "user", content: "Mới", images: five },
    ]);
    h = lastAi().history;
    check(
      "Chat: tối đa 12 ảnh (mới 5 + giữa 7), ảnh cũ bỏ kèm ghi chú",
      h[4].images?.length === 5 && h[4].content === "Mới" && h[2].images?.length === 7 && h[2].content === "Giữa\n(3 ảnh cũ không gửi lại để tiết kiệm)" && !h[0].images && h[0].content === "Cũ nhất\n(2 ảnh cũ không gửi lại để tiết kiệm)",
      h.map((m) => [m.content, m.images?.length]),
    );
    check("Chat: 7 ảnh giữa là 7 ảnh đầu, đúng thứ tự", S(h[2].images.map((i) => i.sha)) === S(ten.slice(0, 7).map((n) => sha(fs.readFileSync(path.join(IMG_DIR, n))))));
    fake.queue = ["chat"];
    await chat([{ role: "user", content: "11 ảnh", images: [...ten, nJ] }]);
    check("Chat: mỗi câu tối đa 10 ảnh", lastAi().history[0].images?.length === 10 && lastAi().history[0].content === "11 ảnh");
    fake.queue = ["chat"];
    await chat([{ role: "user", content: "Doanh thu hôm nay?" }]);
    check("Chat không ảnh: như cũ (không có trường images)", S(lastAi().history) === S([{ role: "user", content: "Doanh thu hôm nay?" }]));

    // ================== FANPAGE: ĐỌC / KẾT NỐI ==================
    r = await api("GET", "/fb");
    check(
      "GET /fb: chưa kết nối, mẫu = mẫu gốc",
      r.status === 200 && r.json.connected === false && r.json.template === fb.DEFAULT_TEMPLATE && r.json.default_template === fb.DEFAULT_TEMPLATE && r.json.custom_template === false && r.json.has_secret === false,
      r.json,
    );
    const bad = async (body, err, name) => {
      const x = await api("POST", "/fb/connect", body);
      check(name, x.status === 400 && x.json?.error === err, x.json);
    };
    await bad({}, "Dán mã truy cập (lấy ở Graph API Explorer) vào ô Mã truy cập.", "Kết nối: thiếu mã -> 400");
    await bad({ token: "EAAshort" }, "Mã truy cập không hợp lệ (dán thiếu hoặc có khoảng trắng).", "Kết nối: mã quá ngắn -> 400");
    await bad({ token: "EAA" + "x".repeat(20) + " " + "y".repeat(10) }, "Mã truy cập không hợp lệ (dán thiếu hoặc có khoảng trắng).", "Kết nối: mã có khoảng trắng -> 400");
    await bad({ token: USER_TOKEN, app_id: "abc123" }, "App ID chỉ gồm chữ số.", "Kết nối: App ID có chữ -> 400");
    await bad({ token: USER_TOKEN, app_id: APP_ID }, "Nhập App Secret (Khóa bí mật của ứng dụng) đi kèm App ID.", "Kết nối: App ID thiếu Secret -> 400");
    await bad({ token: USER_TOKEN, app_id: APP_ID, app_secret: "not-hex-secret!!!!!!!!" }, "App Secret không hợp lệ (chuỗi chữ số và a-f).", "Kết nối: Secret sai dạng -> 400");
    check("Kết nối: dữ liệu sai thì không gọi Facebook", G.calls.length === 0, G.calls);

    resetGraph();
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: "f".repeat(32) });
    check("Kết nối: sai App Secret -> báo 'App ID hoặc App Secret không đúng.'", r.status === 400 && r.json?.error === "App ID hoặc App Secret không đúng.", r.json);
    r = await api("POST", "/fb/connect", { token: "EAAexpired" + "e".repeat(30), app_id: APP_ID, app_secret: APP_SECRET });
    check("Kết nối: mã hết hạn -> báo hết hạn", r.status === 400 && /hết hạn/.test(r.json?.error), r.json);

    resetGraph();
    r = await api("POST", "/fb/connect", { token: ` ${USER_TOKEN} `, app_id: ` ${APP_ID} `, app_secret: APP_SECRET.toUpperCase() });
    const ex = graphCalls("exchange")[0];
    check(
      "Kết nối: đổi mã dài hạn đúng tham số (bỏ khoảng trắng đầu/cuối)",
      ex && ex.q.grant_type === "fb_exchange_token" && ex.q.client_id === APP_ID && ex.q.fb_exchange_token === USER_TOKEN,
      ex,
    );
    // Secret viết HOA: Facebook so khớp không phân biệt? -> ở fake: sai. Phần mềm giữ nguyên chữ người dùng nhập.
    check("Kết nối: Secret chữ HOA gửi nguyên văn (Facebook báo sai thì hiện lỗi)", r.status === 400 && r.json?.error === "App ID hoặc App Secret không đúng.", r.json);

    resetGraph();
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    const acc = graphCalls("accounts")[0];
    check("Kết nối: /me/accounts dùng mã DÀI HẠN + appsecret_proof đúng", acc?.q.access_token === LONG_TOKEN && acc.proof === "ok" && acc.q.fields.includes("tasks"), acc);
    check(
      "Kết nối: nhiều trang -> cho chọn (bỏ trang không có quyền đăng bài)",
      r.status === 200 && S(r.json.choose) === S([{ id: "111", name: PAGE["111"].name }, { id: "222", name: PAGE["222"].name }]),
      r.json,
    );
    check("Kết nối: danh sách chọn không lộ mã trang", !r.text.includes(PAGE["111"].token) && !r.text.includes(LONG_TOKEN));
    check("Kết nối: chưa chọn trang thì chưa lưu", !fakeConfig.ai.facebook?.page_id);
    r = await api("POST", "/fb/select", { page_id: "333" });
    check("Chọn trang không có trong danh sách -> 400", r.status === 400 && r.json?.error === "Không có Fanpage này trong danh sách.", r.json);
    const realNow = Date.now;
    Date.now = () => realNow() + 16 * 60000;
    r = await api("POST", "/fb/select", { page_id: "222" });
    Date.now = realNow;
    check("Chọn trang sau 15 phút -> 'Đã quá lâu'", r.status === 400 && r.json?.error === "Đã quá lâu, bấm Kết nối lại.", r.json);
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    r = await api("POST", "/fb/select", { page_id: "222" });
    check(
      "Chọn trang 222 -> lưu, mã dài hạn, không cảnh báo",
      r.status === 200 && r.json.connected && r.json.page_id === "222" && r.json.page_name === PAGE["222"].name && r.json.long_lived === true && r.json.has_secret === true && !r.json.warning && r.json.app_id === APP_ID,
      r.json,
    );
    let f = fakeConfig.ai.facebook || {};
    check(
      "Lưu cấu hình: mã trang + App Secret ở máy chủ (lan-config giả)",
      f.page_id === "222" && f.page_token === PAGE["222"].token && f.app_secret === APP_SECRET && f.app_id === APP_ID && f.long_lived === true && !Number.isNaN(Date.parse(f.connected_at)),
      f,
    );
    check("Ghi file cấu hình giả (không phải lan-config thật)", lastWrite().ai?.facebook?.page_token === PAGE["222"].token && aiWrites.every((w) => w.path.startsWith(path.join(OUT, "fake"))));
    r = await api("POST", "/fb/select", { page_id: "111" });
    check("Chọn lần 2 (danh sách đã dùng) -> 'Đã quá lâu'", r.status === 400 && r.json?.error === "Đã quá lâu, bấm Kết nối lại.", r.json);
    const leak = (t) => [APP_SECRET, PAGE["222"].token, PAGE["111"].token, LONG_TOKEN, USER_TOKEN].filter((s) => t.includes(s));
    r = await api("GET", "/fb");
    check("GET /fb: không lộ mã / Secret", r.status === 200 && r.json.connected && leak(r.text).length === 0 && !("page_token" in r.json) && !("app_secret" in r.json), leak(r.text));
    r = await api("GET", "/config");
    check("GET /config (cài đặt AI): không lộ mã / Secret Facebook", r.status === 200 && leak(r.text).length === 0 && !r.text.includes("facebook"), r.text.slice(0, 300));

    // Lưu cài đặt AI / cộng chi phí không làm mất Fanpage
    r = await api("PUT", "/config", { primary: "claude", failover: false });
    check("PUT /config: kết nối Fanpage vẫn còn", r.status === 200 && fakeConfig.ai.facebook?.page_token === PAGE["222"].token && fakeConfig.ai.failover === false, fakeConfig.ai.facebook);
    await api("PUT", "/config", { failover: true });

    // Kết nối lại cùng App ID, không nhập lại Secret -> dùng Secret đã lưu
    resetGraph();
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID });
    check("Kết nối lại cùng App ID, để trống Secret -> dùng Secret đã lưu", r.status === 200 && graphCalls("exchange")[0]?.q.client_secret === APP_SECRET && Array.isArray(r.json.choose), [r.json, graphCalls("exchange")[0]?.q]);
    resetGraph();
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: "9999999999" });
    check("Đổi App ID khác mà không nhập Secret -> 400 (không dùng Secret cũ)", r.status === 400 && r.json?.error === "Nhập App Secret (Khóa bí mật của ứng dụng) đi kèm App ID." && G.calls.length === 0, r.json);

    // Chỉ 1 trang -> lưu luôn
    resetGraph();
    G.pages = ["111", "333"];
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    check("1 trang đăng được -> lưu luôn trang đó", r.status === 200 && r.json.connected && r.json.page_id === "111" && fakeConfig.ai.facebook.page_token === PAGE["111"].token, r.json);
    // Không có trang nào
    resetGraph();
    G.pages = ["333"];
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    check("Không có trang đăng được -> báo chọn đúng Fanpage + quyền", r.status === 400 && r.json?.error.startsWith("Không thấy Fanpage nào đăng được bài.") && fakeConfig.ai.facebook.page_id === "111", r.json);
    // Sai appsecret_proof (Facebook báo lỗi 100): báo App Secret, không đi nhầm sang nhánh "mã của Fanpage"
    resetGraph();
    G.mode = "badproof";
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    check("Sai appsecret_proof -> 'App Secret không khớp...', không gọi /me", r.status === 400 && r.json?.error.startsWith("App Secret không khớp") && graphCalls("me").length === 0, [r.json, G.calls.map((x) => x.ep)]);
    // Mạng lỗi / Facebook trả HTML
    resetGraph();
    G.mode = "drop";
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    check("Mất kết nối tới Facebook -> báo kiểm tra Internet", r.status === 400 && r.json?.error === "Không kết nối được tới Facebook (kiểm tra Internet của máy chủ).", r.json);
    resetGraph();
    G.mode = "html";
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    check("Facebook trả trang lỗi HTML 502 -> 'Facebook báo lỗi: HTTP 502'", r.status === 400 && r.json?.error === "Facebook báo lỗi: HTTP 502", r.json);

    // Dán thẳng mã Fanpage (không App ID/Secret) -> /me/accounts lỗi 100 -> /me
    resetGraph();
    await api("POST", "/fb/disconnect", {});
    check("Ngắt kết nối: chỉ giữ App ID, xoá mã + Secret", S(fakeConfig.ai.facebook) === S({ app_id: APP_ID }), fakeConfig.ai.facebook);
    r = await api("POST", "/fb/connect", { token: PAGE["111"].token, app_id: "" });
    check(
      "Dán mã Fanpage, không App ID -> nhận trang qua /me, cảnh báo mã ngắn hạn",
      r.status === 200 && r.json.connected && r.json.page_id === "111" && r.json.long_lived === false && /vài giờ/.test(r.json.warning || "") && S(G.calls.map((x) => x.ep)) === S(["accounts", "me"]) && G.calls.every((x) => x.proof === "none"),
      [r.json, G.calls],
    );
    f = fakeConfig.ai.facebook;
    check("Không App ID: không lưu App ID / Secret", f.page_token === PAGE["111"].token && !f.app_id && !f.app_secret && f.long_lived === false, f);

    // Kết nối lại có App ID + Secret (để đăng bài có appsecret_proof)
    resetGraph();
    G.pages = ["111"];
    r = await api("POST", "/fb/connect", { token: USER_TOKEN, app_id: APP_ID, app_secret: APP_SECRET });
    check("Kết nối lại trang 111 (dài hạn)", r.status === 200 && r.json.page_id === "111" && r.json.long_lived === true, r.json);

    // ================== MẪU BÀI ĐĂNG ==================
    // Nhiều mẫu tự thêm
    r = await api("PUT", "/fb/templates", { templates: [{ id: "m1", name: " Laptop ", text: "  BÀI LAPTOP  " }], use: "m1" });
    check("Thêm mẫu + chọn dùng", r.status === 200 && r.json.use === "m1" && r.json.extra_templates[0].name === "Laptop" && r.json.extra_templates[0].text === "BÀI LAPTOP", r.json);
    check("AI dùng đúng mẫu đã chọn", fb.pickTemplate(fakeConfig.ai) === "BÀI LAPTOP");
    r = await api("PUT", "/fb/templates", { templates: [{ id: "m1", name: "Trống", text: " " }] });
    check("Mẫu trống: từ chối, giữ danh sách cũ", r.status === 400 && fakeConfig.ai.fb_extra_templates[0].text === "BÀI LAPTOP", r.json);
    const conf = { fb_template: "CHÍNH", fb_extra_templates: fakeConfig.ai.fb_extra_templates, fb_use: "random" };
    const first = [{ role: "user", content: "viết bài" }];
    const got = fb.pickTemplate(conf, first);
    check("Ngẫu nhiên: hỏi tiếp trong cùng cuộc không đổi mẫu", [...Array(20)].every(() => fb.pickTemplate(conf, [...first, {}, {}]) === got));
    check("Ngẫu nhiên: cuộc mới có lúc ra mẫu khác", new Set([...Array(60)].map(() => fb.pickTemplate(conf, first))).size === 2);
    r = await api("PUT", "/fb/templates", { templates: fakeConfig.ai.fb_extra_templates, use: "auto" });
    const prompt = fb.templatePrompt({ ...conf, fb_use: "auto" }, first);
    check("AI tự chọn: gửi đủ các mẫu kèm tên", r.json.use === "auto" && /BÀI MẪU "Mẫu chính":\n"""\nCHÍNH/.test(prompt) && /BÀI MẪU "Laptop":\n"""\nBÀI LAPTOP/.test(prompt) && /Tự chọn MỘT mẫu/.test(prompt), prompt);
    check("Chỉ có mẫu chính mà chọn tự động -> lời dặn như thường", fb.templatePrompt({ fb_template: "CHÍNH", fb_extra_templates: [], fb_use: "auto" }, first) === fb.fbPrompt("CHÍNH"));
    r = await api("PUT", "/fb/templates", { templates: [], use: "m1" });
    check("Xóa hết mẫu thêm -> về mẫu chính", r.status === 200 && r.json.use === "main" && r.json.extra_templates.length === 0, r.json);
    r = await api("PUT", "/fb/template", {});
    check("Lưu mẫu: thiếu nội dung -> 400", r.status === 400 && r.json?.error === "Thiếu nội dung mẫu.");
    r = await api("PUT", "/fb/template", { template: "x".repeat(6001) });
    check("Lưu mẫu: > 6000 ký tự -> 400", r.status === 400 && r.json?.error === "Mẫu quá dài (tối đa 6000 ký tự).");
    const MY = "🎯 MẪU RIÊNG: {tên máy}\r\n- Giá: {giá}\r\n🏪 MÁY TÍNH QUỐC VƯỢNG – NINH BÌNH";
    r = await api("PUT", "/fb/template", { template: `  ${MY}  ` });
    check("Lưu mẫu riêng: bỏ \\r và khoảng trắng đầu/cuối", r.status === 200 && r.json.custom_template === true && r.json.template === MY.replace(/\r\n/g, "\n") && fakeConfig.ai.fb_template === MY.replace(/\r\n/g, "\n"), r.json);
    fake.queue = ["chat"];
    await chat([{ role: "user", content: "Viết bài" }]);
    check("Chat dùng mẫu riêng (không còn mẫu gốc)", lastAi().system.includes(MY.replace(/\r\n/g, "\n")) && !lastAi().system.includes(fb.DEFAULT_TEMPLATE));
    check("Chat (cộng chi phí) không làm mất mẫu + Fanpage", fakeConfig.ai.fb_template === MY.replace(/\r\n/g, "\n") && fakeConfig.ai.facebook.page_token === PAGE["111"].token && fakeConfig.ai.claude.spent_usd > 0);
    r = await api("PUT", "/fb/template", { template: fb.DEFAULT_TEMPLATE });
    check("Lưu đúng mẫu gốc -> coi như dùng mẫu gốc (lưu chuỗi rỗng)", r.status === 200 && r.json.custom_template === false && fakeConfig.ai.fb_template === "" && r.json.template === fb.DEFAULT_TEMPLATE);
    await api("PUT", "/fb/template", { template: MY });
    r = await api("PUT", "/fb/template", { template: "   " });
    check("Lưu mẫu trống -> về mẫu gốc", r.status === 200 && r.json.custom_template === false && fakeConfig.ai.fb_template === "");

    // ================== ĐĂNG BÀI ==================
    const MSG = "🔥 PC GAMING – GIÁ 15,9 TRIỆU 🔥\r\n- CPU: i5 12400F\r\n#MayTinhQuocVuong";
    const postBad = async (body, err, name) => {
      const x = await api("POST", "/fb/post", body);
      check(name, x.status === 400 && x.json?.error === err, x.json);
    };
    resetGraph();
    await postBad({ message: "   " }, "Bài đăng đang trống.", "Đăng: bài trống -> 400");
    await postBad({ message: "x".repeat(60001) }, "Bài đăng quá dài.", "Đăng: > 60000 ký tự -> 400");
    await postBad({ message: MSG, images: [...ten, nJ] }, "Mỗi bài đăng tối đa 10 ảnh.", "Đăng: 11 ảnh -> 400");
    await postBad({ message: MSG, images: ["../../lan-config.json"] }, "Tên ảnh không hợp lệ.", "Đăng: tên ảnh ../ -> 400");
    await postBad({ message: MSG, images: [nJ, "zzzzzzzz00.jpg"] }, "1 ảnh không còn trên máy chủ. Bỏ ảnh đó (bấm vào ảnh) rồi đăng lại.", "Đăng: ảnh đã xoá -> 400, nói rõ cách xử lý");
    check("Đăng: dữ liệu sai thì không gọi Facebook", G.calls.length === 0, G.calls);

    resetGraph();
    r = await api("POST", "/fb/post", { message: MSG, images: [nJ, nP] });
    const ph = graphCalls("photo");
    const feed = graphCalls("feed")[0];
    check("Đăng 2 ảnh -> trả id + link bài + tên trang", r.status === 200 && r.json.id === "111_77002" && r.json.url === "https://www.facebook.com/111_77002" && r.json.page_name === PAGE["111"].name, r.json);
    check(
      "Ảnh tải lên trang 111, published=false, mã trang + appsecret_proof đúng",
      ph.length === 2 && ph.every((p) => p.page === "111" && p.body.published === "false" && p.body.access_token === PAGE["111"].token && p.proof === "ok" && p.nfiles === 1 && p.file.field === "source"),
      ph,
    );
    check("Ảnh gửi đúng nội dung + loại (jpg, png), đúng thứ tự", S(ph.map((p) => [p.file.sha, p.file.type])) === S([[sha(A[0]), "image/jpeg"], [sha(A[1]), "image/png"]]), ph.map((p) => p.file));
    check(
      "Bài đăng: chữ (bỏ \\r), attached_media đúng id ảnh, appsecret_proof đúng",
      feed && feed.page === "111" && feed.message === MSG.replace(/\r\n/g, "\n") && S(feed.media) === S([["attached_media[0]", '{"media_fbid":"90001"}'], ["attached_media[1]", '{"media_fbid":"90002"}']]) && feed.proof === "ok",
      feed,
    );
    resetGraph();
    r = await api("POST", "/fb/post", { message: "Chỉ chữ thôi" });
    check("Đăng không ảnh -> chỉ gọi /feed, không có attached_media", r.status === 200 && S(G.calls.map((x) => x.ep)) === S(["feed"]) && graphCalls("feed")[0].media.length === 0, G.calls);
    // Bài dài tiếng Việt (vượt 100kb mặc định của express.json)
    resetGraph();
    const LONGMSG = "Ưu đãi: ừ ặ ộ ẫ ở ữ ỗ ẽ ỹ ợ ệ ồ ".repeat(2500).slice(0, 59000); // > 100kb khi gửi
    r = await api("POST", "/fb/post", { message: LONGMSG });
    check(`Đăng bài dài ${LONGMSG.length} ký tự tiếng Việt (${Buffer.byteLength(LONGMSG)} byte) -> được`, Buffer.byteLength(LONGMSG) > 102400 && r.status === 200 && graphCalls("feed")[0]?.message === LONGMSG.trim(), [r.status, r.text.slice(0, 200)]);

    // Lỗi Facebook khi đăng
    for (const [mode, kind, re] of [
      ["token", "token", /mật khẩu Facebook vừa đổi/],
      ["perm", "perm", /pages_manage_posts/],
      ["rate", "rate", /giới hạn/],
      ["spam", "spam", /nghi spam/],
      ["drop", "network", /kiểm tra Internet/],
    ]) {
      resetGraph();
      G.mode = mode;
      r = await api("POST", "/fb/post", { message: MSG, images: [nJ] });
      check(`Đăng lỗi '${mode}' -> 400 kind=${kind}, lời báo dễ hiểu`, r.status === 400 && r.json?.kind === kind && re.test(r.json?.error), r.json);
    }
    resetGraph();
    G.mode = "photofail";
    r = await api("POST", "/fb/post", { message: MSG, images: [nJ, nP] });
    check("Ảnh thứ 2 lỗi -> dừng, không tạo bài (không gọi /feed)", r.status === 400 && graphCalls("feed").length === 0 && /Missing or invalid image/.test(r.json?.error), [r.json, G.calls.map((x) => x.ep)]);

    // Khoá: đang đăng thì bài khác chờ
    resetGraph();
    G.delay = 700;
    const both = await Promise.all([api("POST", "/fb/post", { message: "Bài A", images: [nJ] }), (async () => (await sleep(150), api("POST", "/fb/post", { message: "Bài B" })))()]);
    check("Đang đăng bài A -> bài B báo 409 'Đang đăng một bài khác'", both[0].status === 200 && both[1].status === 409 && /Đang đăng một bài khác/.test(both[1].json?.error), both.map((x) => [x.status, x.json]));
    G.delay = 0;
    r = await api("POST", "/fb/post", { message: "Bài C" });
    check("Đăng xong thì mở khoá (bài sau đăng được)", r.status === 200, r.json);
    resetGraph();
    G.mode = "perm";
    await api("POST", "/fb/post", { message: "Bài lỗi" });
    G.mode = "ok";
    r = await api("POST", "/fb/post", { message: "Bài sau lỗi" });
    check("Đăng lỗi cũng mở khoá", r.status === 200, r.json);

    // Ngắt kết nối -> không đăng được
    await api("POST", "/fb/disconnect", {});
    resetGraph();
    r = await api("POST", "/fb/post", { message: MSG });
    check("Chưa kết nối -> 400 hướng dẫn bấm nút Fanpage", r.status === 400 && /Chưa kết nối Fanpage/.test(r.json?.error) && G.calls.length === 0, r.json);
    r = await api("GET", "/fb");
    check("Sau ngắt: GET /fb chưa kết nối, còn App ID", r.json.connected === false && r.json.app_id === APP_ID && r.json.has_secret === false);

    // ================== GIAO DIỆN ==================
    if (!NO_UI) {
      // Dọn: bắt đầu từ chưa kết nối, mẫu gốc, thư mục ảnh trống
      fakeConfig.ai.facebook = {};
      fakeConfig.ai.fb_template = "";
      for (const n of fs.readdirSync(IMG_DIR)) fs.rmSync(path.join(IMG_DIR, n));
      resetGraph();
      fake.calls.length = 0;
      console.log("--- Giao diện (Electron) ---");
      const electron = require(path.join(ROOT, "node_modules", "electron"));
      const uiCode = await new Promise((resolve) => {
        const child = spawn(electron, [path.join(__dirname, "fbpost-electron.js")], {
          env: { ...process.env, QV_PORT: String(server.address().port), QV_OUT: OUT, QV_SRC: path.join(ROOT, "src"), ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
          stdio: ["ignore", "inherit", "inherit"],
        });
        const timer = setTimeout(() => child.kill(), 420000);
        child.on("exit", (c2) => {
          clearTimeout(timer);
          resolve(c2 ?? 1);
        });
      });
      check("Giao diện: tất cả PASS", uiCode === 0, uiCode);
    }

    check("lan-config.json THẬT không bị đổi", fs.readFileSync(REAL_CONFIG, "utf8") === realConfigBefore);
    const realUploadsAfter = fs.existsSync(REAL_UPLOADS) ? fs.readdirSync(REAL_UPLOADS).sort().join("|") : null;
    check("uploads/ai-posts THẬT không bị đụng", realUploadsAfter === realUploadsBefore, [realUploadsBefore, realUploadsAfter]);
    const fail = results.filter((x) => !x.ok).length;
    console.log(`\nMÁY CHỦ + TỔNG: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
    code = fail ? 1 : 0;
  } catch (e) {
    console.error(e);
  } finally {
    server?.close();
    server?.closeAllConnections?.();
    graphSrv?.close();
    graphSrv?.closeAllConnections?.();
    await pool?.end().catch(() => {});
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
      await admin.end();
    }
    for (const f of fs.readdirSync(OUT)) if (f.startsWith("fake-lan-config")) fs.rmSync(path.join(OUT, f));
    fs.rmSync(path.join(OUT, "fake"), { recursive: true, force: true });
    fs.rmSync(IMG_DIR, { recursive: true, force: true });
    console.log("Đã xoá database tạm + file cấu hình giả + ảnh tạm");
    process.exit(code);
  }
})();
