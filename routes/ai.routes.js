const express = require("express");
const router = express.Router();
const ai = require("../controllers/ai.ctrl");
const post = require("../controllers/ai-post.ctrl");

// Trợ lý AI (chỉ PC: điện thoại bị chặn ở middleware auth)
router.get("/config", ai.getConfig);
router.put("/config", ai.saveConfig);
router.post("/test", ai.test);
router.get("/models", ai.models);
router.post("/chat", ai.chat);

// Ảnh gửi kèm + bài đăng Facebook (controllers/ai-post.ctrl.js)
router.post("/images", post.uploadImages);
router.delete("/images", post.deleteImages);
router.get("/fb", post.getFb);
router.post("/fb/connect", post.connectFb);
router.post("/fb/select", post.selectFbPage);
router.post("/fb/disconnect", post.disconnectFb);
router.put("/fb/template", post.saveTemplate);
router.put("/fb/templates", post.saveTemplates);
router.post("/fb/post", post.postFb);

module.exports = router;
