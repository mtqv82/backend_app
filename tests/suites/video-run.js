// Test "Video làm theo mẫu" (backend): đồng bộ cấu trúc (3 bảng video_*) + API /api/video/templates, /api/video/projects
// + dựng THẬT bằng FFmpeg trên clip tự tạo (testsrc): bản xem trước từng cảnh, bản nháp nối thẳng, xuất bản cuối.
// Chỉ chạy trên MariaDB RIÊNG của test (tests/run.js tự bật) + thư mục video tạm. KHÔNG đụng MySQL / thư mục video thật.
// node video-run.js <rootDir> [backupSqlForSchemaOnly] [--keep]
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(process.argv[2]);
const DUMP = process.argv[3] && !process.argv[3].startsWith("--") ? path.resolve(process.argv[3]) : null;
const KEEP = process.argv.includes("--keep");
const BACKEND = path.join(ROOT, "backend");
const DB = "qv_sync_video_tmp";
const REALS = "qv_sync_realvideo_tmp";
for (const d of [DB, REALS]) if (!/^qv_sync_\w+_tmp$/.test(d)) throw new Error("chỉ chạy trên database tạm");
const testDb = require("../lib/test-db");
const cfg = testDb.config(); // MariaDB riêng của test (tests/run.js tự bật), không phải MySQL thật

const mysql = require(path.join(ROOT, "node_modules", "mysql2", "promise"));
const express = require(path.join(ROOT, "node_modules", "express"));

