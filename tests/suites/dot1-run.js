// Test đợt 1: chống gửi 2 lần (middlewares/dedupe.js), báo lỗi Telegram (services/error-report.js, Telegram giả),
// 2 máy thanh toán cùng lúc (mã phiếu thu sổ quỹ), ảnh /uploads cần mã (requireUploadAuth), tải ảnh bảo hành sai mã phiếu.
// - Database tạm qv_sync_dot1_tmp (tạo bằng syncSchema, xoá khi xong). Không đụng database / máy chủ thật, không gửi Telegram thật.
// node dot1-run.js <rootDir>
const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");

const ROOT = process.argv[2];
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_dot1_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null;

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cfg = require("../lib/test-db").config();
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const SECRET_KEY = "PCKEY-bimat-9f8e7d6c";
const MOBILE_PIN = "246810";
const conf = {
  server: { api_port: 0 },
  mysql: { ...cfg, database: DB }, // mật khẩu giả đặt sau khi tạo database (để thử che bí mật)
  auth: { pc_key: SECRET_KEY, mobile_pin: MOBILE_PIN },
  telegram: { token: "1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", chat_id: "-100", enabled: true, send_4xx: true },
};
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => conf,
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", fakeDb);
// Telegram giả: ghi lại tin thay vì gửi
const sent = [];
stub("services/telegram.js", {
  send: (t) => sent.push(String(t)),
  conf: () => ({ ...conf.telegram }),
  ready: () => true,
});

