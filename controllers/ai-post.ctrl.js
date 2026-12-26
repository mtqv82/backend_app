// TRỢ LÝ AI - BÀI ĐĂNG FACEBOOK: ảnh gửi kèm (AI xem + đăng kèm bài), kết nối Fanpage, mẫu bài, đăng bài.
// - Mã Fanpage / App Secret chỉ lưu trên máy chủ (lan-config.json mục ai.facebook), không gửi về trình duyệt.
// - Khi kết nối có nhiều Fanpage: giữ danh sách (kèm mã) trong bộ nhớ máy chủ 15 phút để người dùng chọn.
const fs = require("fs");
const multer = require("multer");
const images = require("../services/ai-images");
const fb = require("../services/facebook");
const { aiConf, saveAiConf } = require("./ai.ctrl");

// ---------- Ảnh ----------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: images.MAX_BYTES, files: images.MAX_FILES },
}).array("images", images.MAX_FILES);

exports.uploadImages = (req, res) =>
  upload(req, res, async (err) => {
    if (err) {
      const msg =
        err.code === "LIMIT_FILE_SIZE"
          ? `Ảnh quá lớn (tối đa ${images.MAX_BYTES / 1024 / 1024} MB mỗi ảnh).`
          : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE"
            ? `Tối đa ${images.MAX_FILES} ảnh mỗi lần.`
            : "Không nhận được ảnh: " + err.message;
      return res.status(400).json({ error: msg });
    }
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: "Chưa chọn ảnh." });
    try {
      res.json({ names: await images.save(files.map((f) => f.buffer)) });
    } catch (e) {
      const bad = /Chỉ nhận/.test(e.message);
      res.status(bad ? 400 : 500).json({ error: bad ? e.message : "Không lưu được ảnh: " + e.message });
    }
  });

exports.deleteImages = async (req, res) => {
  const names = (Array.isArray(req.body?.names) ? req.body.names : []).filter(images.validName).slice(0, 1000);
  res.json({ deleted: await images.remove(names) });
};

// ---------- Fanpage ----------
let pending = null; // { pages:[{id,name,token}], at, app_id, app_secret, long_lived }

function fbPublic() {
  const c = aiConf();
  const f = c.facebook || {};
  return {
    connected: !!(f.page_id && f.page_token),
    page_id: f.page_id || "",
    page_name: f.page_name || "",
    app_id: f.app_id || "",
    has_secret: !!f.app_secret,
    long_lived: !!f.long_lived,
    connected_at: f.connected_at || null,
    template: c.fb_template || fb.DEFAULT_TEMPLATE,
    custom_template: !!c.fb_template,
    extra_templates: c.fb_extra_templates,
    use: c.fb_use,
  };
}

exports.getFb = (req, res) => res.json({ ...fbPublic(), default_template: fb.DEFAULT_TEMPLATE });

function savePage(p) {
  const c = aiConf();
  const longLived = pending.long_lived;
  c.facebook = {
    page_id: p.id,
    page_name: p.name,
    page_token: p.token,
    ...(pending.app_id ? { app_id: pending.app_id, app_secret: pending.app_secret } : {}),
    long_lived: longLived,
    connected_at: new Date().toISOString(),
  };
  saveAiConf(c);
  pending = null;
  return {
    ...fbPublic(),
    ...(longLived ? {} : { warning: "Chưa nhập App ID + App Secret nên mã này chỉ dùng được vài giờ. Nhập đủ rồi kết nối lại để dùng lâu dài." }),
  };
}

