const express = require("express");
const router = express.Router();
const ai = require("../controllers/ai.ctrl");

// Trợ lý AI (chỉ PC: điện thoại bị chặn ở middleware auth)
router.get("/config", ai.getConfig);
router.put("/config", ai.saveConfig);
router.post("/test", ai.test);
router.get("/models", ai.models);
router.post("/chat", ai.chat);

module.exports = router;
