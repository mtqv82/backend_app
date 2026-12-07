// Test giao diện điện thoại (mobile.html) trong Electron giả lập màn hình điện thoại, nối vào máy chủ test riêng.
// - Database tạm qv_sync_mob_tmp (tạo bằng syncSchema, xoá khi xong). Không đụng database / máy chủ thật.
// - Ảnh tải lên ghi vào thư mục tạm của test (không ghi vào uploads thật).
// - Có Socket.IO thật để thử cập nhật tức thời; có công tắc bật "cần PIN" để thử màn hình đăng nhập.
// node mobile-run.js <rootDir> <outDir>
const path = require("path");
const fs = require("fs");
const http = require("http");
const zlib = require("zlib");
const { spawn } = require("child_process");

const ROOT = process.argv[2];
const OUT = process.argv[3];
const BACKEND = path.join(ROOT, "backend");
const SRC = process.env.QV_SRC_DIR || path.join(ROOT, "src");
const DB = "qv_sync_mob_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
fs.mkdirSync(OUT, { recursive: true });
const FAKE = path.join(OUT, "fake"); // fake/backend/middlewares -> ../../uploads = fake/uploads
const UPLOADS = path.join(FAKE, "uploads");
fs.rmSync(FAKE, { recursive: true, force: true });
fs.mkdirSync(path.join(UPLOADS, "warranties"), { recursive: true });

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cors = require(path.join(ROOT, "node_modules", "cors"));
const { Server } = require(path.join(ROOT, "node_modules", "socket.io"));
const cfg = require("../lib/test-db").config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
const admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
let pool;
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => ({ server: { api_port: 0 }, mysql: { ...cfg, database: DB } }),
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", fakeDb);
// Middleware upload THẬT, chỉ đổi __dirname để ảnh ghi vào thư mục tạm
{
  const src = fs.readFileSync(path.join(BACKEND, "middlewares", "upload.js"), "utf8");
  const m = { exports: {} };
  const req = (id) => (id === "multer" ? require(path.join(ROOT, "node_modules", "multer")) : require(id));
  new Function("require", "module", "exports", "__dirname", src)(req, m, m.exports, path.join(FAKE, "backend", "middlewares"));
  stub("middlewares/upload.js", m.exports);
}