const results = [];
const check = (name, ok, info) => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && info !== undefined ? "\n     " + (typeof info === "string" ? info : JSON.stringify(info)).slice(0, 1200) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol) => Math.abs(Number(a) - Number(b)) <= tol;
async function capture(fn) {
  const lines = [];
  const log = console.log;
  const warn = console.warn;
  console.log = (...a) => lines.push(a.join(" "));
  console.warn = (...a) => lines.push(a.join(" "));
  try {
    return { ret: await fn(), lines };
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

// Thư mục video TẠM (services/video.js đọc config.video.dir)
const VDIR = fs.mkdtempSync(path.join(os.tmpdir(), "qv-video-test-"));
let pool = null;
const fakeConfig = { server: { api_port: 0 }, mysql: { ...cfg, database: DB }, video: { dir: VDIR } };
const fakeDb = {
  query: (...a) => pool.query(...a),
  getConnection: () => pool.getConnection(),
  getConfig: () => fakeConfig,
  updateConfig: () => {
    throw new Error("test không được gọi updateConfig");
  },
};
const key = require.resolve(path.join(BACKEND, "config", "db.js"));
require.cache[key] = { id: key, filename: key, loaded: true, exports: fakeDb };

// AI GIẢ (không gọi Claude / OpenAI thật, không tốn tiền): thay controllers/ai.ctrl.js
// mode: ok = gọi công cụ luu_mau với fakeAi.out | notool = trả lời chữ, không gọi công cụ | slow = chờ tới khi bị hủy | error = lỗi API
const fakeAi = { mode: "ok", ready: true, out: null, calls: [] };
const aiKey = require.resolve(path.join(BACKEND, "controllers", "ai.ctrl.js"));
require.cache[aiKey] = {
  id: aiKey,
  filename: aiKey,
  loaded: true,
  exports: {
    aiSummary: () => ({ ready: fakeAi.ready, provider: "claude", model: "claude-test" }),
    runAi: async (opts) => {
      fakeAi.calls.push(opts);
      if (fakeAi.mode === "slow") await new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      if (fakeAi.mode === "error") throw new Error("Claude: máy chủ AI quá tải");
      if (fakeAi.mode === "ok") await opts.exec(opts.tools[0].name, JSON.parse(JSON.stringify(fakeAi.out)), {});
      return { provider: "claude", model: "claude-test", cost: 0.0123, usage: { input: 1000, output: 200 } };
    },
  },
};

const video = require(path.join(BACKEND, "services", "video.js"));
const tpl = require(path.join(BACKEND, "services", "video-template.js"));

/** Tạo clip thử bằng FFmpeg (hình testsrc + tiếng sine) */
function makeClips() {
  const FF = video.ffmpegPath();
  if (!FF) throw new Error("Chưa có FFmpeg (npm install ffmpeg-static@5)");
  const goc = path.join(VDIR, "goc");
  const nhac = path.join(VDIR, "nhac");
  fs.mkdirSync(goc, { recursive: true });
  fs.mkdirSync(nhac, { recursive: true });
  const run = (args) => {
    const r = spawnSync(FF, ["-hide_banner", "-loglevel", "error", "-y", ...args], { windowsHide: true, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`Tạo clip thử lỗi: ${r.stderr}`);
  };
  const v = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
  run(["-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=5", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", ...v, "-c:a", "aac", "-shortest", path.join(goc, "clip-ngang.mp4")]);
  run(["-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=660:duration=4", ...v, "-c:a", "aac", "-shortest", path.join(goc, "clip-doc.mp4")]);
  run(["-f", "lavfi", "-i", "testsrc=size=640x480:rate=25:duration=3", ...v, "-an", path.join(goc, "clip-cam.mp4")]); // không có tiếng
  run(["-f", "lavfi", "-i", "sine=frequency=220:duration=6", "-c:a", "aac", path.join(nhac, "nhac-nen.m4a")]);
}

const SPEC = {
  settings: { aspect: "9:16", fit: "blur", logo: { on: true, corner: "tr", size: 12 }, audio: { keep: true, orig_vol: 100, music: "", music_vol: 35 }, fade: true, quality: 480 },
  music_mood: "sôi động",
  slots: [
    { title: "Mở đầu: cận sản phẩm", shot: "cận", dur: 2.5, guide: "Quay dọc, xoay chậm 5 giây", texts: [{ text: "{ten_sp}", pos: "top", size: "l", bg: "brand" }] },
    { title: "Chi tiết", shot: "cận", dur: 2, texts: [{ text: "Giá chỉ {gia}", pos: "bottom", from: 0.5, to: 1.5 }] },
    { title: "Kết: logo", shot: "toàn", dur: 1.5, texts: [] },
  ],
};

(async () => {
  let code = 1;
  let admin = null;
  let server = null;
  const origErr = console.error;
  console.error = () => {}; // service in lỗi dựng ra console: test tự kiểm tra
  try {
    const sync = require(path.join(BACKEND, "migrations", "dong_bo_cau_truc.js"));
    admin = mysql.createPool({ ...cfg, connectionLimit: 2, multipleStatements: false });
    const [[{ port }]] = await admin.query("SELECT @@port port");
    if (Number(port) !== cfg.port) throw new Error("sai máy chủ test");
    await testDb.verify(admin);

    // ================= A. Cấu trúc database thật (từ file sao lưu, bỏ dữ liệu) =================
    if (DUMP) {
      console.log("--- A. Đồng bộ trên cấu trúc database thật ---");
      await admin.query(`DROP DATABASE IF EXISTS \`${REALS}\``);
      await admin.query(`CREATE DATABASE \`${REALS}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      const sql = testDb.structureOnly(fs.readFileSync(DUMP, "utf8"));
      const r = spawnSync(testDb.bin("mysql.exe"), ["--no-defaults", "-h127.0.0.1", `-P${cfg.port}`, "-uroot", "--default-character-set=utf8mb4", REALS], {
        input: sql,
        encoding: "utf8",
        windowsHide: true,
      });
      check("Nạp cấu trúc (không dữ liệu) từ file sao lưu", r.status === 0, r.stderr);
      const [have] = await admin.query("SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE 'video\\_%'", [REALS]);
      const had = new Set(have.map((x) => x.t));
      const pv = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      const plan = pv.lines.join("\n").split("\n").filter((l) => /^\s*[+\-!~]\s/.test(l));
      console.log("     Kế hoạch xem trước:\n" + plan.map((l) => "       " + l.trim()).join("\n"));
      const adds = plan.filter((l) => /^\s*\+/.test(l));
      const want = ["video_templates", "video_projects", "video_project_slots"];
      check(
        "Xem trước: tạo 3 bảng video_templates, video_projects, video_project_slots (hoặc bản sao lưu đã có)",
        want.every((t) => had.has(t) || adds.some((l) => new RegExp(`bảng ${t} `).test(l))),
        { plan, had: [...had] },
      );
      check("Xem trước: không xóa gì (-), không mục cần sửa tay (!)", !plan.some((l) => /^\s*[-!]/.test(l)), plan);
      const ap = await capture(() => sync.syncSchema({ apply: true, db: REALS, auto: true, noBackup: true }));
      check(`Bật server (tự đồng bộ): làm ${ap.ret.done} việc, còn ${ap.ret.left}`, ap.ret.left === 0, ap.lines);
      const pv2 = await capture(() => sync.syncSchema({ apply: false, db: REALS }));
      check("Sau đồng bộ: đã khớp", /đã khớp/.test(pv2.lines.join("\n")) && !/^\s*[!+\-]\s/m.test(pv2.lines.join("\n")), pv2.lines);
      const [fks] = await admin.query(
        "SELECT TABLE_NAME t, CONSTRAINT_NAME n, DELETE_RULE d FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME LIKE 'video\\_%' ORDER BY n",
        [REALS],
      );
      check(
        "Khóa ngoại: xóa dự án xóa cảnh (CASCADE), xóa mẫu giữ dự án (SET NULL)",
        JSON.stringify(fks.map((f) => [f.n, f.d]).sort()) === JSON.stringify([["fk_vp_template", "SET NULL"], ["fk_vps_project", "CASCADE"]]),
        fks,
      );
    }

    // ================= B. Database tạm mới + clip thử =================
    console.log("--- B. API video làm theo mẫu ---");
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    const mk = await capture(() => sync.syncSchema({ apply: true, noBackup: true }));
    check("Tạo database tạm mới theo code", mk.ret.left === 0, mk.lines.slice(-8));
    pool = mysql.createPool({ ...cfg, database: DB, connectionLimit: 8 });
    const t0 = Date.now();
    makeClips();
    check(`Tạo 3 clip thử + 1 nhạc bằng FFmpeg (${Date.now() - t0} ms)`, fs.readdirSync(path.join(VDIR, "goc")).length === 3);

    const events = [];
    const app = express();
    app.set("io", { emit: (ev, d) => events.push({ ev, ...d }) });
    app.use("/api/video", express.json({ limit: "2mb" }));
    app.use("/api/video", require(path.join(BACKEND, "routes", "video.routes.js")));
    server = await new Promise((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    const base = `http://127.0.0.1:${server.address().port}/api/video`;
    const call = async (method, p, body) => {
      const res = await fetch(base + p, {
        method,
        headers: { "X-QV-Client": "may-test", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const type = res.headers.get("content-type") || "";
      if (/json/.test(type)) return { status: res.status, data: await res.json() };
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, type, size: buf.length };
    };
    const waitJob = async (ms = 180000) => {
      const t = Date.now();
      for (;;) {
        const s = video.status();
        if (s.state !== "running") return s;
        if (Date.now() - t > ms) throw new Error("Xuất video quá lâu");
        await sleep(200);
      }
    };
    const st = (proj) => proj.slots.map((s) => s.preview.state).join(",");

    // ---------- Mẫu ----------
    let r = await call("POST", "/templates", { name: "  ", spec: SPEC });
    check("Mẫu không tên -> 400", r.status === 400 && /tên mẫu/.test(r.data.error), r);
    r = await call("POST", "/templates", { name: "Mẫu rỗng", spec: { slots: [] } });
    check("Mẫu không có cảnh -> 400", r.status === 400 && /ít nhất 1 cảnh/.test(r.data.error), r);
    r = await call("POST", "/templates", { name: "Nhạc lạ", spec: { ...SPEC, settings: { ...SPEC.settings, audio: { music: "khong-co.mp3" } } } });
    check("Mẫu dùng nhạc không có trong thư viện -> 400", r.status === 400 && /Không tìm thấy nhạc/.test(r.data.error), r);
    r = await call("POST", "/templates", { name: "Quá nhiều chữ", spec: { slots: [{ texts: Array.from({ length: 7 }, (_, i) => ({ text: `dòng ${i}` })) }] } });
    check("Cảnh quá 6 dòng chữ -> 400", r.status === 400 && /tối đa 6/.test(r.data.error), r);

    r = await call("POST", "/templates", { name: "Review chuột kiểu A", note: "Theo video của kênh X", spec: SPEC });
    const T1 = r.data.template;
    check(
      "Tạo mẫu 3 cảnh: tổng 6 giây, chữ thay thế ten_sp + gia (có tên dễ hiểu)",
      r.status === 200 && T1.slots === 3 && T1.total === 6 && JSON.stringify(T1.vars) === JSON.stringify([{ key: "ten_sp", label: "Tên sản phẩm" }, { key: "gia", label: "Giá" }]),
      r.data,
    );
    check(
      "  ... chữ được chuẩn hóa (vị trí, cỡ, màu mặc định; to = 0 nghĩa là đến hết cảnh)",
      JSON.stringify(T1.spec.slots[1].texts[0]) === JSON.stringify({ text: "Giá chỉ {gia}", pos: "bottom", size: "m", color: "#ffffff", bg: "dark", from: 0.5, to: 1.5 }),
      T1.spec.slots[1].texts,
    );
    r = await call("PUT", `/templates/${T1.id}`, { name: "Review chuột kiểu A", note: "", spec: { ...SPEC, music_mood: "vui" } });
    check("Sửa mẫu", r.status === 200 && r.data.template.spec.music_mood === "vui" && r.data.template.note === "", r.data);
    r = await call("POST", `/templates/${T1.id}/copy`);
    const T2 = r.data.template;
    check("Nhân bản mẫu: tên thêm (bản sao)", r.status === 200 && T2.name === "Review chuột kiểu A (bản sao)" && T2.slots === 3, r.data);
    r = await call("GET", "/templates");
    check("Danh sách 2 mẫu", r.status === 200 && r.data.templates.length === 2, r.data);
    r = await call("GET", "/templates/99999");
    check("Mẫu không có -> 404", r.status === 404, r);
    r = await call("DELETE", `/templates/${T2.id}`);
    check("Xóa mẫu bản sao", r.status === 200 && (await call("GET", "/templates")).data.templates.length === 1);

    // ---------- Dự án ----------
    r = await call("POST", "/projects", {});
    check("Tạo dự án chưa chọn mẫu -> 400", r.status === 400, r);
    r = await call("POST", "/projects", { template_id: T1.id, name: "Chuột G102" });
    let P = r.data.project;
    const PID = P.id;
    check(
      "Tạo dự án từ mẫu: 3 cảnh trống, chữ thay thế chưa điền, khung 9:16",
      r.status === 200 && P.slots.length === 3 && st(P) === "empty,empty,empty" && P.vars.map((v) => `${v.key}=${v.value}`).join(",") === "ten_sp=,gia=" && P.settings.aspect === "9:16",
      P,
    );
    check(
      "  ... cảnh chép đủ nội dung, hướng dẫn quay, độ dài, chữ",
      P.slots[0].title === "Mở đầu: cận sản phẩm" && P.slots[0].guide === "Quay dọc, xoay chậm 5 giây" && P.slots[0].dur === 2.5 && P.slots[0].texts[0].text === "{ten_sp}",
      P.slots[0],
    );
    const [S1, S2, S3] = P.slots.map((s) => s.id);

    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { status: "OK" });
    check("Duyệt cảnh chưa có clip -> 400", r.status === 400 && /chưa có clip/.test(r.data.error), r);
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { clip_file: "khong-co.mp4" });
    check("Gắn clip không có -> 400", r.status === 400, r);

    // Gắn clip -> tự dựng bản xem trước
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { clip_file: "clip-ngang.mp4" });
    P = r.data.project;
    check(
      "Gắn clip 5 giây vào cảnh 2,5 giây: lấy 0 -> 2,5, chờ duyệt, đang dựng xem trước",
      r.status === 200 && P.slots[0].start === 0 && P.slots[0].end === 2.5 && P.slots[0].status === "READY" && ["queued", "running"].includes(P.slots[0].preview.state) && P.slots[0].clip_duration === 5,
      P.slots[0],
    );
    let t = Date.now();
    await tpl.whenIdle();
    P = (await call("GET", `/projects/${PID}`)).data.project;
    const key1 = P.slots[0].preview.key;
    check(`Bản xem trước cảnh 1 xong (${Date.now() - t} ms)`, P.slots[0].preview.state === "ready", P.slots[0].preview);
    r = await call("GET", `/projects/${PID}/slots/${S1}/preview`);
    check("Tải bản xem trước: video/mp4", r.status === 200 && /video\/mp4/.test(r.type) && r.size > 1000, r);
    let pr = await video.probe(await tpl.slotPreviewFile(PID, S1));
    check("  ... 480p dọc 480x854, dài 2,5 giây, có tiếng", pr.width === 480 && pr.height === 854 && near(pr.duration, 2.5, 0.15) && pr.audio, pr);

    // Sửa chữ -> dựng lại riêng cảnh đó; hoàn tác -> bản cũ có sẵn
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { texts: [{ text: "{ten_sp} chính hãng", pos: "top", size: "l", bg: "brand" }] });
    P = r.data.project;
    check("Sửa chữ cảnh 1: mã xem trước đổi, có thể hoàn tác", P.slots[0].preview.key !== key1 && P.slots[0].can_undo && P.slots[0].preview.state !== "ready", P.slots[0]);
    await tpl.whenIdle();
    r = await call("POST", `/projects/${PID}/slots/${S1}/undo`);
    P = r.data.project;
    check("Hoàn tác: về chữ cũ, bản xem trước cũ dùng lại ngay (không dựng lại)", P.slots[0].texts[0].text === "{ten_sp}" && P.slots[0].preview.key === key1 && P.slots[0].preview.state === "ready", P.slots[0]);
    await tpl.whenIdle();

    // Điểm cắt
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { start: 4.95, end: 5 });
    check("Đoạn cắt dưới 0,2 giây -> 400", r.status === 400 && /quá ngắn/.test(r.data.error), r);
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { start: 1, end: 999 });
    check("Điểm cuối quá độ dài clip -> lấy tới hết clip (1 -> 5)", r.status === 200 && r.data.project.slots[0].start === 1 && r.data.project.slots[0].end === 5, r.data.project?.slots[0]);
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { start: 0, end: 2.5, status: "OK" });
    check("Cắt lại 0 -> 2,5 + duyệt cùng lúc: đã duyệt, dùng lại bản xem trước cũ", r.data.project.slots[0].status === "OK" && r.data.project.slots[0].preview.key === key1, r.data.project.slots[0]);
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { note: "ok rồi" });
    check("Sửa ghi chú không làm mất duyệt", r.data.project.slots[0].status === "OK" && r.data.project.slots[0].note === "ok rồi", r.data.project.slots[0]);
    r = await call("PUT", `/projects/${PID}/slots/${S1}`, { status: "maybe" });
    check("Trạng thái lạ -> 400", r.status === 400, r);

    // 2 cảnh còn lại: clip dọc, clip không tiếng
    await call("PUT", `/projects/${PID}/slots/${S2}`, { clip_file: "clip-doc.mp4" });
    r = await call("PUT", `/projects/${PID}/slots/${S3}`, { clip_file: "clip-cam.mp4", status: "REDO", note: "quay lại cho sáng" });
    check("Cảnh 3: gắn clip + đánh dấu cần sửa kèm ghi chú", r.data.project.slots[2].status === "REDO" && r.data.project.slots[2].note === "quay lại cho sáng", r.data.project.slots[2]);
    t = Date.now();
    await tpl.whenIdle();
    P = (await call("GET", `/projects/${PID}`)).data.project;
    check(`Dựng xem trước cảnh 2 + 3 (${Date.now() - t} ms)`, st(P) === "ready,ready,ready" && P.total === 6, { st: st(P), total: P.total });
    pr = await video.probe(await tpl.slotPreviewFile(PID, S3));
    check("  ... clip không tiếng vẫn có tiếng câm (để nối được), 1,5 giây", pr.audio && near(pr.duration, 1.5, 0.15), pr);

    // Bản nháp cả video
    r = await call("POST", `/projects/${PID}/draft`);
    check("Xem nháp: đưa vào hàng đợi", r.status === 200 && ["queued", "running"].includes(r.data.project.draft.state), r.data.project?.draft);
    t = Date.now();
    await tpl.whenIdle();
    P = (await call("GET", `/projects/${PID}`)).data.project;
    check(`Bản nháp nối thẳng xong (${Date.now() - t} ms)`, P.draft.state === "ready", P.draft);
    r = await call("GET", `/projects/${PID}/draft`);
    pr = await video.probe(await tpl.draftPath(PID));
    check("  ... dài 6 giây (2,5 + 2 + 1,5), 480x854, có tiếng", r.status === 200 && near(pr.duration, 6, 0.3) && pr.width === 480 && pr.height === 854 && pr.audio, pr);

    // Nhạc nền: bản xem trước giữ nguyên, bản nháp phải làm lại
    r = await call("PUT", `/projects/${PID}`, { settings: { audio: { music: "khong-co.m4a" } } });
    check("Chọn nhạc không có -> 400", r.status === 400, r);
    r = await call("PUT", `/projects/${PID}`, { settings: { audio: { music: "nhac-nen.m4a", music_vol: 50 } } });
    P = r.data.project;
    check(
      "Thêm nhạc nền: cảnh vẫn dùng bản xem trước cũ, bản nháp cần làm lại",
      st(P) === "ready,ready,ready" && P.draft.state === "none" && P.settings.audio.music === "nhac-nen.m4a",
      { st: st(P), d: P.draft },
    );
    await call("POST", `/projects/${PID}/draft`);
    await tpl.whenIdle();
    P = (await call("GET", `/projects/${PID}`)).data.project;
    pr = await video.probe(await tpl.draftPath(PID));
    check("  ... bản nháp có nhạc, vẫn 6 giây", P.draft.state === "ready" && near(pr.duration, 6, 0.3) && pr.audio, { d: P.draft, pr });

    // Chữ thay thế
    r = await call("POST", `/projects/${PID}/export`, {});
    check("Xuất khi chưa điền tên sản phẩm, giá -> 400 MISSING_VARS", r.status === 400 && r.data.code === "MISSING_VARS" && /Tên sản phẩm, Giá/.test(r.data.error), r.data);
    r = await call("PUT", `/projects/${PID}`, { vars: { ten_sp: "Chuột Logitech G102", gia: "350.000đ" } });
    P = r.data.project;
    check(
      "Điền chữ thay thế: chỉ cảnh 1, 2 (có dùng) phải dựng lại, cảnh 3 giữ",
      P.slots[2].preview.state === "ready" && P.slots[0].preview.state !== "ready" && P.slots[1].preview.state !== "ready" && P.vars[0].value === "Chuột Logitech G102",
      { st: st(P), vars: P.vars },
    );
    await tpl.whenIdle();

    // Đổi khung hình -> dựng lại mọi cảnh
    r = await call("PUT", `/projects/${PID}`, { name: "Chuột G102 - ngang", settings: { aspect: "16:9" } });
    check("Đổi tên + khung 16:9: mọi cảnh dựng lại", r.data.project.name === "Chuột G102 - ngang" && r.data.project.slots.every((s) => s.preview.state !== "ready"), st(r.data.project));
    await tpl.whenIdle();
    pr = await video.probe(await tpl.slotPreviewFile(PID, S2));
    check("  ... cảnh clip dọc ra khung ngang 854x480", pr.width === 854 && pr.height === 480, pr);

    // Thời gian chữ khi ghép cả video
    P = (await call("GET", `/projects/${PID}`)).data.project;
    const spec = tpl.exportSpec({ p: P, settings: P.settings, slots: P.slots });
    check(
      "Xuất: chữ cảnh 1 từ 0 -> 2,5; chữ cảnh 2 dời theo cảnh trước (3 -> 4), đã thay tên + giá",
      JSON.stringify(spec.texts.map((x) => [x.text, x.from, x.to])) === JSON.stringify([["Chuột Logitech G102", 0, 2.5], ["Giá chỉ 350.000đ", 3, 4]]),
      spec.texts,
    );

    // Thêm cảnh trống -> xuất bị chặn, bỏ qua cảnh trống thì được
    r = await call("POST", `/projects/${PID}/slots`, { after_id: S1, title: "Cảnh thêm" });
    P = r.data.project;
    const S4 = P.slots[1].id;
    check(
      "Thêm cảnh sau cảnh 1: thành cảnh 2, các cảnh sau lùi 1",
      P.slots.map((s) => s.title).join("|") === "Mở đầu: cận sản phẩm|Cảnh thêm|Chi tiết|Kết: logo" && P.slots.map((s) => s.idx).join() === "0,1,2,3",
      P.slots.map((s) => [s.idx, s.title]),
    );
    r = await call("POST", `/projects/${PID}/export`, {});
    check("Xuất khi còn cảnh trống -> 400 EMPTY_SLOTS (cảnh 2)", r.status === 400 && r.data.code === "EMPTY_SLOTS" && /Cảnh 2 /.test(r.data.error), r.data);
    r = await call("POST", `/projects/${PID}/export`, { skip_empty: true });
    check("Xuất bỏ qua cảnh trống: bắt đầu", r.status === 200 && r.data.job.state === "running", r.data);
    t = Date.now();
    const job = await waitJob();
    check(`Xuất bản cuối xong (${Date.now() - t} ms)`, job.state === "done", job);
    await sleep(100); // onDone ghi database ngay sau khi xong
    P = (await call("GET", `/projects/${PID}`)).data.project;
    check("Dự án ghi tên file đã xuất, trạng thái DONE", P.status === "DONE" && P.output_file === job.name, { status: P.status, out: P.output_file, job: job.name });
    pr = await video.probe(path.join(VDIR, "xuat", job.name));
    check("  ... file xuất 854x480 (16:9, 480p), dài 6 giây, có tiếng", pr.width === 854 && pr.height === 480 && near(pr.duration, 6, 0.3) && pr.audio, pr);

    // Sắp xếp / xóa cảnh
    r = await call("POST", `/projects/${PID}/slots/${S3}/move`, { dir: -1 });
    check("Đưa cảnh 'Kết' lên trước 'Chi tiết'", r.data.project.slots.map((s) => s.title).join("|") === "Mở đầu: cận sản phẩm|Cảnh thêm|Kết: logo|Chi tiết", r.data.project.slots.map((s) => s.title));
    r = await call("POST", `/projects/${PID}/slots/${S1}/move`, { dir: -1 });
    check("Cảnh đầu không lên được nữa (giữ nguyên)", r.status === 200 && r.data.project.slots[0].id === S1);
    r = await call("DELETE", `/projects/${PID}/slots/${S4}`);
    check("Xóa cảnh trống: còn 3 cảnh, đánh số lại 0..2", r.data.project.slots.map((s) => s.idx).join() === "0,1,2" && r.data.project.slots.length === 3, r.data.project.slots.map((s) => [s.idx, s.title]));

    // Danh sách
    r = await call("GET", "/projects");
    const L = r.data.projects.find((x) => x.id === PID);
    check("Danh sách dự án: 3/3 cảnh có clip, 1 đã duyệt, ảnh bìa = clip cảnh đầu, khung 16:9", L && L.slots === 3 && L.filled === 3 && L.approved === 1 && L.cover === "clip-ngang.mp4" && L.aspect === "16:9", L);

    // Không xóa được file đang dùng
    r = await call("DELETE", "/file/goc/clip-ngang.mp4");
    check("Xóa video gốc đang dùng -> 400, báo dự án nào", r.status === 400 && /Chuột G102 - ngang/.test(r.data.error), r.data);
    r = await call("DELETE", "/file/nhac/nhac-nen.m4a");
    check("Xóa nhạc đang dùng -> 400", r.status === 400 && /đang dùng/.test(r.data.error), r.data);

    // Xuất video kiểu cũ (dựng tay) vẫn chạy sau khi tách hàm encode
    r = await call("POST", "/render", { clips: [{ file: "clip-doc.mp4", start: 0, end: 1 }], texts: [{ text: "Thử", from: 0, to: 0 }], aspect: "1:1", quality: 480, name: "dung-tay" });
    const j2 = await waitJob();
    pr = j2.state === "done" ? await video.probe(path.join(VDIR, "xuat", j2.name)) : {};
    check("Dựng tay (POST /render) vẫn xuất được: 480x480, 1 giây", r.status === 200 && j2.state === "done" && pr.width === 480 && pr.height === 480 && near(pr.duration, 1, 0.2), { j2, pr });

    // Xóa mẫu: dự án giữ nguyên
    r = await call("DELETE", `/templates/${T1.id}`);
    P = (await call("GET", `/projects/${PID}`)).data.project;
    check("Xóa mẫu: dự án vẫn còn, nhớ tên mẫu", r.status === 200 && P.template_id === null && P.template_name === "Review chuột kiểu A" && P.slots.length === 3, P);

    // Xóa dự án: bản xem trước + nháp bị dọn, file đã xuất giữ lại
    const dir = path.join(VDIR, ".cache", "du-an");
    const before = fs.readdirSync(dir).filter((f) => f.startsWith(`p${PID}-`)).length;
    r = await call("DELETE", `/projects/${PID}`);
    const after = fs.readdirSync(dir).filter((f) => f.startsWith(`p${PID}-`)).length;
    check(`Xóa dự án: dọn ${before} file xem trước / nháp, file đã xuất vẫn còn`, r.status === 200 && before > 0 && after === 0 && fs.existsSync(path.join(VDIR, "xuat", job.name)), { before, after });
    r = await call("GET", `/projects/${PID}`);
    check("Dự án đã xóa -> 404", r.status === 404);
    r = await call("DELETE", "/file/goc/clip-ngang.mp4");
    check("Hết dùng thì xóa được video gốc", r.status === 200, r.data);

    // ================= C. AI phân tích video mẫu -> mẫu (AI giả) =================
    console.log("--- C. AI phân tích video mẫu ---");
    const VA = require(path.join(BACKEND, "services", "video-analyze.js"));
    // Đơn vị: chia cảnh, chọn ảnh
    let sc = VA._buildScenes([2, 2.2, 4.5], 6);
    check("Chia cảnh: bỏ cảnh chớp < 0,5 giây -> 0-2 | 2-4,5 | 4,5-6", JSON.stringify(sc) === JSON.stringify([{ start: 0, end: 2 }, { start: 2, end: 4.5 }, { start: 4.5, end: 6 }]), sc);
    sc = VA._buildScenes(Array.from({ length: 99 }, (_, i) => (i + 1) * 0.6), 60);
    check(
      "Chia cảnh: 100 cảnh -> gộp còn 30, liền nhau, phủ 0 -> 60",
      sc.length === 30 && sc[0].start === 0 && sc[29].end === 60 && sc.every((s, i) => i === 0 || s.start === sc[i - 1].end),
      sc.length,
    );
    let fr = VA._pickFrames([{ start: 0, end: 60 }]);
    check("Chọn ảnh: 1 cảnh dài 60 giây -> 15 ảnh cách đều 4 giây", fr.length === 15 && fr[0].t === 2 && fr[14].t === 58, fr.map((f) => f.t));
    fr = VA._pickFrames(sc);
    check("Chọn ảnh: 30 cảnh -> 30 ảnh (mỗi cảnh 1)", fr.length === 30 && new Set(fr.map((f) => f.scene)).size === 30, fr.length);
    check("Khung gần nhất: 1080x1920 -> 9:16, 1920x1080 -> 16:9, 1080x1350 -> 4:5", VA._closestAspect(1080, 1920) === "9:16" && VA._closestAspect(1920, 1080) === "16:9" && VA._closestAspect(1080, 1350) === "4:5");

    // Video mẫu tổng hợp: đỏ 2s | trắng chớp 0,2s | testsrc2 2,3s | xanh 1,5s -> chuyển cảnh thật ở 2 và 4,5
    const FF = video.ffmpegPath();
    const mk1 = (args) => spawnSync(FF, ["-hide_banner", "-loglevel", "error", "-y", ...args], { windowsHide: true, encoding: "utf8" });
    const SAMPLE = "mau-quang-cao.mp4";
    let mr = mk1([
      ...["-f", "lavfi", "-i", "color=c=red:s=720x1280:r=30:d=2"],
      ...["-f", "lavfi", "-i", "color=c=white:s=720x1280:r=30:d=0.2"],
      ...["-f", "lavfi", "-i", "testsrc2=s=720x1280:r=30:d=2.3"],
      ...["-f", "lavfi", "-i", "color=c=blue:s=720x1280:r=30:d=1.5"],
      ...["-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", path.join(VDIR, "goc", SAMPLE)],
    ]);
    mr = mr.status === 0 ? mk1(["-f", "lavfi", "-i", "color=c=black:s=64x64:r=1:d=601", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(VDIR, "goc", "mau-qua-dai.mp4")]) : mr;
    check("Tạo video mẫu thử (4 đoạn màu) + video 601 giây", mr.status === 0, mr.stderr);

    const cuts = await VA._detectCuts(path.join(VDIR, "goc", SAMPLE), 6);
    sc = VA._buildScenes(cuts, 6);
    check(
      "FFmpeg tìm chỗ chuyển cảnh: 2 | 2,2 | 4,5 -> 3 cảnh",
      sc.length === 3 && near(sc[0].end, 2, 0.05) && near(sc[1].end, 4.5, 0.05),
      { cuts, sc },
    );

    fakeAi.out = {
      name: "Review chuột nhịp nhanh",
      note: "Mở đầu cận sản phẩm, chữ to, cắt nhanh.",
      aspect: "9:16",
      fade: false,
      music_mood: "sôi động, nhịp nhanh",
      slots: [
        { title: "Cận hộp sản phẩm", shot: "Cận", guide: "Quay dọc, hộp giữa khung.", dur: 2, ref_start: 0, ref_end: 2, texts: [{ text: "{ten_sp}", pos: "top", size: "xl", color: "#FFD400", bg: "none" }] },
        { title: "Tay cầm chuột", shot: "Cận tay cầm", guide: "Tay cầm chuột xoay chậm.", dur: 2.5, ref_start: 2, ref_end: 4.5, texts: [{ text: "Chỉ {gia}", pos: "giữa", from: 0.5, to: 2 }] },
        { title: "Kết: liên hệ", shot: "Toàn", guide: "Logo + số điện thoại.", ref_start: 4.5, ref_end: 99, texts: [{ text: "Gọi {sdt}", pos: "bottom", bg: "brand" }, { text: "" }] },
      ],
    };
    r = await call("GET", "/analyze");
    check("GET /analyze: chưa có việc, AI sẵn sàng, tối đa 600 giây", r.status === 200 && r.data.job === null && r.data.ai.ready && r.data.max_dur === 600, r.data);
    // Chia cảnh video mẫu: ghi mốc tay / chia đều / tự động mà không có chỗ cắt thì chia theo thời gian
    {
      const an = require(path.join(BACKEND, "services", "video-analyze.js"));
      check("Mốc cắt: '5, 12.5, 1:05, 99, abc, 5' -> 5; 12.5; 65 (bỏ mốc ngoài video, chữ lạ, trùng)", JSON.stringify(an._parseMarks("5, 12.5, 1:05, 99, abc, 5", 70)) === "[5,12.5,65]", an._parseMarks("5, 12.5, 1:05, 99, abc, 5", 70));
      let rs = await an._resolveScenes(path.join(video.sub("goc"), "clip-ngang.mp4"), 5, { mode: "marks", marks: "2" });
      check("Tự ghi mốc 2 giây (clip 5 giây) -> 2 cảnh 0–2 và 2–5", rs.how === "marks" && rs.scenes.length === 2 && rs.scenes[1].start === 2 && rs.scenes[1].end === 5, rs);
      rs = await an._resolveScenes(path.join(video.sub("goc"), "clip-ngang.mp4"), 5, { mode: "even", every: 2 });
      check("Chia đều mỗi 2 giây (clip 5 giây) -> 3 cảnh, phủ hết video", rs.how === "even" && rs.scenes.length === 3 && rs.scenes[0].start === 0 && rs.scenes[2].end === 5, rs);
      let bad = "";
      fakeAi.mode = "ok";
      r = await call("POST", "/analyze", { file: SAMPLE, split: { mode: "marks", marks: "abc" } });
      bad = r.data?.error || "";
      check("Tự ghi mốc nhưng không có mốc hợp lệ -> báo lỗi rõ", r.status >= 400 && /mốc cắt hợp lệ/.test(bad), r.data);
    }
    // ---- Duyệt video thô ----
    {
      const savedOut = fakeAi.out;
      const [V1, V2] = fs.readdirSync(video.sub("goc")).filter((n) => /\.mp4$/.test(n)).sort();
      r = await call("GET", "/review");
      check("GET /review: chưa có việc, AI sẵn sàng, tối đa 8 video", r.status === 200 && r.data.job === null && r.data.ai.ready && r.data.max_clips === 8, r.data);
      r = await call("POST", "/review", { files: [] });
      check("Duyệt không chọn video -> báo lỗi", r.status === 400 && /ít nhất 1 video/.test(r.data.error), r.data);
      r = await call("POST", "/review", { files: ["khong-co.mp4"] });
      check("  ... video không có trong thư viện -> báo lỗi", r.status >= 400, r.data);
      r = await call("POST", "/review", { files: Array.from({ length: 9 }, (_, i) => `v${i}.mp4`) });
      check("  ... quá 8 video -> báo lỗi", r.status === 400 && /tối đa 8/.test(r.data.error), r.data);
      fakeAi.out = {
        overall: { summary: "Bộ video tạm ổn.", ready: false },
        clips: [
          {
            file: `${V1}`,
            verdict: "dùng được",
            score: 8.4,
            summary: "Rõ, đủ sáng.",
            good_parts: [{ start: 1, end: 99, note: "Cận sản phẩm" }],
            problems: [{ start: 2, end: 3, type: "kiểu-lạ", detail: "Hơi rung" }],
            reshoot: "",
          },
          { file: `${V2}`, verdict: "không-rõ", score: 40, summary: "", good_parts: [], problems: [], reshoot: "" },
        ],
        missing_shots: [{ title: "Cận cổng kết nối", how: "Đặt máy sát cổng" }, { title: "", how: "x" }],
        order: [{ file: `${V1}`, start: 0, end: 2, why: "Mở đầu" }, { file: "ma-ma.mp4", start: 0, end: 1, why: "Không có" }],
      };
      fakeAi.mode = "ok";
      const n0 = fakeAi.calls.length;
      r = await call("POST", "/review", { files: [`${V1}`, `${V2}`], context: "review chuột" });
      check("Bắt đầu duyệt 2 video: chạy nền", r.status === 200 && r.data.job.state === "running" && r.data.job.files.length === 2, r.data);
      let rj;
      for (let i = 0; i < 300; i++) {
        rj = (await call("GET", "/review")).data.job;
        if (rj.state !== "running") break;
        await sleep(100);
      }
      check("Duyệt xong", rj.state === "done" && rj.percent === 100 && rj.provider === "claude" && rj.cost > 0, rj);
      const ca = fakeAi.calls[n0];
      const pr = ca.history[0].content;
      check(
        "Gửi AI: ảnh JPEG của cả 2 video + số đo thật (độ sáng) + lời dặn, công cụ luu_danh_gia",
        ca.history[0].images.length >= 6 && ca.history[0].images.every((x) => x.media_type === "image/jpeg") && pr.includes(V1) && /độ sáng trung bình \d+\/255/.test(pr) && /review chuột/.test(pr) && ca.tools[0].name === "luu_danh_gia" && ca.maxRounds === 1,
        pr.slice(0, 800),
      );
      const rep = rj.report;
      const [c1, c2] = rep.clips;
      check("Báo cáo: đoạn đẹp kẹp trong video (99 -> hết clip), điểm làm tròn", c1.verdict === "dùng được" && c1.score === 8 && c1.good_parts[0].end === c1.duration, c1);
      check("  ... loại lỗi lạ -> 'khác'; verdict lạ -> 'dùng một phần', điểm kẹp 1-10, thiếu lời quay lại thì có chữ mặc định", c1.problems[0].type === "khác" && c2.verdict === "dùng một phần" && c2.score === 10 && /chưa ghi/.test(c2.reshoot), c2);
      check("  ... cảnh thiếu không tên bị bỏ; thứ tự có file lạ bị bỏ; số đo kèm theo", rep.missing_shots.length === 1 && rep.order.length === 1 && rep.order[0].file === `${V1}` && c1.metrics.brightness > 0, rep);
      check("  ... kết quả lưu ra đĩa (mở lại app vẫn thấy)", fs.existsSync(path.join(video.sub(".cache"), "danh-gia.json")));
      fakeAi.mode = "slow";
      r = await call("POST", "/review", { files: [`${V1}`] });
      const r409 = await call("POST", "/review", { files: [`${V1}`] });
      check("Đang duyệt mà bấm tiếp -> báo bận (409)", r.status === 200 && r409.status === 409, r409.data);
      r = await call("POST", "/review/cancel");
      for (let i = 0; i < 100 && (await call("GET", "/review")).data.job.state === "running"; i++) await sleep(50);
      check("Hủy duyệt -> trạng thái 'cancelled'", r.data.cancelled === true && (await call("GET", "/review")).data.job.state === "cancelled");
      fakeAi.out = savedOut;
      fakeAi.mode = "ok";
    }
    // ---- AI làm video (video thô + mẫu + yêu cầu -> bản dựng) ----
    {
      const [V1, V2] = fs.readdirSync(video.sub("goc")).filter((n) => /\.mp4$/.test(n)).sort();
      const savedOut = fakeAi.out;
      r = await call("GET", "/compose");
      check("GET /compose: chưa có việc, AI sẵn sàng", r.status === 200 && r.data.job === null && r.data.ai.ready && r.data.max_clips === 12 && r.data.targets.includes(45), r.data);
      r = await call("POST", "/compose", { prompt: "", files: [V1] });
      check("Làm video không có yêu cầu -> báo lỗi", r.status === 400 && /Nhập yêu cầu/.test(r.data.error), r.data);
      r = await call("POST", "/compose", { prompt: "làm video du lịch", files: [] });
      check("  ... không chọn video thô -> báo lỗi", r.status === 400 && /ít nhất 1 video thô/.test(r.data.error), r.data);
      fakeAi.out = {
        name: "Du lịch thử",
        aspect: "ngang-lạ",
        clips: [
          { file: V1, start: 0.5, end: 99, motion: "in", why: "Mở đầu đẹp" },
          { file: "ma-ma.mp4", start: 0, end: 2 },
          { file: V2, start: 0, end: 0.1 },
          { file: V2, start: 0, end: 1.5, motion: "xoay" },
        ],
        texts: [{ text: "Sapa mùa mây", from: 0, to: 2, pos: "top", size: "xl", bg: "dark", anim: "up" }, { text: "", from: 1 }, { text: "Hẹn gặp lại", from: 1, to: 0, anim: "lạ" }],
        trans: "fade",
        trans_dur: 0.5,
        fade: true,
        music: "khong-co.mp3",
        keep_audio: false,
        speed: 3,
        notes: "Thiếu cảnh toàn cảnh.",
      };
      fakeAi.mode = "ok";
      const n0 = fakeAi.calls.length;
      r = await call("POST", "/compose", { prompt: "làm video du lịch 45 giây, chữ tiêu đề lớn", files: [V1, V2], target: 45, aspect: "" });
      check("Bắt đầu làm video: chạy nền", r.status === 200 && r.data.job.state === "running" && r.data.job.files.length === 2, r.data);
      let cj;
      for (let i = 0; i < 300; i++) {
        cj = (await call("GET", "/compose")).data.job;
        if (cj.state !== "running") break;
        await sleep(100);
      }
      check("Làm video xong", cj.state === "done" && cj.percent === 100 && cj.cost > 0, cj);
      const cp = fakeAi.calls[n0];
      check(
        "Gửi AI: ảnh JPEG + yêu cầu + độ dài mong muốn + số đo thật, công cụ dung_video, 1 lượt",
        cp.history[0].images.length >= 6 && /làm video du lịch 45 giây/.test(cp.history[0].content) && /45 giây/.test(cp.history[0].content) && /độ sáng trung bình \d+\/255/.test(cp.history[0].content) && cp.tools[0].name === "dung_video" && cp.maxRounds === 1,
        cp.history[0].content.slice(0, 600),
      );
      const sp = cj.result.spec;
      check("Bản dựng: bỏ đoạn file lạ + đoạn quá ngắn; đoạn kẹp trong video; chuyển động lạ -> đứng yên", sp.clips.length === 2 && sp.clips[0].file === V1 && sp.clips[0].start === 0.5 && sp.clips[0].motion === "in" && sp.clips[1].motion === "", sp.clips);
      check("  ... khung hình lạ -> chọn theo hướng quay; tốc độ lạ -> 1; nhạc không có -> bỏ; tắt tiếng gốc", ["16:9", "9:16"].includes(sp.aspect) && sp.speed === 1 && sp.audio.music === "" && sp.audio.keep === false, sp);
      check("  ... chữ rỗng bị bỏ, hiệu ứng chữ lạ -> hiện ngay; chuyển cảnh fade 0,5", sp.texts.length === 2 && sp.texts[0].anim === "up" && sp.texts[1].anim === "" && sp.trans.type === "fade" && sp.trans.dur === 0.5, [sp.texts, sp.trans]);
      check("  ... qua bộ kiểm tra của xuất video (có độ dài, ghi chú của AI)", cj.result.total > 0 && /Thiếu cảnh/.test(cj.result.notes), cj.result);
      r = await call("POST", "/render", { ...sp, quality: 480 });
      check("  ... đưa thẳng bản dựng vào xuất video được", r.status === 200 && ["running", "queued"].includes(r.data.job.state), r.data);
      for (let i = 0; i < 300 && !["done", "error"].includes((await call("GET", `/job?id=${r.data.job.id}`)).data.job.state); i++) await sleep(100);
      check("  ... xuất xong từ bản dựng AI", (await call("GET", `/job?id=${r.data.job.id}`)).data.job.state === "done");
      fakeAi.mode = "slow";
      r = await call("POST", "/compose", { prompt: "làm video", files: [V1] });
      const c409 = await call("POST", "/compose", { prompt: "làm video", files: [V1] });
      check("Đang làm mà bấm tiếp -> báo bận (409)", r.status === 200 && c409.status === 409, c409.data);
      r = await call("POST", "/compose/cancel");
      for (let i = 0; i < 100 && (await call("GET", "/compose")).data.job.state === "running"; i++) await sleep(50);
      check("Hủy -> trạng thái 'cancelled'", r.data.cancelled === true && (await call("GET", "/compose")).data.job.state === "cancelled");
      fakeAi.out = savedOut;
      fakeAi.mode = "ok";
    }
    // ---- Phụ đề + cắt khoảng lặng (Whisper giả, không gọi OpenAI thật) ----
    {
      const subsSvc = require(path.join(BACKEND, "services", "video-subs.js"));
      const NOI = "zz-noi.mp4";
      const mk = spawnSync(
        video.ffmpegPath(),
        ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=3.5:r=25", "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*500*t)*(lt(t\\,1)+gt(t\\,2.5)):d=3.5:s=16000",
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path.join(video.sub("goc"), NOI)],
        { windowsHide: true, encoding: "utf8" },
      );
      check("Tạo video thử có đoạn im lặng giữa (1,0 – 2,5 giây)", mk.status === 0, mk.stderr);
      let heardCall = null;
      subsSvc.setTranscriber(async (audio, o) => {
        heardCall = { audio, language: o.language, size: fs.statSync(audio).size };
        const W = (word, start, end) => ({ word, start, end });
        return { words: [W("Xin", 0.05, 0.25), W("chào", 0.25, 0.5), W("mọi", 0.5, 0.7), W("người", 0.7, 0.95), W("ừm", 0.96, 0.99), W("hôm", 2.55, 2.8), W("nay", 2.8, 3.0), W("trời", 3.0, 3.2), W("đẹp", 3.2, 3.45)] };
      });
      r = await call("GET", "/subs/status");
      check("GET /subs/status: chưa có việc, mặc định cắt im lặng 0,4s + chừa 0,08 / 0,15 + khung 9:16", r.status === 200 && r.data.job === null && r.data.defaults.settings.silence.min === 0.4 && r.data.defaults.view.aspect === "9:16" && r.data.whisper === false, r.data);
      r = await call("POST", "/subs/start", {});
      check("Phụ đề chưa chọn video -> báo lỗi", r.status === 400 && /Chọn video/.test(r.data.error), r.data);
      r = await call("POST", "/subs/start", { file: "clip-cam.mp4" });
      check("  ... video không có tiếng -> báo lỗi", r.status === 400 && /không có tiếng/.test(r.data.error), r.data);
      r = await call("POST", "/subs/start", { file: NOI, settings: { silence: { min: 0.4 }, language: "vi" }, view: { aspect: "16:9", fit: "pad", quality: 720 } });
      check("Bắt đầu phân tích phụ đề: chạy nền", r.status === 200 && r.data.job.state === "running", r.data);
      let sj;
      for (let i = 0; i < 300; i++) {
        sj = (await call("GET", "/subs/status")).data.job;
        if (sj.state !== "running") break;
        await sleep(100);
      }
      check("Phân tích xong: gửi Whisper file tiếng mp3 nhỏ + ngôn ngữ vi", sj.state === "done" && sj.project_id && heardCall && /\.mp3$/.test(heardCall.audio) && heardCall.size > 1000 && heardCall.language === "vi", [sj, heardCall]);
      const PID = sj.project_id;
      r = await call("GET", `/subs/${PID}`);
      let P = r.data.project;
      check("Dự án: 2 câu (nghỉ 1,6 giây tách câu), từ đệm 'ừm' bỏ khỏi chữ + nhớ để cắt", P.sentences.length === 2 && P.sentences[0].text === "Xin chào mọi người" && P.sentences[1].text === "hôm nay trời đẹp" && P.fillers.length === 1, P);
      check("  ... tìm ra khoảng lặng ~1,0 – 2,5 giây", P.silences.some((s) => Math.abs(s.start - 1) < 0.15 && Math.abs(s.end - 2.5) < 0.15), P.silences);
      check("  ... khung hình / cách lấp / chất lượng chọn lúc bắt đầu được lưu vào dự án", P.view.aspect === "16:9" && P.view.fit === "pad" && P.view.quality === 720, P.view);
      const keep0 = r.data.keep;
      check("  ... đoạn giữ lại: cắt im lặng (chừa 0,15 sau + 0,08 trước) và cắt luôn từ 'ừm'", keep0.length === 2 && keep0[0].end < 1.1 && keep0[1].start > 2.3 && keep0[1].start < 2.5, keep0);
      r = await call("GET", "/subs");
      check("Danh sách dự án phụ đề có dự án vừa tạo", r.data.projects.length === 1 && r.data.projects[0].id === PID && r.data.projects[0].sentences === 2, r.data);
      r = await call("PUT", `/subs/${PID}`, {
        sentences: P.sentences.map((s, i) => (i === 0 ? { ...s, text: "Xin chào *mọi người*" } : { ...s, cut: true })),
        style: { pos: "top", f1: { font: "Arial", size: 9999, color: "đỏ" }, f2: { font: "Segoe Script", color: "#ff0000" } },
        view: { aspect: "1:1", subs_on: true },
        settings: { silence: { min: 0.3 } },
      });
      P = r.data.project;
      check("Sửa dự án: chữ có *nhấn*, kiểu chữ kẹp / màu sai về mặc định, khung 1:1, im lặng từ 0,3", r.status === 200 && P.sentences[0].text === "Xin chào *mọi người*" && P.style.pos === "top" && P.style.f1.size === 140 && P.style.f1.color === "#ffffff" && P.style.f2.color === "#ff0000" && P.view.aspect === "1:1" && P.settings.silence.min === 0.3, P.style);
      check("  ... câu 2 bị 'cắt bỏ đoạn nói' -> đoạn giữ lại chỉ còn phần đầu", r.data.keep.length === 1 && r.data.keep[0].end < 1.2, r.data.keep);
      r = await call("PUT", `/subs/${PID}`, { sentences: P.sentences.map((s) => ({ ...s, cut: false })), style: {}, view: { aspect: "9:16" } });
      P = r.data.project;
      const spec = subsSvc.exportSpec(P);
      check("Bản dựng xuất: đoạn giữ lại + phụ đề đổi sang giờ video xuất ra (câu 2 bắt đầu ngay sau câu 1 + chừa)", spec.ranges.length === 2 && spec.subs.lines.length === 2 && spec.subs.lines[1].start < spec.subs.lines[0].end + 0.8 && spec.subs.lines[1].start >= 0.9, spec.subs && spec.subs.lines);
      r = await call("POST", `/subs/${PID}/export`);
      check("Xuất video có phụ đề: bắt đầu", r.status === 200 && ["running", "queued"].includes(r.data.job.state), r.data);
      const JID = r.data.job.id;
      for (let i = 0; i < 600 && !["done", "error"].includes((await call("GET", `/job?id=${JID}`)).data.job.state); i++) await sleep(100);
      const jj = (await call("GET", `/job?id=${JID}`)).data.job;
      check("  ... xuất xong", jj.state === "done", jj);
      const outP = await video.probe(path.join(video.sub("xuat"), jj.name));
      const keepSum = spec.ranges.reduce((t, k) => t + (k.end - k.start), 0);
      check("  ... video ra đúng độ dài các đoạn giữ lại (ngắn hơn bản gốc 3,5 giây) và dọc 9:16", Math.abs(outP.duration - keepSum) < 0.35 && outP.duration < 2.6 && outP.height > outP.width, [outP, keepSum]);
      r = await call("POST", `/subs/${PID}/silence`, { noise: -50 });
      check("Dò lại im lặng với ngưỡng khác (-50 dB)", r.status === 200 && r.data.project.settings.silence.noise === -50, r.data.project && r.data.project.settings);
      // AI sửa chính tả + nhấn từ khóa
      fakeAi.mode = "ok";
      const savedOut2 = fakeAi.out;
      fakeAi.out = { items: [{ id: P.sentences[0].id, text: "Xin chào *mọi người*" }, { id: P.sentences[1].id, text: "Hôm nay trời *đẹp*" }, { id: 999, text: "bỏ" }] };
      const n1 = fakeAi.calls.length;
      r = await call("POST", `/subs/${PID}/polish`, { emphasize: true });
      check("AI sửa phụ đề + nhấn từ khóa: cập nhật đúng câu, bỏ id lạ, gửi AI đủ các câu, công cụ luu_phu_de", r.status === 200 && r.data.project.sentences[1].text === "Hôm nay trời *đẹp*" && r.data.changed === 1 && r.data.cost > 0 && fakeAi.calls[n1].tools[0].name === "luu_phu_de" && /hôm nay trời đẹp/.test(fakeAi.calls[n1].history[0].content), r.data);
      r = await call("POST", `/subs/${PID}/polish`, { emphasize: false });
      check("  ... không nhấn thì AI lỡ thêm dấu * cũng bị bỏ", r.status === 200 && !/\*/.test(r.data.project.sentences[1].text), r.data.project && r.data.project.sentences);
      fakeAi.out = savedOut2;
      r = await call("GET", "/subs/fonts");
      check("Danh sách font: có Arial", r.status === 200 && r.data.fonts.some((f) => f.name === "Arial"), r.data.fonts && r.data.fonts.slice(0, 3));
      r = await call("GET", "/subs/fontfile/..%2Fx.ttf");
      check("Font tùy chọn: tên có ../ bị chặn", r.status >= 400, r.data);
      r = await call("DELETE", `/subs/${PID}`);
      check("Xóa dự án phụ đề", r.status === 200 && (await call("GET", "/subs")).data.projects.length === 0 && (await call("GET", `/subs/${PID}`)).status === 404);
      // Cắt nhiều đoạn phải đúng từng khung dù video thưa khung khóa (video quay bằng điện thoại): độ sáng = giây gốc
      {
        const FF2 = video.ffmpegPath();
        const lum = path.join(video.sub("goc"), "zz-lum.mp4");
        spawnSync(FF2, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=25:d=10,format=gray,geq=lum='floor(T)*20+30'", "-c:v", "libx264", "-g", "250", "-sc_threshold", "0", "-pix_fmt", "yuv420p", lum], { windowsHide: true });
        const lumaOf = (f) => [...String(spawnSync(FF2, ["-i", f, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG", "-an", "-f", "null", "-"], { encoding: "utf8", windowsHide: true }).stderr).matchAll(/YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
        const src = lumaOf(lum);
        const level = Array.from({ length: 10 }, (_, s) => src[s * 25 + 12]);
        r = await call("POST", "/render", { name: "cat-doan", clips: [{ file: "zz-lum.mp4", start: 0, end: 10 }], ranges: [{ start: 1, end: 2 }, { start: 5, end: 6 }, { start: 7, end: 8 }], aspect: "source", quality: 480, fade: false, logo: { on: false } });
        const id = r.data.job && r.data.job.id;
        let cj;
        for (let i = 0; i < 600; i++) {
          cj = (await call("GET", `/job?id=${id}`)).data.job;
          if (cj && ["done", "error"].includes(cj.state)) break;
          await sleep(100);
        }
        const out = cj && cj.state === "done" ? lumaOf(path.join(video.sub("xuat"), cj.name)) : [];
        const secs = out.map((y) => level.reduce((best, v, i) => (Math.abs(v - y) < Math.abs(level[best] - y) ? i : best), 0));
        const count = (s) => secs.filter((x) => x === s).length;
        check("Cắt nhiều đoạn (video thưa khung khóa): ra đúng giây 1, 5, 7, không dư không thiếu", out.length >= 86 && out.length <= 93 && [1, 5, 7].every((s) => count(s) >= 28 && count(s) <= 31) && count(1) + count(5) + count(7) === secs.length, { cj, frames: out.length, secs: [...new Set(secs)].map((s) => [s, count(s)]) });
        fs.rmSync(lum, { force: true });
        fs.rmSync(path.join(video.sub(".cache"), "goc__zz-lum.mp4.json"), { force: true });
        if (cj && cj.name) fs.rmSync(path.join(video.sub("xuat"), cj.name), { force: true });
      }
      r = await call("GET", "/subs/khong..co");
      check("Mã dự án lạ -> 404", r.status === 404, r.data);
      fs.rmSync(path.join(video.sub("goc"), NOI), { force: true });
      fs.rmSync(path.join(video.sub(".cache"), `goc__${NOI}.json`), { force: true });
    }
    r = await call("POST", "/analyze", {});
    check("Phân tích chưa chọn video -> 400", r.status === 400 && /Chọn video mẫu/.test(r.data.error), r.data);
    r = await call("POST", "/analyze", { file: "khong-co.mp4" });
    check("Phân tích video không có -> 400", r.status === 400, r.data);
    r = await call("POST", "/analyze", { file: "mau-qua-dai.mp4" });
    check("Video mẫu dài hơn 10 phút -> 400", r.status === 400 && /tối đa 10 phút/.test(r.data.error), r.data);
    fakeAi.ready = false;
    r = await call("POST", "/analyze", { file: SAMPLE });
    check("Chưa có API key -> 400, chỉ chỗ nhập key", r.status === 400 && /API key/.test(r.data.error), r.data);
    fakeAi.ready = true;

    const waitAnalyze = async (ms = 60000) => {
      const t1 = Date.now();
      for (;;) {
        const j = (await call("GET", "/analyze")).data.job;
        if (j && j.state !== "running") return j;
        if (Date.now() - t1 > ms) throw new Error("Phân tích quá lâu");
        await sleep(100);
      }
    };
    const anaDir = path.join(VDIR, ".cache", "phan-tich");
    const tplCount = async () => (await call("GET", "/templates")).data.templates.length;
    const n0 = await tplCount();
    const ev0 = events.length;
    t = Date.now();
    r = await call("POST", "/analyze", { file: SAMPLE, hint: "Video review chuột gaming" });
    check("Bắt đầu phân tích: chạy nền", r.status === 200 && r.data.job.state === "running" && r.data.job.file === SAMPLE && !("ac" in r.data.job), r.data);
    let J = await waitAnalyze();
    check(
      `Phân tích xong (${Date.now() - t} ms): 3 cảnh, 3 ảnh, Claude, chi phí 0,0123 USD`,
      J.state === "done" && J.scenes === 3 && J.frames === 3 && J.provider === "claude" && J.cost === 0.0123 && J.template_id > 0 && J.slots === 3 && J.percent === 100,
      J,
    );
    const call0 = fakeAi.calls[fakeAi.calls.length - 1];
    const prompt = call0.history[0].content;
    check(
      "Gửi AI: 3 ảnh JPEG + mốc từng cảnh + lời dặn, công cụ luu_mau, 1 lượt",
      call0.history.length === 1 &&
        call0.history[0].images.length === 3 &&
        call0.history[0].images.every((i) => i.media_type === "image/jpeg" && i.data.startsWith("/9j/")) &&
        /3 cảnh/.test(prompt) &&
        /2\.0 - 4\.5/.test(prompt) &&
        /Video review chuột gaming/.test(prompt) &&
        call0.tools[0].name === "luu_mau" &&
        call0.maxRounds === 1 &&
        /\{ten_sp\}/.test(call0.system),
      { prompt, tools: call0.tools.map((x) => x.name), maxRounds: call0.maxRounds },
    );
    check("Ảnh tạm của lần phân tích đã xóa", !fs.existsSync(anaDir) || fs.readdirSync(anaDir).length === 0, fs.existsSync(anaDir) && fs.readdirSync(anaDir));
    r = await call("GET", `/templates/${J.template_id}`);
    const TA = r.data.template;
    check(
      "Mẫu do AI tạo: nguồn AI, nhớ video mẫu, tên + ghi chú AI đặt, khung 9:16, không hiện dần",
      TA.source === "AI" && TA.sample_file === SAMPLE && !TA.sample_missing && TA.name === "Review chuột nhịp nhanh" && /cắt nhanh/.test(TA.note) && TA.spec.settings.aspect === "9:16" && TA.spec.settings.fade === false,
      TA,
    );
    check(
      "  ... mỗi cảnh nhớ đoạn trong video mẫu (cảnh cuối kẹp về hết video), cảnh thiếu độ dài lấy theo đoạn mẫu",
      JSON.stringify(TA.spec.slots.map((s) => [s.ref.start, s.ref.end])) === JSON.stringify([[0, 2], [2, 4.5], [4.5, 6]]) && near(TA.spec.slots[2].dur, 1.5, 0.01) && TA.spec.music_mood === "sôi động, nhịp nhanh",
      TA.spec.slots,
    );
    check(
      "  ... chữ chuẩn hóa (vị trí lạ -> dưới, màu thường, dòng trống bỏ), chữ thay thế ten_sp, gia, sdt",
      TA.spec.slots[0].texts[0].color === "#ffd400" && TA.spec.slots[1].texts[0].pos === "bottom" && TA.spec.slots[2].texts.length === 1 && TA.vars.map((v) => v.key).join() === "ten_sp,gia,sdt",
      { texts: TA.spec.slots.map((s) => s.texts), vars: TA.vars },
    );
    check("Báo máy khác có mẫu mới (kèm mã máy bấm phân tích)", events.slice(ev0).some((e) => e.what === "template" && e.id === TA.id && e.client === "may-test"), events.slice(ev0));

    // Ảnh "cảnh mẫu"
    r = await call("GET", `/frame/goc/${SAMPLE}?t=1&w=200`);
    check("Ảnh cảnh mẫu (GET /frame ... t=1, w=200): image/jpeg", r.status === 200 && /image\/jpeg/.test(r.type) && r.size > 300, r);
    const fp = await video.frameAt("goc", SAMPLE, 1, 200);
    pr = await video.probe(fp);
    check("  ... vừa khung 200: 113x200 (dọc), lưu sẵn trong .cache/khung", pr.width <= 113 && pr.height === 200 && fp.includes(path.join(".cache", "khung")), { pr, fp });
    check("  ... giây quá độ dài -> lấy khung cuối, không lỗi", (await call("GET", `/frame/goc/${SAMPLE}?t=999`)).status === 200);
    r = await call("GET", "/frame/nhac/nhac-nen.m4a?t=1");
    check("Ảnh khung của file nhạc -> 400", r.status === 400, r);

    // Sửa mẫu từ giao diện (không gửi sample_file) vẫn giữ video mẫu + đoạn mẫu
    r = await call("PUT", `/templates/${TA.id}`, { name: "Review chuột (AI)", note: TA.note, spec: TA.spec });
    check("Sửa mẫu AI: giữ video mẫu + đoạn mẫu", r.status === 200 && r.data.template.sample_file === SAMPLE && r.data.template.spec.slots[1].ref.end === 4.5, r.data.template);
    r = await call("POST", "/projects", { template_id: TA.id, name: "Chuột theo mẫu AI" });
    P = r.data.project;
    check(
      "Dự án từ mẫu AI: nhớ video mẫu, mỗi cảnh nhớ đoạn mẫu + hướng dẫn quay",
      r.status === 200 && P.sample_file === SAMPLE && P.slots[1].ref?.start === 2 && P.slots[1].ref?.end === 4.5 && P.slots[1].guide === "Tay cầm chuột xoay chậm.",
      P,
    );
    r = await call("DELETE", `/file/goc/${SAMPLE}`);
    check("Không xóa được video mẫu đang dùng trong mẫu", r.status === 400 && /Review chuột \(AI\)/.test(r.data.error), r.data);

    // Đặt tên khi bắt đầu
    await call("POST", "/analyze", { file: SAMPLE, name: "Mẫu tôi đặt tên" });
    J = await waitAnalyze();
    check("Đặt tên mẫu trước khi phân tích: dùng tên đó", J.state === "done" && J.template_name === "Mẫu tôi đặt tên", J);

    // Hủy giữa chừng
    fakeAi.mode = "slow";
    const n1 = await tplCount();
    await call("POST", "/analyze", { file: SAMPLE });
    for (let i = 0; i < 300 && (await call("GET", "/analyze")).data.job.stage !== "ai"; i++) await sleep(50);
    r = await call("POST", "/analyze", { file: SAMPLE });
    check("Đang phân tích mà bấm tiếp -> 409", r.status === 409 && /chờ xong/.test(r.data.error), r.data);
    r = await call("POST", "/analyze/cancel");
    check("Hủy phân tích", r.status === 200 && r.data.cancelled === true, r.data);
    J = await waitAnalyze();
    check("  ... đã hủy, không tạo mẫu, ảnh tạm đã xóa", J.state === "cancelled" && (await tplCount()) === n1 && fs.readdirSync(anaDir).length === 0, J);
    r = await call("POST", "/analyze/cancel");
    check("Hủy khi không có việc: không lỗi", r.status === 200 && r.data.cancelled === false);

    // AI không gọi công cụ / lỗi API
    fakeAi.mode = "notool";
    await call("POST", "/analyze", { file: SAMPLE });
    J = await waitAnalyze();
    check("AI không trả mẫu -> lỗi dễ hiểu, không tạo mẫu", J.state === "error" && /chưa trả về mẫu/.test(J.error) && (await tplCount()) === n1, J);
    fakeAi.mode = "error";
    await call("POST", "/analyze", { file: SAMPLE });
    J = await waitAnalyze();
    check("Lỗi AI (quá tải) -> báo nguyên lời", J.state === "error" && /quá tải/.test(J.error), J);
    fakeAi.mode = "ok";
    fakeAi.out = { ...fakeAi.out, slots: [] };
    await call("POST", "/analyze", { file: SAMPLE });
    J = await waitAnalyze();
    check("AI trả mẫu 0 cảnh -> lỗi, không tạo mẫu", J.state === "error" && /không chia được cảnh/.test(J.error) && (await tplCount()) === n1, J);
    check(`Tổng: tạo ${(await tplCount()) - n0} mẫu AI (lần đầu + lần đặt tên)`, (await tplCount()) - n0 === 2);

    // ================= D. AI làm giúp dự án: sản phẩm -> chữ, AI xếp clip =================
    console.log("--- D. AI xếp clip, lấy chữ từ sản phẩm ---");
    const AS = require(path.join(BACKEND, "services", "video-assist.js"));
    // Đơn vị: chia ảnh, dời đoạn cho gọn trong 1 cảnh quay
    const two = [{ scenes: [{ start: 0, end: 4 }, { start: 4, end: 10 }] }, { scenes: [{ start: 0, end: 5 }] }];
    fr = AS._allocFrames(two);
    const per = (ci, si) => fr.filter((f) => f.ci === ci && f.si === si).length;
    check("Chia ảnh: đoạn 4s / 6s / 5s -> 2 / 4 / 3 ảnh (~1,5 giây 1 ảnh), xếp theo clip + thời gian", per(0, 0) === 2 && per(0, 1) === 4 && per(1, 0) === 3 && fr[0].t === 1 && fr[2].t === 4.75, fr);
    fr = AS._allocFrames([...two, { scenes: [{ start: 0, end: 3 }] }], 3);
    check("Chia ảnh: chỉ 3 ảnh cho 3 clip -> mỗi clip 1 ảnh (đoạn dài nhất)", fr.length === 3 && fr.map((f) => `${f.ci}:${f.si}`).join() === "0:1,1:0,2:0", fr);
    const c10 = { duration: 10, scenes: [{ start: 0, end: 4 }, { start: 4, end: 10 }] };
    check(
      "Dời đoạn: 3 → 5 dính chuyển cảnh ở giây 4 -> dời về 2 → 4; 9,5 -> kẹp 8; đoạn dài hơn cảnh thì giữ",
      AS._fitStart(c10, 3, 2) === 2 && AS._fitStart(c10, 9.5, 2) === 8 && AS._fitStart(c10, 3, 5) === 3 && AS._fitStart(c10, 4.2, 2) === 4.2,
    );

    // Dữ liệu cửa hàng + sản phẩm (database TẠM)
    await pool.query("UPDATE store_settings SET name = 'Cửa hàng Test', phoneSales = '0900 111 222', address = 'Số 1 Đường Test' WHERE id = 1");
    await pool.query(
      `INSERT INTO products (sku, name, brand, category, stock, cost_price, retail_price, warranty) VALUES
       ('G102', 'Chuột Logitech G102 Lightsync', 'Logitech', 'Chuột', 5, 250000, 399000, '24 Tháng'),
       ('K120', 'Bàn phím Logitech K120', 'Logitech', 'Bàn phím', 0, 90000, 150000, '12 Tháng')`,
    );
    r = await call("GET", "/products?q=" + encodeURIComponent("chuột g102"));
    check("Tìm sản phẩm 'chuột g102' (đủ các từ): 1 kết quả, không trả giá vốn", r.status === 200 && r.data.products.length === 1 && r.data.products[0].sku === "G102" && !("cost_price" in r.data.products[0]), r.data);
    r = await call("GET", "/products?q=logitech");
    check("Tìm 'logitech': còn hàng xếp trước", r.data.products.map((x) => x.sku).join() === "G102,K120", r.data.products);
    const G102 = r.data.products[0];

    const PA = P.id;
    const [SA1, SA2, SA3] = P.slots.map((s) => s.id);
    r = await call("PUT", `/projects/${PA}/product`, { product_id: 99999 });
    check("Gắn sản phẩm không có -> 404", r.status === 404, r.data);
    r = await call("PUT", `/projects/${PA}/product`, { product_id: G102.id });
    P = r.data.project;
    const vv = (p) => Object.fromEntries(p.vars.map((v) => [v.key, v.value]));
    check(
      "Lấy chữ từ sản phẩm: tên, giá 399.000đ, SĐT cửa hàng; dự án nhớ sản phẩm (không có giá vốn)",
      r.status === 200 && vv(P).ten_sp === "Chuột Logitech G102 Lightsync" && vv(P).gia === "399.000đ" && vv(P).sdt === "0900 111 222" && P.product?.id === G102.id && !("cost_price" in P.product) && r.data.filled.join() === "ten_sp,gia,sdt",
      { vars: P.vars, product: P.product, filled: r.data.filled },
    );

    r = await call("POST", `/projects/${PA}/assist`, {});
    check("AI xếp clip khi chưa có clip nào -> 400", r.status === 400 && /Chưa có clip nào/.test(r.data.error), r.data);
    r = await call("PUT", `/projects/${PA}/pool`, { files: ["khong-co.mp4"] });
    check("Kho clip: file không có -> 400", r.status === 400, r.data);

    // 2 clip đã quay: dọc 10s (đỏ 4s | testsrc2 6s), ngang 5s
    mr = mk1([
      ...["-f", "lavfi", "-i", "color=c=red:s=720x1280:r=30:d=4", "-f", "lavfi", "-i", "testsrc2=s=720x1280:r=30:d=6"],
      ...["-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", path.join(VDIR, "goc", "quay-hop.mp4")],
    ]);
    if (mr.status === 0) mr = mk1(["-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=5", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(VDIR, "goc", "quay-ngang.mp4")]);
    check("Tạo 2 clip đã quay (dọc 10 giây có 2 cảnh quay, ngang 5 giây)", mr.status === 0, mr.stderr);

    const waitAssist = async (ms = 60000) => {
      const t1 = Date.now();
      for (;;) {
        const j = (await call("GET", "/assist")).data.job;
        if (j && j.state !== "running") return j;
        if (Date.now() - t1 > ms) throw new Error("AI xếp clip quá lâu");
        await sleep(100);
      }
    };
    fakeAi.mode = "ok";
    fakeAi.out = {
      chon: [
        { canh: 1, clip: "C1", bat_dau: 3, ly_do: "Cận hộp, đủ sáng" },
        { canh: "Cảnh 2", clip: "c2 (quay-ngang)", bat_dau: 4.5, ly_do: "Tay cầm chuột, máy đứng yên" },
        { canh: 9, clip: "C1", bat_dau: 0, ly_do: "cảnh không có" },
      ],
      thieu: [{ canh: 3, nen_quay: "Toàn cảnh sản phẩm trên bàn" }],
      chu: { ten_sp: "AI bịa tên", gia: "1đ" },
    };
    const evA = events.length;
    t = Date.now();
    r = await call("POST", `/projects/${PA}/assist`, { files: ["quay-hop.mp4", "quay-ngang.mp4"], hint: "ưu tiên cảnh sáng" });
    check("AI xếp clip vào cảnh trống: bắt đầu chạy nền (3 cảnh)", r.status === 200 && r.data.job.state === "running" && r.data.job.mode === "empty" && r.data.job.slot_nos.join() === "1,2,3", r.data);
    J = await waitAssist();
    check(
      `Xong (${Date.now() - t} ms): 2 clip, 3 cảnh quay, 3 ảnh cảnh mẫu + 9 ảnh clip; xếp 2 cảnh, cảnh 3 thiếu`,
      J.state === "done" && J.clips === 2 && J.scenes === 3 && J.refs === 3 && J.frames === 9 && J.assigned.length === 2 && J.missing.length === 1 && J.missing[0].no === 3 && J.cost === 0.0123,
      J,
    );
    let callA = fakeAi.calls[fakeAi.calls.length - 1];
    let promptA = callA.history[0].content;
    check(
      "Gửi AI: 12 ảnh, mẫu cảnh + clip C1/C2 có đoạn, sản phẩm + giá, lời dặn, công cụ xep_clip",
      callA.history[0].images.length === 12 &&
        /Cảnh 2 "Tay cầm chuột"/.test(promptA) &&
        /cảnh mẫu: ảnh 1/.test(promptA) &&
        /C1 "quay-hop": dài 10\.0 giây, 720x1280 dọc; đoạn: 0\.0–4\.0, 4\.0–10\.0/.test(promptA) &&
        /C2 "quay-ngang".*ngang/.test(promptA) &&
        /Chuột Logitech G102 Lightsync.*giá lẻ 399\.000đ/.test(promptA) &&
        /ưu tiên cảnh sáng/.test(promptA) &&
        !/Chữ còn trống/.test(promptA) &&
        callA.tools[0].name === "xep_clip",
      promptA,
    );
    P = (await call("GET", `/projects/${PA}`)).data.project;
    let sA = (sid) => P.slots.find((s) => s.id === sid);
    check(
      "Cảnh 1: clip dọc, đoạn AI chọn 3 → 5 dính chuyển cảnh -> dời 2 → 4, chờ duyệt, ghi lý do AI",
      sA(SA1).clip_file === "quay-hop.mp4" && sA(SA1).start === 2 && sA(SA1).end === 4 && sA(SA1).status === "READY" && sA(SA1).ai_note === "AI: Cận hộp, đủ sáng",
      sA(SA1),
    );
    check("Cảnh 2: clip ngang 5 giây, bắt đầu 4,5 -> kẹp 2,5 → 5 (đủ 2,5 giây)", sA(SA2).clip_file === "quay-ngang.mp4" && sA(SA2).start === 2.5 && sA(SA2).end === 5, sA(SA2));
    check("Cảnh 3: vẫn trống, ghi AI nên quay gì", sA(SA3).status === "EMPTY" && /chưa có clip hợp — nên quay: Toàn cảnh sản phẩm/.test(sA(SA3).ai_note), sA(SA3));
    check("Chữ: AI không được ghi đè tên / giá đã có", vv(P).ten_sp === "Chuột Logitech G102 Lightsync" && vv(P).gia === "399.000đ", P.vars);
    check("Kho clip của dự án: 2 clip (có độ dài, chiều)", P.pool.map((x) => x.name).join() === "quay-hop.mp4,quay-ngang.mp4" && P.pool[0].height === 1280, P.pool);
    check("Báo máy khác dự án đã đổi", events.slice(evA).some((e) => e.what === "project" && e.id === PA), events.slice(evA));
    await tpl.whenIdle();
    P = (await call("GET", `/projects/${PA}`)).data.project;
    check("Bản xem trước cảnh 1, 2 tự dựng xong", sA(SA1).preview.state === "ready" && sA(SA2).preview.state === "ready", P.slots.map((s) => s.preview.state));
    check("Ảnh tạm của AI xếp clip đã xóa", fs.readdirSync(anaDir).length === 0, fs.readdirSync(anaDir));

    // Người dùng tự đổi -> ghi chú AI mất; tất cả có clip -> "cảnh trống" báo không còn gì
    r = await call("PUT", `/projects/${PA}/slots/${SA3}`, { clip_file: "clip-doc.mp4" });
    check("Tự gắn clip cảnh 3: ghi chú AI bị xóa", r.data.project.slots[2].ai_note === "" && r.data.project.slots[2].clip_file === "clip-doc.mp4", r.data.project.slots[2]);
    r = await call("POST", `/projects/${PA}/assist`, { mode: "empty" });
    check("Xếp cảnh trống khi cảnh nào cũng có clip -> 400, gợi ý 'AI chọn lại'", r.status === 400 && /AI chọn lại/.test(r.data.error), r.data);

    // AI chọn lại 1 cảnh (cần sửa + ghi chú)
    await call("PUT", `/projects/${PA}/slots/${SA2}`, { status: "REDO", note: "rung quá" });
    fakeAi.out = { chon: [{ canh: 2, clip: "C1", bat_dau: 5, ly_do: "Đoạn khác, máy đứng yên" }], thieu: [] };
    r = await call("POST", `/projects/${PA}/assist`, { slot_ids: [SA2] });
    J = await waitAssist();
    callA = fakeAi.calls[fakeAi.calls.length - 1];
    promptA = callA.history[0].content;
    check(
      "AI chọn lại cảnh 2: gửi đoạn đang dùng + ghi chú 'rung quá', các cảnh khác để tránh trùng; dùng kho clip đã lưu",
      r.data.job.mode === "redo" && J.state === "done" && /CHỌN LẠI: đang dùng C2 2\.5–5\.0, người dùng ghi: "rung quá"/.test(promptA) && /Cảnh 1 "Cận hộp sản phẩm": C1 2\.0–4\.0/.test(promptA) && callA.history[0].images.length === 10,
      promptA,
    );
    P = (await call("GET", `/projects/${PA}`)).data.project;
    check("  ... cảnh 2 đổi sang C1 5 → 7,5 (gọn trong cảnh quay 4 → 10), chờ duyệt, hoàn tác được", sA(SA2).clip_file === "quay-hop.mp4" && sA(SA2).start === 5 && sA(SA2).end === 7.5 && sA(SA2).status === "READY" && sA(SA2).can_undo, sA(SA2));
    r = await call("POST", `/projects/${PA}/slots/${SA2}/undo`);
    check("  ... hoàn tác: về clip ngang 2,5 → 5, ghi chú AI xóa", r.data.project.slots[1].clip_file === "quay-ngang.mp4" && r.data.project.slots[1].start === 2.5 && r.data.project.slots[1].ai_note === "", r.data.project.slots[1]);

    // Xếp lại mọi cảnh chưa duyệt: cảnh đã duyệt giữ nguyên
    await call("PUT", `/projects/${PA}/slots/${SA1}`, { status: "OK" });
    fakeAi.out = { chon: [], thieu: [] };
    r = await call("POST", `/projects/${PA}/assist`, { mode: "all" });
    J = await waitAssist();
    P = (await call("GET", `/projects/${PA}`)).data.project;
    check(
      "Xếp lại mọi cảnh chưa duyệt: chỉ cảnh 2, 3; AI không tìm được đoạn hơn -> giữ clip, ghi chú",
      r.data.job.slot_nos.join() === "2,3" && J.state === "done" && sA(SA1).status === "OK" && sA(SA1).ai_note === "AI: Cận hộp, đủ sáng" && sA(SA2).clip_file === "quay-ngang.mp4" && /không tìm được đoạn khác/.test(sA(SA3).ai_note),
      { job: J, slots: P.slots.map((s) => [s.status, s.clip_file, s.ai_note]) },
    );

    // Mẫu tay có {cau_hinh}, {ten_shop}: dự án chưa chọn sản phẩm -> chữ cửa hàng lấy từ Cài đặt, AI điền cấu hình + tên đọc trên hộp, không điền giá
    r = await call("POST", "/templates", { name: "Mẫu có cấu hình", spec: { slots: [{ title: "Cận hộp", dur: 2, texts: [{ text: "{ten_sp} – {cau_hinh}" }, { text: "{ten_shop} · {gia}" }] }] } });
    r = await call("POST", "/projects", { template_id: r.data.template.id, name: "Chưa chọn sản phẩm" });
    const PB = r.data.project.id;
    fakeAi.out = { chon: [{ canh: 1, clip: "C1", bat_dau: 0.5, ly_do: "Cận hộp" }], thieu: [], chu: { ten_sp: "Chuột G102 (đọc trên hộp)", cau_hinh: "8000 DPI · RGB", gia: "999đ", ten_shop: "Shop bịa" } };
    await call("POST", `/projects/${PB}/assist`, { files: ["quay-hop.mp4"] });
    J = await waitAssist();
    callA = fakeAi.calls[fakeAi.calls.length - 1];
    promptA = callA.history[0].content;
    let PBp = (await call("GET", `/projects/${PB}`)).data.project;
    check(
      "Chưa chọn sản phẩm: tên cửa hàng lấy từ Cài đặt, AI điền tên + cấu hình, KHÔNG điền giá",
      J.state === "done" && vv(PBp).ten_shop === "Cửa hàng Test" && vv(PBp).ten_sp === "Chuột G102 (đọc trên hộp)" && vv(PBp).cau_hinh === "8000 DPI · RGB" && vv(PBp).gia === "",
      { vars: PBp.vars, jv: J.vars },
    );
    check(
      "  ... gửi AI: 'Chưa chọn sản phẩm', chữ còn trống chỉ ten_sp + cau_hinh, không ảnh cảnh mẫu (mẫu tay)",
      /Chưa chọn sản phẩm/.test(promptA) && /Chữ còn trống.*ten_sp \(Tên sản phẩm\), cau_hinh \(Cấu hình\)$/m.test(promptA) && callA.history[0].images.length === 6 && J.vars.map((v) => `${v.key}:${v.by}`).sort().join() === "cau_hinh:ai,ten_shop:data,ten_sp:ai",
      { promptA, vars: J.vars },
    );

    // Dừng giữa chừng / AI không trả kết quả
    fakeAi.mode = "slow";
    await call("POST", `/projects/${PB}/assist`, { mode: "all" });
    for (let i = 0; i < 300 && (await call("GET", "/assist")).data.job.stage !== "ai"; i++) await sleep(50);
    r = await call("POST", `/projects/${PA}/assist`, { mode: "all" });
    check("Đang xếp clip mà bấm tiếp -> 409", r.status === 409, r.data);
    r = await call("POST", "/assist/cancel");
    J = await waitAssist();
    check("Dừng AI xếp clip: đã hủy, ảnh tạm xóa", r.data.cancelled && J.state === "cancelled" && fs.readdirSync(anaDir).length === 0, J);
    fakeAi.mode = "notool";
    await call("POST", `/projects/${PB}/assist`, { mode: "all" });
    J = await waitAssist();
    check("AI không trả cách xếp -> lỗi dễ hiểu", J.state === "error" && /chưa trả về cách xếp clip/.test(J.error), J);
    fakeAi.mode = "ok";
    r = await call("PUT", `/projects/${PA}/product`, { product_id: null });
    check("Bỏ gắn sản phẩm: giữ chữ đã điền", r.status === 200 && r.data.project.product === null && vv(r.data.project).ten_sp === "Chuột Logitech G102 Lightsync", r.data.project?.product);
    await tpl.whenIdle();

    // ================= E. Làm đẹp: chuyển cảnh, zoom / lia chậm, chữ động, xuất nhiều khung =================
    console.log("--- E. Chuyển cảnh, chuyển động, chữ động, xuất nhiều khung ---");
    // Đơn vị: kế hoạch chuyển cảnh
    const tp = (lens, tr) => JSON.stringify(video.transPlan(lens, tr));
    check("Chuyển cảnh mờ 0,4 giây: 2,5 | 2 | 1,5 -> chồng 0,4 + 0,4", tp([2.5, 2, 1.5], { type: "fade", dur: 0.4 }) === JSON.stringify({ type: "fade", ds: [0.4, 0.4] }));
    check("  ... chồng tối đa 1/3 cảnh ngắn hơn: 1,2 | 3 (muốn 1 giây) -> 0,4", tp([1.2, 3], { type: "zoom", dur: 1 }) === JSON.stringify({ type: "zoom", ds: [0.4] }));
    check("  ... cảnh quá ngắn (0,25 giây) -> cắt thẳng 2 chỗ nối của nó", tp([2.5, 0.25, 1.5], { type: "fade", dur: 1 }) === JSON.stringify({ type: "fade", ds: [0, 0] }));
    check("  ... kiểu lạ / không có -> cắt thẳng", tp([3, 3], { type: "xoay" }) === JSON.stringify({ type: "none", ds: [0] }) && tp([3, 3], null) === JSON.stringify({ type: "none", ds: [0] }));
    let jg = video.joinGraph(["a", "b", "c"], ["x", "y", "z"], [2, 2, 2], { type: "mix", ds: [0.5, 0.4] }, "vc", "ac");
    check(
      "Nối có chuyển cảnh: xfade đổi kiểu (lướt ngang -> phóng to), mốc 1,5 rồi 3,1; tiếng acrossfade",
      jg.length === 4 && /xfade=transition=slideleft:duration=0\.500:offset=1\.500\[xv1\]/.test(jg[0]) && /acrossfade=d=0\.500/.test(jg[1]) && /\[xv1\]\[c\]xfade=transition=zoomin:duration=0\.400:offset=3\.100\[vc\]/.test(jg[2]),
      jg,
    );
    jg = video.joinGraph(["a", "b", "c"], ["x", "y", "z"], [2, 0.2, 2], { type: "fade", ds: [0, 0.5] }, "vc", "ac");
    check("  ... chỗ nối không chồng -> concat 2 đoạn, mốc sau tính tiếp (2,2 - 0,5 = 1,7)", /concat=n=2:v=1:a=0\[xv1\]/.test(jg[0]) && /concat=n=2:v=0:a=1\[xa1\]/.test(jg[1]) && /offset=1\.700/.test(jg[2]), jg);
    jg = video.joinGraph(["a", "b"], ["x", "y"], [2, 2], { type: "none", ds: [0] }, "vc", "ac");
    check("  ... không chuyển cảnh: concat như cũ", jg.length === 1 && jg[0] === "[a][x][b][y]concat=n=2:v=1:a=1[vc][ac]", jg);
    const mf = video._motionFilter("left", 2);
    check("Lia trái 2 giây: perspective theo số hình (in/59), nội suy cubic", /^perspective=/.test(mf) && /\(1-min\(1,in\/59\)\)/.test(mf) && /interpolation=cubic:eval=frame/.test(mf), mf);

    // Lệnh FFmpeg: đủ hiệu ứng
    const np = await video.normalize({
      clips: [{ file: "clip-doc.mp4", start: 0, end: 2, motion: "in" }, { file: "clip-cam.mp4", start: 0, end: 1.5, motion: "xoay" }],
      texts: [{ text: "Trượt", from: 0, to: 0, anim: "up" }, { text: "Mờ", from: 0.5, to: 1.5, anim: "fade" }, { text: "Thường", anim: "nhay" }],
      trans: { type: "white", dur: 0.4 },
      aspect: "9:16",
      quality: 480,
    });
    check("Chuẩn hóa: dài 3,1 giây (2 + 1,5 - 0,4), clip 2 chuyển động lạ -> đứng yên, chữ hiệu ứng lạ -> hiện ngay", near(np.total, 3.1, 0.001) && np.clips[0].motion === "in" && np.clips[1].motion === "" && np.texts.map((x) => x.anim).join() === "up,fade,", np);
    const fx = video.buildArgs(np, "x.mp4").args.join(" ");
    check(
      "  ... lệnh FFmpeg có zoom (perspective), chớp trắng (fadewhite), chữ hiện dần (alpha) + trượt lên (pow)",
      (fx.match(/perspective=/g) || []).length === 1 && /xfade=transition=fadewhite/.test(fx) && (fx.match(/alpha='clip\(/g) || []).length === 2 && /pow\(1-/.test(fx),
      fx.slice(0, 3000),
    );


    // Chữ tính theo giờ video xuất ra: tốc độ 2x, clip 4 giây -> video 2 giây. Chữ ở giây 1,5 còn hiện, chữ ở giây 3 thì bỏ
    const ns2 = await video.normalize({ clips: [{ file: "clip-doc.mp4", start: 0, end: 4 }], texts: [{ text: "Còn", from: 1.5 }, { text: "Bỏ", from: 3 }], speed: 2, quality: 480 });
    check("Đổi tốc độ 2x: chữ tính theo giờ video xuất ra (giây 1,5 còn, giây 3 bỏ)", ns2.texts.map((x) => x.text).join() === "Còn" && near(ns2.total / ns2.speed, 2, 0.001), ns2.texts);
    // Ổ đĩa + dọn rác + font + việc xuất gần nhất
    check("Ổ đĩa: đọc được chỗ trống", (await video.freeBytes()) > 0);
    let spaceErr = "";
    await video.needSpace(Number.MAX_SAFE_INTEGER, "thử").catch((e) => (spaceErr = e.message));
    check("  ... cần nhiều hơn chỗ trống -> báo lỗi dễ hiểu", /không đủ chỗ thử/.test(spaceErr) && /Xóa bớt/.test(spaceErr), spaceErr);
    const xuatDir = video.sub("xuat");
    fs.writeFileSync(path.join(xuatDir, "x.part.mp4"), "dở");
    fs.writeFileSync(path.join(video.sub(".cache"), "y.part.mp4"), "dở");
    const tmpJunk = fs.mkdtempSync(path.join(os.tmpdir(), "qv-video-"));
    fs.writeFileSync(path.join(xuatDir, "cu.mp4"), "cũ");
    fs.utimesSync(path.join(xuatDir, "cu.mp4"), new Date(Date.now() - 40 * 86400000), new Date(Date.now() - 40 * 86400000));
    video.cleanup();
    check("Dọn khi khởi động: xóa file .part + thư mục tạm, KHÔNG xóa video xuất cũ khi chưa bật keepDays", !fs.existsSync(path.join(xuatDir, "x.part.mp4")) && !fs.existsSync(path.join(video.sub(".cache"), "y.part.mp4")) && !fs.existsSync(tmpJunk) && fs.existsSync(path.join(xuatDir, "cu.mp4")));
    fakeConfig.video.keepDays = 30;
    video.cleanup();
    check("  ... bật keepDays = 30: xóa video xuất quá 30 ngày", !fs.existsSync(path.join(xuatDir, "cu.mp4")));
    delete fakeConfig.video.keepDays;
    check("Font: mặc định Arial Bold, đổi được trong lan-config (video.font)", /arialbd\.ttf$/i.test(video.fontPath()) && ((fakeConfig.video.font = "D:\\f.ttf"), video.fontPath() === "D:\\f.ttf") && (delete fakeConfig.video.font, true));
    video.saveLast({ id: "t", name: "a.mp4", state: "done", percent: 100, started: 1, ended: 5000, ac: {} });
    video.last = null;
    video.job = null;
    check("Việc xuất gần nhất lưu ra đĩa: khởi động lại vẫn đọc được", video.status().name === "a.mp4" && video.status().state === "done", video.status());
    video.last = null;
    // ---- Hàng đợi xuất + bộ mã hóa ----
    {
      const qs = { clips: [{ file: "clip-doc.mp4", start: 0, end: 1 }], quality: 480, name: "hang-doi" };
      let busy = "";
      const j1 = await video.render({ ...qs, name: "hd1" });
      const j2 = await video.render({ ...qs, name: "hd2" });
      const j3 = await video.render({ ...qs, name: "hd3" });
      check("Hàng đợi: việc 1 chạy ngay, việc 2 + 3 xếp hàng chờ (không báo 'đang bận')", j1.state === "running" && j2.state === "queued" && j2.ahead === 1 && j3.state === "queued" && j3.ahead === 2, [j1.state, j2.state, j3.state]);
      check("  ... trạng thái theo mã: mỗi việc xem được của chính nó", video.status(j3.id).id === j3.id && video.status().id === j1.id && video.status().queued === 2);
      check("  ... hủy việc đang chờ: rút khỏi hàng, việc sau lên trước", video.cancel(j2.id) === true && video.status(j2.id).state === "cancelled" && video.status(j3.id).ahead === 1);
      check("  ... hủy mã đã xong / không có -> không hủy nhầm việc đang chạy", video.cancel("khong-co") === false && video.job && video.job.id === j1.id);
      for (let i = 0; i < 600 && video.status(j3.id).state !== "done"; i++) await sleep(100);
      check("  ... việc 1 và 3 lần lượt xuất xong, việc 2 đã hủy", video.status(j1.id).state === "done" && video.status(j3.id).state === "done" && fs.existsSync(path.join(video.sub("xuat"), video.status(j3.id).name)), [video.status(j1.id).state, video.status(j3.id).state, video.status(j3.id).error]);
      const full = [];
      for (let i = 0; i < 12; i++) await video.render({ ...qs, name: `d${i}` }).then(() => full.push("ok"), (e) => full.push(e.message));
      check("  ... hàng đợi đầy (10 chờ) -> báo rõ", /Hàng đợi xuất đã đầy/.test(full[full.length - 1]), full.slice(-2));
      while (video.queue.length) video.cancel(video.queue[0].id);
      video.cancel();
      for (let i = 0; i < 100 && video.job; i++) await sleep(100);

      check("Bộ mã hóa: cpu dùng libx264, nvenc dùng h264_nvenc", video.videoArgs("cpu", false).includes("libx264") && video.videoArgs("nvenc", false).includes("h264_nvenc") && video.videoArgs("nvenc", true).includes("libx264"));
      fakeConfig.video.encoder = "amf"; // máy này không có card AMD -> mã hóa lỗi -> phải tự xuất lại bằng CPU
      video.badEncoders.clear();
      const jf = await video.render({ ...qs, name: "amf" });
      for (let i = 0; i < 300 && video.status(jf.id).state === "running"; i++) await sleep(100);
      const sf = video.status(jf.id);
      check("Card đồ họa lỗi -> tự xuất lại bằng CPU, video vẫn ra", sf.state === "done" && (sf.encoder === "cpu" || sf.encoder === "amf") && fs.existsSync(path.join(video.sub("xuat"), sf.name)), sf);
      fakeConfig.video.encoder = "cpu";
      check("encoder=cpu: luôn dùng CPU", (await video.pickEncoder()) === "cpu");
      delete fakeConfig.video.encoder;
      video.badEncoders.clear();
      const auto = await video.pickEncoder();
      check("encoder=auto: dò ra 1 loại hợp lệ (" + auto + ")", ["cpu", "nvenc", "qsv", "amf"].includes(auto));
      void busy;
    }
    // Mẫu: hiệu ứng được chuẩn hóa
    let ns = tpl._normSpec({ settings: { aspect: "9:16", trans: { type: "xoay", dur: 5 }, more_aspects: ["4:5", "1:1", "16:9", "9:16", "3:2", "1:1"] }, slots: [{ title: "x" }] }).settings;
    check("Cài đặt: kiểu chuyển cảnh lạ -> cắt thẳng, 5 giây -> 1; khung xuất thêm bỏ khung chính / lạ / trùng", JSON.stringify(ns.trans) === '{"type":"none","dur":1}' && ns.more_aspects.join() === "16:9,1:1,4:5", ns);
    ns = tpl._normSpec({ settings: { trans: { type: "mix", dur: 0.33 } }, slots: [{ title: "x" }] }).settings;
    check("  ... 0,33 giây làm tròn 0,35; mặc định không xuất thêm khung", JSON.stringify(ns.trans) === '{"type":"mix","dur":0.35}' && ns.more_aspects.length === 0, ns);
    const SPEC_E = {
      settings: { aspect: "9:16", fit: "blur", logo: { on: false }, fade: false, quality: 480, trans: { type: "fade", dur: 0.4 }, more_aspects: ["4:5", "1:1"] },
      slots: [
        { title: "Mở", dur: 2, motion: "in", texts: [{ text: "{ten_sp}", pos: "top", anim: "up" }] },
        { title: "Giữa", dur: 1.5, motion: "xoay", texts: [{ text: "Giá tốt", from: 0.5, to: 1.2, anim: "fade" }, { text: "Không hiệu ứng", anim: "nhay" }] },
        { title: "Kết", dur: 1.5, motion: "left", texts: [{ text: "Hết", anim: "fade" }] },
      ],
    };
    r = await call("POST", "/templates", { name: "Mẫu có hiệu ứng", spec: SPEC_E });
    const TE = r.data.template;
    check(
      "Mẫu có hiệu ứng: chuyển cảnh mờ 0,4; cảnh zoom vào / đứng yên / lia trái; chữ trượt lên, hiện dần, hiệu ứng lạ bỏ",
      r.status === 200 &&
        JSON.stringify(TE.spec.settings.trans) === '{"type":"fade","dur":0.4}' &&
        TE.spec.settings.more_aspects.join() === "1:1,4:5" &&
        TE.spec.slots.map((s) => s.motion).join() === "in,,left" &&
        TE.spec.slots[0].texts[0].anim === "up" &&
        TE.spec.slots[1].texts[0].anim === "fade" &&
        !("anim" in TE.spec.slots[1].texts[1]),
      TE?.spec || r.data,
    );
    r = await call("POST", "/projects", { template_id: TE.id, name: "Hiệu ứng" });
    P = r.data.project;
    const PE = P.id;
    const [E1, E2, E3] = P.slots.map((s) => s.id);
    check("Dự án chép hiệu ứng của mẫu", r.status === 200 && P.slots.map((s) => s.motion).join() === "in,,left" && P.settings.trans.type === "fade" && P.slots[0].texts[0].anim === "up", P);
    await call("PUT", `/projects/${PE}/slots/${E1}`, { clip_file: "clip-doc.mp4" });
    await call("PUT", `/projects/${PE}/slots/${E2}`, { clip_file: "clip-cam.mp4" });
    await call("PUT", `/projects/${PE}/slots/${E3}`, { clip_file: "quay-ngang.mp4" });
    r = await call("PUT", `/projects/${PE}`, { vars: { ten_sp: "Chuột Test" }, settings: { more_aspects: ["1:1"] } });
    t = Date.now();
    await tpl.whenIdle();
    P = (await call("GET", `/projects/${PE}`)).data.project;
    check(`Dựng xem trước 3 cảnh có zoom / lia / chữ động (${Date.now() - t} ms)`, st(P) === "ready,ready,ready" && P.settings.more_aspects.join() === "1:1", { st: st(P), s: P.settings });
    check("  ... độ dài cả video 4,2 giây (2 + 1,5 + 1,5 trừ 2 lần chồng 0,4)", P.total === 4.2, P.total);
    pr = await video.probe(await tpl.slotPreviewFile(PE, E1));
    check("  ... cảnh zoom vào: 480x854, vẫn đúng 2 giây", pr.width === 480 && pr.height === 854 && near(pr.duration, 2, 0.15), pr);

    // Đổi chuyển động: dựng lại riêng cảnh đó, hoàn tác dùng lại bản cũ
    const keyE3 = P.slots[2].preview.key;
    const keyE1 = P.slots[0].preview.key;
    r = await call("PUT", `/projects/${PE}/slots/${E3}`, { motion: "right" });
    P = r.data.project;
    check("Đổi lia trái -> lia phải: chỉ cảnh 3 dựng lại, hoàn tác được", P.slots[2].motion === "right" && P.slots[2].preview.key !== keyE3 && P.slots[2].can_undo && P.slots[0].preview.key === keyE1 && P.slots[0].preview.state === "ready", P.slots[2]);
    await tpl.whenIdle();
    r = await call("POST", `/projects/${PE}/slots/${E3}/undo`);
    P = r.data.project;
    check("  ... hoàn tác: về lia trái, bản xem trước cũ dùng lại ngay", P.slots[2].motion === "left" && P.slots[2].preview.key === keyE3 && P.slots[2].preview.state === "ready", P.slots[2]);
    r = await call("PUT", `/projects/${PE}/slots/${E2}`, { motion: "xoay" });
    check("  ... chuyển động lạ -> đứng yên (không lỗi)", r.status === 200 && r.data.project.slots[1].motion === "", r.data);
    r = await call("PUT", `/projects/${PE}/slots/${E2}`, { texts: [{ text: "Giá tốt", from: 0.5, to: 1.2, anim: "up" }] });
    check("  ... đổi hiệu ứng chữ: cảnh 2 dựng lại", r.data.project.slots[1].texts[0].anim === "up" && r.data.project.slots[1].preview.state !== "ready", r.data.project.slots[1]);
    await tpl.whenIdle();

    // Bản nháp có chuyển cảnh
    await call("POST", `/projects/${PE}/draft`);
    t = Date.now();
    await tpl.whenIdle();
    P = (await call("GET", `/projects/${PE}`)).data.project;
    pr = P.draft.state === "ready" ? await video.probe(await tpl.draftPath(PE)) : {};
    check(`Bản nháp có chuyển cảnh (${Date.now() - t} ms): 4,2 giây, 480x854, có tiếng`, P.draft.state === "ready" && near(pr.duration, 4.2, 0.3) && pr.width === 480 && pr.height === 854 && pr.audio, { d: P.draft, pr });
    const dkey = P.draft.key;
    r = await call("PUT", `/projects/${PE}`, { settings: { trans: { type: "none" } } });
    P = r.data.project;
    check("Bỏ chuyển cảnh: cảnh giữ bản xem trước, bản nháp cần làm lại, dài 5 giây", st(P) === "ready,ready,ready" && P.draft.state === "none" && P.total === 5, { st: st(P), d: P.draft, total: P.total });
    r = await call("PUT", `/projects/${PE}`, { settings: { trans: { type: "fade", dur: 0.4 } } });
    check("  ... bật lại như cũ: bản nháp cũ dùng lại ngay", r.data.project.draft.state === "ready" && r.data.project.draft.key === dkey, r.data.project.draft);
    r = await call("PUT", `/projects/${PE}`, { settings: { more_aspects: ["1:1", "16:9"] } });
    check("  ... đổi khung xuất thêm: không phải dựng lại gì", st(r.data.project) === "ready,ready,ready" && r.data.project.draft.state === "ready", { st: st(r.data.project), d: r.data.project.draft });
    await call("PUT", `/projects/${PE}`, { settings: { more_aspects: ["1:1"] } });

    // Chữ khi có chuyển cảnh
    P = (await call("GET", `/projects/${PE}`)).data.project;
    const se = tpl.exportSpec({ p: P, settings: P.settings, slots: P.slots });
    check(
      "Xuất: cảnh sau vào sớm 0,4 giây; chữ 'đến hết cảnh' tắt giữa lúc chuyển (1,8), chữ cảnh 2 dời 1,6 -> 2,1..2,8, cảnh cuối đến hết 4,2",
      JSON.stringify(se.texts.map((x) => [x.text, x.from, x.to, x.anim || ""])) === JSON.stringify([["Chuột Test", 0, 1.8, "up"], ["Giá tốt", 2.1, 2.8, "up"], ["Hết", 2.7, 4.2, "fade"]]) &&
        se.clips.map((c) => c.motion || "").join() === "in,,left" &&
        se.trans.type === "fade",
      { texts: se.texts, clips: se.clips },
    );
    const se2 = tpl.exportSpec({ p: P, settings: P.settings, slots: P.slots }, { aspect: "1:1", suffix: true });
    check("  ... bản 1:1: tên file thêm đuôi 1x1", se2.aspect === "1:1" && se2.name === "Hiệu ứng 1x1", { a: se2.aspect, n: se2.name });

    // Xuất 9:16 + 1:1 cùng lúc
    const waitBatch = async (ms = 240000) => {
      const t1 = Date.now();
      for (;;) {
        const p = (await call("GET", `/projects/${PE}`)).data.project;
        if (p.job && p.job.state !== "running") return p;
        if (Date.now() - t1 > ms) throw new Error("Xuất nhiều khung quá lâu");
        await sleep(200);
      }
    };
    r = await call("POST", `/projects/${PE}/export`, {});
    check("Xuất 2 khung: bắt đầu file 1/2 (9:16)", r.status === 200 && r.data.job.state === "running" && r.data.job.step === 1 && r.data.job.of === 2 && r.data.job.aspect === "9:16", r.data);
    const r2 = await call("POST", `/projects/${PE}/export`, {});
    P = (await call("GET", `/projects/${PE}`)).data.project;
    check("  ... bấm xuất lần nữa khi đang xuất -> báo bận, lô đang chạy vẫn giữ", r2.status >= 400 && /Đang xuất/.test(r2.data.error) && P.job?.state === "running" && P.job.of === 2, { r2: r2.data, job: P.job });
    t = Date.now();
    P = await waitBatch();
    check(
      `Xuất xong 2 file (${Date.now() - t} ms): 9:16 trước, 1:1 sau, tên có đuôi khung`,
      P.job.state === "done" && P.job.step === 2 && P.outputs.map((o) => o.aspect).join() === "9:16,1:1" && /9x16/.test(P.outputs[0].file) && /1x1/.test(P.outputs[1].file) && P.output_file === P.outputs[0].file && P.status === "DONE",
      { job: P.job, outputs: P.outputs, out: P.output_file },
    );
    const outsE = P.outputs;
    pr = await video.probe(path.join(VDIR, "xuat", outsE[0].file));
    const pr2 = await video.probe(path.join(VDIR, "xuat", outsE[1].file));
    check("  ... 9:16 480x854 + 1:1 480x480, cùng dài 4,2 giây, có tiếng", pr.width === 480 && pr.height === 854 && pr2.width === 480 && pr2.height === 480 && near(pr.duration, 4.2, 0.3) && near(pr2.duration, 4.2, 0.3) && pr.audio && pr2.audio, { pr, pr2 });

    // Hủy giữa lô
    r = await call("POST", `/projects/${PE}/export`, {});
    for (let i = 0; i < 100 && video.status().state !== "running"; i++) await sleep(20);
    r = await call("POST", "/job/cancel");
    P = await waitBatch();
    check("Hủy khi đang xuất file 1/2: lô dừng, không xuất file 2, file lần trước vẫn còn", r.data.cancelled && P.job.state === "cancelled" && P.job.files.length === 0 && P.outputs.map((o) => o.file).join() === outsE.map((o) => o.file).join(), { job: P.job, outputs: P.outputs });
    // Bấm Hủy đúng lúc vừa xong file 1 (máy đang rảnh giữa 2 file): không xuất file 2
    r = await call("POST", `/projects/${PE}/export`, {});
    for (const f of video.onCancel) f();
    P = await waitBatch();
    check("  ... Hủy giữa 2 file: xong file 1 thì dừng, báo đã hủy, dự án ghi 1 file mới", P.job.state === "cancelled" && P.job.files.length === 1 && P.outputs.length === 1 && P.outputs[0].aspect === "9:16" && P.outputs[0].file !== outsE[0].file, { job: P.job, outputs: P.outputs });

    // AI phân tích mẫu: gợi ý hiệu ứng
    const sa = VA._toSpec(
      {
        trans: "slide",
        trans_dur: 0.3,
        slots: [
          { title: "A", dur: 2, motion: "in", texts: [{ text: "x", anim: "up" }, { text: "y", anim: "none" }] },
          { title: "B", dur: 2, motion: "none" },
        ],
      },
      { duration: 10, width: 720, height: 1280 },
    ).spec;
    check(
      "AI gợi ý hiệu ứng: lướt ngang 0,3 giây, cảnh 1 zoom vào, cảnh 2 đứng yên; chữ trượt lên / hiện ngay",
      JSON.stringify(sa.settings.trans) === '{"type":"slide","dur":0.3}' && sa.slots.map((s) => s.motion).join() === "in," && sa.slots[0].texts[0].anim === "up" && !("anim" in sa.slots[0].texts[1]),
      sa,
    );
    const sb = VA._toSpec({ trans: "xoay", slots: [{ title: "A" }] }, { duration: 10, width: 720, height: 1280 }).spec;
    const TP = VA._TOOL.input_schema.properties;
    check(
      "  ... AI không ghi / ghi lạ -> cắt thẳng; công cụ AI liệt kê đủ kiểu chuyển cảnh, chuyển động",
      sb.settings.trans.type === "none" && sb.slots[0].motion === "" && TP.trans.enum.join() === "none,fade,black,white,slide,up,zoom,mix" && TP.slots.items.properties.motion.enum.join() === "none,in,out,left,right",
      { trans: sb.settings.trans, enums: [TP.trans.enum, TP.slots.items.properties.motion?.enum] },
    );

    const kinds = new Set(events.filter((e) => e.ev === "video:changed").map((e) => e.what));
    check("Báo máy khác (socket video:changed) cho mẫu + dự án, kèm mã máy", kinds.has("template") && kinds.has("project") && events.every((e) => e.client === "may-test"), [...kinds]);

    code = results.every((x) => x.ok) ? 0 : 1;
  } catch (err) {
    console.log("FAIL LỖI TEST:", err.stack || err);
    code = 1;
  } finally {
    console.error = origErr;
    if (server) server.close();
    try {
      if (pool) await pool.end();
    } catch {}
    if (admin) {
      if (!KEEP) {
        await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``).catch(() => {});
        await admin.query(`DROP DATABASE IF EXISTS \`${REALS}\``).catch(() => {});
      }
      await admin.end().catch(() => {});
    }
    if (!KEEP) fs.rmSync(VDIR, { recursive: true, force: true });
    const pass = results.filter((x) => x.ok).length;
    console.log(`\n=== ${pass}/${results.length} PASS ===`);
    process.exit(code);
  }
})();
