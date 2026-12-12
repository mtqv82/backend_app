// SAO LƯU DỮ LIỆU (Cài đặt → Sao lưu)
// - Mỗi lần sao lưu: database -> 1 file <database>_<ngày-giờ>_<loại>.sql (mysqldump của XAMPP).
// - Ảnh (thư mục uploads: ảnh bảo hành, ảnh bài đăng Facebook) -> 1 file anh_quocvuong.zip duy nhất:
//   mỗi lần chỉ thêm ảnh mới, ảnh đã xoá trong phần mềm vẫn giữ trong file.
// - Giữ TẤT CẢ bản sao lưu, không tự xoá. Thư mục lưu đổi được (vd ổ HDD riêng); mặc định <thư mục phần mềm>\backups.
//   Ổ đã chọn hỏng / chưa cắm thì vẫn sao lưu tạm vào thư mục mặc định và báo lỗi.
// - Tự sao lưu mỗi ngày lúc giờ đã chọn; máy chủ tắt đúng giờ đó thì sao lưu bù ngay khi bật lại.
// - Khôi phục: sao lưu dữ liệu hiện tại trước, nạp lại database từ file, chép lại ảnh còn thiếu,
//   đồng bộ cấu trúc database theo code (bản cũ có thể thiếu bảng / cột mới). Lỗi giữa chừng thì tự trả lại như cũ.
// Cấu hình: lan-config.json mục "backup": { dir: "" (= mặc định), enabled: true, time: "22:00" }
const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");
const mysql = require("mysql2/promise");
const db = require("../config/db");
const zip = require("./zip");

