const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/video.ctrl");

router.get("/status", ctrl.status);
router.put("/config", ctrl.saveConfig);
router.get("/list", ctrl.list);
router.post("/upload", ctrl.upload);
router.get("/file/:kind/:name", ctrl.file);
router.get("/preview/:kind/:name", ctrl.preview);
router.get("/thumb/:kind/:name", ctrl.thumb);
router.delete("/file/:kind/:name", ctrl.remove);
router.post("/render", ctrl.render);
router.get("/job", ctrl.job);
router.post("/job/cancel", ctrl.cancel);

module.exports = router;