// Ảnh PNG mẫu (dải màu) cho phiếu đã có ảnh
function png(w, h, [r1, g1, b1], [r2, g2, b2]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const t = (x + y) / (w + h);
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = r1 + (r2 - r1) * t;
      raw[o + 1] = g1 + (g2 - g1) * t;
      raw[o + 2] = b1 + (b2 - b1) * t;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
async function seedData(q) {
  await q(`UPDATE store_settings SET name='MÁY TÍNH QUỐC VƯỢNG', address='156 Ngô Tất Tố, P. Thiên Trường, Ninh Bình', phoneWarranty='0904.115.222' WHERE id=1`);
  fs.writeFileSync(path.join(UPLOADS, "warranties", "seed_a.png"), png(640, 480, [30, 64, 175], [56, 189, 248]));
  fs.writeFileSync(path.join(UPLOADS, "warranties", "seed_b.png"), png(480, 640, [190, 18, 60], [251, 191, 36]));
  fs.writeFileSync(path.join(UPLOADS, "warranties", "seed_c.png"), png(640, 480, [4, 120, 87], [163, 230, 53]));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const d = (back, hh = 10) => {
    if (back === null) return null;
    const x = new Date(today);
    x.setDate(x.getDate() - back);
    return `${ymd(x)} ${pad(hh)}:15:00`;
  };
  const W = [
    ["BH0112-1001", "Anh Ba", "0901234567", "VGA Gigabyte RTX 3060 12GB", "SN3060ABC", "Lên hình bị sọc, chơi game 10 phút thì treo máy", "", d(12), d(5), "Đang gửi hãng", null],
    ["BH0112-1002", "Chị Tư", "0912345678", "Laptop Dell Inspiron 15 3520", "DL7XK93", "Không lên nguồn, cắm sạc không vào", "Đã đo mainboard, nghi IC nguồn", d(9), d(1), "Đang sửa chữa", '["seed_a.png","seed_b.png"]'],
    ["BH0112-1003", "", "", "Màn hình LG 24MP60G", "", "Chết điểm ảnh góc trái trên", "", d(4), null, "Mới tiếp nhận", null],
    ["BH0112-1004", "Anh Bảy", "0987654321", "SSD Samsung 980 500GB", "S64DNX0R", "Không nhận ổ trong BIOS", "Đã thay, test ok", d(2), d(-2), "Đã xong", null],
    ["BH0112-1005", "Chú Tám", "0905111222", "Nguồn Corsair CV650", "SN2024", "Kêu rè, chơi game tự tắt", "", d(1), d(-3), "Đang xử lý", null],
    ["BH0112-1006", "Anh Ba", "0901234567", "RAM Kingston 16GB", "", "Lỗi màn hình xanh", "", d(15), d(8), "Đã trả khách", null],
    ["BH0112-1007", "Cô Sáu", "0933444555", "PC Gaming i5-12400F / RTX 4060 / 32GB (máy build tại cửa hàng)", "",
      "Thỉnh thoảng khởi động lại khi đang chơi game nặng, quạt CPU kêu to, khách báo đã cài lại Win nhưng vẫn bị", "", d(0, 9), d(-5), "Mới tiếp nhận", null],
    ["BH0112-1008", "Anh Năm Thợ", "0966777888", "Bàn phím cơ E-Dra EK387", "EK387-2201", "Liệt phím Space và phím Enter", "", d(6), d(-1), "Đang xử lý", '["seed_c.png"]'],
  ];
  for (const r of W) {
    await q(`INSERT INTO warranties (ticket_code, customer_name, customer_phone, product_name, serial_number, issue_description, note, receive_date, return_date, status, image_urls)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, r);
  }
}

(async () => {
  let server;
  let code = 1;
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
    const q = (sql, p) => pool.query(sql, p);
    await seedData(q);

    const app = express();
    server = http.createServer(app);
    const io = new Server(server, { cors: { origin: "*" } });
    app.set("io", io);
    app.use(cors());
    app.use(express.json());

    // Công tắc cho test: bật thì /api cần token (như máy chủ thật đặt PIN)
    let authOn = false;
    app.post("/__test/auth", (req, res) => {
      authOn = !!req.body.on;
      res.json({ ok: true });
    });
    app.post("/api/auth/mobile-login", (req, res) =>
      String(req.body?.pin) === "246810" ? res.json({ token: "TOKEN-OK" }) : res.status(401).json({ error: "Sai mã PIN" }));
    app.use("/api", (req, res, next) => (authOn && req.get("X-QV-Auth") !== "TOKEN-OK" ? res.status(401).json({ error: "Cần mã" }) : next()));

    app.use(express.static(SRC, { index: false, setHeaders: (r) => r.setHeader("Cache-Control", "no-cache") }));
    app.get("/", (req, res) => res.sendFile(path.join(SRC, "mobile.html")));
    app.use("/uploads", express.static(UPLOADS));
    app.use("/api/warranties", require(path.join(BACKEND, "routes", "warranty.route")));
    app.use("/api/settings", require(path.join(BACKEND, "routes", "settings.routes")));

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    console.log("Máy chủ test:", port);

    const electron = require(path.join(ROOT, "node_modules", "electron"));
    code = await new Promise((resolve) => {
      const child = spawn(electron, [path.join(__dirname, "mobile-electron.js")], {
        env: { ...process.env, QV_PORT: String(port), QV_OUT: OUT, QV_UPLOADS: UPLOADS, ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
        stdio: ["ignore", "inherit", "inherit"],
      });
      const timer = setTimeout(() => child.kill(), Number(process.env.QV_TIMEOUT) || 300000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c ?? 1);
      });
    });
  } catch (e) {
    console.error(e);
  } finally {
    server?.close();
    await pool?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
    console.log("Đã xoá database tạm");
    process.exit(code);
  }
})();
