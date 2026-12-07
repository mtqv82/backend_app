// Test "Cài đặt → Sao lưu": file zip ảnh, sao lưu / đổi thư mục / tự sao lưu / khôi phục, rồi giao diện Electron.
// - Database tạm qv_sync_backup_tmp (KHÔNG đụng quocvuong_pc), xoá khi xong.
// - Mọi thư mục (backups, uploads, "ổ HDD", lan-config) nằm trong <outDir>/bk: KHÔNG ghi backups / uploads / lan-config.json thật.
// node backup-run.js <rootDir> <outDir> [--no-ui]
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const http = require("http");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const OUT = path.resolve(process.argv[3]);
const NO_UI = process.argv.includes("--no-ui");
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_backup_tmp";
if (!/^qv_sync_\w+_tmp$/.test(DB)) throw new Error("chỉ chạy trên database tạm");
const BK = path.join(OUT, "bk");
fs.rmSync(BK, { recursive: true, force: true });
fs.mkdirSync(BK, { recursive: true });

// Ảnh chụp trạng thái file THẬT để cuối bài so lại
const REAL_CONFIG = path.join(ROOT, "lan-config.json");
const realConfigBefore = fs.readFileSync(REAL_CONFIG, "utf8");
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
const REAL_BACKUPS = path.join(ROOT, "backups");
const REAL_UPLOADS = path.join(ROOT, "uploads");
const realBackupsBefore = snapDir(REAL_BACKUPS);
const realUploadsBefore = snapDir(REAL_UPLOADS);

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));
const cors = require(path.join(ROOT, "node_modules", "cors"));
const { Server: IoServer } = require(path.join(ROOT, "node_modules", "socket.io"));
const cfg = require("../lib/test-db").config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật
let admin = null;
let pool = null;