const ROOT = path.join(__dirname, "..", "..");
const TYPES = { "tu-dong": "Tự động", "bam-tay": "Bấm tay", "truoc-cap-nhat": "Trước cập nhật", "truoc-khoi-phuc": "Trước khi khôi phục" };
const REGULAR = ["tu-dong", "bam-tay"]; // sao lưu định kỳ: tính "lần sao lưu gần nhất" theo 2 loại này
const NAME_RE = /^(.+)_(\d{8})-(\d{6})(?:_(tu-dong|bam-tay|truoc-cap-nhat|truoc-khoi-phuc))?\.sql$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const pad = (n) => String(n).padStart(2, "0");
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const exists = (p) => fs.promises.access(p).then(() => true, () => false);
const inside = (child, parent) => {
  const r = path.relative(path.resolve(parent), path.resolve(child));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const fmtGB = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const drive = (dir) => path.parse(path.resolve(dir)).root.replace(/\\$/, "");
const busyError = () => Object.assign(new Error("Đang sao lưu / khôi phục, chờ xong rồi thử lại."), { code: "BUSY" });

const self = {
  // Đường dẫn (test đổi được)
  CONFIG_PATH: path.join(ROOT, "lan-config.json"),
  UPLOADS: path.join(ROOT, "uploads"),
  DEFAULT_DIR: path.join(ROOT, "backups"),
  IMAGES: "anh_quocvuong.zip",
  STALE_HOURS: 48, // quá 2 ngày chưa có bản sao lưu định kỳ thì báo
  LOW_DISK: 2 * 1024 ** 3, // ổ lưu còn dưới 2 GB thì báo
  RETRY_MIN: 30, // tự sao lưu lỗi thì 30 phút sau thử lại
  FIRST_TICK_MS: 20000, // bật máy chủ 20 giây thì xem có cần sao lưu bù không
  TYPES,
  state: { running: null, step: "", last: null, lastTry: 0 },

  findDump: () => require("../migrations/dong_bo_cau_truc").findMysqldump(),
  /** mysql.exe nằm cạnh mysqldump.exe (XAMPP: C:\xampp\mysql\bin) */
  findClient(dumpBin) {
    if (dumpBin && path.isAbsolute(dumpBin)) {
      for (const n of ["mysql.exe", "mariadb.exe", "mysql", "mariadb"]) {
        const p = path.join(path.dirname(dumpBin), n);
        if (fs.existsSync(p)) return p;
      }
    }
    return /mariadb-dump/i.test(dumpBin || "") ? "mariadb" : "mysql";
  },
  syncSchema: () => require("../migrations/dong_bo_cau_truc").syncSchema({ apply: true, auto: true, noBackup: true }),

  // ---------- Cấu hình ----------
  conf() {
    const b = db.getConfig().backup || {};
    return { dir: typeof b.dir === "string" ? b.dir : "", enabled: b.enabled !== false, time: TIME_RE.test(b.time) ? b.time : "22:00" };
  },
  saveConf(c) {
    const config = db.getConfig();
    config.backup = { dir: c.dir, enabled: c.enabled, time: c.time };
    fs.writeFileSync(self.CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
  },
  dir: () => self.conf().dir || self.DEFAULT_DIR,
  validTime: (t) => TIME_RE.test(t),
  samePath,

  /** Kiểm tra thư mục lưu: đường dẫn đầy đủ, ổ có thật, tạo được, ghi được -> đường dẫn chuẩn */
  async checkDir(raw) {
    const s = String(raw || "").trim();
    if (!s || !path.isAbsolute(s) || (process.platform === "win32" && !/^([a-zA-Z]:\\|\\\\)/.test(s.replace(/\//g, "\\"))))
      throw new Error("Nhập đường dẫn đầy đủ trên máy chủ, ví dụ E:\\SaoLuu_QuocVuong");
    if (/[<>"|?*]/.test(s.replace(/^[a-zA-Z]:/, ""))) throw new Error('Đường dẫn có ký tự không dùng được (< > " | ? *).');
    const dir = path.resolve(s);
    if (inside(dir, self.UPLOADS)) throw new Error("Không lưu vào thư mục ảnh của phần mềm (uploads), chọn thư mục khác.");
    if (!(await exists(path.parse(dir).root))) throw new Error(`Không thấy ổ ${drive(dir)} trên máy chủ (ổ chưa lắp / chưa cắm / hỏng, hoặc bị đổi tên ổ).`);
    const why = (e) => (e.code === "EPERM" || e.code === "EACCES" ? "không có quyền ghi" : e.code === "EROFS" ? "ổ chỉ đọc" : e.code === "ENOSPC" ? "ổ đầy" : e.message);
    try {
      await fs.promises.mkdir(dir, { recursive: true });
    } catch (e) {
      throw new Error(`Không tạo được thư mục ${dir} (${why(e)}).`);
    }
    const probe = path.join(dir, `.qv-thu-ghi-${process.pid}.tmp`);
    try {
      await fs.promises.writeFile(probe, "ok");
      await fs.promises.unlink(probe);
    } catch (e) {
      throw new Error(`Không ghi được vào ${dir} (${why(e)}).`);
    }
    return dir;
  },

  /** Dung lượng ổ chứa thư mục */
  async disk(dir) {
    for (const p of [dir, path.parse(path.resolve(dir)).root]) {
      try {
        const s = await fs.promises.statfs(p);
        return { drive: drive(dir), free: s.bavail * s.bsize, total: s.blocks * s.bsize };
      } catch {
        /* thư mục chưa có: đo cả ổ */
      }
    }
    return null;
  },

  /** Các ổ trên máy chủ (để chọn nhanh ổ HDD mới lắp). Chạy PowerShell riêng: ổ mạng chết không làm treo server. */
  drivesCache: null,
  drives() {
    if (process.platform !== "win32") return Promise.resolve([]);
    if (self.drivesCache && Date.now() - self.drivesCache.at < 15000) return self.drivesCache.p;
    const ps =
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
      "Get-CimInstance Win32_LogicalDisk | Where-Object { ($_.DriveType -eq 2 -or $_.DriveType -eq 3) -and $_.Size -gt 0 } |" +
      " Select-Object DeviceID,DriveType,FreeSpace,Size,VolumeName | ConvertTo-Json -Compress";
    const p = new Promise((ok) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 10000 }, (err, out) => {
        if (err) return ok([]);
        try {
          const raw = JSON.parse(String(out).trim() || "[]");
          const sys = (process.env.SystemDrive || "C:").toUpperCase();
          ok(
            (Array.isArray(raw) ? raw : [raw])
              .map((d) => ({
                name: String(d.DeviceID || "").toUpperCase(),
                label: String(d.VolumeName || ""),
                removable: d.DriveType === 2,
                system: String(d.DeviceID || "").toUpperCase() === sys,
                free: Number(d.FreeSpace) || 0,
                total: Number(d.Size) || 0,
              }))
              .filter((d) => /^[A-Z]:$/.test(d.name))
              .sort((a, b) => (a.name < b.name ? -1 : 1)),
          );
        } catch {
          ok([]);
        }
      });
    });
    self.drivesCache = { at: Date.now(), p };
    return p;
  },

  // ---------- Danh sách ----------
  parseName(file, dbName) {
    const m = NAME_RE.exec(file);
    if (!m || (dbName && m[1] !== dbName)) return null;
    const [, , d, t, type] = m;
    const at = new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6));
    return Number.isNaN(at.getTime()) || stamp(at) !== `${d}-${t}` ? null : { file, type: type || "truoc-cap-nhat", at }; // ngày giờ sai (vd 31/02) thì bỏ
  },
  /** Bản sao lưu database trong thư mục, mới nhất trước. Thư mục chưa có -> [] */
  async list(dir) {
    const dbName = db.getConfig().mysql?.database;
    let names;
    try {
      names = await fs.promises.readdir(dir);
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
    const out = [];
    for (const f of names) {
      const x = self.parseName(f, dbName);
      if (!x) continue;
      try {
        out.push({ ...x, size: (await fs.promises.stat(path.join(dir, f))).size });
      } catch {
        /* vừa bị xoá */
      }
    }
    return out.sort((a, b) => b.at - a.at || (a.file < b.file ? 1 : -1));
  },

  // ---------- Sao lưu ----------
  mysqlArgs(cfg) {
    return [`--host=${cfg.host || "127.0.0.1"}`, `--port=${cfg.port || 3306}`, `--user=${cfg.user || "root"}`, "--default-character-set=utf8mb4"];
  },
  exec(bin, args, cfg, input) {
    return new Promise((ok, bad) => {
      const p = spawn(bin, args, { windowsHide: true, env: { ...process.env, MYSQL_PWD: cfg.password || "" } });
      let err = "";
      let done = false;
      const fail = (e) => !done && ((done = true), bad(e));
      p.stderr.on("data", (c) => (err += c).length > 4000 && (err = err.slice(-4000)));
      p.on("error", (e) => fail(new Error(`Không chạy được ${path.basename(bin)}: ${e.message}`)));
      p.on("close", (code) => {
        if (code === 0) return !done && ((done = true), ok());
        const msg = err.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ");
        fail(new Error(msg || `${path.basename(bin)} báo lỗi (mã ${code})`));
      });
      if (input) {
        p.stdin.on("error", () => {});
        const rs = fs.createReadStream(input);
        rs.on("error", (e) => (p.kill(), fail(e)));
        rs.pipe(p.stdin);
      }
    });
  },
  /** File .sql đủ khi kết thúc bằng dòng "-- Dump completed" */
  async complete(file) {
    const fh = await fs.promises.open(file, "r");
    try {
      const size = (await fh.stat()).size;
      const b = Buffer.alloc(Math.min(size, 400));
      await fh.read(b, 0, b.length, size - b.length);
      return b.toString("utf8").includes("Dump completed");
    } finally {
      await fh.close();
    }
  },
  /** Database -> 1 file .sql (ghi ra .part, đủ dòng "Dump completed" mới đổi tên) */
  async dumpDb(dir, type) {
    const cfg = db.getConfig().mysql || {};
    if (!cfg.database || !/^[\w$-]+$/.test(cfg.database)) throw new Error("Tên database trong lan-config.json không hợp lệ.");
    const bin = self.findDump();
    if (!bin) throw new Error("Không tìm thấy mysqldump (XAMPP: C:\\xampp\\mysql\\bin) để sao lưu database.");
    let d = new Date();
    let name = `${cfg.database}_${stamp(d)}_${type}.sql`;
    while (await exists(path.join(dir, name))) {
      d = new Date(d.getTime() + 1000);
      name = `${cfg.database}_${stamp(d)}_${type}.sql`;
    }
    const file = path.join(dir, name);
    const part = file + ".part";
    try {
      await self.exec(bin, [...self.mysqlArgs(cfg), "--single-transaction", "--routines", "--triggers", `--result-file=${part}`, cfg.database], cfg);
      if (!(await self.complete(part))) throw new Error("file không đầy đủ (thiếu dòng kết thúc)");
      await fs.promises.rename(part, file);
    } catch (e) {
      await fs.promises.rm(part, { force: true }).catch(() => {});
      throw new Error(`Sao lưu database lỗi: ${e.message}`);
    }
    return { file: name, size: (await fs.promises.stat(file)).size };
  },

  /** Mọi file trong uploads -> [{ name: "warranties/a.jpg", path, mtime, size }] */
  async walk(base = self.UPLOADS, rel = "", depth = 0) {
    let items;
    try {
      items = await fs.promises.readdir(path.join(base, rel), { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const it of items) {
      if (it.name.startsWith(".") || it.name.endsWith(".part")) continue;
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.isDirectory() && depth < 4) out.push(...(await self.walk(base, r, depth + 1)));
      else if (it.isFile()) {
        try {
          const st = await fs.promises.stat(path.join(base, r));
          if (st.size < 0xffffffff) out.push({ name: r, path: path.join(base, r), mtime: st.mtime, size: st.size });
        } catch {
          /* vừa bị xoá */
        }
      }
    }
    return out;
  },
  /** Ảnh -> anh_quocvuong.zip: chỉ thêm ảnh chưa có. File cũ hỏng thì đổi tên giữ lại, làm file mới. */
  async images(dir) {
    const zf = path.join(dir, self.IMAGES);
    let note = "";
    let have = new Set();
    if (await exists(zf)) {
      try {
        have = new Set((await zip.readIndex(zf)).entries.map((e) => e.name));
      } catch {
        const bad = zf.replace(/\.zip$/i, `_hong_${stamp(new Date())}.zip`);
        await fs.promises.rename(zf, bad);
        note = `File ảnh cũ bị hỏng, đã đổi tên thành ${path.basename(bad)} và làm file mới.`;
      }
    }
    const add = (await self.walk()).filter((f) => !have.has(f.name));
    let count = have.size;
    if (add.length || !(await exists(zf))) {
      self.state.step = `Đang sao lưu ${add.length} ảnh mới...`;
      count = await zip.append(zf, add);
    }
    return { file: self.IMAGES, added: add.length, count, size: (await fs.promises.stat(zf)).size, note };
  },

  /** Đổi thư mục: chép các bản cũ sang thư mục mới (file .sql + file ảnh) để mọi bản nằm một chỗ. Bản ở thư mục cũ vẫn giữ. */
  async copyOld(fromDir, toDir) {
    if (!fromDir || samePath(fromDir, toDir)) return 0;
    let n = 0;
    const list = await self.list(fromDir).catch(() => []);
    for (const [i, x] of list.entries()) {
      self.state.step = `Đang chép bản sao lưu cũ sang thư mục mới (${i + 1}/${list.length})...`;
      try {
        await fs.promises.copyFile(path.join(fromDir, x.file), path.join(toDir, x.file), fs.constants.COPYFILE_EXCL);
        n++;
      } catch (e) {
        if (e.code !== "EEXIST" && e.code !== "ENOENT") throw new Error(`Chép ${x.file} sang thư mục mới lỗi: ${e.message}`);
      }
    }
    const src = path.join(fromDir, self.IMAGES);
    const dst = path.join(toDir, self.IMAGES);
    if ((await exists(src)) && !(await exists(dst))) {
      self.state.step = "Đang chép file ảnh sang thư mục mới...";
      try {
        await fs.promises.copyFile(src, dst + ".part");
        await zip.readIndex(dst + ".part"); // file cũ hỏng thì không chép, lần sao lưu này làm file mới
        await fs.promises.rename(dst + ".part", dst);
        n++;
      } catch {
        await fs.promises.rm(dst + ".part", { force: true }).catch(() => {});
      }
    }
    return n;
  },

  /** Sao lưu (chưa khoá). Thư mục đã chọn không dùng được thì lưu tạm vào thư mục mặc định. */
  async backupNow(type, fromDir = null) {
    let dir;
    let fallback = "";
    try {
      dir = await self.checkDir(self.dir());
    } catch (e) {
      if (samePath(self.dir(), self.DEFAULT_DIR)) throw e;
      dir = await self.checkDir(self.DEFAULT_DIR);
      fallback = e.message;
    }
    for (const f of await fs.promises.readdir(dir)) if (f.endsWith(".part")) await fs.promises.rm(path.join(dir, f), { force: true }).catch(() => {}); // lần trước bị ngắt
    const copied = fallback ? 0 : await self.copyOld(fromDir, dir);
    self.state.step = "Đang sao lưu database...";
    const dbr = await self.dumpDb(dir, type);
    let images = null;
    try {
      images = await self.images(dir);
    } catch (e) {
      throw new Error(`Đã sao lưu database (${dbr.file}) nhưng sao lưu ảnh lỗi: ${e.message}`);
    }
    return { dir, fallback, copied, file: dbr.file, size: dbr.size, images };
  },
  async lock(type, fn) {
    if (self.state.running) throw busyError();
    self.state.running = type;
    self.state.step = "";
    try {
      return await fn();
    } finally {
      self.state.running = null;
      self.state.step = "";
    }
  },
  /** Sao lưu + ghi lại kết quả lần gần nhất. fromDir: vừa đổi thư mục -> chép các bản cũ sang trước. */
  run(type = "bam-tay", fromDir = null) {
    return self.lock(type, async () => {
      const t0 = Date.now();
      try {
        const r = await self.backupNow(type, fromDir);
        self.state.last = { at: new Date().toISOString(), ok: true, type, ms: Date.now() - t0, ...r };
        return self.state.last;
      } catch (e) {
        self.state.last = { at: new Date().toISOString(), ok: false, type, error: e.message };
        throw e;
      }
    });
  },
  /** Chạy nền (trả lời ngay, giao diện hỏi tình trạng cho tới khi xong). Đang bận thì báo lỗi BUSY. */
  start(type = "bam-tay", fromDir = null) {
    if (self.state.running) throw busyError();
    self.run(type, fromDir).catch((e) => console.error(`[Sao lưu] Lỗi: ${e.message}`));
  },

  // ---------- Khôi phục ----------
  /** Xoá hết bảng rồi nạp file .sql */
  async loadSql(file) {
    const cfg = db.getConfig().mysql || {};
    const bin = self.findClient(self.findDump());
    const conn = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database });
    try {
      await conn.query("SET FOREIGN_KEY_CHECKS = 0");
      const [rows] = await conn.query("SELECT TABLE_NAME n, TABLE_TYPE t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?", [cfg.database]);
      for (const r of rows) await conn.query(`DROP ${r.t === "VIEW" ? "VIEW" : "TABLE"} IF EXISTS \`${String(r.n).replace(/`/g, "``")}\``);
    } finally {
      await conn.end();
    }
    await self.exec(bin, [...self.mysqlArgs(cfg), cfg.database], cfg, file);
  },
  /** Chép lại ảnh có trong file zip mà thư mục uploads đang thiếu (ảnh đang có thì giữ nguyên) */
  async restoreImages(dir) {
    const zf = path.join(dir, self.IMAGES);
    if (!(await exists(zf))) return { restored: 0, no_file: true };
    const { entries } = await zip.readIndex(zf);
    const list = [];
    for (const e of entries) {
      const parts = e.name.split("/");
      if (e.name.endsWith("/") || parts.some((p) => !p || p === "." || p === ".." || /[\\:]/.test(p))) continue;
      const dest = path.join(self.UPLOADS, ...parts);
      if (!inside(dest, self.UPLOADS) || (await exists(dest))) continue;
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      list.push({ entry: e, dest });
    }
    await zip.extract(zf, list);
    return { restored: list.length };
  },
  restore(file) {
    return self.lock("khoi-phuc", async () => {
      const dir = await self.checkDir(self.dir());
      const item = (await self.list(dir)).find((x) => x.file === file);
      if (!item) throw new Error("Không thấy bản sao lưu này trong thư mục lưu.");
      const full = path.join(dir, file);
      if (!(await self.complete(full))) throw new Error("File sao lưu này không đầy đủ (thiếu dòng kết thúc), không khôi phục được.");
      // 1. Sao lưu dữ liệu hiện tại (để quay lại được)
      const t0 = Date.now();
      const before = await self.backupNow("truoc-khoi-phuc");
      self.state.last = { at: new Date().toISOString(), ok: true, type: "truoc-khoi-phuc", ms: Date.now() - t0, ...before };
      // 2. Nạp database; lỗi thì trả lại dữ liệu vừa sao lưu
      self.state.step = "Đang nạp lại database...";
      try {
        await self.loadSql(full);
      } catch (e) {
        self.state.step = "Khôi phục lỗi, đang trả lại dữ liệu cũ...";
        try {
          await self.loadSql(path.join(before.dir, before.file));
        } catch (e2) {
          throw new Error(`Khôi phục lỗi (${e.message}), trả lại dữ liệu cũ cũng lỗi (${e2.message}). Dữ liệu trước khi khôi phục ở file ${before.file}.`);
        }
        throw new Error(`Khôi phục lỗi nên đã trả lại dữ liệu như trước khi khôi phục. Chi tiết: ${e.message}`);
      }
      // 3. Cấu trúc database theo code hiện tại (bản cũ có thể thiếu bảng / cột mới)
      self.state.step = "Đang đồng bộ cấu trúc database...";
      let warn = "";
      try {
        await self.syncSchema();
      } catch (e) {
        warn = `Đồng bộ cấu trúc database lỗi: ${e.message}`;
      }
      // 4. Ảnh còn thiếu
      self.state.step = "Đang chép lại ảnh...";
      let images = { restored: 0 };
      try {
        images = await self.restoreImages(dir);
      } catch (e) {
        warn = [warn, `Chép lại ảnh lỗi: ${e.message}`].filter(Boolean).join(" ");
      }
      return { file, at: item.at.toISOString(), type: item.type, before: before.file, images, warn };
    });
  },

  // ---------- Tình trạng ----------
  async status() {
    const c = self.conf();
    const dir = self.dir();
    const notes = []; // { text, alert }: alert = lỗi cần xử lý (báo cả lúc mở phần mềm)
    const note = (text, alert = true) => notes.push({ text, alert });
    const last = self.state.last;
    if (last && !last.ok) note(`Lần sao lưu gần nhất bị lỗi: ${last.error}`);
    if (last?.ok && last.fallback) note(`Thư mục sao lưu không dùng được (${last.fallback}) nên đã lưu tạm vào ${last.dir}.`);
    if (c.dir && !(await exists(path.parse(path.resolve(dir)).root))) note(`Không thấy ổ ${drive(dir)} (thư mục lưu ${dir}). Ổ chưa cắm hoặc bị hỏng?`);

    let list = [];
    try {
      list = await self.list(dir);
    } catch (e) {
      note(`Không đọc được thư mục sao lưu ${dir}: ${e.message}`);
    }
    let images = null;
    const zf = path.join(dir, self.IMAGES);
    try {
      const st = await fs.promises.stat(zf);
      let count = null;
      try {
        count = (await zip.readIndex(zf)).entries.length;
      } catch {
        note(`File ảnh ${self.IMAGES} bị hỏng, lần sao lưu sau sẽ đổi tên giữ lại và làm file mới.`);
      }
      images = { file: self.IMAGES, size: st.size, at: st.mtime.toISOString(), count };
    } catch {
      /* chưa có */
    }

    const newest = list.find((x) => REGULAR.includes(x.type));
    const catchUp = c.enabled && !self.state.lastTry && !self.state.running; // máy chủ vừa bật, sắp tự sao lưu bù
    const hours = newest ? (Date.now() - newest.at) / 3600000 : Infinity;
    if (self.state.running) {
      /* đang chạy */
    } else if (!newest) {
      note(catchUp ? "Chưa có bản sao lưu nào, máy chủ sẽ tự sao lưu trong ít phút." : 'Chưa có bản sao lưu nào. Bấm "Sao lưu ngay".', false);
    } else if (hours > self.STALE_HOURS) {
      const days = Math.floor(hours / 24);
      if (!c.enabled) note(`Tự sao lưu đang tắt, lần sao lưu gần nhất cách đây ${days} ngày.`);
      else if (catchUp) note(`Đã ${days} ngày chưa sao lưu (máy chủ tắt), máy chủ sẽ tự sao lưu bù trong ít phút.`, false);
      else note(`Đã ${days} ngày chưa sao lưu được.`);
    }
    if (!c.enabled && hours <= self.STALE_HOURS) note("Tự sao lưu đang tắt.", false);
    const disk = await self.disk(dir);
    if (disk && disk.free < self.LOW_DISK) note(`Ổ ${disk.drive} sắp đầy (còn ${fmtGB(disk.free)}).`);

    return {
      dir,
      default_dir: self.DEFAULT_DIR,
      is_default: !c.dir,
      enabled: c.enabled,
      time: c.time,
      running: self.state.running,
      step: self.state.step,
      last,
      newest: newest ? { file: newest.file, type: newest.type, at: newest.at.toISOString(), size: newest.size } : null,
      list: list.map((x) => ({ file: x.file, type: x.type, type_name: TYPES[x.type], at: x.at.toISOString(), size: x.size })),
      total_size: list.reduce((s, x) => s + x.size, 0),
      images,
      disk,
      warnings: notes.map((n) => n.text),
      alerts: notes.filter((n) => n.alert).map((n) => n.text),
    };
  },

  // ---------- Tự sao lưu ----------
  /** Cần tự sao lưu chưa: giờ hẹn gần nhất đã qua mà chưa có bản sao lưu định kỳ nào sau giờ đó */
  async due(now = new Date()) {
    const c = self.conf();
    if (!c.enabled || self.state.running) return false;
    if (now.getTime() - self.state.lastTry < self.RETRY_MIN * 60000) return false;
    const [h, m] = c.time.split(":").map(Number);
    const slot = new Date(now);
    slot.setHours(h, m, 0, 0);
    if (slot > now) slot.setDate(slot.getDate() - 1);
    const newest = (await self.list(self.dir()).catch(() => [])).find((x) => REGULAR.includes(x.type));
    return !newest || newest.at < slot;
  },
  async tick() {
    try {
      if (!(await self.due())) return;
      self.state.lastTry = Date.now();
      const r = await self.run("tu-dong");
      console.log(`[Sao lưu] Đã tự sao lưu: ${r.file} + ảnh (thêm ${r.images.added}) vào ${r.dir}`);
    } catch (e) {
      if (e.code !== "BUSY") {
        console.error(`[Sao lưu] Tự sao lưu lỗi: ${e.message}`);
        require("./notify").notify({ level: "critical", type: "sao-luu", title: "Tự sao lưu không thành công", body: e.message, link: "page-settings#st-sec-backup", telegram: false });
      }
    }
  },
  timer: null,
  startSchedule() {
    if (self.timer) return;
    self.state.lastTry = 0;
    setTimeout(self.tick, self.FIRST_TICK_MS).unref?.(); // máy chủ tắt đúng giờ hẹn: sao lưu bù ngay khi bật
    self.timer = setInterval(self.tick, 60000);
    self.timer.unref?.();
  },
};

module.exports = self;
