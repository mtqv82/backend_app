// CHẠY TOÀN BỘ TEST TỰ ĐỘNG BẰNG 1 LỆNH (đứng ở thư mục gốc dự án):
//   node backend/tests/run.js                 tất cả: máy chủ + giao diện (Electron chạy ẩn, chụp màn hình)
//   node backend/tests/run.js --backend       chỉ phần máy chủ (nhanh, không mở Electron)
//   node backend/tests/run.js cashbook services    chỉ các bộ có tên chứa chữ này (vd: cashbook -> cashbook + cashbook-ui)
//   --list            xem danh sách bộ test
//   --keep            giữ thư mục kết quả (nhật ký, ảnh chụp màn hình) kể cả khi qua hết
//   --verbose         in từng dòng PASS
//   --dump <file.sql> file sao lưu để thử đồng bộ trên cấu trúc database thật (chỉ lấy cấu trúc, bỏ dữ liệu).
//                     Mặc định: file .sql mới nhất trong thư mục sao lưu. --no-dump: bỏ phần này.
// An toàn: tự bật MariaDB RIÊNG (thư mục dữ liệu tạm, cổng trống, tắt + xóa khi xong). Không đụng MySQL thật,
// lan-config.json, thư mục backups / uploads thật; không gọi AI / Facebook / mạng thật.
// Cần MariaDB / MySQL của XAMPP ở C:/xampp/mysql/bin (hoặc đặt biến QV_MYSQL_BIN).
const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { ROOT, BIN, bin } = require("./lib/test-db");

const BACKEND = path.join(ROOT, "backend");
const SRC = path.join(ROOT, "src");
const SUITES_DIR = path.join(__dirname, "suites");
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const BACKEND_ONLY = flag("--backend");
const KEEP = flag("--keep");
const VERBOSE = flag("--verbose");
const NO_DUMP = flag("--no-dump");
const dumpIdx = argv.indexOf("--dump");
const DUMP_ARG = dumpIdx >= 0 ? argv[dumpIdx + 1] : null;
// Chữ lọc tên bộ test (bỏ cờ -- và tên file đi sau --dump)
const words = argv.filter((a, i) => !a.startsWith("--") && !(dumpIdx >= 0 && i === dumpIdx + 1));

