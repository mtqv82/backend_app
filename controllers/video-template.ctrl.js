// VIDEO LÀM THEO MẪU: API mẫu + dự án (logic ở services/video-template.js)
const tpl = require("../services/video-template");
const video = require("../services/video");

const sendErr = (res, e) => {
  const known = e instanceof video.VideoError;
  if (!known) console.error("[Video mẫu]", e);
  const extra = {};
  if (known && e.code) extra.code = e.code;
  if (known && e.empty) extra.empty = e.empty;
  if (known && e.vars) extra.vars = e.vars;
  res.status(known ? e.status || 400 : 500).json({ ok: false, error: known ? e.message : `Lỗi máy chủ: ${e.message}`, ...extra });
};
// Báo các máy khác đang mở trang Video. client = mã máy vừa sửa (header X-QV-Client) để máy đó bỏ qua.
const notify = (req, what, id) =>
  req.app.get("io")?.emit("video:changed", { what, id: Number(id) || null, client: String(req.get("X-QV-Client") || "").slice(0, 64) });

/** fn(req) -> object trả về; what = "template" | "project" thì báo máy khác */
const handle = (fn, what) => async (req, res) => {
  try {
    const out = await fn(req);
    if (what) notify(req, what, out?.id ?? out?.project?.id ?? req.params.id);
    res.json({ ok: true, ...out });
  } catch (e) {
    sendErr(res, e);
  }
};
const sendFile = (fn) => async (req, res) => {
  try {
    res.sendFile(await fn(req), { headers: { "Cache-Control": "no-cache" } });
  } catch (e) {
    sendErr(res, e);
  }
};

// ---- Mẫu ----
exports.listTemplates = handle(async () => ({ templates: await tpl.listTemplates() }));
exports.getTemplate = handle(async (req) => ({ template: await tpl.getTemplate(req.params.id) }));
exports.createTemplate = handle(async (req) => {
  const t = await tpl.createTemplate(req.body);
  return { id: t.id, template: t };
}, "template");
exports.updateTemplate = handle(async (req) => {
  const t = await tpl.updateTemplate(req.params.id, req.body);
  return { id: t.id, template: t };
}, "template");
exports.deleteTemplate = handle(async (req) => {
  await tpl.deleteTemplate(req.params.id);
  return {};
}, "template");
exports.copyTemplate = handle(async (req) => {
  const t = await tpl.copyTemplate(req.params.id);
  return { id: t.id, template: t };
}, "template");

// ---- AI phân tích video mẫu -> mẫu (services/video-analyze.js). Chạy nền; giao diện hỏi trạng thái GET /analyze ----
const analyze = () => require("../services/video-analyze");
const aiInfo = () => {
  try {
    return require("./ai.ctrl").aiSummary();
  } catch {
    return { ready: false, provider: "", model: "" };
  }
};
exports.analyzeStatus = handle(async () => ({ job: analyze().status(), ai: aiInfo(), max_dur: analyze().MAX_SAMPLE_DUR }));
exports.analyzeStart = handle(async (req) => {
  const client = String(req.get("X-QV-Client") || "").slice(0, 64);
  const io = req.app.get("io");
  // Lưu mẫu xong: báo các máy khác (máy bấm phân tích tự biết qua GET /analyze)
  const job = await analyze().start(req.body, { onDone: (t) => io?.emit("video:changed", { what: "template", id: t.id, client }) });
  return { job };
});
exports.analyzeCancel = handle(async () => ({ cancelled: analyze().cancel(), job: analyze().status() }));

// ---- Duyệt video thô: AI xem video quay thô, báo lỗi + hướng dẫn quay lại (services/video-review.js) ----
const review = () => require("../services/video-review");
exports.reviewStatus = handle(async () => ({ job: review().status(), ai: aiInfo(), max_clips: review().MAX_CLIPS, max_dur: review().MAX_CLIP_DUR }));
exports.reviewStart = handle(async (req) => ({ job: await review().start(req.body) }));
exports.reviewCancel = handle(async () => ({ cancelled: review().cancel(), job: review().status() }));

