// RA LỆNH TỪ TELEGRAM — bot đọc tin nhắn (getUpdates, long polling) và trả lời.
// Chỉ chạy khi: đã có token + nhóm (chat_id) + bật "Cho ra lệnh" (lan-config.json telegram.commands = true).
// Quyền:
// - Nhân viên: ai nhắn trong NHÓM đã cài (chat_id) -> lệnh xem (/trangthai /loi /may /ton /thongbao /id).
// - Chủ: ID Telegram nằm trong telegram.owners -> thêm /doanhthu (luôn trả lời NHẮN RIÊNG), /saoluu, /khoidonglai, /capnhat.
//   Lệnh có thể gây gián đoạn phải bấm nút "Xác nhận" (trong 2 phút, đúng người đã gõ).
// - Nhóm / người lạ: bỏ qua (chỉ trả lời /id để biết ID của mình).
// - /phathanh (chủ): chạy 3_Phat_Hanh_Ban_Moi.bat (git pull, tăng version, restart pm2, build .exe, copy sang XAMPP) rồi nhắn kết quả.
// Không có lệnh chạy câu lệnh tùy ý trên máy chủ.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, spawn } = require("child_process");
const db = require("../config/db");
const telegram = require("./telegram");

const ROOT = path.join(__dirname, "..", "..");
const POLL_SEC = 50;
const CONFIRM_MS = 2 * 60 * 1000;
const MAX_AGE_SEC = 120; // tin gửi lúc máy chủ đang tắt, quá 2 phút: bỏ (tránh chạy lệnh cũ)

const p2 = (n) => String(n).padStart(2, "0");
const timeText = (d = new Date()) => `${p2(d.getHours())}:${p2(d.getMinutes())} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;
const money = (n) => `${Math.round(Number(n) || 0).toLocaleString("vi-VN")}đ`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());

// Phụ thuộc (đổi được khi test)
const deps = {
  call: (...a) => telegram.call(...a),
  devices: () => require("./devices"),
  notify: () => require("./notify"),
  backup: () => require("./backup"),
  errors: () => require("./error-report").recentErrors(10),
  exit: () => process.exit(0),
  release: (o) => startRelease(o),
  underPm2: () => process.env.pm_id !== undefined,
  appLock: () => require("../controllers/app-lock.ctrl"),
  git: (dir) =>
    new Promise((resolve) =>
      execFile("git", ["-C", dir, "pull", "--ff-only"], { timeout: 120000, windowsHide: true }, (err, out, errOut) =>
        resolve({ ok: !err, text: String(out || errOut || err?.message || "").trim() }),
      ),
    ),
};
const _setDeps = (o) => Object.assign(deps, o);

const conf = () => telegram.conf();
const enabled = () => {
  const c = conf();
  return !!(c.enabled && c.token && c.chat_id && c.commands);
};
const isOwner = (from) => !!from && conf().owners.includes(String(from.id));
const inGroup = (chat) => !!chat && String(chat.id) === conf().chat_id;

// ---------- Gửi ----------
async function reply(chatId, text, extra = {}) {
  return deps.call("sendMessage", { chat_id: chatId, text: telegram.cut(String(text)), disable_web_page_preview: true, ...extra });
}

// ---------- Các lệnh ----------
const HELP = [
  "📋 LỆNH PHẦN MỀM QUỐC VƯỢNG",
  "/trangthai – máy chủ, máy đang mở, thông báo chờ",
  "/loi – 10 lỗi gần nhất",
  "/may – các máy kết nối",
  "/ton <tên hoặc mã> – tra tồn kho",
  "/baohanh [tên/mã/sđt] – các đơn bảo hành đang xử lý (hoặc tra 1 đơn)",
  "/suachua [tên/mã/sđt] – các phiếu sửa dịch vụ chưa trả máy (hoặc tra 1 phiếu)",
  "/thongbao <nội dung> – nhắn chuông cho mọi máy",
  "/id – xem ID Telegram của bạn",
  "",
  "Chỉ chủ cửa hàng:",
  "/doanhthu – doanh thu hôm nay / tháng (nhắn riêng)",
  "/saoluu – sao lưu ngay",
  "/khoiphuc – xem các bản sao lưu; /khoiphuc <số> để khôi phục (tự sao lưu trước)",
  "/khoiphucmoinhat – khôi phục bản sao lưu gần nhất",
  "/quaylai – trở về dữ liệu trước lần khôi phục; /quaylai <số> chọn bản khác",
  "/quenmk – quên mật khẩu vào app: nhận mật khẩu tạm (nhắn riêng)",
  "/khoidonglai – khởi động lại máy chủ",
  "/capnhat – tải bản mới (git pull) rồi khởi động lại",
  "/phathanh – phát hành bản mới cho máy nhân viên (chạy file 3_Phat_Hanh_Ban_Moi.bat)",
].join("\n");

function uptimeText(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${d ? `${d} ngày ` : ""}${h} giờ ${m} phút`;
}