const MIN = 60 * 1000;
// ui: true = mở Electron (bỏ qua khi --backend); ui: "optional" = --backend thì chạy với --no-ui
const SUITES = [
  { name: "excel-template", file: "excel-template-test.mjs", args: (c) => [SRC, c.shared] },
  { name: "compat-case", file: "compat-case-test.mjs", args: () => [SRC] },
  { name: "backend-unit", file: "backend-test.js", args: () => [BACKEND] },
  { name: "ai-openai", file: "openai-fix-test.js", args: () => [ROOT] },
  { name: "ai-images", file: "provider-img-test.js", args: () => [ROOT] },
  { name: "codes-migration", file: "codes-migration-test.js", args: () => [BACKEND], db: true },
  { name: "dashboard", file: "dash-backend-test.js", args: () => [ROOT], db: true },
  { name: "import", file: "import-test.js", args: () => [ROOT], db: true, needs: ["excel-template"] },
  { name: "import-case", file: "import-case-test.js", args: () => [ROOT], db: true },
  { name: "stockcount", file: "stockcount-run.js", args: (c) => [ROOT, ...c.dumpArg], db: true },
  { name: "services", file: "services-run.js", args: (c) => [ROOT, ...c.dumpArg], db: true },
  { name: "cashbook", file: "cashbook-run.js", args: (c) => [ROOT, ...c.dumpArg], db: true },
  { name: "video", file: "video-run.js", args: (c) => [ROOT, ...c.dumpArg], db: true },
  { name: "backup", file: "backup-run.js", args: (c) => [ROOT, c.out, ...(BACKEND_ONLY ? ["--no-ui"] : [])], db: true, ui: "optional" },
  { name: "fbpost", file: "fbpost-run.js", args: (c) => [ROOT, c.out, ...(BACKEND_ONLY ? ["--no-ui"] : [])], db: true, ui: "optional" },
  { name: "dot1", file: "dot1-run.js", args: () => [ROOT], db: true },
  { name: "dot2", file: "dot2-run.js", args: () => [ROOT], db: true },
  { name: "dot3", file: "dot3-run.js", args: () => [ROOT], db: true },
  { name: "dot4", file: "dot4-run.js", args: () => [ROOT], db: true },
  { name: "cost", file: "cost-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
  { name: "ui", file: "ui-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
  { name: "nav", file: "nav-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
  { name: "mobile", file: "mobile-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
  { name: "stockcount-ui", file: "stockcount-ui-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
  { name: "services-ui", file: "services-ui-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
  { name: "cashbook-ui", file: "cashbook-ui-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
  { name: "video-ui", file: "video-ui-run.js", args: (c) => [ROOT, c.out], db: true, ui: true },
];

const sec = (ms) => (ms >= MIN ? `${Math.floor(ms / MIN)}m${String(Math.round((ms % MIN) / 1000)).padStart(2, "0")}s` : `${(ms / 1000).toFixed(1)}s`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickSuites() {
  let list = SUITES.filter((s) => fs.existsSync(path.join(SUITES_DIR, s.file)));
  if (BACKEND_ONLY) list = list.filter((s) => s.ui !== true);
  if (words.length) {
    const want = list.filter((s) => words.some((w) => s.name.includes(w.toLowerCase())));
    const names = new Set(want.map((s) => s.name));
    for (const s of want) for (const n of s.needs || []) names.add(n); // bộ cần file của bộ khác
    list = list.filter((s) => names.has(s.name));
  }
  return list;
}

/** File sao lưu .sql mới nhất (thư mục sao lưu trong lan-config hoặc ROOT/backups), chỉ đọc */
function findDump() {
  if (NO_DUMP) return null;
  if (DUMP_ARG) {
    if (!fs.existsSync(DUMP_ARG)) throw new Error(`Không thấy file ${DUMP_ARG}`);
    return path.resolve(DUMP_ARG);
  }
  const dirs = [];
  try {
    const dir = JSON.parse(fs.readFileSync(path.join(ROOT, "lan-config.json"), "utf8"))?.backup?.dir;
    if (typeof dir === "string" && dir.trim()) dirs.push(dir.trim());
  } catch {}
  dirs.push(path.join(ROOT, "backups"));
  let best = null;
  for (const d of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(d).filter((f) => f.toLowerCase().endsWith(".sql"));
    } catch {
      continue;
    }
    for (const f of files) {
      const p = path.join(d, f);
      const t = fs.statSync(p).mtimeMs;
      if (!best || t > best.t) best = { p, t };
    }
  }
  return best?.p || null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// ---------------- MariaDB riêng ----------------
// sql_mode giống máy chủ thật (XAMPP: không bật STRICT). Không đọc được my.ini thì dùng mặc định của XAMPP.
function realSqlMode() {
  try {
    const ini = fs.readFileSync(bin("my.ini"), "utf8");
    const sec = ini.split(/^\s*\[/m).find((s) => /^mysqld\]/.test(s));
    const m = sec && sec.match(/^\s*sql[-_]mode\s*=\s*"?([^"\r\n#]*)"?/m);
    if (m) return m[1].trim();
  } catch {}
  return "NO_ZERO_IN_DATE,NO_ZERO_DATE,NO_ENGINE_SUBSTITUTION";
}

async function startDb(tmp) {
  for (const exe of ["mysqld.exe", "mysql_install_db.exe", "mysqladmin.exe", "mysql.exe"]) {
    if (!fs.existsSync(bin(exe))) throw new Error(`Không thấy ${bin(exe)}. Cài XAMPP hoặc đặt QV_MYSQL_BIN = thư mục bin của MariaDB.`);
  }
  let port = await freePort();
  for (let i = 0; i < 20 && (port === 3306 || port === 3307); i++) port = await freePort();
  const dir = path.join(tmp, "db");
  const pipe = `qv_test_${process.pid}_${port}`;
  const inst = spawnSync(bin("mysql_install_db.exe"), [`--datadir=${dir.replace(/\\/g, "/")}`, `--port=${port}`, `--socket=${pipe}`, "--silent"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (inst.status !== 0) throw new Error(`Tạo database test lỗi: ${(inst.stderr || inst.stdout || "").trim().slice(-800)}`);
  const realDir = fs.realpathSync.native(dir);
  const log = fs.openSync(path.join(tmp, "mariadb.log"), "a");
  const child = spawn(
    bin("mysqld.exe"),
    [`--defaults-file=${path.join(realDir, "my.ini")}`, "--bind-address=127.0.0.1", "--character-set-server=utf8mb4", "--collation-server=utf8mb4_unicode_ci", `--sql-mode=${realSqlMode()}`],
    { windowsHide: true, stdio: ["ignore", log, log] },
  );
  let exited = false;
  child.on("exit", () => (exited = true));
  const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
  const t0 = Date.now();
  for (;;) {
    if (exited) throw new Error(`MariaDB test không chạy được, xem ${path.join(tmp, "mariadb.log")}`);
    try {
      const c = await mysql.createConnection({ host: "127.0.0.1", port, user: "root", password: "" });
      const [[r]] = await c.query("SELECT @@port p, @@datadir d");
      await c.end();
      if (Number(r.p) !== port || path.resolve(r.d).toLowerCase() !== path.resolve(realDir).toLowerCase()) throw new Error("Sai máy chủ (cổng / thư mục dữ liệu)");
      break;
    } catch (err) {
      if (/Sai máy chủ/.test(err.message)) throw err;
      if (Date.now() - t0 > 60000) throw new Error(`MariaDB test không trả lời sau 60 giây: ${err.message}`);
      await sleep(300);
    }
  }
  return { port, dir: realDir, child, isUp: () => !exited };
}

async function stopDb(db) {
  if (!db || !db.isUp()) return;
  spawnSync(bin("mysqladmin.exe"), ["--no-defaults", "-h127.0.0.1", `-P${db.port}`, "-uroot", "shutdown"], { windowsHide: true, timeout: 30000 });
  for (let i = 0; i < 100 && db.isUp(); i++) await sleep(200);
  if (db.isUp()) db.child.kill();
}

const killTree = (pid) => spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });

// ---------------- Chạy 1 bộ ----------------
let current = null;
function runSuite(s, ctx) {
  return new Promise((resolve) => {
    const out = path.join(ctx.outRoot, s.name);
    fs.mkdirSync(out, { recursive: true });
    const args = s.args({ out, shared: ctx.shared, dumpArg: ctx.dump ? [ctx.dump] : [] });
    const logFile = path.join(ctx.outRoot, `${s.name}.log`);
    const log = fs.createWriteStream(logFile);
    const t0 = Date.now();
    const env = {
      ...process.env,
      ...(ctx.db ? { QV_DB_PORT: String(ctx.db.port), QV_DB_DATADIR: ctx.db.dir } : {}),
      QV_TEST_SHARED: ctx.shared,
    };
    // Phải XÓA hẳn (để chuỗi rỗng Windows vẫn tính là có): Electron sẽ chạy như Node, không mở được cửa sổ
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.execPath, [path.join(SUITES_DIR, s.file), ...args], { cwd: ROOT, windowsHide: true, env });
    current = child;
    let buf = "";
    const lines = [];
    const onData = (chunk) => {
      log.write(chunk);
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        lines.push(line);
        if (VERBOSE) console.log(`  [${s.name}] ${line}`);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const limit = (s.ui ? 15 : 8) * MIN;
    const timer = setTimeout(() => {
      lines.push(`FAIL Quá ${limit / MIN} phút, dừng bộ test`);
      killTree(child.pid);
    }, limit);
    child.on("close", (code) => {
      clearTimeout(timer);
      current = null;
      if (buf) lines.push(buf);
      log.end();
      const isPass = (l) => /^\s*PASS\b/.test(l);
      const isFail = (l) => /^\s*FAIL\b/.test(l);
      const fails = [];
      lines.forEach((l, i) => {
        if (!isFail(l)) return;
        const detail = [];
        for (let j = i + 1; j < lines.length && detail.length < 6 && /^\s{3,}\S/.test(lines[j]) && !isPass(lines[j]) && !isFail(lines[j]); j++) detail.push(lines[j]);
        fails.push([l.trim(), ...detail.map((d) => "    " + d.trim().slice(0, 400))]);
      });
      const pass = lines.filter(isPass).length;
      const ok = code === 0 && fails.length === 0 && pass > 0;
      resolve({ s, ok, code, pass, fails, ms: Date.now() - t0, log: logFile, tail: ok ? [] : lines.slice(-15) });
    });
  });
}

// ---------------- Chính ----------------
(async () => {
  if (flag("--list")) {
    for (const s of SUITES) console.log(`${s.name.padEnd(16)} ${s.ui === true ? "giao diện (Electron)" : s.ui ? "máy chủ + giao diện" : "máy chủ"}${s.db ? ", database test" : ""}`);
    return;
  }
  const list = pickSuites();
  if (!list.length) {
    console.log("Không có bộ test nào khớp. Xem danh sách: node backend/tests/run.js --list");
    process.exit(1);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qv-test-"));
  const ctx = { outRoot: path.join(tmp, "ketqua"), shared: path.join(tmp, "chung"), db: null, dump: null };
  fs.mkdirSync(ctx.outRoot, { recursive: true });
  fs.mkdirSync(ctx.shared, { recursive: true });
  let cleaning = false;
  const cleanup = async (keepOut) => {
    if (cleaning) return;
    cleaning = true;
    if (current) killTree(current.pid);
    await stopDb(ctx.db);
    try {
      fs.rmSync(path.join(tmp, "db"), { recursive: true, force: true });
      if (!keepOut) fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  };
  process.on("SIGINT", async () => {
    console.log("\nDừng: tắt MariaDB test, xóa dữ liệu tạm...");
    await cleanup(true);
    process.exit(130);
  });

  const T0 = Date.now();
  const results = [];
  try {
    console.log(`Chạy ${list.length} bộ test${BACKEND_ONLY ? " (chỉ máy chủ)" : ""}. Kết quả tạm: ${tmp}`);
    if (list.some((s) => s.db)) {
      ctx.db = await startDb(tmp);
      console.log(`MariaDB test: cổng ${ctx.db.port}, dữ liệu tạm (không phải MySQL thật). Chương trình: ${BIN}`);
      if (list.some((s) => ["stockcount", "services", "cashbook", "video"].includes(s.name))) {
        ctx.dump = findDump();
        console.log(ctx.dump ? `Thử đồng bộ trên cấu trúc database thật lấy từ ${ctx.dump} (chỉ cấu trúc, bỏ dữ liệu)` : "Không có file sao lưu .sql: bỏ phần thử trên cấu trúc database thật");
      }
    }
    console.log("");
    for (const s of list) {
      process.stdout.write(`${s.name.padEnd(16)} `);
      const r = await runSuite(s, ctx);
      results.push(r);
      console.log(`${r.ok ? "OK  " : "LỖI"} ${String(r.pass).padStart(4)} PASS${r.fails.length ? `, ${r.fails.length} FAIL` : ""}  ${sec(r.ms)}`);
      if (!r.ok) {
        for (const f of r.fails.slice(0, 12)) console.log(f.map((l) => `    ${l}`).join("\n"));
        if (!r.fails.length) console.log(`    (thoát mã ${r.code}) ${r.tail.map((l) => "\n    | " + l).join("")}`);
        console.log(`    Nhật ký: ${r.log}`);
      }
      if (ctx.db && !ctx.db.isUp()) throw new Error("MariaDB test bị tắt giữa chừng");
    }
  } catch (err) {
    console.log(`\nLỖI: ${err.message}`);
    results.push({ ok: false, pass: 0, fails: [[err.message]], s: { name: "(chuẩn bị)" } });
  }
  const bad = results.filter((r) => !r.ok);
  const pass = results.reduce((n, r) => n + r.pass, 0);
  const fail = results.reduce((n, r) => n + r.fails.length, 0);
  console.log(`\n${bad.length ? "CÓ LỖI" : "TẤT CẢ ĐỀU QUA"}: ${results.length} bộ, ${pass} PASS, ${fail} FAIL, ${sec(Date.now() - T0)}`);
  if (bad.length) console.log(`Bộ lỗi: ${bad.map((r) => r.s.name).join(", ")}`);
  const keepOut = KEEP || bad.length > 0;
  await cleanup(keepOut);
  if (keepOut) console.log(`Nhật ký + ảnh chụp màn hình: ${path.join(tmp, "ketqua")}`);
  process.exit(bad.length ? 1 : 0);
})();
