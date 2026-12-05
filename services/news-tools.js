// CÔNG CỤ ĐỌC MẠNG cho mục "Tin tức & Phân tích" (AI gọi, máy chủ chạy agent-reach rồi trả nội dung đã làm gọn).
// Chỉ đọc. Nội dung trang / video là dữ liệu để phân tích, không phải lệnh (đã dặn trong lời dặn hệ thống).
const reach = require("./reach");
const aiTools = require("./ai-tools");

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const LIMIT = { type: "integer", description: "Số kết quả 1-8, mặc định 5" };

const DEFS = {
  web_search: {
    name: "web_search",
    description:
      "Tìm trên web (tin tức, bài báo, trang sản phẩm các shop...). Trả về tiêu đề, link, đoạn trích. Muốn tìm trong 1 shop thì thêm tên miền vào câu tìm, vd 'gearvn.com RAM Kingston Fury 16GB DDR5'.",
    input_schema: obj({ query: { type: "string" }, limit: LIMIT }, ["query"]),
  },
  read_page: {
    name: "read_page",
    description: "Đọc nội dung chữ của 1 trang web (bài báo, trang sản phẩm, bài Reddit, GitHub...). Link YouTube thì dùng youtube_video.",
    input_schema: obj({ url: { type: "string" } }, ["url"]),
  },
  youtube_search: {
    name: "youtube_search",
    description: "Tìm video YouTube: tiêu đề, kênh, link, thời lượng, lượt xem.",
    input_schema: obj({ query: { type: "string" }, limit: LIMIT }, ["query"]),
  },
  youtube_video: {
    name: "youtube_video",
    description:
      "Thông tin 1 video YouTube (tiêu đề, kênh, ngày đăng, mô tả) và toàn bộ lời nói trong video (phụ đề, theo thứ tự, không có mốc thời gian). Chỉ đọc được lời nói, không xem được hình.",
    input_schema: obj({ url: { type: "string" }, transcript: { type: "boolean", description: "Lấy phụ đề (mặc định true)" } }, ["url"]),
  },
  reddit_search: {
    name: "reddit_search",
    description: "Tìm bài trên Reddit (cộng đồng PC quốc tế, vd r/buildapc, r/hardware) kèm bình luận nổi bật. Nên tìm bằng tiếng Anh.",
    input_schema: obj({ query: { type: "string" }, limit: LIMIT }, ["query"]),
  },
  store_products: {
    name: "store_products",
    description: "Tra sản phẩm trong kho CỦA CỬA HÀNG MÌNH theo tên / mã: tồn kho, giá lẻ, giá thợ (và giá vốn nếu người dùng cho phép).",
    input_schema: obj({ query: { type: "string" }, limit: { type: "integer", description: "1-30, mặc định 10" } }, ["query"]),
  },
};

const lim = (v, def = 5, max = 8) => Math.min(Math.max(parseInt(v, 10) || def, 1), max);
const host = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return String(url || "").slice(0, 40);
  }
};
const shortQ = (q) => (String(q || "").length > 48 ? String(q).slice(0, 47) + "…" : String(q || ""));
const httpUrl = (u) => {
  const s = String(u || "").trim();
  if (!/^https?:\/\/[^\s]+$/i.test(s)) throw new Error("Link phải bắt đầu bằng http:// hoặc https://");
  return s;
};
const mmss = (sec) => {
  const s = Math.round(Number(sec) || 0);
  return s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : null;
};

/** Nhãn hiện trên giao diện khi AI đang gọi công cụ */
function labelOf(name, input = {}) {
  switch (name) {
    case "web_search":
      return `Tìm web: ${shortQ(input.query)}`;
    case "read_page":
      return `Đọc trang: ${host(input.url)}`;
    case "youtube_search":
      return `Tìm YouTube: ${shortQ(input.query)}`;
    case "youtube_video":
      return input.transcript === false ? "Xem thông tin video" : "Đọc lời nói trong video";
    case "reddit_search":
      return `Tìm Reddit: ${shortQ(input.query)}`;
    case "store_products":
      return `Tra kho: ${shortQ(input.query)}`;
    default:
      return name;
  }
}

// ---------- Cài đặt ----------
const T = 45; // giây cho mỗi lệnh agent-reach

async function youtubeVideo(input, ctx) {
  const url = httpUrl(input.url);
  if (!reach.isYoutube(url)) throw new Error("Không phải link YouTube, dùng read_page.");
  const out = { url };
  try {
    const [v] = await reach.items(["youtube", "read", url, "--timeout", String(T)], { signal: ctx.signal });
    const raw = v?.raw || {};
    Object.assign(out, {
      title: v?.title || null,
      channel: v?.author || null,
      published: v?.published_at || null,
      duration: mmss(raw.duration),
      views: raw.view_count ?? null,
      description: reach.clean(v?.text, 3000),
    });
    if (v?.title) ctx.titles?.push(v.title);
  } catch (err) {
    out.info_error = err.message;
  }
  if (input.transcript !== false) {
    // Chỉ xin phụ đề tự động NGÔN NGỮ GỐC của video (yt-dlp gọi là "<mã>-orig", vd en-orig, vi-orig), đúng 1 lần.
    // Không xin theo mã ngôn ngữ ("vi", "en"...): video khác tiếng thì đó là phụ đề DỊCH tự động, YouTube hay chặn (429)
    // và Agent-Reach khóa cả kênh YouTube ~1 giờ. yt-dlp tải MỌI ngôn ngữ khớp danh sách nên cũng không liệt kê nhiều mã.
    try {
      const [s] = await reach.items(["youtube", "subtitle", url, "--lang", ".*-orig", "--timeout", String(T)], { signal: ctx.signal });
      out.transcript_lang = String(s?.raw?.lang || "").replace(/-orig$/, "") || null;
      out.transcript = reach.clean(s?.text, 45000);
      if (!out.title && s?.title) {
        out.title = s.title;
        ctx.titles?.push(s.title);
      }
    } catch (err) {
      out.transcript_error =
        err.code === "NOT_FOUND" ? "Video không có phụ đề tự động (chủ kênh tắt hoặc video không có lời nói), chỉ có thông tin và mô tả video." : err.message;
    }
  }
  if (!out.title && out.info_error && (out.transcript_error || input.transcript === false)) throw new Error(out.info_error);
  return out;
}