/** { app_id, app_secret, token } -> lưu luôn (1 trang) hoặc { choose: [{id,name}] } */
exports.connectFb = async (req, res) => {
  const b = req.body || {};
  const old = aiConf().facebook || {};
  const app_id = String(b.app_id ?? old.app_id ?? "").trim();
  // Không nhập lại Secret thì dùng Secret đã lưu (cùng App ID)
  const app_secret = String(b.app_secret || (app_id && app_id === old.app_id ? old.app_secret : "") || "").trim();
  const token = String(b.token || "").trim();
  if (!token) return res.status(400).json({ error: "Dán mã truy cập (lấy ở Graph API Explorer) vào ô Mã truy cập." });
  if (token.length < 20 || /\s/.test(token)) return res.status(400).json({ error: "Mã truy cập không hợp lệ (dán thiếu hoặc có khoảng trắng)." });
  if (app_id && !/^\d{5,25}$/.test(app_id)) return res.status(400).json({ error: "App ID chỉ gồm chữ số." });
  if (app_id && !app_secret) return res.status(400).json({ error: "Nhập App Secret (Khóa bí mật của ứng dụng) đi kèm App ID." });
  if (app_secret && !/^[0-9a-f]{20,64}$/i.test(app_secret)) return res.status(400).json({ error: "App Secret không hợp lệ (chuỗi chữ số và a-f)." });
  try {
    const r = await fb.connect({ app_id, app_secret, token });
    pending = { pages: r.pages, at: Date.now(), app_id, app_secret, long_lived: r.longLived };
    if (r.pages.length === 1) return res.json(savePage(r.pages[0]));
    res.json({ choose: r.pages.map((p) => ({ id: p.id, name: p.name })) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
};

exports.selectFbPage = (req, res) => {
  if (!pending || Date.now() - pending.at > 15 * 60000) {
    pending = null;
    return res.status(400).json({ error: "Đã quá lâu, bấm Kết nối lại." });
  }
  const p = pending.pages.find((x) => x.id === String(req.body?.page_id || ""));
  if (!p) return res.status(400).json({ error: "Không có Fanpage này trong danh sách." });
  try {
    res.json(savePage(p));
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};

exports.disconnectFb = (req, res) => {
  const c = aiConf();
  const appId = c.facebook?.app_id;
  c.facebook = appId ? { app_id: appId } : {}; // giữ App ID cho lần kết nối sau, bỏ mã + Secret
  pending = null;
  try {
    saveAiConf(c);
    res.json(fbPublic());
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};

exports.saveTemplate = (req, res) => {
  if (typeof req.body?.template !== "string") return res.status(400).json({ error: "Thiếu nội dung mẫu." });
  const t = req.body.template.replace(/\r\n/g, "\n").trim();
  if (t.length > 6000) return res.status(400).json({ error: "Mẫu quá dài (tối đa 6000 ký tự)." });
  const c = aiConf();
  c.fb_template = t === fb.DEFAULT_TEMPLATE ? "" : t; // trống / giống mẫu gốc = dùng mẫu gốc
  try {
    saveAiConf(c);
    res.json(fbPublic());
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};

// { templates: [{ id, name, text }], use } — lưu cả danh sách mẫu tự thêm + mẫu AI đang dùng
exports.saveTemplates = (req, res) => {
  const list = req.body?.templates;
  if (!Array.isArray(list) || list.length > 20) return res.status(400).json({ error: "Tối đa 20 mẫu thêm." });
  const clean = [];
  for (const t of list) {
    const id = String(t?.id || "");
    const name = String(t?.name || "").trim().slice(0, 60);
    const text = String(t?.text || "").replace(/\r\n/g, "\n").trim();
    if (!/^[a-z0-9]{1,20}$/i.test(id) || id === "main" || id === "random" || id === "auto" || clean.some((x) => x.id === id)) {
      return res.status(400).json({ error: "Mã mẫu không hợp lệ." });
    }
    if (!name) return res.status(400).json({ error: "Mẫu chưa có tên." });
    if (!text) return res.status(400).json({ error: `Mẫu "${name}" đang trống.` });
    if (text.length > 6000) return res.status(400).json({ error: `Mẫu "${name}" quá dài (tối đa 6000 ký tự).` });
    clean.push({ id, name, text });
  }
  const c = aiConf();
  const use = String(req.body?.use || "main");
  c.fb_extra_templates = clean;
  c.fb_use = use === "random" || use === "auto" || clean.some((x) => x.id === use) ? use : "main";
  try {
    saveAiConf(c);
    res.json(fbPublic());
  } catch (err) {
    res.status(500).json({ error: "Không ghi được lan-config.json: " + err.message });
  }
};

// ---------- Đăng bài ----------
let posting = false;

/** { message, images: [tên ảnh] } -> { id, url, page_name } */
exports.postFb = async (req, res) => {
  const f = aiConf().facebook || {};
  if (!f.page_id || !f.page_token) return res.status(400).json({ error: "Chưa kết nối Fanpage. Bấm nút Fanpage ở đầu trang Trợ lý AI để kết nối." });
  const message = String(req.body?.message || "").replace(/\r\n/g, "\n").trim();
  if (!message) return res.status(400).json({ error: "Bài đăng đang trống." });
  if (message.length > 60000) return res.status(400).json({ error: "Bài đăng quá dài." });
  const names = Array.isArray(req.body?.images) ? req.body.images : [];
  if (names.length > images.MAX_FILES) return res.status(400).json({ error: `Mỗi bài đăng tối đa ${images.MAX_FILES} ảnh.` });
  if (!names.every(images.validName)) return res.status(400).json({ error: "Tên ảnh không hợp lệ." });
  const files = names.map(images.pathOf);
  const missing = files.filter((p) => !fs.existsSync(p)).length;
  if (missing) return res.status(400).json({ error: `${missing} ảnh không còn trên máy chủ. Bỏ ảnh đó (bấm vào ảnh) rồi đăng lại.` });
  if (posting) return res.status(409).json({ error: "Đang đăng một bài khác, chờ xong rồi thử lại." });
  posting = true;
  try {
    const r = await fb.postToPage({ page_id: f.page_id, token: f.page_token, app_secret: f.app_secret }, { message, files });
    res.json({ ...r, page_name: f.page_name || "" });
  } catch (err) {
    res.status(400).json({ error: err.message, kind: err.kind || "other" });
  } finally {
    posting = false;
  }
};
