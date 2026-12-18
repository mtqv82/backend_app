const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/video.ctrl");
const tpl = require("../controllers/video-template.ctrl");
const subs = require("../controllers/video-subs.ctrl");

router.get("/status", ctrl.status);
router.put("/config", ctrl.saveConfig);
router.get("/list", ctrl.list);
router.post("/upload", ctrl.upload);
router.get("/file/:kind/:name", ctrl.file);
router.get("/preview/:kind/:name", ctrl.preview);
router.get("/thumb/:kind/:name", ctrl.thumb);
router.get("/frame/:kind/:name", ctrl.frame);
router.delete("/file/:kind/:name", ctrl.remove);
router.post("/render", ctrl.render);
router.get("/job", ctrl.job);
router.post("/job/cancel", ctrl.cancel);

// ---- Video làm theo mẫu (controllers/video-template.ctrl.js) ----
router.get("/templates", tpl.listTemplates);
router.post("/templates", tpl.createTemplate);
router.get("/templates/:id", tpl.getTemplate);
router.put("/templates/:id", tpl.updateTemplate);
router.delete("/templates/:id", tpl.deleteTemplate);
router.post("/templates/:id/copy", tpl.copyTemplate);
router.get("/analyze", tpl.analyzeStatus);
router.post("/analyze", tpl.analyzeStart);
router.post("/analyze/cancel", tpl.analyzeCancel);

router.get("/projects", tpl.listProjects);
router.post("/projects", tpl.createProject);
router.get("/projects/:id", tpl.getProject);
router.put("/projects/:id", tpl.updateProject);
router.delete("/projects/:id", tpl.deleteProject);
router.post("/projects/:id/slots", tpl.addSlot);
router.put("/projects/:id/slots/:sid", tpl.updateSlot);
router.delete("/projects/:id/slots/:sid", tpl.deleteSlot);
router.post("/projects/:id/slots/:sid/move", tpl.moveSlot);
router.post("/projects/:id/slots/:sid/undo", tpl.undoSlot);
router.get("/projects/:id/slots/:sid/preview", tpl.slotPreview);
router.post("/projects/:id/previews", tpl.queuePreviews);
router.post("/projects/:id/draft", tpl.requestDraft);
router.get("/projects/:id/draft", tpl.draftFile);
router.post("/projects/:id/export", tpl.exportProject);
// Phụ đề tự động + cắt khoảng lặng (talking head)
router.get("/subs/status", subs.status);
router.post("/subs/start", subs.start);
router.post("/subs/cancel", subs.cancel);
router.get("/subs/fonts", subs.fonts);
router.get("/subs/fontfile/:name", subs.fontFile);
router.get("/subs", subs.list);
router.get("/subs/:id", subs.get);
router.put("/subs/:id", subs.update);
router.delete("/subs/:id", subs.remove);
router.post("/subs/:id/silence", subs.silence);
router.post("/subs/:id/polish", subs.polish);
router.post("/subs/:id/export", subs.export);
// Duyệt video thô (AI xem, báo lỗi, hướng dẫn quay lại)
router.get("/review", tpl.reviewStatus);
router.post("/review", tpl.reviewStart);
router.post("/review/cancel", tpl.reviewCancel);
// AI làm video (video thô + mẫu + yêu cầu -> bản dựng)
router.get("/compose", tpl.composeStatus);
router.post("/compose", tpl.composeStart);
router.post("/compose/cancel", tpl.composeCancel);
// AI làm giúp: sản phẩm -> chữ, kho clip, AI xếp clip vào cảnh
router.get("/products", tpl.searchProducts);
router.put("/projects/:id/product", tpl.setProduct);
router.put("/projects/:id/pool", tpl.setPool);
router.post("/projects/:id/assist", tpl.assistStart);
router.get("/assist", tpl.assistStatus);
router.post("/assist/cancel", tpl.assistCancel);

module.exports = router;
