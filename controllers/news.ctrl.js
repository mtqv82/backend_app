// TIN TỨC & PHÂN TÍCH: phân tích link (video / bài viết), bản tin thị trường, so giá shop khác.
// - Nội dung trên mạng đọc bằng Agent-Reach (services/reach.js, cài trên máy chủ), AI phân tích bằng key Claude / OpenAI
//   của Trợ lý AI (dùng chung cấu hình, tự chuyển bên khi lỗi, cộng chi phí ước tính).
// - Mỗi lần phân tích (kèm các câu hỏi thêm) lưu vào bảng news_analyses để xem lại.
// - Trả lời stream giống Trợ lý AI; sự kiện "done" kèm { id, title } của bản ghi vừa lưu.
const db = require("../config/db");
const reach = require("../services/reach");
const tools = require("../services/news-tools");
const prompt = require("../services/news-prompt");
const ai = require("./ai.ctrl");

const KINDS = ["link", "brief", "price"];
const SOURCES = ["web", "youtube", "reddit"];
const MAX_FOLLOWUPS = 10;
const MAX_ROUNDS = 16;

// ---------- Bảng lưu (cùng định nghĩa với migrations/dong_bo_cau_truc.js) ----------
const DDL = `CREATE TABLE IF NOT EXISTS news_analyses (
  id INT NOT NULL AUTO_INCREMENT,
  kind VARCHAR(10) NOT NULL COMMENT 'link = phân tích link, brief = bản tin thị trường, price = so giá',
  title VARCHAR(255) NOT NULL DEFAULT '',
  input LONGTEXT NOT NULL COMMENT 'JSON yêu cầu',
  messages LONGTEXT NOT NULL COMMENT 'JSON hội thoại [{role, content}]',
  has_cost TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = kết quả có giá vốn (làm mờ khi đang ẩn giá vốn)',
  provider VARCHAR(20) NULL,
  model VARCHAR(80) NULL,
  cost_usd DECIMAL(10,4) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_news_kind (kind, created_at),
  KEY idx_news_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
let tableReady = null;
// Máy chủ tự đồng bộ cấu trúc lúc bật (chỉ khi MySQL ở chính máy này) -> tạo dự phòng nếu chưa có
const ensureTable = () => (tableReady ||= db.query(DDL).catch((err) => ((tableReady = null), Promise.reject(err))));

// ---------- Kiểm tra dữ liệu gửi lên ----------
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const isUrl = (s) => /^https?:\/\/[^\s]+$/i.test(s) && s.length <= 2000;
function strList(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    const s = str(x, maxLen);
    if (s && !out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, maxItems);
}

/** -> { input } hoặc { error } */
function cleanInput(kind, b) {
  if (kind === "link") {
    const url = str(b.url, 2000);
    if (!isUrl(url)) return { error: "Dán link bắt đầu bằng http:// hoặc https://" };
    const mode = prompt.MODES[b.mode] ? b.mode : "summary";
    return { input: { url, mode, question: str(b.question, 1000) } };
  }
  if (kind === "brief") {
    const topics = strList(b.topics, 12, 60);
    if (!topics.length) return { error: "Chọn ít nhất 1 chủ đề." };
    const sources = strList(b.sources, 3, 10).filter((s) => SOURCES.includes(s));
    return { input: { topics, range: b.range === "30" ? "30" : "7", sources, note: str(b.note, 500) } };
  }
  if (kind === "price") {
    const product_id = Number.isInteger(b.product_id) && b.product_id > 0 ? b.product_id : null;
    const product_name = str(b.product_name, 200);
    if (!product_id && !product_name) return { error: "Chọn sản phẩm trong kho hoặc gõ tên sản phẩm." };
    const links = strList(b.links, 8, 2000);
    const bad = links.find((l) => !isUrl(l));
    if (bad) return { error: `Link không hợp lệ: ${bad.slice(0, 80)}` };
    const shops = strList(b.shops, 12, 60);
    if (!shops.length && !links.length) return { error: "Chọn ít nhất 1 shop hoặc dán link sản phẩm." };
    return { input: { product_id, product_name, shops, links, include_cost: b.include_cost === true } };
  }
  return { error: "Loại phân tích không hợp lệ." };
}

async function loadProduct(id) {
  const [rows] = await db.query(
    "SELECT id, sku, name, category, brand, item_condition, stock, cost_price, dealer_price, retail_price, warranty FROM products WHERE id = ?",
    [id],
  );
  return rows[0] || null;
}

// ---------- Trạng thái ----------
let statusCache = null;
exports.status = async (req, res) => {
  try {
    if (!statusCache || Date.now() - statusCache.at > 30000 || req.query.fresh) {
      statusCache = { at: Date.now(), reach: await reach.status() };
    }
    res.json({ reach: statusCache.reach, ai: ai.aiSummary() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// ---------- Chạy phân tích (stream) ----------
// Mới: { kind, ...input }   Hỏi thêm: { id, question }
exports.run = async (req, res) => {
  const b = req.body || {};
  if (!reach.findExe()) return res.status(400).json({ error: "Máy chủ chưa cài Agent-Reach (xem hướng dẫn trong mục Tin tức & Phân tích)." });
  if (!ai.aiSummary().ready) return res.status(400).json({ error: "Chưa có API key AI. Vào Trợ lý AI → API key & cài đặt để nhập key." });

  try {
    await ensureTable();
  } catch (err) {
    return res.status(500).json({ error: "Không tạo được bảng lưu lịch sử: " + err.message });
  }

  let kind;
  let input;
  let product = null;
  let record = null;
  let history;
  let messages; // lưu lại (không kèm lời nhắc nội bộ)

  try {
    if (b.id !== undefined) {
      // ---- Hỏi thêm về 1 kết quả đã lưu ----
      const id = Number(b.id);
      const question = str(b.question, 2000);
      if (!Number.isInteger(id) || !question) return res.status(400).json({ error: "Thiếu câu hỏi." });
      const [rows] = await db.query("SELECT * FROM news_analyses WHERE id = ?", [id]);
      record = rows[0];
      if (!record) return res.status(404).json({ error: "Không tìm thấy kết quả này (có thể đã bị xóa)." });
      kind = record.kind;
      try {
        input = JSON.parse(record.input);
        messages = JSON.parse(record.messages);
      } catch {
        return res.status(500).json({ error: "Dữ liệu lưu bị hỏng." });
      }
      if (messages.filter((m) => m.role === "user").length > MAX_FOLLOWUPS)
        return res.status(400).json({ error: `Mỗi kết quả hỏi thêm tối đa ${MAX_FOLLOWUPS} câu. Hãy tạo phân tích mới.` });
      messages = [...messages, { role: "user", content: question }];
      history = messages.map((m, i) =>
        i === messages.length - 1 ? { role: "user", content: `Câu hỏi tiếp theo về kết quả ở trên: ${question}` } : m,
      );
    } else {
      // ---- Phân tích mới ----
      kind = b.kind;
      if (!KINDS.includes(kind)) return res.status(400).json({ error: "Loại phân tích không hợp lệ." });
      const r = cleanInput(kind, b);
      if (r.error) return res.status(400).json({ error: r.error });
      input = r.input;
      if (kind === "price" && input.product_id) {
        product = await loadProduct(input.product_id);
        if (!product) return res.status(404).json({ error: "Không tìm thấy sản phẩm trong kho." });
        // Lưu ảnh chụp thông tin lúc so giá (giá vốn chỉ khi được phép)
        input.product = {
          name: product.name,
          sku: product.sku,
          retail_price: Number(product.retail_price) || 0,
          dealer_price: Number(product.dealer_price) || 0,
          stock: Number(product.stock) || 0,
          ...(input.include_cost ? { cost_price: Number(product.cost_price) || 0 } : {}),
        };
      }
      messages = [{ role: "user", content: prompt.buildPrompt(kind, input, product) }];
      history = messages;
    }
  } catch (err) {
    return res.status(500).json({ error: "Lỗi đọc dữ liệu: " + err.message });
  }

  const ctx = { allowed: tools.SETS[kind], includeCost: !!input.include_cost, titles: [] };
  await ai.streamAnswer(req, res, {
    history,
    system: prompt.SYSTEM,
    tools: tools.toolsFor(kind),
    exec: tools.runTool,
    labelOf: tools.labelOf,
    maxRounds: MAX_ROUNDS,
    ctx,
    onDone: async ({ provider, model, text, cost }) => {
      if (!text.trim()) return {};
      const all = JSON.stringify([...messages, { role: "assistant", content: text }]);
      if (record) {
        await db.query("UPDATE news_analyses SET messages = ?, provider = ?, model = ?, cost_usd = cost_usd + ? WHERE id = ?", [
          all,
          provider,
          model,
          Number(cost) || 0,
          record.id,
        ]);
        return { id: record.id, title: record.title };
      }
      const title = prompt.titleOf(kind, input, product, ctx).slice(0, 255);
      const [r] = await db.query(
        "INSERT INTO news_analyses (kind, title, input, messages, has_cost, provider, model, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [kind, title, JSON.stringify(input), all, input.include_cost ? 1 : 0, provider, model, Number(cost) || 0],
      );
      return { id: r.insertId, title };
    },
  });
};

// ---------- Lịch sử ----------
const iso = (d) => (d instanceof Date ? d.toISOString() : d);

exports.list = async (req, res) => {
  try {
    await ensureTable();
    const kind = KINDS.includes(req.query.kind) ? req.query.kind : null;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const [rows] = await db.query(
      `SELECT id, kind, title, has_cost, provider, model, cost_usd, created_at, updated_at
       FROM news_analyses ${kind ? "WHERE kind = ?" : ""} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      kind ? [kind, limit] : [limit],
    );
    res.json(
      rows.map((r) => ({
        ...r,
        has_cost: !!r.has_cost,
        cost_usd: Number(r.cost_usd) || 0,
        created_at: iso(r.created_at),
        updated_at: iso(r.updated_at),
      })),
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.get = async (req, res) => {
  try {
    await ensureTable();
    const [rows] = await db.query("SELECT * FROM news_analyses WHERE id = ?", [Number(req.params.id) || 0]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: "Không tìm thấy." });
    let input = {};
    let messages = [];
    try {
      input = JSON.parse(r.input);
      messages = JSON.parse(r.messages);
    } catch {}
    res.json({
      id: r.id,
      kind: r.kind,
      title: r.title,
      input,
      messages,
      has_cost: !!r.has_cost,
      provider: r.provider,
      model: r.model,
      cost_usd: Number(r.cost_usd) || 0,
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.remove = async (req, res) => {
  try {
    await ensureTable();
    const [r] = await db.query("DELETE FROM news_analyses WHERE id = ?", [Number(req.params.id) || 0]);
    if (!r.affectedRows) return res.status(404).json({ error: "Không tìm thấy." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