async function cmdStatus() {
  const lines = ["🖥 TRẠNG THÁI MÁY CHỦ", `🕒 ${timeText()}`, `Đã chạy: ${uptimeText(process.uptime())}`];
  const mem = process.memoryUsage().rss / 1048576;
  lines.push(`RAM phần mềm: ${mem.toFixed(0)} MB · RAM trống: ${(os.freemem() / 1073741824).toFixed(1)}/${(os.totalmem() / 1073741824).toFixed(1)} GB`);
  try {
    await db.query("SELECT 1");
    lines.push("Database: ✅ kết nối tốt");
  } catch (e) {
    lines.push(`Database: ❌ ${e.message}`);
  }
  try {
    const { devices } = await deps.devices().list();
    const on = devices.filter((d) => d.online).length;
    const pend = devices.filter((d) => d.status === "pending").length;
    lines.push(`Máy đang mở app: ${on}${pend ? ` · ⏳ ${pend} máy chờ duyệt` : ""}`);
  } catch {
    /* bỏ qua */
  }
  try {
    const [[n]] = await db.query(
      "SELECT COUNT(*) total, SUM(level = 'critical') crit FROM thong_bao WHERE handled_at IS NULL",
    );
    lines.push(`Thông báo chưa xử lý: ${n.total || 0}${Number(n.crit) ? ` (🚨 ${n.crit} khẩn)` : ""}`);
  } catch {
    /* bỏ qua */
  }
  try {
    const last = deps.backup().state?.last;
    if (last) lines.push(`Sao lưu gần nhất: ${last.ok ? "✅" : "❌"} ${timeText(new Date(last.at))}${last.ok ? "" : ` – ${last.error}`}`);
  } catch {
    /* bỏ qua */
  }
  const q = telegram.status().queued;
  if (q) lines.push(`Tin Telegram chờ gửi: ${q}`);
  return lines.join("\n");
}

function cmdErrors() {
  const list = deps.errors();
  if (!list.length) return "✅ Chưa có lỗi nào từ lúc máy chủ chạy.";
  return ["🧾 LỖI GẦN NHẤT", ...list.map((x) => `\n${timeText(new Date(x.at))} – ${x.title}${x.detail ? `\n${x.detail}` : ""}`)].join("\n");
}

async function cmdDevices() {
  const { devices, legacy } = await deps.devices().list();
  if (!devices.length && !legacy.length) return "Chưa có máy nào kết nối.";
  const icon = { approved: "", pending: "⏳ ", blocked: "⛔ " };
  const rows = devices.map(
    (d) => `${d.online ? "🟢" : "⚪"} ${icon[d.status] || ""}${d.name}${d.kind === "mobile" ? " (ĐT)" : ""}${d.last_ip ? ` · ${d.last_ip}` : ""}`,
  );
  for (const l of legacy) rows.push(`🟡 Máy dùng mã chung · ${l.ip}`);
  return ["💻 CÁC MÁY KẾT NỐI", ...rows, "", "🟢 đang mở · ⏳ chờ duyệt · ⛔ bị chặn"].join("\n");
}

async function cmdStock(q) {
  q = String(q || "").trim();
  if (!q) return "Gõ: /ton <tên hoặc mã sản phẩm>\nVD: /ton ram 16gb";
  const words = q.split(/\s+/).slice(0, 5);
  const where = words.map(() => "(name LIKE ? OR sku LIKE ?)").join(" AND ");
  const args = words.flatMap((w) => [`%${w}%`, `%${w}%`]);
  const [rows] = await db.query(`SELECT sku, name, stock, retail_price FROM products WHERE ${where} ORDER BY stock > 0 DESC, name LIMIT 15`, args);
  if (!rows.length) return `Không tìm thấy sản phẩm "${q}".`;
  return [`📦 TỒN KHO: "${q}"`, ...rows.map((r) => `${r.stock > 0 ? "✅" : "❌"} ${r.name} [${r.sku}]\n    Tồn: ${r.stock} · Giá lẻ: ${money(r.retail_price)}`)].join("\n");
}

