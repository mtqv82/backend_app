const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/app-lock.ctrl");

router.get("/status", ctrl.status);
router.post("/setup", ctrl.setup);
router.post("/unlock", ctrl.unlock);
router.post("/change", ctrl.change);

module.exports = router;
