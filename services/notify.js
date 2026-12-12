// THÔNG BÁO CHUNG (chuông trên app + Telegram) — 1 hàm notify() cho mọi nơi.
// - Mức: info | warning | critical. Critical: máy nào chưa bấm "Đã biết" thì hiện hộp nhắc trên máy đó.
// - Đã đọc tính theo TỪNG MÁY (bảng thong_bao_da_doc): máy này đọc rồi, máy kia vẫn còn chấm đỏ.
// - "Đã xử lý" là chung: 1 máy bấm thì mọi máy ẩn khỏi danh sách đang chờ.
// - Critical chưa ai xử lý sau 15 phút -> nhắc lại qua Telegram (1 lần).
// - Tự xóa: đã xử lý quá 30 ngày; còn lại quá 60 ngày.
const db = require("../config/db");
const telegram = require("./telegram");

const LEVELS = ["info", "warning", "critical"];
const REMIND_MS = 15 * 60 * 1000;
const ICON = { info: "ℹ️", warning: "⚠️", critical: "🚨" };

const DDL = [
  `CREATE TABLE IF NOT EXISTS thong_bao (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  level VARCHAR(10) NOT NULL DEFAULT 'info',
  type VARCHAR(40) NOT NULL DEFAULT 'khac',
  title VARCHAR(255) NOT NULL,
  body TEXT NULL,
  link VARCHAR(255) NULL,
  created_by VARCHAR(100) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  handled_at DATETIME NULL,
  handled_by VARCHAR(100) NULL,
  reminded_at DATETIME NULL,
  KEY idx_tb_handled (handled_at),
  KEY idx_tb_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS thong_bao_da_doc (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  notice_id INT NOT NULL,
  reader VARCHAR(80) NOT NULL,
  reader_name VARCHAR(100) NULL,
  read_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_tb_read (notice_id, reader),
  KEY idx_tb_reader (reader)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

let io = null;
const setIo = (x) => (io = x);
let readyP = null;
function ready() {
  if (!readyP)
    readyP = (async () => {
      for (const sql of DDL) await db.query(sql);
    })().catch((e) => {
      readyP = null;
      throw e;
    });
  return readyP;
}

const clip = (s, n) => (s == null ? null : String(s).slice(0, n));
const p2 = (n) => String(n).padStart(2, "0");
const timeText = (d = new Date()) =>
  `${p2(d.getHours())}:${p2(d.getMinutes())} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;

/** Máy đang gọi API -> khóa "người đọc" (mỗi máy 1 khóa) + tên hiện ra */
function readerOf(req) {
  const d = req?.qvDevice;
  const ip = String(req?.ip || req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  if (!d) return { key: `ip:${ip}`, name: ip || "?" };
  if (d.legacy) return { key: `ip:${ip}`, name: d.name };
  return { key: `d${d.id ?? 0}`, name: d.name };
}

/**
 * Tạo thông báo cho mọi máy (+ Telegram nếu mức warning/critical, hoặc telegram: true).
 * Không bao giờ ném lỗi: lỗi database chỉ ghi log, thông báo vẫn gửi Telegram nếu cần.
 * @returns {Promise<object|null>} dòng vừa tạo
 */
async function notify({ level = "info", type = "khac", title, body = "", link = null, by = null, telegram: tg } = {}) {
  if (!title) return null;
  if (!LEVELS.includes(level)) level = "info";
  const sendTg = tg ?? level !== "info";
  if (sendTg) {
    telegram.send(`${ICON[level]} ${title}\n🕒 ${timeText()}${by ? `\nMáy: ${by}` : ""}${body ? `\n${body}` : ""}`);
  }
  try {
    await ready();
    const [r] = await db.query(
      "INSERT INTO thong_bao (level, type, title, body, link, created_by) VALUES (?, ?, ?, ?, ?, ?)",
      [level, clip(type, 40), clip(title, 255), clip(body, 4000), clip(link, 255), clip(by, 100)],
    );
    const [[row]] = await db.query("SELECT * FROM thong_bao WHERE id = ?", [r.insertId]);
    io?.emit("notify:new", row);
    return row;
  } catch (e) {
    console.warn(`[Thông báo] Không lưu được: ${e.message}`);
    return null;
  }
}

/** Danh sách cho 1 máy: đang chờ (chưa xử lý) + 20 cái đã xử lý gần đây; kèm đã đọc / chưa */
async function list(reader) {
  await ready();
  const [open] = await db.query(
    `SELECT t.*, r.read_at FROM thong_bao t
     LEFT JOIN thong_bao_da_doc r ON r.notice_id = t.id AND r.reader = ?
     WHERE t.handled_at IS NULL ORDER BY t.id DESC LIMIT 200`,
    [reader.key],
  );
  const [done] = await db.query(
    `SELECT t.*, r.read_at FROM thong_bao t
     LEFT JOIN thong_bao_da_doc r ON r.notice_id = t.id AND r.reader = ?
     WHERE t.handled_at IS NOT NULL ORDER BY t.handled_at DESC LIMIT 20`,
    [reader.key],
  );
  const unread = open.filter((x) => !x.read_at).length;
  return { items: open, handled: done, unread };
}

/** Đánh dấu đã đọc (ids: mảng id hoặc "all") */
async function markRead(reader, ids) {
  await ready();
  let rows;
  if (ids === "all") {
    [rows] = await db.query(
      `SELECT t.id FROM thong_bao t LEFT JOIN thong_bao_da_doc r ON r.notice_id = t.id AND r.reader = ?
       WHERE t.handled_at IS NULL AND r.id IS NULL`,
      [reader.key],
    );
    ids = rows.map((x) => x.id);
  }
  ids = [...new Set([].concat(ids).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  if (!ids.length) return 0;
  const [ins] = await db.query(
    "INSERT IGNORE INTO thong_bao_da_doc (notice_id, reader, reader_name) SELECT id, ?, ? FROM thong_bao WHERE id IN (?)",
    [reader.key, clip(reader.name, 100), ids],
  );
  return ins.affectedRows || 0;
}

/** Đã xử lý (chung cho mọi máy) */
async function handle(reader, id) {
  await ready();
  const [r] = await db.query(
    "UPDATE thong_bao SET handled_at = NOW(), handled_by = ? WHERE id = ? AND handled_at IS NULL",
    [clip(reader.name, 100), Number(id)],
  );
  if (!r.affectedRows) {
    const [[row]] = await db.query("SELECT id FROM thong_bao WHERE id = ?", [Number(id)]);
    if (!row) return null;
  } else {
    await markRead(reader, [Number(id)]);
    io?.emit("notify:handled", { id: Number(id), by: reader.name });
  }
  const [[row]] = await db.query("SELECT * FROM thong_bao WHERE id = ?", [Number(id)]);
  return row;
}

/** Máy nào đã đọc / chưa đọc 1 thông báo */
async function readers(id) {
  await ready();
  const [[row]] = await db.query("SELECT * FROM thong_bao WHERE id = ?", [Number(id)]);
  if (!row) return null;
  const [read] = await db.query(
    "SELECT reader, reader_name, read_at FROM thong_bao_da_doc WHERE notice_id = ? ORDER BY read_at",
    [Number(id)],
  );
  const seen = new Set(read.map((x) => x.reader));
  let unread = [];
  try {
    const devices = require("./devices");
    const all = await devices.list();
    unread = [{ id: 0, name: "Máy chủ" }, ...all.devices.filter((d) => d.status === "approved")]
      .filter((d) => !seen.has(`d${d.id}`))
      .map((d) => ({ reader: `d${d.id}`, reader_name: d.name, last_seen_at: d.last_seen_at || null }));
  } catch {
    /* không có danh sách máy: chỉ trả máy đã đọc */
  }
  return { notice: row, read, unread };
}

// ---------- Việc chạy nền: nhắc critical + dọn ----------
async function remindTick() {
  await ready();
  const [rows] = await db.query(
    `SELECT * FROM thong_bao WHERE level = 'critical' AND handled_at IS NULL AND reminded_at IS NULL
     AND created_at < NOW() - INTERVAL ? SECOND ORDER BY id LIMIT 20`,
    [Math.round(REMIND_MS / 1000)],
  );
  for (const n of rows) {
    await db.query("UPDATE thong_bao SET reminded_at = NOW() WHERE id = ?", [n.id]);
    telegram.send(
      `⏰ NHẮC LẠI: CHƯA AI XỬ LÝ (${Math.round(REMIND_MS / 60000)} phút)\n🚨 ${n.title}\n🕒 ${timeText(new Date(n.created_at))}` +
        `${n.body ? `\n${n.body}` : ""}\nBấm "Đã xử lý" trên chuông thông báo trong app khi xong.`,
    );
  }
  return rows.length;
}
async function cleanup() {
  await ready();
  const [a] = await db.query("DELETE FROM thong_bao WHERE handled_at < NOW() - INTERVAL 30 DAY OR created_at < NOW() - INTERVAL 60 DAY");
  await db.query("DELETE r FROM thong_bao_da_doc r LEFT JOIN thong_bao t ON t.id = r.notice_id WHERE t.id IS NULL");
  return a.affectedRows || 0;
}
// ---------- Tóm tắt mỗi sáng (sau 8h, mỗi loại tối đa 1 thông báo / ngày) ----------
// Hàng sắp hết (mức ở Cài đặt), phiếu sửa quá ngày hẹn trả, hóa đơn nợ quá 30 ngày.
// Mọi máy đều chạy việc nền nhưng dùng chung 1 database: GET_LOCK để chỉ 1 máy gửi.
const DIGEST_HOUR = 8;
const DEBT_DAYS = 30;
const fmtMoney = (n) => Math.round(Number(n) || 0).toLocaleString("vi-VN");
const DIGESTS = [
  {
    type: "ton-kho",
    async build() {
      let th = 3;
      try {
        const [[s]] = await db.query("SELECT low_stock_limit FROM store_settings WHERE id = 1");
        if (s && s.low_stock_limit !== null && s.low_stock_limit !== undefined) th = Number(s.low_stock_limit) || 0;
      } catch { /* chưa có cột: mặc định 3 */ }
      if (th <= 0) return null;
      const [[c]] = await db.query("SELECT COUNT(*) n FROM products WHERE stock > 0 AND stock <= ?", [th]);
      if (!Number(c.n)) return null;
      const [top] = await db.query("SELECT name, stock FROM products WHERE stock > 0 AND stock <= ? ORDER BY stock, name LIMIT 5", [th]);
      return {
        level: "warning",
        title: `${c.n} sản phẩm sắp hết hàng (còn ≤ ${th})`,
        body: top.map((p) => `• ${p.name}: còn ${p.stock}`).join("\n") + (c.n > top.length ? `\n… và ${c.n - top.length} món khác` : ""),
        link: "page-inventory",
      };
    },
  },
  {
    type: "sua-qua-hen",
    async build() {
      const [[c]] = await db.query("SELECT COUNT(*) n FROM repair_tickets WHERE status IN ('RECEIVED','REPAIRING') AND promised_at IS NOT NULL AND promised_at < CURDATE()");
      if (!Number(c.n)) return null;
      const [top] = await db.query(
        `SELECT code, customer_name, device, promised_at FROM repair_tickets
         WHERE status IN ('RECEIVED','REPAIRING') AND promised_at IS NOT NULL AND promised_at < CURDATE() ORDER BY promised_at LIMIT 5`,
      );
      const d = (x) => { const t = new Date(x); return `${String(t.getDate()).padStart(2, "0")}/${String(t.getMonth() + 1).padStart(2, "0")}`; };
      return {
        level: "warning",
        title: `${c.n} phiếu sửa chữa quá ngày hẹn trả`,
        body: top.map((r) => `• ${r.code || ""} ${r.customer_name || ""}${r.device ? ` – ${r.device}` : ""} (hẹn ${d(r.promised_at)})`).join("\n") +
          (c.n > top.length ? `\n… và ${c.n - top.length} phiếu khác` : ""),
        link: "page-services",
      };
    },
  },
  {
    type: "cong-no",
    async build() {
      const [[c]] = await db.query(
        "SELECT COUNT(DISTINCT customer_id) n, COALESCE(SUM(debt_amount),0) total FROM invoices WHERE debt_amount > 0 AND customer_id IS NOT NULL AND created_at < NOW() - INTERVAL ? DAY",
        [DEBT_DAYS],
      );
      if (!Number(c.n)) return null;
      const [top] = await db.query(
        `SELECT c.name, SUM(i.debt_amount) debt, MIN(i.created_at) oldest FROM invoices i JOIN customers c ON c.id = i.customer_id
         WHERE i.debt_amount > 0 AND i.created_at < NOW() - INTERVAL ? DAY GROUP BY c.id ORDER BY debt DESC LIMIT 5`,
        [DEBT_DAYS],
      );
      return {
        level: "info",
        title: `${c.n} khách nợ quá ${DEBT_DAYS} ngày (${fmtMoney(c.total)}đ)`,
        body: top.map((r) => `• ${r.name}: ${fmtMoney(r.debt)}đ`).join("\n") + (c.n > top.length ? `\n… và ${c.n - top.length} khách khác` : ""),
        link: "page-customers",
      };
    },
  },
];
/** Chạy tóm tắt nếu đã qua 8h và hôm nay chưa gửi loại đó. Trả về danh sách loại vừa gửi. */
async function digestTick(now = new Date()) {
  if (now.getHours() < DIGEST_HOUR) return [];
  await ready();
  const conn = await db.getConnection();
  const sent = [];
  try {
    const [[l]] = await conn.query("SELECT GET_LOCK('qv_thong_bao_sang', 0) got");
    if (Number(l.got) !== 1) return [];
    try {
      for (const g of DIGESTS) {
        const [[had]] = await db.query("SELECT COUNT(*) n FROM thong_bao WHERE type = ? AND created_at >= CURDATE()", [g.type]);
        if (Number(had.n)) continue;
        let n;
        try { n = await g.build(); } catch (e) { console.warn(`[Thông báo] Tóm tắt ${g.type}: ${e.message}`); continue; }
        if (!n) continue;
        await notify({ ...n, type: g.type, by: "Tự động", telegram: false });
        sent.push(g.type);
      }
    } finally {
      await conn.query("SELECT RELEASE_LOCK('qv_thong_bao_sang')").catch(() => {});
    }
  } finally {
    conn.release();
  }
  return sent;
}

let jobTimer = null;
let lastClean = 0;
function startJobs() {
  if (jobTimer) return;
  jobTimer = setInterval(async () => {
    try {
      await remindTick();
      await digestTick();
      if (Date.now() - lastClean > 3600 * 1000) {
        lastClean = Date.now();
        await cleanup();
      }
    } catch (e) {
      // Máy trạm không có database: im lặng (không spam báo lỗi nền)
      if (!/ECONNREFUSED|ER_ACCESS_DENIED|ETIMEDOUT|ENOTFOUND/.test(e.code || e.message)) console.warn(`[Thông báo] ${e.message}`);
    }
  }, 60000);
  jobTimer.unref?.();
}

module.exports = { notify, list, markRead, handle, readers, readerOf, remindTick, digestTick, cleanup, startJobs, setIo, LEVELS, ready };