const results = [];
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info).slice(0, 800)}` : ""}`);
}
function call(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const rq = http.request(
      { host: "127.0.0.1", port, path: p, method, headers: data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {} },
      (res) => {
        let s = "";
        res.on("data", (c) => (s += c));
        res.on("end", () => {
          let d = {};
          try {
            d = s ? JSON.parse(s) : {};
          } catch {
            d = { raw: s };
          }
          resolve({ status: res.statusCode, data: d, replayed: res.headers["x-qv-replayed"] === "1" });
        });
      },
    );
    rq.on("error", reject);
    if (data) rq.write(data);
    rq.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const product = (sku, name = "RAM DDR4 16GB") => ({ sku, name, category: "RAM", retailPrice: "950000", stock: 3 });
const cartOf = (sku = "SP-1") => [{ sku, name: "Chuột", qty: 1, price: 100000 }];

async function dedupeTests(port) {
  console.log("--- Chống gửi 2 lần ---");
  const before = sent.length; // (lỗi trùng SKU thật ở dưới đã được báo ở phần báo lỗi -> bị gom, không gửi thêm)
  // Bấm đúp: 2 yêu cầu giống hệt gửi cùng lúc
  const [a, b] = await Promise.all([call(port, "POST", "/api/products", product("KH-DUP-1")), call(port, "POST", "/api/products", product("KH-DUP-1"))]);
  const [[{ n }]] = await pool.query("SELECT COUNT(*) n FROM products WHERE sku = 'KH-DUP-1'");
  check("bấm đúp thêm sản phẩm: cả 2 lần đều báo thành công", a.status === 200 && b.status === 200, { a, b });
  check("bấm đúp thêm sản phẩm: chỉ 1 dòng trong database", n === 1, n);
  check("lần thứ 2 là trả lại kết quả lần đầu (X-QV-Replayed)", a.replayed !== b.replayed, { a: a.replayed, b: b.replayed });
  check("bấm đúp không gửi báo lỗi Telegram", sent.length === before, sent.slice(before));
  // Gửi lại sau 1 giây (mạng chậm bấm lại)
  const c = await call(port, "POST", "/api/products", product("KH-DUP-1"));
  check("gửi lại trong 10 giây: trả kết quả cũ, không báo lỗi trùng", c.status === 200 && c.replayed, c);
  // Sản phẩm khác (nội dung khác) không bị chặn
  const d = await call(port, "POST", "/api/products", product("KH-DUP-2"));
  check("sản phẩm khác vẫn thêm bình thường", d.status === 200 && !d.replayed, d);
  // Trùng SKU thật (nội dung khác) -> vẫn báo lỗi
  const e = await call(port, "POST", "/api/products", product("KH-DUP-1", "Tên khác"));
  check("trùng SKU thật với sản phẩm khác: vẫn báo lỗi 400", e.status === 400 && /trùng/.test(e.data.error || ""), e);
  // Lần trước lỗi -> lần sau chạy lại thật (không trả lỗi cũ)
  await pool.query("DELETE FROM products WHERE sku = 'KH-DUP-1'");
  const f = await call(port, "POST", "/api/products", product("KH-DUP-1", "Tên khác"));
  check("lần trước lỗi thì lần sau chạy lại bình thường", f.status === 200 && !f.replayed, f);

  // Thanh toán bấm đúp: 1 hóa đơn, trừ kho 1 lần
  const body = { customer: { cusName: "", cusPhone: "" }, totals: { subTotal: 100000, finalTotal: 100000, paymentMethod: "Tiền mặt" }, cart: cartOf() };
  const [x, y] = await Promise.all([call(port, "POST", "/api/checkout", body), call(port, "POST", "/api/checkout", body)]);
  const [[inv]] = await pool.query("SELECT COUNT(*) n FROM invoices");
  const [[st]] = await pool.query("SELECT stock FROM products WHERE sku = 'SP-1'");
  check("bấm đúp thanh toán: cả 2 báo thành công, cùng số hóa đơn", x.status === 200 && y.status === 200 && x.data.invoiceId === y.data.invoiceId, { x, y });
  check("bấm đúp thanh toán: chỉ 1 hóa đơn, trừ kho 1 lần", inv.n === 1 && st.stock === 29, { inv, st });

  // Sửa 1 ô (PUT) không bị chặn
  const [[p]] = await pool.query("SELECT id FROM products WHERE sku = 'KH-DUP-2'");
  const g1 = await call(port, "PUT", `/api/products/${p.id}/field`, { field: "name", value: "Tên A" });
  const g2 = await call(port, "PUT", `/api/products/${p.id}/field`, { field: "name", value: "Tên A" });
  check("sửa 1 ô 2 lần: không dùng chống gửi 2 lần", !g1.replayed && !g2.replayed, { g1, g2 });
}

async function phoneTests(port) {
  console.log("--- Khách có tên, không SĐT (không tự cấp số) ---");
  const pay = (cus, paymentMethod = "Tiền mặt", amountPaid) =>
    call(port, "POST", "/api/checkout", {
      customer: cus,
      totals: { subTotal: 100000, finalTotal: 100000, paymentMethod, ...(amountPaid !== undefined ? { amountPaid } : {}) },
      cart: cartOf(),
    });
  let r = await pay({ cusName: "Anh Lẻ", cusPhone: "", cusType: "Khách lẻ" });
  let [[c]] = await pool.query("SELECT customer_code, name, phone FROM customers WHERE id = ?", [r.data.customerId]);
  check("khách lẻ trả đủ, có tên không SĐT: hồ sơ riêng (không gộp Khách lẻ), SĐT trống", r.status === 200 && c.customer_code !== "KH-LE" && c.name === "Anh Lẻ" && !c.phone, { r, c });
  const firstId = r.data.customerId;
  r = await pay({ cusName: "  anh lẻ ", cusPhone: "", cusType: "Khách lẻ" });
  check("bán lần 2 cùng tên (khác hoa thường, dấu cách): dùng lại hồ sơ cũ", r.status === 200 && r.data.customerId === firstId, { r, firstId });
  r = await pay({ cusName: "", cusPhone: "", cusType: "Khách lẻ" });
  [[c]] = await pool.query("SELECT customer_code FROM customers WHERE id = ?", [r.data.customerId]);
  check("không nhập tên: vào hồ sơ chung Khách lẻ", r.status === 200 && c.customer_code === "KH-LE", { r, c });
  r = await pay({ cusName: "Khách lẻ", cusPhone: "", cusType: "Khách lẻ" });
  [[c]] = await pool.query("SELECT customer_code FROM customers WHERE id = ?", [r.data.customerId]);
  check("tên đúng là 'Khách lẻ': vào hồ sơ chung", c.customer_code === "KH-LE", c);
  r = await pay({ cusName: "Anh Thợ", cusPhone: "", cusType: "Thợ" });
  [[c]] = await pool.query("SELECT name, phone FROM customers WHERE id = ?", [r.data.customerId]);
  check("khách thợ không SĐT: hồ sơ riêng, SĐT để trống", r.status === 200 && c.name === "Anh Thợ" && !c.phone, { r, c });
  r = await pay({ cusName: "Chị Nợ", cusPhone: "", cusType: "Khách lẻ" }, "Ghi nợ", 0);
  [[c]] = await pool.query("SELECT name, phone FROM customers WHERE id = ?", [r.data.customerId]);
  check("khách lẻ ghi nợ không SĐT: hồ sơ riêng, SĐT để trống", r.status === 200 && c.name === "Chị Nợ" && !c.phone, { r, c });
  // 2 máy thanh toán cùng lúc (trước đây 1 máy lỗi trùng mã phiếu thu sổ quỹ)
  const [m1, m2] = await Promise.all([pay({ cusName: "Thợ 1", cusPhone: "", cusType: "Thợ" }), pay({ cusName: "Thợ 2", cusPhone: "", cusType: "Thợ" })]);
  const [codes] = await pool.query("SELECT code FROM cash_entries WHERE ref_type = 'invoice' AND ref_id IN (?, ?)", [m1.data.invoiceId || 0, m2.data.invoiceId || 0]);
  check("2 máy thanh toán cùng lúc: cả 2 thành công, 2 mã phiếu thu khác nhau", m1.status === 200 && m2.status === 200 && codes.length === 2 && codes[0].code !== codes[1].code, { m1: m1.data, m2: m2.data, codes });
}

async function reportTests(port) {
  console.log("--- Báo lỗi Telegram (giả) ---");
  sent.length = 0;
  await call(port, "POST", "/api/products", product("SP-1", "Trùng mã"));
  await sleep(50);
  const t = sent[0] || "";
  check("lỗi trùng SKU: gửi 1 tin", sent.length === 1, sent);
  check("tin có tên chức năng, máy, đường dẫn, mã lỗi", /LỖI – Thêm \/ thao tác sản phẩm/.test(t) && /Máy: Máy chủ/.test(t) && /POST \/api\/products → 400/.test(t), t);
  check("tin có câu lỗi trên app + lỗi gốc MySQL (Duplicate entry)", /Báo trên app: .*trùng/.test(t) && /Duplicate entry/.test(t), t);
  await call(port, "POST", "/api/products", product("SP-1", "Trùng mã lần 2"));
  await call(port, "POST", "/api/products", product("SP-1", "Trùng mã lần 3"));
  await sleep(50);
  check("cùng lỗi lặp lại: không gửi thêm tin (gom lại)", sent.length === 1, sent.length);

  sent.length = 0;
  await call(port, "GET", "/t/secret");
  await sleep(50);
  check("lỗi máy chủ 500: tin '❌ LỖI MÁY CHỦ'", /❌ LỖI MÁY CHỦ/.test(sent[0] || ""), sent);
  check("không lộ mã kết nối / PIN / mật khẩu MySQL / token", sent.length && !sent.some((s) => s.includes(SECRET_KEY) || s.includes(MOBILE_PIN) || s.includes("matkhau-mysql-xyz") || s.includes(conf.telegram.token)), sent);

  sent.length = 0;
  await call(port, "GET", "/api/khong-co");
  await call(port, "GET", "/t/unauth");
  await sleep(50);
  check("401 (chưa nhập mã) không gửi; 404 vẫn gửi", sent.length === 1 && /404/.test(sent[0]), sent);

  sent.length = 0;
  console.error("[Video mẫu] Error: EPERM, Permission denied 'p1-s2.part.mp4'");
  check("lỗi việc nền (console.error ngoài yêu cầu): gửi 'LỖI NỀN'", sent.length === 1 && /LỖI NỀN/.test(sent[0]) && /EPERM/.test(sent[0]), sent);

  sent.length = 0;
  conf.telegram.send_4xx = false;
  await call(port, "POST", "/api/products", product("SP-1", "Trùng mã tắt 4xx"));
  await call(port, "GET", "/t/boom");
  await sleep(50);
  conf.telegram.send_4xx = true;
  check("tắt 'lỗi nhẹ': không gửi 4xx, vẫn gửi 5xx", sent.length === 1 && /LỖI MÁY CHỦ/.test(sent[0]), sent);
}

async function uploadAuthTests() {
  console.log("--- Ảnh /uploads cần mã ---");
  const { requireUploadAuth } = require(path.join(BACKEND, "middlewares", "auth.js"));
  const devices = require(path.join(BACKEND, "services", "devices.js"));
  const phone = await devices.loginMobile({ uid: "phone-test-0001", ip: "192.168.250.80", ua: "Mozilla/5.0 (iPhone)" });
  const pcToken = `d1.${"ab".repeat(32)}`;
  await devices.register({ uid: "pc-test-0001", token: pcToken, name: "Quầy test", ip: "192.168.250.81", sharedKey: SECRET_KEY });
  const run = async (ip, p, { header = "", q = "" } = {}) => {
    let out = "next";
    const res = { locals: {}, status: (s) => ({ send: () => (out = s) }) };
    await requireUploadAuth({ socket: { remoteAddress: ip }, get: (h) => (h.toLowerCase() === "x-qv-auth" ? header : ""), query: q ? { qv_auth: q } : {}, path: p }, res, () => {});
    return out;
  };
  const LAN = "192.168.250.77";
  check("máy khác không có mã: 401", (await run(LAN, "/warranties/a.jpg")) === 401);
  check("máy khác sai mã: 401", (await run(LAN, "/warranties/a.jpg", { q: "sai" })) === 401);
  check("mã chung qua ?qv_auth=: xem được (máy chưa cập nhật)", (await run(LAN, "/warranties/a.jpg", { q: SECRET_KEY })) === "next");
  check("mã riêng của máy qua header: xem được", (await run(LAN, "/ai-posts/b.jpg", { header: pcToken })) === "next");
  check("điện thoại: xem được ảnh bảo hành", (await run(LAN, "/warranties/a.jpg", { q: phone.token })) === "next");
  check("điện thoại: không xem được ảnh AI (403)", (await run(LAN, "/ai-posts/b.jpg", { q: phone.token })) === 403);
  check("chính máy chủ: không cần mã", (await run("127.0.0.1", "/warranties/a.jpg")) === "next");
}

const imgs = (v) => (typeof v === "string" ? JSON.parse(v) : v || []);
async function warrantyUploadTests(port, tmpDir) {
  console.log("--- Tải ảnh bảo hành ---");
  await pool.query("INSERT INTO warranties (ticket_code, customer_name, customer_phone, product_name, image_urls) VALUES ('BH-T1', 'Khách', '0900000000', 'Laptop', '[]')");
  const up = async (ticket) => {
    const file = path.join(tmpDir, `anh-${ticket}-${Date.now()}.jpg`);
    fs.writeFileSync(file, "x");
    const r = await call(port, "POST", "/t/upload", { ticket_code: ticket, file });
    return { r, file };
  };
  let { r, file } = await up("BH-KHONG-CO");
  check("mã phiếu không có: báo lỗi 404 (trước đây báo thành công)", r.status === 404 && /Không tìm thấy phiếu/.test(r.data.error || ""), r);
  check("mã phiếu không có: xóa ảnh vừa lưu", !fs.existsSync(file));
  ({ r, file } = await up("BH-T1"));
  const [[w]] = await pool.query("SELECT image_urls FROM warranties WHERE ticket_code = 'BH-T1'");
  check("mã phiếu đúng: lưu ảnh vào phiếu", r.status === 200 && imgs(w.image_urls).includes(path.basename(file)) && fs.existsSync(file), { r, w });
  const many = await Promise.all([1, 2, 3, 4].map(() => up("BH-T1")));
  const [[w2]] = await pool.query("SELECT image_urls FROM warranties WHERE ticket_code = 'BH-T1'");
  check("4 ảnh tải lên cùng lúc: không mất ảnh nào", many.every((x) => x.r.status === 200) && imgs(w2.image_urls).length === 5, w2);
}

function sourceChecks() {
  console.log("--- server.js ---");
  const s = fs.readFileSync(path.join(BACKEND, "server.js"), "utf8");
  check("/api/config chỉ chạy trên máy chủ", /app\.post\("\/api\/config"[\s\S]{0,200}isLoopback\(req\.socket\.remoteAddress\)/.test(s));
  check("/uploads có requireUploadAuth", /app\.use\("\/uploads", requireUploadAuth,/.test(s));
  check("báo lỗi + chống gửi 2 lần gắn vào /api", s.includes('app.use("/api", errorReport.track)') && s.includes('app.use("/api", dedupe)'));
  check("thứ tự: track trước xác thực, dedupe sau xác thực", s.indexOf("errorReport.track") < s.indexOf('app.use("/api", requireApiAuth)') && s.indexOf('app.use("/api", requireApiAuth)') < s.indexOf('app.use("/api", dedupe)'));
}

(async () => {
  let server;
  let code = 1;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qv-dot1-"));
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const log = console.log;
    console.log = () => {};
    try {
      await require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js")).syncSchema({ apply: true, db: DB, noBackup: true });
    } finally {
      console.log = log;
    }
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });
    conf.mysql.password = "matkhau-mysql-xyz";
    await pool.query("INSERT INTO products (sku, name, category, stock, cost_price, retail_price) VALUES ('SP-1', 'Chuột', 'Chuột', 30, 50000, 100000)");

    const report = require(path.join(BACKEND, "services", "error-report.js"));
    report.init();
    const { dedupe } = require(path.join(BACKEND, "middlewares", "dedupe.js"));
    const warrantyCtrl = require(path.join(BACKEND, "controllers", "warranty.ctrl.js"));
    const app = express();
    app.use(express.json());
    app.use("/api", report.track);
    app.use("/t", report.track);
    app.get("/t/unauth", (req, res) => res.status(401).json({ error: "Chưa xác thực" }));
    app.use("/api", dedupe);
    app.get("/t/secret", (req, res) => {
      console.error(`Lỗi kết nối: key=${SECRET_KEY} pin=${MOBILE_PIN} pass=matkhau-mysql-xyz token=${conf.telegram.token}`);
      res.status(500).json({ error: `Hỏng ${SECRET_KEY}` });
    });
    app.get("/t/boom", (req, res) => res.status(500).json({ error: "Hỏng khác" }));
    app.post("/t/upload", (req, res, next) => {
      req.file = { filename: path.basename(req.body.file), path: req.body.file };
      next();
    }, warrantyCtrl.uploadImage);
    const R = (f) => require(path.join(BACKEND, "routes", f));
    for (const [p, f] of [["products", "product.routes"], ["checkout", "checkout.route"], ["customers", "customer.routes"]]) app.use(`/api/${p}`, R(f));
    app.use("/api", (req, res) => res.status(404).json({ error: "Không có đường dẫn này" }));
    app.set("io", { emit() {}, engine: { clientsCount: 0 } });
    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const port = server.address().port;
    console.log("Máy chủ test:", port);

    // Báo lỗi chạy trước: lỗi trùng SKU ở phần chống gửi 2 lần sẽ bị gom (cùng lỗi trong 5 phút chỉ gửi 1 tin)
    await reportTests(port);
    await dedupeTests(port);
    await phoneTests(port);
    await uploadAuthTests();
    await warrantyUploadTests(port, tmpDir);
    sourceChecks();
    check("lan-config.json THẬT không bị đổi", (fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null) === realConfigBefore);

    const fail = results.filter((r) => !r.ok).length;
    console.log(`\nMÁY CHỦ + TỔNG: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
    code = fail ? 1 : 0;
  } catch (e) {
    console.log("LỖI TEST:", e);
  } finally {
    server?.close();
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log("Đã xoá database tạm");
    process.exit(code);
  }
})();
