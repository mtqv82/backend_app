const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/news.ctrl");

router.get("/status", ctrl.status);
router.post("/run", ctrl.run);
router.get("/history", ctrl.list);
router.get("/history/:id", ctrl.get);
router.delete("/history/:id", ctrl.remove);

module.exports = router;
