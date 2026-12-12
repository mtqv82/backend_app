const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/devices.ctrl");

router.get("/", ctrl.list);
router.put("/settings", ctrl.settings);
router.post("/rotate", ctrl.rotate);
router.put("/:id", ctrl.update);
router.delete("/:id", ctrl.remove);

module.exports = router;
