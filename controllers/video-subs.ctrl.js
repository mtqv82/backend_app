// API Phụ đề + cắt khoảng lặng (services/video-subs.js). Phân tích chạy nền; dự án phụ đề lưu file JSON trên máy chủ.
const subs = require("../services/video-subs");
const video = require("../services/video");

const aiInfo = () => {
  try {
    return require("./ai.ctrl").aiSummary();
  } catch {
    return { ready: false, provider: "", model: "" };
  }
};
const openaiReady = () => !!require("../config/db").getConfig().ai?.openai?.api_key;

const handle = (fn) => async (req, res) => {
  try {
    res.json({ ok: true, ...(await fn(req)) });
  } catch (e) {
    const known = e instanceof video.VideoError;
    if (!known) console.error("[Video phụ đề]", e);
    res.status(e.status || (known ? 400 : 500)).json({ ok: false, error: known ? e.message : `Lỗi máy chủ: ${e.message}` });
  }
};

exports.status = handle(async () => ({ job: subs.status(), ai: aiInfo(), whisper: openaiReady(), max_min: subs.MAX_DUR / 60, defaults: { settings: subs.DEFAULT_SETTINGS, view: subs.DEFAULT_VIEW } }));
exports.start = handle(async (req) => ({ job: await subs.start(req.body) }));
exports.cancel = handle(async () => ({ cancelled: subs.cancel(), job: subs.status() }));
exports.list = handle(async () => ({ projects: subs.list() }));
exports.get = handle(async (req) => {
  const p = subs.load(req.params.id);
  return { project: p, keep: subs.keepRanges(p) };
});
exports.update = handle(async (req) => {
  const p = subs.update(req.params.id, req.body);
  return { project: p, keep: subs.keepRanges(p) };
});
exports.remove = handle(async (req) => (subs.remove(req.params.id), {}));
exports.silence = handle(async (req) => {
  const p = await subs.redetectSilence(req.params.id, req.body?.noise);
  return { project: p, keep: subs.keepRanges(p) };
});
exports.polish = handle(async (req) => {
  const r = await subs.polish(req.params.id, { emphasize: req.body?.emphasize !== false });
  return { project: r.project, keep: subs.keepRanges(r.project), cost: r.cost, changed: r.changed };
});
exports.export = handle(async (req) => ({ job: await subs.exportProject(req.params.id) }));
exports.fonts = handle(async () => ({ fonts: subs.fontList() }));
exports.fontFile = (req, res) => {
  try {
    res.sendFile(subs.customFontPath(req.params.name), { headers: { "Cache-Control": "max-age=86400" } });
  } catch (e) {
    res.status(e.status || 400).json({ ok: false, error: e.message });
  }
};