async function cmdRevenue() {
  const now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yest = new Date(day0.getTime() - 86400000);
  const month0 = new Date(now.getFullYear(), now.getMonth(), 1);
  const q = async (a, b) => {
    const [[r]] = await db.query(
      "SELECT COUNT(*) n, COALESCE(SUM(final_total), 0) total, COALESCE(SUM(debt_amount), 0) debt FROM invoices WHERE created_at >= ? AND created_at < ?",
      [a, b],
    );
    return r;
  };
  const [t, y, m] = await Promise.all([q(day0, now), q(yest, day0), q(month0, now)]);
  const line = (name, r) => `${name}: ${money(r.total)} (${r.n} đơn${Number(r.debt) ? `, nợ ${money(r.debt)}` : ""})`;
  return ["💰 DOANH THU", `🕒 ${timeText()}`, line("Hôm nay", t), line("Hôm qua", y), line(`Tháng ${now.getMonth() + 1}`, m)].join("\n");
}

const dm = (x) => {
  const t = new Date(x);
  return `${p2(t.getDate())}/${p2(t.getMonth() + 1)}`;
};
const likeAll = (cols, q, args) => {
  args.push(...cols.map(() => `%${q}%`));
  return `(${cols.map((c) => `${c} LIKE ?`).join(" OR ")})`;
};

async function cmdWarranty(q) {
  q = String(q || "").trim().slice(0, 60);
  const args = [];
  const where = ["COALESCE(status,'') <> 'Đã trả khách'"];
  if (q) where.push(likeAll(["ticket_code", "customer_name", "customer_phone", "product_name", "serial_number"], q, args));
  const [[c]] = await db.query(`SELECT COUNT(*) n FROM warranties WHERE ${where.join(" AND ")}`, args);
  if (!Number(c.n)) return q ? `Không có đơn bảo hành nào đang xử lý khớp "${q}".` : "✅ Không có đơn bảo hành nào đang xử lý.";
  const [rows] = await db.query(
    `SELECT ticket_code, customer_name, customer_phone, product_name, issue_description, status, receive_date
     FROM warranties WHERE ${where.join(" AND ")} ORDER BY receive_date DESC LIMIT 15`,
    args,
  );
  return [
    `🛡 ĐƠN BẢO HÀNH ĐANG XỬ LÝ${q ? ` ("${q}")` : ""}: ${c.n}`,
    ...rows.map(
      (r) =>
        `\n${r.ticket_code} · ${r.status || "?"} · nhận ${dm(r.receive_date)}\n${r.product_name || "?"} – ${r.customer_name || "?"}${r.customer_phone ? ` ${r.customer_phone}` : ""}` +
        `${r.issue_description ? `\nLỗi: ${String(r.issue_description).slice(0, 80)}` : ""}`,
    ),
    ...(c.n > rows.length ? [`\n… và ${c.n - rows.length} đơn khác`] : []),
  ].join("\n");
}

