const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/backup.ctrl");

router.get("/", ctrl.status);
router.get("/drives", ctrl.drives);
router.post("/run", ctrl.run);
router.put("/settings", ctrl.settings);
router.post("/restore", ctrl.restore);

module.exports = router;
