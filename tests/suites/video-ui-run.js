// Test giao diện "Video làm theo mẫu" (thẻ Mẫu video + Làm theo mẫu): máy chủ test (MariaDB RIÊNG do tests/run.js tự bật,
// database tạm) + thư mục video TẠM (clip tự tạo bằng FFmpeg) + Electron mở src/index.html như app thật.
// Dựng THẬT bằng FFmpeg: bản xem trước từng cảnh, bản nháp, xuất bản cuối.
// KHÔNG đụng MySQL thật, lan-config.json thật, thư mục video / backups / uploads thật.
// node video-ui-run.js <rootDir> <outDir>
const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const OUT = path.resolve(process.argv[3]);
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_vidui_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const testDb = require("../lib/test-db");
const cfg = testDb.config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
fs.mkdirSync(OUT, { recursive: true });
const BK = path.join(OUT, "bk");
fs.mkdirSync(BK, { recursive: true });
const VDIR = fs.mkdtempSync(path.join(os.tmpdir(), "qv-video-ui-"));

const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.existsSync(REAL_CONFIG) ? fs.readFileSync(REAL_CONFIG, "utf8") : null;
const snapDir = (dir) => {
  const out = [];
  const walk = (d, rel) => {
    let items = [];
    try {
      items = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.isDirectory()) walk(path.join(d, it.name), r);
      else out.push(`${r}:${fs.statSync(path.join(d, it.name)).size}`);
    }
  };
  walk(dir, "");
  return out.sort().join("|");
};
const realBackupsBefore = snapDir(path.join(ROOT, "backups"));
const realUploadsBefore = snapDir(path.join(ROOT, "uploads"));

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cors = require(path.join(ROOT, "node_modules", "cors"));
const { Server: IoServer } = require(path.join(ROOT, "node_modules", "socket.io"));