const REPAIR_ST = { RECEIVED: "Đã nhận máy", REPAIRING: "Đang sửa", DONE: "Sửa xong, chờ trả" };
async function cmdRepairs(q) {
  q = String(q || "").trim().slice(0, 60);
  const args = [];
  const where = ["r.status IN ('RECEIVED','REPAIRING','DONE')"];
  if (q) where.push(likeAll(["r.code", "r.customer_name", "r.customer_phone", "r.device", "r.device_serial"], q, args));
  const [[c]] = await db.query(`SELECT COUNT(*) n FROM repair_tickets r WHERE ${where.join(" AND ")}`, args);
  if (!Number(c.n)) return q ? `Không có phiếu sửa nào chưa trả khớp "${q}".` : "✅ Không có phiếu sửa nào đang ở tiệm.";
  const [rows] = await db.query(
    `SELECT r.code, r.customer_name, r.customer_phone, r.device, r.issue, r.status, r.promised_at, r.estimate
     FROM repair_tickets r WHERE ${where.join(" AND ")}
     ORDER BY FIELD(r.status, 'DONE', 'REPAIRING', 'RECEIVED'), r.promised_at IS NULL, r.promised_at, r.id DESC LIMIT 15`,
    args,
  );
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return [
    `🔧 PHIẾU SỬA CHƯA TRẢ MÁY${q ? ` ("${q}")` : ""}: ${c.n}`,
    ...rows.map((r) => {
      const late = r.promised_at && r.status !== "DONE" && new Date(r.promised_at) < today;
      return (
        `\n${late ? "⏰ " : ""}${r.code} · ${REPAIR_ST[r.status] || r.status}${r.promised_at ? ` · hẹn ${dm(r.promised_at)}${late ? " (QUÁ HẠN)" : ""}` : ""}` +
        `\n${r.device || "?"} – ${r.customer_name || "?"}${r.customer_phone ? ` ${r.customer_phone}` : ""}` +
        `${r.issue ? `\nLỗi: ${String(r.issue).slice(0, 80)}` : ""}${Number(r.estimate) ? `\nBáo giá: ${money(r.estimate)}` : ""}`
      );
    }),
    ...(c.n > rows.length ? [`\n… và ${c.n - rows.length} phiếu khác`] : []),
  ].join("\n");
}

async function cmdBroadcast(text, from) {
  text = String(text || "").trim();
  if (!text) return "Gõ: /thongbao <nội dung>\nVD: /thongbao Chiều nay 3h có khách tới lấy máy";
  const by = `Telegram: ${[from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || from.id}`;
  const row = await deps.notify().notify({ level: "info", type: "tin-nhan", title: text.slice(0, 255), by, telegram: false });
  return row ? "✅ Đã gửi lên chuông thông báo của mọi máy." : "❌ Không lưu được thông báo.";
}

// ---------- Phát hành bản mới ----------
const RELEASE_BAT = "3_Phat_Hanh_Ban_Moi.bat";
const RELEASE_LOCK = path.join(ROOT, "logs", "phathanh.lock");
const RELEASE_MAX_MS = 90 * 60 * 1000; // quá 90 phút coi là treo, cho chạy lại
const psq = (s) => String(s).replace(/'/g, "''");

/**
 * Chạy scripts/phat-hanh.ps1 TÁCH KHỎI máy chủ. File .bat có bước "pm2 restart qv-backend": nếu để nó là con của
 * máy chủ thì bị tắt theo, build không bao giờ xong. powershell trung gian chỉ khởi động tiến trình thật rồi thoát,
 * nên tiến trình thật không còn dính vào cây tiến trình của máy chủ (đã thử: tắt cả cây của máy chủ, file vẫn chạy xong). Kết quả do chính script nhắn về Telegram.
 */
async function startRelease({ chatId }) {
  if (process.platform !== "win32") return { ok: false, text: "Chỉ chạy được trên máy chủ Windows." };
  if (!/^-?\d{3,20}$/.test(String(chatId))) return { ok: false, text: "ID cuộc trò chuyện không hợp lệ." };
  if (!fs.existsSync(path.join(ROOT, RELEASE_BAT))) return { ok: false, text: `Không thấy file ${RELEASE_BAT} ở ${ROOT}` };
  try {
    const age = Date.now() - fs.statSync(RELEASE_LOCK).mtimeMs;
    if (age < RELEASE_MAX_MS) return { ok: false, text: "Đang có một đợt phát hành chạy rồi, đợi nó nhắn kết quả." };
  } catch {}
  fs.mkdirSync(path.dirname(RELEASE_LOCK), { recursive: true });
  fs.writeFileSync(RELEASE_LOCK, JSON.stringify({ at: new Date().toISOString(), chatId }));
  const script = path.join(__dirname, "..", "scripts", "phat-hanh.ps1");
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", `"${script}"`, "-Root", `"${ROOT}"`, "-ChatId", String(chatId)];
  const cmd = `Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList ${args.map((a) => `'${psq(a)}'`).join(",")}`;
  try {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd], { stdio: "ignore", windowsHide: true });
    // KHÔNG dùng detached: powershell không có console thì Start-Process im lặng không chạy gì
    child.on("error", () => fs.rmSync(RELEASE_LOCK, { force: true }));
    child.unref();
    return { ok: true };
  } catch (e) {
    fs.rmSync(RELEASE_LOCK, { force: true });
    return { ok: false, text: e.message };
  }
}
async function runRelease(chatId) {
  const r = await deps.release({ chatId });
  if (!r.ok) return `❌ Chưa phát hành được: ${r.text}`;
  return "🚀 Đã bắt đầu phát hành (kéo code, tăng version, build .exe, copy sang XAMPP).\nMáy chủ sẽ khởi động lại một lần giữa chừng. Mất khoảng vài phút, xong sẽ nhắn kết quả vào đây.";
}

