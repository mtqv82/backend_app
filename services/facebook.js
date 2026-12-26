// FACEBOOK: mẫu bài đăng cho Trợ lý AI + đăng bài (kèm ảnh) lên Fanpage qua Graph API.
// Kết nối (làm 1 lần): App ID + App Secret + mã truy cập người dùng (lấy ở Graph API Explorer)
//   -> đổi sang mã dài hạn (fb_exchange_token) -> /me/accounts trả mã của từng Fanpage.
//   Mã Fanpage lấy từ mã dài hạn không có hạn dùng; chỉ mất khi đổi mật khẩu Facebook / mất quyền quản trị trang.
// Đăng bài: tải từng ảnh lên /{page}/photos (published=false) rồi tạo bài /{page}/feed kèm attached_media.
// Ứng dụng Meta phải ở chế độ Live (Đang hoạt động), nếu không bài đăng chỉ người có vai trò trong ứng dụng thấy.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const GRAPH = process.env.QV_FB_GRAPH || "https://graph.facebook.com/v26.0";

// Bài mẫu của cửa hàng. Facebook không hiện chữ đậm nên bỏ dấu ** của bản gốc (tiêu đề đã IN HOA).
const DEFAULT_TEMPLATE = `🔥 PC GAMING RGB – CHIẾN GAME THẢ GA, GIÁ CHỈ 10,6 TRIỆU! 🔥
Bạn đang tìm một bộ PC gaming vừa đẹp, vừa mạnh, vừa hợp túi tiền?
Máy Tính Quốc Vượng cập bến vài cấu hình hot
🎮 CẤU HÌNH CHI TIẾT:
- Mainboard: MSI H510
- CPU: Intel Core i5 10400F
- Tản nhiệt: Tản khí RGB
- RAM: 16GB DDR4 3200 Teamgroup
- VGA: Giga GTX 1660 Super 6GB
- SSD: Samsung 250GB
- Nguồn: CST 550W
- Case: Bể cá kính cường lực LED 3 Fan
💥 GIÁ SALE: 10.600.000Đ
✨ Phù hợp với nhu cầu:
- Chơi LOL, Valorant, CS2 và nhiều tựa game phổ biến.
- Giải trí, học tập và làm việc đa nhiệm.
- Livestream cơ bản, chỉnh sửa hình ảnh và video nhẹ.
- Góc gaming RGB cực đẹp, lên hình cực chất!
❤️ Mua PC không chỉ là mua linh kiện, mà còn là chọn nơi bán hàng uy tín, tư vấn đúng nhu cầu và hỗ trợ lâu dài.
📩 Anh em cần tư vấn cấu hình, cứ nhắn tin cho Quốc Vượng nhé!
🏪 MÁY TÍNH QUỐC VƯỢNG
📍 156 Ngô Tất Tố, P. Thiên Trường, Nam Định.
📞 Hotline/Zalo: 0943.17.13.19 – 0904.115.222
🔥 QUỐC VƯỢNG – UY TÍN, TẬN TÂM, CHUYÊN NGHIỆP!
#MayTinhQuocVuong #PCGaming #PCGamingGiaRe #GTX1660Super #Corei510400F #PCNamDinh #GamingRGB`;

/** Lời dặn thêm cho Trợ lý AI: viết bài Facebook theo mẫu */
function fbPrompt(template) {
  const t = String(template || "").trim() || DEFAULT_TEMPLATE;
  return `Bài đăng Facebook (khi được nhờ viết bài đăng / bài quảng cáo / caption Facebook cho PC, laptop, linh kiện, khuyến mãi...):
- Bám sát BÀI MẪU bên dưới: cùng bố cục từng phần theo đúng thứ tự, cùng cách dùng emoji đầu dòng, giọng văn thân thiện, độ dài tương đương. Chép NGUYÊN VĂN phần thông tin cửa hàng (tên, địa chỉ, hotline, câu slogan cuối). Hashtag: giữ hashtag của cửa hàng, đổi hashtag sản phẩm cho đúng bài.
- Cấu hình và giá lấy từ lời người dùng, ảnh gửi kèm, hoặc tra kho / báo giá bằng công cụ khi người dùng nêu tên sản phẩm hay mã báo giá. Giá trong bài là giá bán lẻ; không bao giờ đưa giá vốn, giá thợ, tồn kho hay lãi vào bài. Không bịa linh kiện, thông số hay giá: thiếu giá thì hỏi lại hoặc ghi "Inbox để có giá tốt".
- Phần "Phù hợp với nhu cầu" phải đúng sức của cấu hình (game nào chơi tốt, ở mức nào), không phóng đại.
- Có ảnh gửi kèm: nhìn ảnh để tả đúng vỏ case, đèn LED, màu sắc, tản nhiệt...; không đoán linh kiện không nhìn rõ.
- Facebook không hiện chữ đậm: trong bài không dùng ** hay dấu # đầu dòng; nhấn mạnh bằng CHỮ IN HOA và emoji như mẫu.
- Đặt TOÀN BỘ bài đăng trong một khối \`\`\`facebook ... \`\`\` (phần mềm dựa vào khối này để hiện nút sao chép và đăng Fanpage). Ngoài khối chỉ thêm tối đa 1-2 câu ghi chú khi thật cần. Nhiều phương án thì mỗi phương án một khối riêng.

BÀI MẪU:
"""
${t}
"""`;
}