const results = [];
const check = (name, ok, info) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + JSON.stringify(info).slice(0, 900) : ""}`);
};
const quiet = async (fn) => {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
  }
};

let pool = null;
const fakeConfig = {
  server: { api_port: 0 },
  mysql: { ...cfg, database: DB },
  backup: { dir: "", enabled: false, time: "22:00" },
  video: { dir: VDIR },
};
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => fakeConfig,
  updateConfig: () => {
    throw new Error("test không được gọi updateConfig");
  },
};
const stub = (rel, exportsObj) => {
  const key = require.resolve(path.join(BACKEND, rel));
  require.cache[key] = { id: key, filename: key, loaded: true, exports: exportsObj };
};
stub("config/db.js", fakeDb);
stub("middlewares/upload.js", { single: () => (req, res, next) => next(), array: () => (req, res, next) => next() });

/** Clip thử bằng FFmpeg (hình testsrc + tiếng sine) vào thư mục video TẠM */
function makeClips(ff) {
  const goc = path.join(VDIR, "goc");
  const nhac = path.join(VDIR, "nhac");
  const src = path.join(OUT, "clip-src"); // clip để kéo thả từ "máy" vào thẻ cảnh (chưa có trên máy chủ)
  for (const d of [goc, nhac, src]) fs.mkdirSync(d, { recursive: true });
  const run = (args) => {
    const r = spawnSync(ff, ["-hide_banner", "-loglevel", "error", "-y", ...args], { windowsHide: true, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`Tạo clip thử lỗi: ${r.stderr}`);
  };
  const v = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
  run(["-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=660:duration=4", ...v, "-c:a", "aac", "-shortest", path.join(goc, "clip-doc.mp4")]);
  run(["-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=5", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", ...v, "-c:a", "aac", "-shortest", path.join(goc, "clip-ngang.mp4")]);
  run(["-f", "lavfi", "-i", "sine=frequency=220:duration=6", "-c:a", "aac", path.join(nhac, "nhac-nen.m4a")]);
  run(["-f", "lavfi", "-i", "testsrc=size=640x480:rate=25:duration=3", "-f", "lavfi", "-i", "sine=frequency=330:duration=3", ...v, "-c:a", "aac", "-shortest", path.join(src, "quay-may-ban.mp4")]);
  // Video mẫu cho "AI dựng mẫu": đỏ 2s | testsrc2 2,5s | xanh 1,5s -> chuyển cảnh ở 2 và 4,5 (kéo thả từ máy vào hộp AI)
  run([
    ...["-f", "lavfi", "-i", "color=c=red:s=720x1280:r=30:d=2", "-f", "lavfi", "-i", "testsrc2=s=720x1280:r=30:d=2.5", "-f", "lavfi", "-i", "color=c=blue:s=720x1280:r=30:d=1.5"],
    ...["-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0", ...v, path.join(src, "mau-quang-cao.mp4")],
  ]);
  // Clip đã quay cho "AI xếp clip" (kéo thả từ máy vào hộp AI xếp clip): quay-hop = đỏ 4s | testsrc2 6s (chuyển cảnh ở 4), quay-tay = 5s 1 cảnh
  run([
    ...["-f", "lavfi", "-i", "color=c=red:s=720x1280:r=30:d=4", "-f", "lavfi", "-i", "testsrc2=s=720x1280:r=30:d=6"],
    ...["-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", ...v, path.join(src, "quay-hop.mp4")],
  ]);
  run(["-f", "lavfi", "-i", "testsrc=size=720x1280:rate=30:duration=5", ...v, path.join(src, "quay-tay.mp4")]);
  return path.join(src, "quay-may-ban.mp4");
}

// AI GIẢ cho "AI dựng mẫu từ video mẫu" + "AI xếp clip" (không gọi Claude / OpenAI thật, không tốn tiền, không đọc key thật).
// mode: ok = sau ~1 giây trả kết quả | slow = chờ tới khi bị dừng
// calls / images: AI dựng mẫu (luu_mau) | asst: các lần AI xếp clip (xep_clip) [{ kind, images, aborted }]
const fakeAi = { mode: "ok", calls: 0, images: 0, asst: [] };
const AI_OUT = {
  name: "Review chuột nhịp nhanh (AI)",
  note: "Mở đầu cận hộp, chữ to, cắt nhanh, kết bằng số điện thoại.",
  aspect: "9:16",
  fade: true,
  music_mood: "sôi động, nhịp nhanh",
  slots: [
    { title: "Cận hộp sản phẩm", shot: "Cận", guide: "Quay dọc, hộp giữa khung, đẩy máy vào chậm.", dur: 2, ref_start: 0, ref_end: 2, texts: [{ text: "{ten_sp}", pos: "top", size: "xl", bg: "brand" }] },
    { title: "Tay cầm chuột xoay", shot: "Cận tay cầm", guide: "Tay cầm chuột xoay chậm trước nền tối.", dur: 2.5, ref_start: 2, ref_end: 4.5, texts: [{ text: "Chỉ {gia}", pos: "bottom", bg: "dark" }] },
    { title: "Kết: số điện thoại", shot: "Toàn", guide: "Sản phẩm đặt bàn, logo cửa hàng phía sau.", dur: 1.5, ref_start: 4.5, ref_end: 6, texts: [{ text: "Gọi {sdt}", pos: "center", bg: "brand" }] },
  ],
};
/**
 * "AI xếp clip" giả: đọc mã clip trong đề (C1 "quay-hop" …) rồi chọn như người xem ảnh:
 * - xếp cảnh trống (1, 2, 3): cảnh 1 <- quay-hop từ 0,5 giây, cảnh 2 <- quay-tay từ 1 giây, cảnh 3 không có clip hợp
 * - chọn lại 1 cảnh: lấy quay-hop từ 5 giây (đoạn testsrc2 sau chỗ chuyển cảnh ở 4 giây)
 */
function assistOut(prompt) {
  const code = {};
  for (const m of String(prompt).matchAll(/- (C\d+) "([^"]+)"/g)) code[/hop/.test(m[2]) ? "hop" : /tay/.test(m[2]) ? "tay" : m[2]] = m[1];
  const redo = /CHỌN LẠI/.test(prompt);
  const nos = [...String(prompt).matchAll(/^- Cảnh (\d+) "/gm)].map((m) => Number(m[1]));
  if (redo) return { kind: "redo", out: { chon: [{ canh: nos[0], clip: code.hop, bat_dau: 5, ly_do: "Đoạn tay cầm rõ hơn, đủ sáng" }], thieu: [], chu: {} } };
  return {
    kind: "empty",
    out: {
      chon: [
        { canh: 1, clip: code.hop, bat_dau: 0.5, ly_do: "Cận hộp đỏ giống cảnh mẫu" },
        { canh: 2, clip: `${code.tay} (quay tay)`, bat_dau: 1, ly_do: "Tay cầm chuột, khung dọc" },
      ],
      thieu: [{ canh: "Cảnh 3", nen_quay: "Toàn cảnh sản phẩm trên bàn, logo cửa hàng phía sau" }],
      chu: { gia: "1 đồng", sdt: "0000" }, // AI không được điền giá / SĐT: máy chủ phải bỏ qua
    },
  };
}

function installFakeAi() {
  const ai = require(path.join(BACKEND, "controllers", "ai.ctrl.js"));
  ai.aiSummary = () => ({ ready: true, provider: "claude", model: "claude-test" });
  ai.runAi = async ({ exec, signal, history, tools }) => {
    const tool = tools[0].name;
    const images = history[0].images?.length || 0;
    const rec = tool === "xep_clip" ? assistOut(history[0].content) : null;
    if (rec) {
      const pr = String(history[0].content);
      fakeAi.asst.push({
        kind: rec.kind,
        images,
        aborted: false,
        product: /^Sản phẩm: Chuột Logitech G102/m.test(pr),
        hint: /Người dùng dặn thêm: "/.test(pr),
        refs: (pr.match(/= cảnh mẫu của Cảnh/g) || []).length,
      });
    }
    else {
      fakeAi.calls++;
      fakeAi.images = images;
    }
    try {
      await new Promise((res, rej) => {
        const t = setTimeout(res, fakeAi.mode === "slow" ? 600000 : 1000);
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          rej(new Error("aborted"));
        });
      });
    } catch (e) {
      if (rec) fakeAi.asst[fakeAi.asst.length - 1].aborted = true;
      throw e;
    }
    await exec(tool, JSON.parse(JSON.stringify(rec ? rec.out : AI_OUT)), {});
    return { provider: "claude", model: "claude-test", cost: 0.0421, usage: { input: 20000, output: 1500 } };
  };
}

(async () => {
  let code = 1;
  let admin = null;
  let server = null;
  let io = null;
  const origErr = console.error;
  try {
    admin = mysql.createPool({ ...cfg, connectionLimit: 2 });
    const [[{ port }]] = await admin.query("SELECT @@port port");
    if (Number(port) !== cfg.port) throw new Error("sai máy chủ test");
    await testDb.verify(admin);
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const sync = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));
    const mk = await quiet(() => sync.syncSchema({ apply: true, noBackup: true }));
    check("Database tạm cho giao diện", mk.left === 0, mk);
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });
    await pool.query("UPDATE store_settings SET name = 'Cửa hàng Test', phoneSales = '0900 111 222', address = 'Số 1 Đường Test' WHERE id = 1");
    // Sản phẩm thử cho "Lấy chữ từ sản phẩm" + "AI xếp clip"
    await pool.query(
      `INSERT INTO products (sku, name, brand, category, stock, cost_price, retail_price, warranty) VALUES
       ('G102', 'Chuột Logitech G102 Lightsync', 'Logitech', 'Chuột', 5, 250000, 399000, '24 Tháng'),
       ('K120', 'Bàn phím Logitech K120', 'Logitech', 'Bàn phím', 0, 90000, 150000, '12 Tháng')`,
    );

    const video = require(path.join(BACKEND, "services", "video.js"));
    const ff = video.ffmpegPath();
    if (!ff) throw new Error("Chưa có FFmpeg (npm install ffmpeg-static@5)");
    const dropFile = makeClips(ff);
    check("Thư mục video TẠM + 2 clip, 1 nhạc", video.dir() === VDIR && fs.readdirSync(path.join(VDIR, "goc")).length === 2);

    // ---- Máy chủ test ----
    const svc = require(path.join(BACKEND, "services", "backup.js"));
    svc.CONFIG_PATH = path.join(BK, "lan-config.json");
    svc.UPLOADS = path.join(BK, "uploads");
    svc.DEFAULT_DIR = path.join(BK, "backups");
    const app = express();
    app.use(cors());
    app.use("/api/video", express.json({ limit: "2mb" }));
    app.use(express.json());
    app.get("/api/app-lock/status", (req, res) => res.json({ has_password: true, idle_minutes: 0 }));
    app.post("/api/app-lock/unlock", (req, res) => res.json({ ok: true }));
    app.get("/api/auth/info", (req, res) => res.json({ ok: true, pc_key: "TEST-KEY-1234", mobile_pin: "246810" }));
    app.get("/api/cost-lock/status", (req, res) => res.json({ has_password: true, reveal_minutes: 2 }));
    // Thông tin cho bên giao diện kiểm tra: file trong thư mục video tạm
    app.get("/t/files", (req, res) => {
      const ls = (k) => {
        try {
          return fs.readdirSync(path.join(VDIR, k)).filter((f) => !f.startsWith("."));
        } catch {
          return [];
        }
      };
      res.json({ goc: ls("goc"), xuat: ls("xuat"), cache: ls(path.join(".cache", "du-an")) });
    });
    app.get("/t/drop-file", (req, res) => res.json({ path: dropFile }));
    app.get("/t/sample-file", (req, res) => res.json({ path: path.join(OUT, "clip-src", "mau-quang-cao.mp4") }));
    app.get("/t/assist-files", (req, res) => res.json({ paths: ["quay-hop.mp4", "quay-tay.mp4"].map((f) => path.join(OUT, "clip-src", f)) }));
    app.get("/t/ai", (req, res) => {
      if (req.query.m) fakeAi.mode = String(req.query.m);
      res.json(fakeAi);
    });
    installFakeAi();
    const R = (f) => require(path.join(BACKEND, "routes", f));
    for (const [p, f] of [
      ["products", "product.routes"], ["categories", "category.routes"], ["brands", "brand.routes"], ["customers", "customer.routes"],
      ["checkout", "checkout.route"], ["invoices", "invoice.route"], ["warranties", "warranty.route"], ["settings", "settings.routes"],
      ["system", "system.routes"], ["suppliers", "supplier.routes"], ["purchases", "purchase.routes"], ["debts", "debt.routes"],
      ["dashboard", "dashboard.routes"], ["quotations", "quotation.routes"], ["backup", "backup.routes"], ["stock-counts", "stock-count.routes"],
      ["services", "service.routes"], ["repairs", "repair.routes"], ["cashbook", "cashbook.routes"], ["video", "video.routes"],
    ]) app.use(`/api/${p}`, R(f));
    const httpServer = http.createServer(app);
    io = new IoServer(httpServer, { cors: { origin: "*" } });
    app.set("io", io);
    server = await new Promise((r) => httpServer.listen(0, "127.0.0.1", () => r(httpServer)));
    console.log("--- Giao diện (Electron) ---", `http://127.0.0.1:${server.address().port}`);

    console.error = () => {}; // service in lỗi dựng ra console: bên giao diện tự kiểm tra
  // Dự án phụ đề có sẵn cho thẻ "Phụ đề" (phân tích thật cần Whisper nên tạo thẳng file dự án)
  {
    const gocFiles = fs.readdirSync(path.join(VDIR, "goc")).filter((f) => !f.startsWith("."));
    const pdir = path.join(VDIR, ".cache", "phu-de");
    fs.mkdirSync(pdir, { recursive: true });
    const base = { id: "uitest1", name: "Phụ đề thử", file: gocFiles[0], duration: 4, width: 720, height: 1280, created: new Date().toISOString(), updated: new Date().toISOString() };
    fs.writeFileSync(
      path.join(pdir, "uitest1.json"),
      JSON.stringify({
        ...base,
        settings: { silence: { on: true, min: 0.4, before: 0.08, after: 0.15, noise: -32 }, cut_fillers: true, language: "vi" },
        view: { aspect: "9:16", fit: "blur", quality: 720, subs_on: true },
        style: { pos: "bottom", margin: 12, f1: { font: "Arial", size: 43, color: "#ffffff", bold: true, italic: false, upper: false, outline: 3, outlineColor: "#000000" }, f2: { font: "Arial", size: 50, color: "#ffd400", bold: true, italic: false, upper: false, outline: 3, outlineColor: "#000000" } },
        silences: [{ start: 2.2, end: 3 }],
        fillers: [],
        sentences: [
          { id: 1, start: 0, end: 1.2, text: "Xin chào *mọi người*", cut: false, hidden: false },
          { id: 2, start: 1.3, end: 2.2, text: "hôm nay trời đẹp", cut: false, hidden: false },
          { id: 3, start: 3, end: 3.9, text: "cảm ơn đã xem", cut: false, hidden: false },
        ],
      }),
    );
  }
    const electron = require(path.join(ROOT, "node_modules", "electron"));
    const uiCode = await new Promise((resolve) => {
      const child = spawn(electron, [path.join(__dirname, "video-electron.js")], {
        env: { ...process.env, QV_PORT: String(server.address().port), QV_OUT: OUT, QV_SRC: path.join(ROOT, "src"), ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
        stdio: ["ignore", "inherit", "inherit"],
      });
      const timer = setTimeout(() => child.kill(), 600000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c ?? 1);
      });
    });
    console.error = origErr;
    check("Giao diện: tất cả PASS", uiCode === 0, uiCode);

    // ---- Sau giao diện: database + thư mục video đúng như đã thao tác ----
    const [[{ t }]] = await pool.query("SELECT COUNT(*) t FROM video_templates");
    const [[{ p }]] = await pool.query("SELECT COUNT(*) p FROM video_projects");
    const [[{ s }]] = await pool.query("SELECT COUNT(*) s FROM video_project_slots");
    check("Đã xóa mẫu + dự án trên giao diện -> database không còn dòng nào (cảnh xóa theo dự án)", t === 0 && p === 0 && s === 0, { t, p, s });
    const xuat = fs.existsSync(path.join(VDIR, "xuat")) ? fs.readdirSync(path.join(VDIR, "xuat")) : [];
    check("Video đã xuất vẫn còn sau khi xóa dự án (1 video + 2 khung 9:16 / 1:1)", xuat.filter((f) => f.endsWith(".mp4")).length === 3 && xuat.some((f) => /9x16\.mp4$/.test(f)) && xuat.some((f) => /1x1\.mp4$/.test(f)), xuat);
    const cache = path.join(VDIR, ".cache", "du-an");
    const left = fs.existsSync(cache) ? fs.readdirSync(cache) : [];
    check("Bản xem trước / bản nháp của dự án đã xóa cũng được dọn", left.length === 0, left);
    const ana = path.join(VDIR, ".cache", "phan-tich");
    check("AI giả được gọi 2 lần (1 lần bị dừng), mỗi lần 3 ảnh; ảnh tạm đã xóa", fakeAi.calls === 2 && fakeAi.images === 3 && (!fs.existsSync(ana) || fs.readdirSync(ana).length === 0), {
      calls: fakeAi.calls,
      images: fakeAi.images,
    });
    const as = fakeAi.asst;
    check(
      "AI xếp clip giả: 3 lần (xếp cảnh trống | chọn lại bị dừng | chọn lại); đề có sản phẩm, lời dặn, 3 ảnh cảnh mẫu (chọn lại: 1)",
      as.length === 3 &&
        as.map((a) => a.kind + (a.aborted ? "!" : "")).join() === "empty,redo!,redo" &&
        as.every((a) => a.product) &&
        as[0].hint &&
        as[0].refs === 3 &&
        as[2].refs === 1 &&
        as[0].images > 3,
      as,
    );
    if (realConfigBefore !== null) check("lan-config.json THẬT không bị đổi", fs.readFileSync(REAL_CONFIG, "utf8") === realConfigBefore);
    check("Thư mục backups / uploads THẬT không bị đụng", snapDir(path.join(ROOT, "backups")) === realBackupsBefore && snapDir(path.join(ROOT, "uploads")) === realUploadsBefore);
    code = results.every((x) => x.ok) ? 0 : 1;
  } catch (err) {
    console.error = origErr;
    console.error("LỖI TEST:", err);
  } finally {
    io?.close();
    server?.close();
    server?.closeAllConnections?.();
    await pool?.end().catch(() => {});
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``).catch(() => {});
      await admin.end().catch(() => {});
    }
    fs.rmSync(VDIR, { recursive: true, force: true });
    console.log(`\nMÁY CHỦ + TỔNG: ${results.filter((x) => x.ok).length}/${results.length} PASS`);
    process.exit(code);
  }
})();