// ---------- Quên mật khẩu vào app ----------
// Gửi mật khẩu tạm vào chat riêng TRƯỚC, gửi được mới đổi (không để đổi xong mà chủ không biết mật khẩu).
async function runResetPassword(chatId, p) {
  const password = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  try {
    await reply(p.uid, `🔑 Mật khẩu tạm vào app: ${password}\nMở app, nhập mật khẩu này rồi vào Cài đặt → Mật khẩu để đổi lại.`);
  } catch {
    return "⚠️ Chưa nhắn riêng được nên CHƯA đổi mật khẩu: mở chat riêng với bot, bấm Start rồi gõ /quenmk lại.";
  }
  deps.appLock().resetPassword(password);
  return String(chatId) === p.uid ? "✅ Đã đổi sang mật khẩu tạm ở trên." : "✅ Đã đổi mật khẩu vào app. Mật khẩu tạm đã nhắn riêng cho bạn.";
}

// ---------- Khôi phục database ----------
let io = null;
const setIo = (x) => (io = x);
const listed = new Map(); // chatId -> { files, exp }: số thứ tự ứng với danh sách vừa gửi
const BACKUP_TYPE = { "tu-dong": "tự động", "bam-tay": "bấm tay", "truoc-khoi-phuc": "trước khôi phục", "truoc-cap-nhat": "trước cập nhật" };
const backupLabel = (x) => `${timeText(new Date(x.at))} · ${BACKUP_TYPE[x.type] || x.type || ""} · ${(x.size / 1024).toFixed(0)} KB`;

// Bản "trước khôi phục" để thành mục riêng: /khoiphuc không lẫn vào, /quaylai dùng để trở về
const UNDO_TYPE = "truoc-khoi-phuc";
async function backupGroups() {
  const all = await deps.backup().list(deps.backup().dir());
  return { normal: all.filter((x) => x.type !== UNDO_TYPE), undo: all.filter((x) => x.type === UNDO_TYPE) };
}
const numbered = (list) => list.map((x, i) => `${i + 1}. ${backupLabel(x)}`);

function askRestore(item, msg) {
  const ask = `KHÔI PHỤC database về bản ${backupLabel(item)}?\nTOÀN BỘ dữ liệu hiện tại của mọi máy sẽ bị thay. Dữ liệu nhập sau thời điểm đó sẽ mất khỏi phần mềm.\nPhần mềm sao lưu dữ liệu hiện tại trước (quay lại được bằng /quaylai), sao lưu không được thì không khôi phục.`;
  return askConfirm("khoiphuc", msg, { file: item.file, ask });
}

// kind: "normal" (/khoiphuc) | "undo" (/quaylai)
async function cmdRestore(kind, arg, msg) {
  const chatId = msg.chat.id;
  const groups = await backupGroups();
  const top = groups[kind].slice(0, 10);
  const key = `${chatId}:${kind}`;
  const n = arg.trim();
  if (!n) {
    listed.set(key, { files: top.map((x) => x.file), exp: Date.now() + 15 * 60 * 1000 });
    const lines = [];
    if (kind === "normal") {
      lines.push("🗂 CÁC BẢN SAO LƯU (mới nhất trước)", ...(top.length ? numbered(top) : ["Chưa có. Gõ /saoluu để tạo."]));
      if (top.length) lines.push("Gõ: /khoiphuc <số>  hoặc /khoiphucmoinhat");
      const undo = groups.undo.slice(0, 5);
      if (undo.length) lines.push("", "↩️ BẢN LƯU TRƯỚC KHÔI PHỤC", ...numbered(undo), "Gõ: /quaylai  hoặc /quaylai <số>");
    } else {
      if (!top.length) return reply(chatId, "Chưa khôi phục lần nào nên chưa có bản để quay lại.");
      lines.push("↩️ BẢN LƯU TRƯỚC KHÔI PHỤC (mới nhất trước)", ...numbered(top), "", "Gõ: /quaylai <số>");
    }
    return reply(chatId, lines.join("\n"));
  }
  const last = listed.get(key);
  const files = last && last.exp > Date.now() ? last.files : top.map((x) => x.file);
  const item = /^\d{1,2}$/.test(n) ? groups[kind].find((x) => x.file === files[Number(n) - 1]) : null;
  if (!item) return reply(chatId, `Không có số đó. Gõ /${kind === "undo" ? "quaylai" : "khoiphuc"} để xem danh sách.`);
  return askRestore(item, msg);
}

