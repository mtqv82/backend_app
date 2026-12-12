const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/telegram.ctrl");

router.get("/", ctrl.status);
router.put("/", ctrl.save);
router.post("/detect", ctrl.detect);
router.post("/test", ctrl.test);

module.exports = router;