// ---------- Nhiều mẫu bài đăng ----------
// fb_template = mẫu chính; fb_extra_templates = [{ id, name, text }] do cửa hàng tự thêm; fb_use = "main" | id | "random" | "auto"
const randomByChat = new Map(); // câu đầu của cuộc trò chuyện -> mẫu đã bốc, để hỏi tiếp không bị đổi mẫu

function pickTemplate(conf, history = []) {
  const extras = conf.fb_extra_templates || [];
  if (conf.fb_use !== "random") return extras.find((t) => t.id === conf.fb_use)?.text ?? conf.fb_template;
  const all = [conf.fb_template, ...extras.map((t) => t.text)];
  const key = JSON.stringify(history[0]?.content ?? "").slice(0, 2000);
  const isNew = history.length <= 1;
  if (isNew || !randomByChat.has(key)) {
    randomByChat.delete(key);
    randomByChat.set(key, Math.floor(Math.random() * all.length));
    if (randomByChat.size > 200) randomByChat.delete(randomByChat.keys().next().value);
  }
  return all[randomByChat.get(key) % all.length];
}

/** Lời dặn viết bài theo cài đặt mẫu. "auto" = đưa AI xem tất cả mẫu kèm tên để tự chọn mẫu hợp nhất */
function templatePrompt(conf, history) {
  const extras = conf.fb_extra_templates || [];
  if (conf.fb_use !== "auto" || !extras.length) return fbPrompt(pickTemplate(conf, history));
  const all = [{ name: "Mẫu chính", text: conf.fb_template || DEFAULT_TEMPLATE }, ...extras];
  const rules = fbPrompt("-").split("\n\nBÀI MẪU:")[0];
  return `${rules}
- Có NHIỀU bài mẫu bên dưới, mỗi mẫu có tên. Tự chọn MỘT mẫu hợp nhất với bài cần viết (loại hàng, hàng mới hay cũ, có khuyến mãi không, người dùng muốn giọng nào) rồi chỉ bám theo mẫu đó, không trộn các mẫu. Người dùng nêu tên mẫu thì dùng đúng mẫu đó. Ngoài khối bài đăng ghi ngắn gọn đã dùng mẫu nào.

${all.map((t) => `BÀI MẪU "${t.name}":\n"""\n${t.text}\n"""`).join("\n\n")}`;
}

// ---------- Graph API ----------
/** kind: token (mã sai/hết hạn) | perm (thiếu quyền) | app (App ID/Secret sai) | rate | spam | network | other */
class FbError extends Error {
  constructor(message, kind = "other", code = null) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}

function translate(e, status) {
  const code = Number(e?.code) || null;
  const sub = Number(e?.error_subcode) || null;
  const raw = String(e?.error_user_msg || e?.message || `HTTP ${status}`).slice(0, 300);
  if (code === 190) {
    const why = sub === 460 ? " (mật khẩu Facebook vừa đổi)" : sub === 463 || sub === 467 ? " (mã đã hết hạn)" : "";
    return new FbError(`Mã truy cập Facebook không dùng được${why}. Vào nút Fanpage để kết nối lại.`, "token", code);
  }
  if (code === 10 || (code >= 200 && code < 300))
    return new FbError(
      "Facebook báo thiếu quyền: khi lấy mã cần tick đủ quyền pages_show_list, pages_read_engagement, pages_manage_posts, và tài khoản phải là quản trị viên Fanpage.",
      "perm",
      code,
    );
  // appsecret_proof trước: "Invalid appsecret_proof..." cũng khớp /invalid app/
  if (/appsecret_proof/i.test(raw)) return new FbError("App Secret không khớp với ứng dụng của mã truy cập. Kiểm tra lại App ID / App Secret rồi kết nối lại.", "app", code);
  if (code === 101 || /client secret|application id|invalid app/i.test(raw)) return new FbError("App ID hoặc App Secret không đúng.", "app", code);
  if ([4, 17, 32, 613].includes(code)) return new FbError("Facebook đang giới hạn số lần gọi, thử lại sau ít phút.", "rate", code);
  if (code === 368) return new FbError("Facebook tạm chặn đăng bài (nghi spam). Thử lại sau, hoặc đăng tay trên Facebook.", "spam", code);
  return new FbError("Facebook báo lỗi: " + raw, "other", code);
}