/** /khoiphucmoinhat và /quaylai không kèm số: lấy thẳng bản mới nhất của mục */
async function cmdRestoreLatest(kind, msg) {
  const [item] = (await backupGroups())[kind];
  if (!item) return reply(msg.chat.id, kind === "undo" ? "Chưa khôi phục lần nào nên chưa có bản để quay lại." : "Chưa có bản sao lưu nào. Gõ /saoluu để tạo.");
  return askRestore(item, msg);
}

async function runRestore(chatId, p) {
  await reply(chatId, "⏳ Đang sao lưu dữ liệu hiện tại rồi khôi phục... Đừng nhập liệu trên các máy.");
  io?.emit("backup:restoring", { file: p.file });
  try {
    const r = await deps.backup().restore(p.file);
    io?.emit("backup:restored", { file: r.file, at: r.at });
    return `✅ Đã khôi phục xong từ ${r.file}\nDữ liệu trước khi khôi phục được lưu ở: ${r.before}${r.warn ? `\n⚠️ ${r.warn}` : ""}`;
  } catch (e) {
    io?.emit("backup:restore-failed", { file: p.file, error: e.message });
    return `❌ Khôi phục lỗi: ${e.code === "BUSY" ? "đang sao lưu / khôi phục, chờ xong rồi thử lại" : e.message}`;
  }
}

// ---------- Lệnh cần xác nhận ----------
const pending = new Map(); // nonce -> { cmd, uid, chatId, exp }
const DANGER = {
  saoluu: { ask: "Sao lưu database ngay bây giờ?", run: runBackup },
  quenmk: { ask: "Đổi mật khẩu vào app sang mật khẩu tạm? Mật khẩu cũ sẽ không dùng được nữa.", run: runResetPassword },
  khoiphuc: { run: runRestore }, // câu hỏi soạn riêng theo bản sao lưu đã chọn
  khoidonglai: { ask: "Khởi động lại máy chủ? Các máy đang dùng sẽ mất kết nối khoảng 10–30 giây.", run: runRestart },
  capnhat: { ask: "Tải bản mới (git pull) rồi khởi động lại máy chủ?", run: runUpdate },
  phathanh: {
    ask: "Phát hành bản mới cho máy nhân viên?\nSẽ: git pull src + backend, tăng số phiên bản, khởi động lại máy chủ (mất kết nối 10–30 giây), build file .exe rồi copy sang XAMPP. Mất vài phút.",
    run: runRelease,
  },
};