// ---- AI làm video: video thô + (mẫu) + yêu cầu viết tự do -> bản dựng cho màn Dựng tay (services/video-compose.js) ----
const compose = () => require("../services/video-compose");
exports.composeStatus = handle(async () => ({ job: compose().status(), ai: aiInfo(), max_clips: compose().MAX_CLIPS_IN, max_prompt: compose().MAX_PROMPT, targets: compose().TARGETS }));
exports.composeStart = handle(async (req) => ({ job: await compose().start(req.body) }));
exports.composeCancel = handle(async () => ({ cancelled: compose().cancel(), job: compose().status() }));

// ---- AI làm giúp dự án: lấy chữ từ sản phẩm, AI xếp clip vào cảnh (services/video-assist.js) ----
const assist = () => require("../services/video-assist");
exports.searchProducts = handle(async (req) => ({ products: await assist().searchProducts(req.query.q) }));
exports.setProduct = handle(async (req) => {
  const r = await assist().setProduct(req.params.id, req.body?.product_id);
  return { id: r.project.id, project: r.project, filled: r.filled };
}, "project");
exports.setPool = handle(async (req) => {
  await tpl.setPool(req.params.id, req.body?.files);
  return { project: await tpl.getProject(req.params.id) };
}, "project");
exports.assistStatus = handle(async () => ({ job: assist().status(), ai: aiInfo(), max_clips: assist().MAX_AI_CLIPS }));
exports.assistStart = handle(async (req) => {
  const client = String(req.get("X-QV-Client") || "").slice(0, 64);
  const io = req.app.get("io");
  // Gắn clip xong: báo các máy khác mở dự án này (máy bấm tự biết qua GET /assist)
  const job = await assist().start(req.params.id, req.body, { onDone: (pid) => io?.emit("video:changed", { what: "project", id: pid, client }) });
  return { job };
});
exports.assistCancel = handle(async () => ({ cancelled: assist().cancel(), job: assist().status() }));

// ---- Dự án ----
exports.listProjects = handle(async () => ({ projects: await tpl.listProjects() }));
exports.getProject = handle(async (req) => ({ project: await tpl.getProject(req.params.id) }));
exports.createProject = handle(async (req) => {
  const { id, warnings } = await tpl.createProject(req.body);
  return { id, warnings, project: await tpl.getProject(id) };
}, "project");
exports.updateProject = handle(async (req) => ({ project: await tpl.updateProject(req.params.id, req.body) }), "project");
exports.deleteProject = handle(async (req) => {
  await tpl.deleteProject(req.params.id);
  return {};
}, "project");

exports.addSlot = handle(async (req) => ({ project: await tpl.addSlot(req.params.id, req.body) }), "project");
exports.updateSlot = handle(async (req) => ({ project: await tpl.updateSlot(req.params.id, req.params.sid, req.body) }), "project");
exports.deleteSlot = handle(async (req) => ({ project: await tpl.deleteSlot(req.params.id, req.params.sid) }), "project");
exports.moveSlot = handle(async (req) => ({ project: await tpl.moveSlot(req.params.id, req.params.sid, req.body?.dir) }), "project");
exports.undoSlot = handle(async (req) => ({ project: await tpl.undoSlot(req.params.id, req.params.sid) }), "project");

exports.queuePreviews = handle(async (req) => tpl.queuePreviews(req.params.id, req.body));
exports.slotPreview = sendFile((req) => tpl.slotPreviewFile(req.params.id, req.params.sid, req.query.k));
exports.requestDraft = handle(async (req) => ({ project: await tpl.requestDraft(req.params.id) }));
exports.draftFile = sendFile((req) => tpl.draftPath(req.params.id, req.query.k));
exports.exportProject = handle(async (req) => ({ job: await tpl.exportProject(req.params.id, req.body) }));