const proof = (token, secret) => (secret ? crypto.createHmac("sha256", secret).update(token).digest("hex") : null);

/** method GET: params vào URL; POST: params (+ form) vào thân. Trả JSON, lỗi -> FbError */
async function graph(method, p, params = {}, { form = null, timeout = 60000 } = {}) {
  const url = new URL(GRAPH + p);
  let body;
  if (method === "GET") {
    for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  } else if (form) {
    for (const [k, v] of Object.entries(params)) if (v != null) form.append(k, v);
    body = form;
  } else {
    body = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null));
  }
  let res;
  try {
    res = await fetch(url, { method, body, signal: AbortSignal.timeout(timeout) });
  } catch (err) {
    if (err?.name === "TimeoutError") throw new FbError(`Facebook không phản hồi (quá ${Math.round(timeout / 1000)} giây).`, "network");
    throw new FbError("Không kết nối được tới Facebook (kiểm tra Internet của máy chủ).", "network");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw translate(data.error, res.status);
  return data;
}

/**
 * Kết nối: -> { pages: [{ id, name, token }], longLived }
 * Có App ID + Secret: đổi sang mã dài hạn trước. Mã dán vào là mã của chính Fanpage: dùng luôn.
 */
async function connect({ app_id, app_secret, token }) {
  let t = token;
  let longLived = false;
  if (app_id && app_secret) {
    const r = await graph("GET", "/oauth/access_token", {
      grant_type: "fb_exchange_token",
      client_id: app_id,
      client_secret: app_secret,
      fb_exchange_token: token,
    });
    if (!r.access_token) throw new FbError("Facebook không trả mã dài hạn.", "other");
    t = r.access_token;
    longLived = true;
  }
  const ap = proof(t, app_id ? app_secret : "");
  let list;
  try {
    list = await graph("GET", "/me/accounts", { fields: "id,name,access_token,tasks", limit: 100, access_token: t, appsecret_proof: ap });
  } catch (err) {
    // Mã của chính Fanpage: /me là trang, không có /accounts (lỗi 100). Lỗi 100 vì sai appsecret_proof thì báo luôn.
    if (err.code !== 100 || err.kind === "app") throw err;
    const me = await graph("GET", "/me", { fields: "id,name", access_token: t, appsecret_proof: ap });
    return { pages: [{ id: String(me.id), name: me.name || String(me.id), token: t }], longLived };
  }
  const pages = (list.data || [])
    .filter((p) => p.access_token && (!Array.isArray(p.tasks) || p.tasks.includes("CREATE_CONTENT") || p.tasks.includes("MANAGE")))
    .map((p) => ({ id: String(p.id), name: p.name || String(p.id), token: p.access_token }));
  if (!pages.length)
    throw new FbError(
      "Không thấy Fanpage nào đăng được bài. Khi lấy mã ở Graph API Explorer, hãy chọn đúng Fanpage của cửa hàng và tick quyền pages_show_list, pages_manage_posts.",
      "perm",
    );
  return { pages, longLived };
}

/** Đăng bài lên Fanpage: files = đường dẫn ảnh trên máy chủ (tối đa 10). -> { id, url } */
async function postToPage({ page_id, token, app_secret }, { message, files = [] }) {
  const ap = proof(token, app_secret);
  const ids = [];
  for (const f of files) {
    const form = new FormData();
    const ext = path.extname(f).slice(1).toLowerCase();
    const type = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    form.append("source", new Blob([await fs.promises.readFile(f)], { type }), path.basename(f));
    const r = await graph("POST", `/${page_id}/photos`, { published: "false", access_token: token, appsecret_proof: ap }, { form, timeout: 120000 });
    if (!r.id) throw new FbError("Facebook không nhận ảnh.", "other");
    ids.push(String(r.id));
  }
  const params = { message, access_token: token, appsecret_proof: ap };
  ids.forEach((id, i) => (params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id })));
  const r = await graph("POST", `/${page_id}/feed`, params);
  if (!r.id) throw new FbError("Facebook không trả mã bài viết.", "other");
  return { id: String(r.id), url: `https://www.facebook.com/${r.id}` };
}

module.exports = { DEFAULT_TEMPLATE, fbPrompt, pickTemplate, templatePrompt, connect, postToPage, FbError, translate, GRAPH };