async function runBackup(chatId) {
  await reply(chatId, "⏳ Đang sao lưu...");
  try {
    const r = await deps.backup().run("bam-tay");
    return `✅ Sao lưu xong: ${r.file || ""}${r.dir ? `\nThư mục: ${r.dir}` : ""}`;
  } catch (e) {
    return `❌ Sao lưu lỗi: ${e.code === "BUSY" ? "đang có bản sao lưu khác chạy" : e.message}`;
  }
}
async function runRestart(chatId) {
  if (!deps.underPm2()) return "❌ Máy chủ không chạy bằng pm2 nên không tự khởi động lại được. Khởi động lại bằng tay trên máy chủ.";
  await reply(chatId, "🔄 Đang khởi động lại máy chủ... (gõ /trangthai sau khoảng 30 giây để kiểm tra)");
  setTimeout(() => deps.exit(), 1500).unref?.();
  return null;
}
async function runUpdate(chatId) {
  await reply(chatId, "⏳ Đang tải bản mới...");
  const parts = [];
  let changed = false;
  for (const [name, dir] of [["backend", path.join(ROOT, "backend")], ["giao diện (src)", path.join(ROOT, "src")]]) {
    const r = await deps.git(dir);
    const same = /Already up to date|Đã cập nhật/i.test(r.text);
    if (r.ok && !same) changed = true;
    parts.push(`${r.ok ? (same ? "✔️" : "✅") : "❌"} ${name}: ${r.ok ? (same ? "không có gì mới" : "đã tải bản mới") : r.text.split("\n").slice(-3).join(" ").slice(0, 300)}`);
  }
  if (!changed) return `${parts.join("\n")}\nKhông cần khởi động lại.`;
  if (!deps.underPm2()) return `${parts.join("\n")}\n⚠️ Máy chủ không chạy bằng pm2: khởi động lại bằng tay để dùng bản mới.`;
  await reply(chatId, `${parts.join("\n")}\n🔄 Đang khởi động lại để dùng bản mới...\nMáy trạm cần cài lại file .exe mới để thấy giao diện mới.`);
  setTimeout(() => deps.exit(), 1500).unref?.();
  return null;
}

async function askConfirm(cmd, msg, data = {}) {
  const nonce = crypto.randomBytes(6).toString("hex");
  pending.set(nonce, { ...data, cmd, uid: String(msg.from.id), chatId: msg.chat.id, exp: Date.now() + CONFIRM_MS });
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  await reply(msg.chat.id, `⚠️ ${data.ask || DANGER[cmd].ask}`, {
    reply_to_message_id: msg.message_id,
    reply_markup: { inline_keyboard: [[{ text: "✅ Xác nhận", callback_data: `ok:${nonce}` }, { text: "✖ Hủy", callback_data: `no:${nonce}` }]] },
  });
}