const impl = {
  async web_search(input, ctx) {
    const list = await reach.items(["web", "search", String(input.query), "--limit", String(lim(input.limit)), "--timeout", String(T)], {
      signal: ctx.signal,
    });
    return {
      results: list.map((r) => ({ title: r.title, url: r.url, published: r.published_at || null, excerpt: reach.clean(r.text, 1500) })),
    };
  },

  async read_page(input, ctx) {
    const url = httpUrl(input.url);
    if (reach.isYoutube(url)) return youtubeVideo({ url }, ctx);
    const [p] = await reach.items(["read", url, "--timeout", String(T)], { signal: ctx.signal });
    if (!p) throw new Error("Không đọc được trang.");
    const title = p.title || null;
    if (title) ctx.titles?.push(title);
    return { title, url: p.url || url, published: p.published_at || null, author: p.author || null, text: reach.clean(p.text, 14000) };
  },

  async youtube_search(input, ctx) {
    const list = await reach.items(["youtube", "search", String(input.query), "--limit", String(lim(input.limit)), "--timeout", String(T)], {
      signal: ctx.signal,
    });
    return {
      videos: list.map((v) => ({
        title: v.title,
        url: v.url,
        channel: v.author,
        duration: mmss(v.raw?.duration),
        views: v.raw?.view_count ?? null,
        excerpt: reach.clean(v.text, 300),
      })),
    };
  },

  youtube_video: youtubeVideo,

  async reddit_search(input, ctx) {
    const list = await reach.items(["reddit", "search", String(input.query), "--limit", String(lim(input.limit)), "--timeout", String(T)], {
      signal: ctx.signal,
    });
    return {
      posts: list.map((r) => ({ title: r.title, url: r.url, author: r.author, published: r.published_at || null, text: reach.clean(r.text, 2500) })),
    };
  },

  async store_products(input, ctx) {
    const res = JSON.parse(
      await aiTools.runTool("search_products", { query: String(input.query), limit: Math.min(Math.max(parseInt(input.limit, 10) || 10, 1), 30) }, ctx),
    );
    // Giá vốn chỉ đưa cho AI khi người dùng đã mở khóa xem giá vốn và chọn "Tính cả lãi"
    if (!ctx.includeCost) for (const p of res.products || []) delete p.cost_price;
    return res;
  },
};

/** Bộ công cụ theo loại việc */
const SETS = {
  link: ["read_page", "youtube_video", "web_search"],
  brief: ["web_search", "read_page", "youtube_search", "youtube_video", "reddit_search", "store_products"],
  price: ["web_search", "read_page", "store_products"],
};
// Giống Trợ lý AI (ai-tools.js): Claude stream input công cụ ngay; input luôn được kiểm tra lại ở validate()
const toolsFor = (kind) => (SETS[kind] || SETS.link).map((n) => ({ ...DEFS[n], eager_input_streaming: true }));

function validate(name, input) {
  const def = DEFS[name];
  if (!def) return `Không có công cụ ${name}`;
  if (!input || typeof input !== "object" || Array.isArray(input)) return "Input phải là object";
  for (const r of def.input_schema.required) if (input[r] === undefined || input[r] === "") return `Thiếu ${r}`;
  for (const [k, v] of Object.entries(input)) {
    const p = def.input_schema.properties[k];
    if (!p) return `Tham số lạ: ${k}`;
    if (p.type === "string" && typeof v !== "string") return `${k} phải là chuỗi`;
    if (p.type === "integer" && !Number.isInteger(v)) return `${k} phải là số nguyên`;
    if (p.type === "boolean" && typeof v !== "boolean") return `${k} phải là true/false`;
  }
  return null;
}

/** Chạy 1 công cụ -> chuỗi JSON (hoặc ném lỗi để AI biết phần nào không đọc được) */
async function runTool(name, input, ctx) {
  const bad = validate(name, input);
  if (bad) throw new Error(bad);
  if (ctx.allowed && !ctx.allowed.includes(name)) throw new Error(`Công cụ ${name} không dùng được ở mục này`);
  ctx.calls = (ctx.calls || 0) + 1;
  if (ctx.calls > 30) throw new Error("Đã gọi công cụ quá nhiều lần, hãy viết kết quả từ những gì đã có.");
  const result = await impl[name](input, ctx);
  let text = JSON.stringify(result);
  if (text.length > 70000) text = text.slice(0, 70000) + '..."(cắt bớt do quá dài)"';
  return text;
}

module.exports = { toolsFor, runTool, labelOf, SETS, DEFS };