const S = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash("sha1").update(b).digest("hex");
const results = [];
const check = (name, ok, info) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + (typeof info === "string" ? info : S(info)).slice(0, 900) : ""}`);
};
const quiet = async (fn) => {
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

// ---------- Công cụ kiểm tra zip bằng chương trình khác (Windows tar + .NET) ----------
const TAR = "C:\\Windows\\System32\\tar.exe";
function tarList(file) {
  const r = spawnSync(TAR, ["-tf", file], { encoding: "utf8", maxBuffer: 1 << 27, windowsHide: true });
  return { ok: r.status === 0, names: r.stdout.split(/\r?\n/).filter(Boolean), err: (r.stderr || "").slice(0, 300) };
}
function dotnet(file, { names = false, extractTo = "" } = {}) {
  const ps =
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop';" +
    "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[IO.Compression.ZipFile]::OpenRead($env:QZ);" +
    "try { 'COUNT=' + $z.Entries.Count; if ($env:QN) { foreach ($e in $z.Entries) { 'NAME=' + $e.FullName + '|' + $e.Length } };" +
    " if ($env:QX) { foreach ($e in $z.Entries) { $d = Join-Path $env:QX $e.FullName; New-Item -ItemType Directory -Force -Path (Split-Path $d) | Out-Null;" +
    " [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $d, $true) } } } finally { $z.Dispose() }";
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    env: { ...process.env, QZ: file, QN: names ? "1" : "", QX: extractTo },
    encoding: "utf8",
    maxBuffer: 1 << 26,
    windowsHide: true,
  });
  const lines = r.stdout.split(/\r?\n/);
  return {
    ok: r.status === 0,
    count: Number((lines.find((l) => l.startsWith("COUNT=")) || "COUNT=-1").slice(6)),
    names: lines.filter((l) => l.startsWith("NAME=")).map((l) => l.slice(5)),
    err: (r.stderr || "").slice(0, 400),
  };
}
const missingDrive = () => "ZYXWVUTSRQPONMLKJIHGF".split("").find((L) => !fs.existsSync(`${L}:\\`));
const pad = (n) => String(n).padStart(2, "0");
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const write = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
};

(async () => {
  let code = 1;
  let server = null;
  let io = null;
  try {
    // ================== 0) Cấu hình giả + db giả ==================
    const fakeConfig = { server: { api_port: 0 }, mysql: { ...cfg, database: DB } };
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
    const zip = require(path.join(BACKEND, "services", "zip.js"));
    const svc = require(path.join(BACKEND, "services", "backup.js"));
    const ctrl = require(path.join(BACKEND, "controllers", "backup.ctrl.js"));
    const sync = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));
    const realDefault = svc.DEFAULT_DIR;
    const UP = path.join(BK, "uploads");
    const DEF = path.join(BK, "backups");
    svc.CONFIG_PATH = path.join(BK, "lan-config.json");
    svc.UPLOADS = UP;
    svc.DEFAULT_DIR = DEF;
    svc.LOW_DISK = 0;
    check("Đường dẫn mặc định thật = <thư mục phần mềm>\\backups (test đã đổi sang thư mục tạm)", realDefault === path.join(ROOT, "backups") && svc.DEFAULT_DIR.startsWith(OUT));
    const waitIdle = async (ms = 60000) => {
      const t0 = Date.now();
      while (svc.state.running && Date.now() - t0 < ms) await sleep(50);
      return !svc.state.running;
    };
    const call = (fn, { body, ip = "127.0.0.1" } = {}) => {
      const emitted = [];
      const req = { body, socket: { remoteAddress: ip }, app: { get: (k) => (k === "io" ? { emit: (e, d) => emitted.push([e, d]) } : undefined) } };
      return new Promise((resolve) => {
        const res = {
          statusCode: 200,
          status(c) {
            this.statusCode = c;
            return this;
          },
          json(j) {
            resolve({ status: this.statusCode, json: j, emitted });
          },
        };
        Promise.resolve(fn(req, res)).catch((e) => resolve({ status: 599, json: { error: e.message }, emitted }));
      });
    };

    // ================== A) File zip ==================
    console.log("--- A. File zip ảnh ---");
    const ZD = path.join(BK, "zip");
    const src = {
      "warranties/051226_1010_BH001_1.jpg": crypto.randomBytes(50000),
      "warranties/051226_1011_BH001_2.png": crypto.randomBytes(1234),
      "warranties/ảnh thử_ổ cứng Quốc Vượng.jpg": crypto.randomBytes(7777),
      "ai-posts/p1.webp": crypto.randomBytes(3000),
      "ai-posts/p2.jpg": crypto.randomBytes(10),
      "warranties/empty.jpg": Buffer.alloc(0),
    };
    for (const [n, b] of Object.entries(src)) write(path.join(ZD, "src", n), b);
    const files = (names) => names.map((n) => ({ name: n, path: path.join(ZD, "src", n), mtime: new Date(2026, 11, 5, 10, 11, 12) }));
    const names = Object.keys(src);
    const z1 = path.join(ZD, "a.zip");
    let n = await zip.append(z1, files(names.slice(0, 4)));
    let idx = await zip.readIndex(z1);
    check("Tạo zip mới 4 ảnh (tên tiếng Việt, thư mục con)", n === 4 && S(idx.entries.map((e) => e.name)) === S(names.slice(0, 4)), idx.entries.map((e) => e.name));
    check("Không nén (store), cờ UTF-8, CRC đúng", idx.entries.every((e) => e.method === 0 && e.flags & 0x800 && e.crc === zip.crc32(src[e.name]) && e.size === src[e.name].length));
    let t = tarList(z1);
    check("Windows tar đọc được zip (4 mục)", t.ok && t.names.length === 4 && t.names.includes("warranties/051226_1010_BH001_1.jpg"), t);
    let d = dotnet(z1, { names: true, extractTo: path.join(ZD, "net1") });
    const sameAll = (dir, list) => list.every((nm) => fs.existsSync(path.join(dir, nm)) && sha(fs.readFileSync(path.join(dir, nm))) === sha(src[nm]));
    check(".NET (như Windows Explorer) đọc được, tên tiếng Việt đúng, giải nén ra đúng từng byte", d.ok && d.count === 4 && d.names.includes("warranties/ảnh thử_ổ cứng Quốc Vượng.jpg|7777") && sameAll(path.join(ZD, "net1"), names.slice(0, 4)), d);
    n = await zip.append(z1, files(names.slice(4)));
    idx = await zip.readIndex(z1);
    fs.mkdirSync(path.join(ZD, "x1"), { recursive: true });
    fs.mkdirSync(path.join(ZD, "x64"), { recursive: true });
    await zip.extract(z1, idx.entries.map((e) => ({ entry: e, dest: path.join(ZD, "x1", e.name.replace(/\//g, "_")) })));
    check("Thêm 2 ảnh (1 ảnh 0 byte) vào zip cũ -> 6 mục, ảnh cũ vẫn giải nén đúng", n === 6 && names.every((nm) => sha(fs.readFileSync(path.join(ZD, "x1", nm.replace(/\//g, "_")))) === sha(src[nm])));
    d = dotnet(z1);
    t = tarList(z1);
    check(".NET + tar đọc zip sau khi thêm (6 mục)", d.ok && d.count === 6 && t.ok && t.names.length === 6, { d, t });
    n = await zip.append(z1, []);
    check("Thêm 0 ảnh: zip vẫn đọc được, đủ 6 mục", n === 6 && (await zip.readIndex(z1)).entries.length === 6);
    const before2 = sha(fs.readFileSync(z1));
    let err = null;
    try {
      await zip.append(z1, [...files(["ai-posts/p1.webp"]).map((f) => ({ ...f, name: "x/new.webp" })), { name: "x/missing.jpg", path: path.join(ZD, "khong-co.jpg") }]);
    } catch (e) {
      err = e;
    }
    check("Thêm lỗi giữa chừng (ảnh mất): báo lỗi, zip cũ giữ nguyên, không sót file .part", err && sha(fs.readFileSync(z1)) === before2 && !fs.existsSync(z1 + ".part"), err?.message);
    // Hỏng
    const zc = path.join(ZD, "cut.zip");
    fs.writeFileSync(zc, fs.readFileSync(z1).subarray(0, fs.statSync(z1).size - 10));
    err = null;
    try {
      await zip.readIndex(zc);
    } catch (e) {
      err = e;
    }
    check("Zip bị cắt cụt -> báo 'File zip bị hỏng'", /File zip bị hỏng/.test(err?.message), err?.message);
    fs.writeFileSync(zc, crypto.randomBytes(5000));
    err = null;
    try {
      await zip.readIndex(zc);
    } catch (e) {
      err = e;
    }
    check("File rác -> báo 'File zip bị hỏng'", /File zip bị hỏng/.test(err?.message), err?.message);
    const zf = path.join(ZD, "flip.zip");
    const buf = Buffer.from(fs.readFileSync(z1));
    const e0 = (await zip.readIndex(z1)).entries[0];
    buf[e0.offset + 30 + Buffer.byteLength(e0.name) + 100] ^= 0xff;
    fs.writeFileSync(zf, buf);
    err = null;
    try {
      await zip.extract(zf, [{ entry: (await zip.readIndex(zf)).entries[0], dest: path.join(ZD, "flip.out") }]);
    } catch (e) {
      err = e;
    }
    check("Ảnh trong zip sai dữ liệu -> báo lỗi (kiểm CRC), không ghi file ra", /sai dữ liệu/.test(err?.message) && !fs.existsSync(path.join(ZD, "flip.out")), err?.message);
    // ZIP64 theo vị trí (hạ LIMIT để thử nhánh > 4 GB)
    zip.LIMIT = 64;
    const z64 = path.join(ZD, "z64.zip");
    await zip.append(z64, files(names.slice(0, 3)));
    const raw = fs.readFileSync(z64);
    check("ZIP64 (giả lập > 4 GB): có ZIP64 end + locator", raw.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])) && raw.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07])));
    await zip.append(z64, files(names.slice(3, 5)));
    idx = await zip.readIndex(z64);
    await zip.extract(z64, idx.entries.map((e) => ({ entry: e, dest: path.join(ZD, "x64", e.name.replace(/\//g, "_")) })));
    check("ZIP64: đọc lại + thêm tiếp + giải nén đúng 5 ảnh", idx.entries.length === 5 && names.slice(0, 5).every((nm) => sha(fs.readFileSync(path.join(ZD, "x64", nm.replace(/\//g, "_")))) === sha(src[nm])));
    d = dotnet(z64, { extractTo: path.join(ZD, "net64") });
    t = tarList(z64);
    check("ZIP64: .NET + tar đọc được, .NET giải nén đúng", d.ok && d.count === 5 && t.ok && t.names.length === 5 && sameAll(path.join(ZD, "net64"), names.slice(0, 5)), { d, t });
    zip.LIMIT = 0xffffffff;
    n = await zip.append(z64, files(names.slice(5)));
    d = dotnet(z64);
    check("Zip ZIP64 cũ + thêm ở chế độ thường -> 6 mục, .NET đọc được", n === 6 && d.ok && d.count === 6, d);
    // > 65.535 ảnh (số mục tràn 16 bit) — bỏ qua với --quick
    if (!process.argv.includes("--quick")) {
    const t0 = Date.now();
    const many = Array.from({ length: 65540 }, (_, i) => ({ name: `m/${i}.jpg`, path: path.join(ZD, "src", "ai-posts/p2.jpg"), mtime: new Date() }));
    const zm = path.join(ZD, "many.zip");
    n = await zip.append(zm, many);
    n = await zip.append(zm, [{ name: "m/last.jpg", path: path.join(ZD, "src", "ai-posts/p2.jpg") }]);
    idx = await zip.readIndex(zm);
    d = dotnet(zm);
    t = tarList(zm);
    check(`> 65.535 ảnh: 65.541 mục, đọc lại + .NET + tar đúng (${((Date.now() - t0) / 1000).toFixed(1)} giây)`, n === 65541 && idx.entries.length === 65541 && idx.entries[65540].name === "m/last.jpg" && d.count === 65541 && t.names.length === 65541, { n, d: d.count, t: t.names.length, err: d.err });
    fs.rmSync(zm, { force: true });
    }

    // ================== B) Database tạm + ảnh tạm ==================
    console.log("--- B. Sao lưu (database tạm) ---");
    admin = mysql.createPool({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, connectionLimit: 2 });
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await quiet(() => sync.syncSchema({ apply: true, noBackup: true }));
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 6 });
    await pool.query("CREATE TABLE qv_test_marker (id INT PRIMARY KEY, note VARCHAR(100)) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await pool.query("INSERT INTO qv_test_marker VALUES (1,'Máy tính Quốc Vượng'),(2,'Ổ cứng HDD 1TB'),(3,'Bảo hành 36 tháng')");
    const marker = async () => (await pool.query("SELECT id, note FROM qv_test_marker ORDER BY id"))[0].map((r) => `${r.id}:${r.note}`).join("|");
    const tables = async () => (await pool.query("SELECT TABLE_NAME n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME", [DB]))[0].map((r) => r.n);
    const tablesStart = await tables();
    check(`Database tạm ${DB}: ${tablesStart.length} bảng`, tablesStart.length > 10 && tablesStart.includes("qv_test_marker"));

    const IMG = {
      "warranties/051226_1010_BH001_1.jpg": crypto.randomBytes(40000),
      "warranties/051226_1011_BH001_2.png": crypto.randomBytes(2222),
      "warranties/ảnh khách_Quốc Vượng.jpg": crypto.randomBytes(3333),
      "ai-posts/bai1.webp": crypto.randomBytes(4444),
    };
    for (const [nm, b] of Object.entries(IMG)) write(path.join(UP, nm), b);
    write(path.join(UP, "warranties", ".tam"), "x");
    write(path.join(UP, "warranties", "dang-tai.jpg.part"), "x");

    const dump = svc.findDump();
    check("Tìm thấy mysqldump + mysql (cạnh nhau)", !!dump && fs.existsSync(svc.findClient(dump)) && /mysql(\.exe)?$/i.test(svc.findClient(dump)), [dump, svc.findClient(dump)]);
    check("Cấu hình mặc định: bật, 22:00, thư mục mặc định", S(svc.conf()) === S({ dir: "", enabled: true, time: "22:00" }) && svc.dir() === DEF);

    const MISS = missingDrive();
    const bad = async (rawDir) => {
      try {
        await svc.checkDir(rawDir);
        return "(không lỗi)";
      } catch (e) {
        return e.message;
      }
    };
    check("Thư mục: để trống / tương đối -> báo nhập đường dẫn đầy đủ", /đường dẫn đầy đủ/.test(await bad("")) && /đường dẫn đầy đủ/.test(await bad("SaoLuu")) && /đường dẫn đầy đủ/.test(await bad("E:SaoLuu")));
    check(`Thư mục: ổ ${MISS}: không có -> báo không thấy ổ`, (await bad(`${MISS}:\\SaoLuu`)).startsWith(`Không thấy ổ ${MISS}:`), await bad(`${MISS}:\\SaoLuu`));
    check("Thư mục: nằm trong uploads -> từ chối", /uploads/.test(await bad(path.join(UP, "x"))) && /uploads/.test(await bad(UP)));
    check("Thư mục: ký tự lạ -> từ chối", /ký tự/.test(await bad("C:\\a|b")) && /ký tự/.test(await bad("C:\\a?b")));
    const HDD = path.join(BK, "o-HDD", "SaoLuu_QuocVuong");
    check("Thư mục hợp lệ -> tạo luôn thư mục, ghi thử được", (await svc.checkDir(HDD + "\\")) === HDD && fs.existsSync(HDD) && fs.readdirSync(HDD).length === 0);

    let s = await svc.status();
    check("Chưa có bản nào: ghi chú (không báo đỏ) 'máy chủ sẽ tự sao lưu trong ít phút'", s.list.length === 0 && s.alerts.length === 0 && /sẽ tự sao lưu trong ít phút/.test(s.warnings[0]) && s.images === null, s);

    // Sao lưu lần 1
    const p1 = svc.run("bam-tay");
    let busyErr = null;
    try {
      await svc.run("bam-tay");
    } catch (e) {
      busyErr = e;
    }
    const r1 = await p1;
    check("Đang sao lưu mà bấm nữa -> báo đang bận (BUSY)", busyErr?.code === "BUSY", busyErr?.message);
    const f1 = r1.file;
    check("Sao lưu: 1 file <db>_<ngày-giờ>_bam-tay.sql trong thư mục mặc định", new RegExp(`^${DB}_\\d{8}-\\d{6}_bam-tay\\.sql$`).test(f1) && fs.existsSync(path.join(DEF, f1)) && r1.dir === DEF && !r1.fallback, r1);
    const sql1 = fs.readFileSync(path.join(DEF, f1), "utf8");
    check("File .sql đủ (Dump completed), có bảng + dữ liệu tiếng Việt", sql1.includes("Dump completed") && sql1.includes("CREATE TABLE `qv_test_marker`") && sql1.includes("Máy tính Quốc Vượng") && sql1.includes("CREATE TABLE `products`"));
    let zi = await zip.readIndex(path.join(DEF, svc.IMAGES));
    check("Ảnh: 1 file anh_quocvuong.zip, đủ 4 ảnh (bỏ file ẩn + file .part)", r1.images.added === 4 && r1.images.count === 4 && S(zi.entries.map((e) => e.name).sort()) === S(Object.keys(IMG).sort()), zi.entries.map((e) => e.name));
    check("Không sót file .part / file ghi thử", fs.readdirSync(DEF).every((f) => !f.endsWith(".part") && !f.endsWith(".tmp")), fs.readdirSync(DEF));
    d = dotnet(path.join(DEF, svc.IMAGES), { extractTo: path.join(BK, "net-img") });
    check(".NET mở file ảnh sao lưu, ảnh giống hệt", d.ok && d.count === 4 && Object.keys(IMG).every((nm) => sha(fs.readFileSync(path.join(BK, "net-img", nm))) === sha(IMG[nm])), d);
    s = await svc.status();
    check("Tình trạng: bản mới nhất, 4 ảnh, không cảnh báo", s.newest?.file === f1 && s.list[0].type_name === "Bấm tay" && s.images.count === 4 && s.warnings.length === 0 && s.alerts.length === 0 && s.disk?.free > 0, s);

    // Ảnh mới + ảnh bị xoá
    await sleep(1100);
    IMG["warranties/061226_0900_BH002_1.jpg"] = crypto.randomBytes(5555);
    write(path.join(UP, "warranties/061226_0900_BH002_1.jpg"), IMG["warranties/061226_0900_BH002_1.jpg"]);
    fs.rmSync(path.join(UP, "warranties/051226_1010_BH001_1.jpg"));
    const r2 = await svc.run("bam-tay");
    zi = await zip.readIndex(path.join(DEF, svc.IMAGES));
    check("Lần 2: chỉ thêm 1 ảnh mới; ảnh đã xoá trong phần mềm vẫn giữ trong zip", r2.images.added === 1 && r2.images.count === 5 && zi.entries.some((e) => e.name === "warranties/051226_1010_BH001_1.jpg"), r2.images);
    check("Lần 2: file .sql mới, giữ cả bản cũ", r2.file !== f1 && fs.existsSync(path.join(DEF, f1)) && fs.existsSync(path.join(DEF, r2.file)));
    const r3 = await svc.run("bam-tay");
    check("Lần 3 không có ảnh mới: zip không đổi (0 ảnh thêm)", r3.images.added === 0 && r3.images.count === 5);

    // Đọc tên file
    write(path.join(DEF, `${DB}_20261201-101010.sql`), "-- cũ, thiếu dòng kết thúc");
    write(path.join(DEF, `otherdb_20261201-101010_bam-tay.sql`), "x");
    write(path.join(DEF, `${DB}_20260231-101010_bam-tay.sql`), "x");
    write(path.join(DEF, "ghi-chu.txt"), "x");
    const list = await svc.list(DEF);
    check(
      "Danh sách: file cũ (không đuôi) = 'Trước cập nhật'; bỏ database khác, ngày sai (31/02), file lạ",
      list.length === 4 && list.find((x) => x.file === `${DB}_20261201-101010.sql`)?.type === "truoc-cap-nhat" && !list.some((x) => /otherdb|20260231/.test(x.file)) && list[0].file === r3.file,
      list.map((x) => x.file),
    );

    // ---------- Controller ----------
    let r = await call(ctrl.status);
    check("API tình trạng: máy chủ (127.0.0.1) -> local", r.status === 200 && r.json.local === true && r.json.list.length === 4);
    r = await call(ctrl.status, { ip: "10.255.255.1" });
    check("API tình trạng: máy khác -> không local", r.status === 200 && r.json.local === false);
    for (const [body, re] of [
      [{ time: "25:00" }, /Giờ sao lưu/],
      [{ time: "9:00" }, /Giờ sao lưu/],
      [{ enabled: "yes" }, /bật \/ tắt/],
      [{ dir: "SaoLuu" }, /đường dẫn đầy đủ/],
      [{ dir: `${MISS}:\\SaoLuu` }, /Không thấy ổ/],
    ]) {
      r = await call(ctrl.settings, { body });
      check(`Cài đặt sai ${S(body)} -> 400, không lưu`, r.status === 400 && re.test(r.json.error) && !fs.existsSync(svc.CONFIG_PATH) && !fakeConfig.backup, r.json);
    }
    r = await call(ctrl.settings, { body: { enabled: false, time: "21:30" } });
    const saved = () => JSON.parse(fs.readFileSync(svc.CONFIG_PATH, "utf8")).backup;
    check("Tắt + đổi giờ: lưu vào lan-config (bản tạm), không đổi thư mục", r.status === 200 && r.json.moved === false && S(fakeConfig.backup) === S({ dir: "", enabled: false, time: "21:30" }) && S(saved()) === S(fakeConfig.backup) && r.json.enabled === false && r.json.time === "21:30");
    check("lan-config.json THẬT không bị đổi", fs.readFileSync(REAL_CONFIG, "utf8") === realConfigBefore);
    r = await call(ctrl.settings, { body: { enabled: true, time: "22:00" } });

    // Đổi thư mục sang "ổ HDD"
    const defFiles = (await svc.list(DEF)).map((x) => x.file);
    r = await call(ctrl.settings, { body: { dir: HDD } });
    check("Đổi thư mục: trả lời ngay, đang chép + sao lưu nền", r.status === 200 && r.json.moved === true && r.json.running === "bam-tay" && fakeConfig.backup.dir === HDD && saved().dir === HDD, r.json);
    r = await call(ctrl.settings, { body: { dir: DEF } });
    check("Đang chép mà đổi thư mục nữa -> 409", r.status === 409, r.json);
    await waitIdle();
    const hddFiles = fs.readdirSync(HDD);
    const last = svc.state.last;
    check(
      "Thư mục mới: có đủ các bản cũ + file ảnh + 1 bản mới",
      last.ok && last.copied === defFiles.length + 1 && defFiles.every((f) => hddFiles.includes(f)) && hddFiles.includes(svc.IMAGES) && hddFiles.includes(last.file) && last.dir === HDD,
      { last, hddFiles },
    );
    check("Thư mục cũ vẫn giữ nguyên các bản", defFiles.every((f) => fs.existsSync(path.join(DEF, f))));
    check("File ảnh ở thư mục mới: đủ 5 ảnh (kể cả ảnh đã xoá)", (await zip.readIndex(path.join(HDD, svc.IMAGES))).entries.length === 5 && last.images.added === 0);
    r = await call(ctrl.settings, { body: { dir: HDD + "\\" } });
    check("Lưu lại cùng thư mục (thêm dấu \\) -> không chép lại", r.status === 200 && r.json.moved === false && !svc.state.running);
    r = await call(ctrl.settings, { body: { dir: "" } });
    check("Để trống -> về thư mục mặc định (lưu dir rỗng)", r.status === 200 && r.json.moved === true && fakeConfig.backup.dir === "" && r.json.is_default === true);
    await waitIdle();
    check("Về mặc định: chép bản mới từ ổ HDD về", svc.state.last.ok && fs.existsSync(path.join(DEF, last.file)), svc.state.last);
    r = await call(ctrl.run);
    const r2b = await call(ctrl.run);
    check("Sao lưu ngay (API): bắt đầu; bấm tiếp khi đang chạy -> 409", r.status === 200 && r.json.started && r2b.status === 409, [r.json, r2b.json]);
    await waitIdle();

    // Ổ đã chọn không dùng được -> lưu tạm vào mặc định
    fakeConfig.backup.dir = `${MISS}:\\SaoLuu_QuocVuong`;
    const rf = await svc.run("tu-dong");
    s = await svc.status();
    check("Ổ HDD hỏng / chưa cắm: vẫn sao lưu, lưu tạm vào thư mục mặc định", rf.dir === DEF && rf.fallback.startsWith(`Không thấy ổ ${MISS}:`) && fs.existsSync(path.join(DEF, rf.file)), rf);
    check("... và báo đỏ: không thấy ổ + đã lưu tạm", s.alerts.some((a) => a.startsWith(`Không thấy ổ ${MISS}:`)) && s.alerts.some((a) => /lưu tạm vào/.test(a)), s.alerts);
    fakeConfig.backup.dir = "";
    svc.state.last = null;

    // Cảnh báo
    const ST = path.join(BK, "lau-roi");
    fs.mkdirSync(ST, { recursive: true });
    write(path.join(ST, `${DB}_${stamp(new Date(Date.now() - 3.2 * 86400000))}_tu-dong.sql`), "-- Dump completed");
    fakeConfig.backup.dir = ST;
    svc.state.lastTry = 0;
    s = await svc.status();
    check("3 ngày chưa sao lưu, máy chủ vừa bật -> ghi chú 'sẽ tự sao lưu bù' (chưa báo đỏ)", s.alerts.length === 0 && /3 ngày chưa sao lưu \(máy chủ tắt\)/.test(s.warnings[0]), s.warnings);
    svc.state.lastTry = Date.now();
    s = await svc.status();
    check("3 ngày chưa sao lưu được (đã thử) -> báo đỏ", S(s.alerts) === S(["Đã 3 ngày chưa sao lưu được."]), s.alerts);
    fakeConfig.backup.enabled = false;
    s = await svc.status();
    check("Tắt tự sao lưu + 3 ngày chưa sao lưu -> báo đỏ", S(s.alerts) === S(["Tự sao lưu đang tắt, lần sao lưu gần nhất cách đây 3 ngày."]), s.alerts);
    fakeConfig.backup.enabled = true;
    svc.LOW_DISK = 1e18;
    s = await svc.status();
    check("Ổ sắp đầy -> báo đỏ", s.alerts.some((a) => /sắp đầy \(còn/.test(a)), s.alerts);
    svc.LOW_DISK = 0;
    write(path.join(ST, svc.IMAGES), crypto.randomBytes(3000));
    s = await svc.status();
    check("File ảnh hỏng -> báo đỏ, ô ảnh 'hỏng'", s.alerts.some((a) => /bị hỏng/.test(a)) && s.images.count === null, s.alerts);
    const rh = await svc.run("bam-tay");
    const hong = fs.readdirSync(ST).filter((f) => /^anh_quocvuong_hong_\d{8}-\d{6}\.zip$/.test(f));
    check("Sao lưu khi file ảnh hỏng: đổi tên giữ lại, làm file mới đủ ảnh đang có", hong.length === 1 && /đã đổi tên/.test(rh.images.note) && rh.images.count === 4 && (await zip.readIndex(path.join(ST, svc.IMAGES))).entries.length === 4, rh.images);
    s = await svc.status();
    check("Sau đó hết cảnh báo", s.alerts.length === 0 && s.warnings.length === 0, s.warnings);
    svc.state.lastTry = 0;
    svc.state.last = { at: new Date().toISOString(), ok: false, type: "tu-dong", error: "Sao lưu database lỗi: thử" };
    s = await svc.status();
    check("Lần gần nhất lỗi -> báo đỏ đầu tiên", s.alerts[0] === "Lần sao lưu gần nhất bị lỗi: Sao lưu database lỗi: thử", s.alerts);
    svc.state.last = null;

    // Giờ tự sao lưu
    const DU = path.join(BK, "hen-gio");
    fs.mkdirSync(DU, { recursive: true });
    fakeConfig.backup = { dir: DU, enabled: true, time: "22:00" };
    svc.state.lastTry = 0;
    const at = (y, m, dd, h, mi) => new Date(y, m - 1, dd, h, mi, 0);
    const mk = (dt, type) => write(path.join(DU, `${DB}_${stamp(dt)}_${type}.sql`), "-- Dump completed");
    const clear = () => fs.readdirSync(DU).forEach((f) => fs.rmSync(path.join(DU, f)));
    check("Hẹn giờ: chưa có bản nào -> cần sao lưu", await svc.due(at(2026, 12, 5, 9, 0)));
    mk(at(2026, 12, 5, 22, 30), "tu-dong");
    check("22:30 đã có bản sau 22:00 -> chưa cần (lúc 23:00)", !(await svc.due(at(2026, 12, 5, 23, 0))));
    check("Sáng hôm sau 10:00 (giờ hẹn gần nhất 22:00 hôm qua đã có bản) -> chưa cần", !(await svc.due(at(2026, 12, 6, 10, 0))));
    check("22:01 hôm sau -> cần sao lưu", await svc.due(at(2026, 12, 6, 22, 1)));
    clear();
    mk(at(2026, 12, 5, 21, 0), "bam-tay");
    mk(at(2026, 12, 5, 23, 0), "truoc-khoi-phuc");
    mk(at(2026, 12, 6, 8, 0), "truoc-cap-nhat");
    check("Máy tắt lúc 22:00, bật lại 8:00 sáng (chỉ có bản bấm tay 21:00 + bản trước cập nhật/khôi phục) -> sao lưu bù", await svc.due(at(2026, 12, 6, 8, 5)));
    check("Chưa tới giờ hẹn hôm nay (21:59, đã có bản 21:00 > 22:00 hôm qua) -> chưa cần", !(await svc.due(at(2026, 12, 5, 21, 59))));
    svc.state.lastTry = at(2026, 12, 6, 7, 50).getTime();
    check("Vừa thử (lỗi) 15 phút trước -> chờ 30 phút mới thử lại", !(await svc.due(at(2026, 12, 6, 8, 5))));
    check("... 31 phút sau thì thử lại", await svc.due(at(2026, 12, 6, 8, 21)));
    svc.state.lastTry = 0;
    fakeConfig.backup.enabled = false;
    check("Tắt tự sao lưu -> không chạy", !(await svc.due(at(2026, 12, 6, 8, 5))));
    fakeConfig.backup.enabled = true;
    fakeConfig.backup.time = "07:15";
    check("Đổi giờ 07:15 -> lúc 8:05 cần (bản 21:00 hôm trước < 07:15 nay)", await svc.due(at(2026, 12, 6, 8, 5)));
    const TK = path.join(BK, "tu-dong");
    fakeConfig.backup = { dir: TK, enabled: true, time: "22:00" };
    svc.state.lastTry = 0;
    await quiet(() => svc.tick());
    const tk = fs.readdirSync(TK);
    check("Tự sao lưu (tick): tạo bản _tu-dong.sql + file ảnh", tk.some((f) => /_tu-dong\.sql$/.test(f)) && tk.includes(svc.IMAGES) && svc.state.lastTry > 0, tk);
    await quiet(() => svc.tick());
    check("Tick lần nữa: đã có bản -> không sao lưu thêm", fs.readdirSync(TK).filter((f) => f.endsWith(".sql")).length === 1);
    fakeConfig.backup = { dir: "", enabled: true, time: "22:00" };
    svc.state.lastTry = Date.now();

    // ---------- Khôi phục ----------
    console.log("--- Khôi phục ---");
    const keep = await marker();
    const rr = await svc.run("bam-tay");
    const tablesBefore = await tables();
    await pool.query("INSERT INTO qv_test_marker VALUES (4,'Nhập sau khi sao lưu'),(5,'Hóa đơn mới')");
    await pool.query("CREATE TABLE qv_after (id INT)");
    fs.rmSync(path.join(UP, "warranties/051226_1011_BH001_2.png"));
    write(path.join(UP, "warranties/ảnh khách_Quốc Vượng.jpg"), "đã sửa sau khi sao lưu");
    r = await call(ctrl.restore, { body: { file: rr.file, confirm: true } });
    const tablesAfter = await tables();
    check("Khôi phục: thành công, báo các máy (đang khôi phục -> xong)", r.status === 200 && r.json.ok && S(r.emitted.map((x) => x[0])) === S(["backup:restoring", "backup:restored"]) && r.json.warn === "", r.json);
    check("Dữ liệu về như lúc sao lưu (dòng nhập sau đã mất, tiếng Việt đúng)", (await marker()) === keep, await marker());
    check("Bảng tạo sau khi sao lưu bị bỏ, các bảng khác đủ", !tablesAfter.includes("qv_after") && S(tablesAfter) === S(tablesBefore), { tablesAfter, tablesBefore });
    check(
      "Ảnh: chép lại ảnh còn thiếu (kể cả ảnh xoá từ trước), ảnh đang có giữ nguyên",
      r.json.images.restored === 2 &&
        sha(fs.readFileSync(path.join(UP, "warranties/051226_1011_BH001_2.png"))) === sha(IMG["warranties/051226_1011_BH001_2.png"]) &&
        sha(fs.readFileSync(path.join(UP, "warranties/051226_1010_BH001_1.jpg"))) === sha(IMG["warranties/051226_1010_BH001_1.jpg"]) &&
        fs.readFileSync(path.join(UP, "warranties/ảnh khách_Quốc Vượng.jpg"), "utf8") === "đã sửa sau khi sao lưu",
      r.json.images,
    );
    const beforeSql = fs.readFileSync(path.join(DEF, r.json.before), "utf8");
    check("Trước khi khôi phục đã tự sao lưu dữ liệu lúc đó (có dòng nhập sau)", /_truoc-khoi-phuc\.sql$/.test(r.json.before) && beforeSql.includes("Hóa đơn mới") && beforeSql.includes("Dump completed"), r.json.before);
    check("Không còn file .part trong uploads", !fs.readdirSync(path.join(UP, "warranties")).some((f) => f.endsWith(".part") && f !== "dang-tai.jpg.part"));

    r = await call(ctrl.restore, { body: { file: rr.file, confirm: true }, ip: "10.255.255.1" });
    check("Khôi phục từ máy khác -> 403, không báo các máy", r.status === 403 && /chỉ làm được trên máy chủ/.test(r.json.error) && r.emitted.length === 0, r.json);
    r = await call(ctrl.restore, { body: { file: rr.file } });
    check("Thiếu xác nhận -> 400", r.status === 400);
    r = await call(ctrl.restore, { body: { file: "../lan-config.json", confirm: true } });
    check("Tên file lạ (../) -> không thấy bản sao lưu", r.status === 500 && /Không thấy bản sao lưu/.test(r.json.error), r.json);
    r = await call(ctrl.restore, { body: { file: `${DB}_20261201-101010.sql`, confirm: true } });
    check("File thiếu dòng kết thúc -> không khôi phục", r.status === 500 && /không đầy đủ/.test(r.json.error), r.json);
    svc.state.running = "bam-tay";
    r = await call(ctrl.restore, { body: { file: rr.file, confirm: true } });
    svc.state.running = null;
    check("Đang sao lưu -> khôi phục báo 409", r.status === 409 && r.emitted.length === 0);

    // Lỗi giữa chừng -> trả lại như cũ
    await pool.query("INSERT INTO qv_test_marker VALUES (9,'Dữ liệu đang dùng')");
    const keep2 = await marker();
    const tablesKeep2 = await tables();
    const BROKEN = `${DB}_20261204-120000_bam-tay.sql`;
    write(path.join(DEF, BROKEN), "DROP TABLE IF EXISTS `qv_test_marker`;\nCREATE TABLE `qv_test_marker` (id INT PRIMARY KEY, note VARCHAR(100));\nINSERT INTO `qv_test_marker` VALUES (1,'x');\nĐÂY KHÔNG PHẢI SQL;\n-- Dump completed on 2026-12-04\n");
    r = await call(ctrl.restore, { body: { file: BROKEN, confirm: true } });
    check("File sao lưu lỗi giữa chừng -> báo lỗi, đã trả lại dữ liệu như trước", r.status === 500 && /đã trả lại dữ liệu như trước khi khôi phục/.test(r.json.error) && S(r.emitted.map((x) => x[0])) === S(["backup:restoring", "backup:restore-failed"]), r.json);
    check("... dữ liệu + bảng y như trước khi bấm khôi phục", (await marker()) === keep2 && S(await tables()) === S(tablesKeep2), await marker());
    fs.rmSync(path.join(DEF, BROKEN));

    // Tên ảnh trong zip đi ra ngoài uploads
    const EV = path.join(BK, "zip-la");
    fs.mkdirSync(EV, { recursive: true });
    const one = path.join(ZD, "src", "ai-posts/p2.jpg");
    await zip.append(path.join(EV, svc.IMAGES), ["../ra-ngoai-1.txt", "warranties/../../ra-ngoai-2.txt", "C:/ra-ngoai-3.txt", "a\\..\\..\\ra-ngoai-4.txt", "ok/hop-le.jpg"].map((nm) => ({ name: nm, path: one })));
    const ri = await svc.restoreImages(EV);
    check("Ảnh trong zip có tên ../ hoặc ổ đĩa -> bỏ qua, chỉ chép ảnh hợp lệ vào uploads", ri.restored === 1 && fs.existsSync(path.join(UP, "ok", "hop-le.jpg")) && ![path.join(BK, "ra-ngoai-1.txt"), path.join(BK, "ra-ngoai-2.txt"), "C:\\ra-ngoai-3.txt", path.join(BK, "ra-ngoai-4.txt")].some((p) => fs.existsSync(p)), ri);
    fs.rmSync(path.join(UP, "ok"), { recursive: true, force: true });

    // Đồng bộ cấu trúc: bản "Trước cập nhật" lưu vào thư mục đã chọn
    const [[leaf]] = await pool.query(
      `SELECT t.TABLE_NAME n FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME <> 'qv_test_marker' AND NOT EXISTS (
         SELECT 1 FROM information_schema.KEY_COLUMN_USAGE k WHERE k.TABLE_SCHEMA = t.TABLE_SCHEMA AND k.REFERENCED_TABLE_NAME IS NOT NULL AND (k.TABLE_NAME = t.TABLE_NAME OR k.REFERENCED_TABLE_NAME = t.TABLE_NAME))
       ORDER BY t.TABLE_NAME LIMIT 1`,
      [DB],
    );
    const SYNC_DIR = path.join(BK, "o-HDD", "dong-bo");
    fakeConfig.backup = { dir: SYNC_DIR, enabled: true, time: "22:00" };
    await pool.query(`DROP TABLE \`${leaf.n}\``);
    const sr = await quiet(() => sync.syncSchema({ apply: true, auto: true }));
    const sf = fs.existsSync(SYNC_DIR) ? fs.readdirSync(SYNC_DIR) : [];
    const sl = await svc.list(SYNC_DIR);
    check(`Bật server đồng bộ cấu trúc (tạo lại bảng ${leaf.n}): bản sao lưu trước đó vào thư mục đã chọn, đuôi _truoc-cap-nhat`, sr.done > 0 && (await tables()).includes(leaf.n) && sf.length === 1 && /_truoc-cap-nhat\.sql$/.test(sf[0]) && sl[0]?.type === "truoc-cap-nhat" && fs.readFileSync(path.join(SYNC_DIR, sf[0]), "utf8").includes("Dump completed"), { sr, sf });
    fakeConfig.backup = { dir: "", enabled: true, time: "22:00" };
    check("findMysqldump xuất ra cho sao lưu dùng", typeof sync.findMysqldump === "function" && sync.findMysqldump() === dump);

    // ================== Máy chủ test (cho HTTP + giao diện) ==================
    let settingsWrites = 0;
    const app = express();
    app.use(cors());
    app.use(express.json());
    app.use("/uploads", express.static(UP));
    app.get("/api/app-lock/status", (req, res) => res.json({ has_password: true, idle_minutes: 0 }));
    app.post("/api/app-lock/unlock", (req, res) => res.json({ ok: true }));
    app.get("/api/auth/info", (req, res) => res.json({ ok: true, pc_key: "TEST-KEY-1234", mobile_pin: "246810" }));
    app.get("/api/cost-lock/status", (req, res) => res.json({ has_password: true, reveal_minutes: 2 }));
    app.use("/api/settings", (req, res, next) => {
      if (req.method !== "GET") settingsWrites++;
      next();
    });
    let localFlag = null;
    const realIsLocal = ctrl.isLocal;
    ctrl.isLocal = (req) => (localFlag === null ? realIsLocal(req) : localFlag);
    app.post("/t/state", (req, res) => {
      const b = req.body || {};
      if ("last" in b) svc.state.last = b.last;
      if ("lastTry" in b) svc.state.lastTry = b.lastTry;
      if ("local" in b) localFlag = b.local;
      if ("backup" in b) fakeConfig.backup = b.backup;
      res.json({ ok: true });
    });
    app.get("/t/info", async (req, res) =>
      res.json({ settingsWrites, backup: fakeConfig.backup, dir: svc.dir(), files: fs.existsSync(svc.dir()) ? fs.readdirSync(svc.dir()) : [], marker: await marker(), tables: await tables() }),
    );
    app.post("/t/db/modify", async (req, res) => {
      await pool.query("INSERT INTO qv_test_marker VALUES (41,'Dòng thêm trên giao diện'),(42,'Dòng thứ hai')");
      res.json({ ok: true, marker: await marker() });
    });
    app.post("/t/emit", (req, res) => {
      io.emit(req.body.event, req.body.data || {});
      res.json({ ok: true });
    });
    const R = (f) => require(path.join(BACKEND, "routes", f));
    app.use("/api/backup", R("backup.routes"));
    for (const [p, f] of [
      ["products", "product.routes"], ["categories", "category.routes"], ["brands", "brand.routes"], ["customers", "customer.routes"],
      ["checkout", "checkout.route"], ["invoices", "invoice.route"], ["warranties", "warranty.route"], ["settings", "settings.routes"],
      ["system", "system.routes"], ["suppliers", "supplier.routes"], ["purchases", "purchase.routes"], ["debts", "debt.routes"],
      ["dashboard", "dashboard.routes"], ["quotations", "quotation.routes"],
    ]) app.use(`/api/${p}`, R(f));
    const httpServer = http.createServer(app);
    io = new IoServer(httpServer, { cors: { origin: "*" } });
    app.set("io", io);
    server = await new Promise((res2) => httpServer.listen(0, "127.0.0.1", () => res2(httpServer)));
    const API = `http://127.0.0.1:${server.address().port}`;
    const hreq = async (method, p, body) => {
      const x = await fetch(API + "/api/backup" + p, { method, ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
      return { status: x.status, json: await x.json().catch(() => null) };
    };
    console.log("--- HTTP ---", API);
    r = await hreq("GET", "");
    check("GET /api/backup: 200, local (127.0.0.1), có danh sách", r.status === 200 && r.json.local === true && Array.isArray(r.json.list) && r.json.dir === DEF, r.json?.error);
    const t1 = Date.now();
    r = await hreq("GET", "/drives");
    const sysDrive = r.json?.drives?.find((x) => x.name === (process.env.SystemDrive || "C:").toUpperCase());
    check(`GET /drives: danh sách ổ thật (chỉ đọc), có ổ Windows (${Date.now() - t1} ms)`, r.status === 200 && sysDrive && sysDrive.system && sysDrive.total > 0 && sysDrive.free > 0, r.json);
    r = await hreq("PUT", "/settings", { time: "abc" });
    check("PUT /settings sai -> 400", r.status === 400 && /Giờ/.test(r.json.error));
    r = await hreq("POST", "/run");
    check("POST /run -> 200 bắt đầu", r.status === 200 && r.json.started);
    await waitIdle();
    r = await hreq("POST", "/restore", {});
    check("POST /restore thiếu tên file -> 400", r.status === 400);

    // ================== GIAO DIỆN ==================
    if (!NO_UI) {
      console.log("--- Giao diện (Electron) ---");
      svc.state.last = { at: new Date().toISOString(), ok: false, type: "tu-dong", error: "Sao lưu database lỗi: Không kết nối được MySQL (thử)" };
      svc.state.lastTry = Date.now();
      fakeConfig.backup = { dir: "", enabled: true, time: "22:00" };
      const electron = require(path.join(ROOT, "node_modules", "electron"));
      const uiCode = await new Promise((resolve) => {
        const child = spawn(electron, [path.join(__dirname, "backup-electron.js")], {
          env: { ...process.env, QV_PORT: String(server.address().port), QV_OUT: OUT, QV_SRC: path.join(ROOT, "src"), QV_HDD: path.join(BK, "o-HDD", "Giao dien"), QV_DEF: DEF, ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
          stdio: ["ignore", "inherit", "inherit"],
        });
        const timer = setTimeout(() => child.kill(), 300000);
        child.on("exit", (c2) => {
          clearTimeout(timer);
          resolve(c2 ?? 1);
        });
      });
      check("Giao diện: tất cả PASS", uiCode === 0, uiCode);
    }

    check("lan-config.json THẬT không bị đổi", fs.readFileSync(REAL_CONFIG, "utf8") === realConfigBefore);
    check("Thư mục backups THẬT không bị đụng", snapDir(REAL_BACKUPS) === realBackupsBefore);
    check("Thư mục uploads THẬT không bị đụng", snapDir(REAL_UPLOADS) === realUploadsBefore);
    const fail = results.filter((x) => !x.ok).length;
    console.log(`\nMÁY CHỦ + TỔNG: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
    code = fail ? 1 : 0;
  } catch (e) {
    console.error(e);
  } finally {
    io?.close();
    server?.close();
    server?.closeAllConnections?.();
    await pool?.end().catch(() => {});
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
      await admin.end();
    }
    fs.rmSync(BK, { recursive: true, force: true });
    console.log("Đã xoá database tạm + thư mục test (backups / uploads / ổ HDD giả / lan-config giả)");
    process.exit(code);
  }
})();