async function onCallback(cb) {
  const [act, nonce] = String(cb.data || "").split(":");
  const p = pending.get(nonce);
  const answer = (text) => deps.call("answerCallbackQuery", { callback_query_id: cb.id, text }).catch(() => {});
  if (!p || p.exp < Date.now()) {
    pending.delete(nonce);
    return answer("Đã hết hạn, gõ lại lệnh.");
  }
  if (String(cb.from?.id) !== p.uid || !isOwner(cb.from)) return answer("Chỉ người gõ lệnh mới bấm được.");
  pending.delete(nonce);
  await answer(act === "ok" ? "Đang làm..." : "Đã hủy");
  if (cb.message) {
    await deps.call("editMessageReplyMarkup", { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  }
  if (act !== "ok") return reply(p.chatId, "✖ Đã hủy.");
  console.log(`[Telegram] Chủ (${p.uid}) xác nhận lệnh /${p.cmd}`);
  const out = await DANGER[p.cmd].run(p.chatId, p);
  if (out) await reply(p.chatId, out);
}

// ---------- Xử lý 1 tin ----------
const ALIASES = { help: "trogiup", start: "trogiup", trogiup: "trogiup" };
async function onMessage(msg) {
  const text = String(msg.text || "").trim();
  if (!text.startsWith("/")) return;
  if (msg.date && Date.now() / 1000 - msg.date > MAX_AGE_SEC) return;
  const m = text.match(/^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (!m) return;
  let cmd = m[1].toLowerCase();
  cmd = ALIASES[cmd] || cmd;
  const arg = m[2] || "";
  const chatId = msg.chat.id;
  const owner = isOwner(msg.from);
  const group = inGroup(msg.chat);

  if (cmd === "id") return reply(chatId, `ID Telegram của bạn: ${msg.from?.id}\nID cuộc trò chuyện này: ${chatId}`, { reply_to_message_id: msg.message_id });
  if (!owner && !group) return; // người lạ / nhóm lạ: im lặng

  try {
    switch (cmd) {
      case "trogiup":
        return await reply(chatId, HELP);
      case "trangthai":
        return await reply(chatId, await cmdStatus());
      case "loi":
        return await reply(chatId, cmdErrors());
      case "may":
        return await reply(chatId, await cmdDevices());
      case "ton":
        return await reply(chatId, await cmdStock(arg));
      case "baohanh":
        return await reply(chatId, await cmdWarranty(arg));
      case "suachua":
        return await reply(chatId, await cmdRepairs(arg));
      case "thongbao":
        return await reply(chatId, await cmdBroadcast(arg, msg.from || {}), { reply_to_message_id: msg.message_id });
      case "doanhthu": {
        if (!owner) return await reply(chatId, "⛔ Lệnh này chỉ chủ cửa hàng dùng được.", { reply_to_message_id: msg.message_id });
        const out = await cmdRevenue();
        if (msg.chat.type === "private") return await reply(chatId, out);
        try {
          await reply(msg.from.id, out); // luôn nhắn riêng, không lộ doanh thu trong nhóm
          return await reply(chatId, "📩 Đã nhắn riêng doanh thu cho bạn.", { reply_to_message_id: msg.message_id });
        } catch {
          return await reply(chatId, "⚠️ Chưa nhắn riêng được: mở chat riêng với bot, bấm Start rồi gõ lại.", { reply_to_message_id: msg.message_id });
        }
      }
      case "khoiphuc":
        if (!owner) return await reply(chatId, "⛔ Lệnh này chỉ chủ cửa hàng dùng được.", { reply_to_message_id: msg.message_id });
        return await cmdRestore("normal", arg, msg);
      case "khoiphucmoinhat":
      case "quaylai":
        if (!owner) return await reply(chatId, "⛔ Lệnh này chỉ chủ cửa hàng dùng được.", { reply_to_message_id: msg.message_id });
        if (cmd === "khoiphucmoinhat") return await cmdRestoreLatest("normal", msg);
        return arg.trim() ? await cmdRestore("undo", arg, msg) : await cmdRestoreLatest("undo", msg);
      case "quenmk":
      case "saoluu":
      case "khoidonglai":
      case "capnhat":
      case "phathanh":
        if (!owner) return await reply(chatId, "⛔ Lệnh này chỉ chủ cửa hàng dùng được.", { reply_to_message_id: msg.message_id });
        return await askConfirm(cmd, msg);
      default:
        return await reply(chatId, `Không có lệnh /${cmd}. Gõ /trogiup để xem các lệnh.`, { reply_to_message_id: msg.message_id });
    }
  } catch (e) {
    console.warn(`[Telegram] Lệnh /${cmd} lỗi: ${e.message}`);
    await reply(chatId, `❌ Lỗi khi chạy /${cmd}: ${e.message}`).catch(() => {});
  }
}

// Nhóm / người đã nhắn cho bot (Cài đặt → "Tìm nhóm" dùng khi bot đang nhận lệnh)
const chats = new Map();
function remember(u) {
  const chat = u.message?.chat || u.my_chat_member?.chat || u.callback_query?.message?.chat;
  if (!chat) return;
  const name = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || String(chat.id);
  chats.set(String(chat.id), { id: String(chat.id), name, type: chat.type });
}

async function handleUpdate(u) {
  remember(u);
  if (u.callback_query) return onCallback(u.callback_query);
  if (u.message) return onMessage(u.message);
}

// ---------- Vòng nhận tin ----------
let running = false;
let polling = false;
let offset = 0;
let lastErr = "";
async function loop() {
  while (running) {
    if (!enabled()) {
      polling = false;
      await sleep(30000);
      continue;
    }
    polling = true;
    try {
      const ups = await deps.call(
        "getUpdates",
        { offset, timeout: POLL_SEC, allowed_updates: ["message", "callback_query", "my_chat_member"] },
        undefined,
        (POLL_SEC + 15) * 1000,
      );
      lastErr = "";
      for (const u of ups || []) {
        offset = u.update_id + 1;
        await handleUpdate(u).catch((e) => console.warn(`[Telegram] ${e.message}`));
      }
    } catch (e) {
      lastErr = e.message;
      // 409: có nơi khác cũng đang đọc tin của bot (2 máy chủ dùng chung 1 bot?) -> chờ lâu hơn
      await sleep(e.conflict ? 60000 : 15000);
    }
  }
  polling = false;
}

function start(socketIo) {
  if (socketIo) setIo(socketIo); // khôi phục xong thì các máy đang mở tự tải lại
  if (running) return;
  running = true;
  telegram.setChatSource(() => (polling ? [...chats.values()] : null));
  loop();
}
const state = () => ({ polling, last_error: lastErr });

module.exports = { start, state, handleUpdate, HELP, _setDeps, _pending: pending };
