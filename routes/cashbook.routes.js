// Sổ quỹ thu chi (controllers/cashbook.ctrl.js)
const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/cashbook.ctrl");

router.get("/", ctrl.list);
router.get("/report", ctrl.report);
router.post("/", ctrl.create);
router.post("/transfer", ctrl.transfer);
router.post("/count", ctrl.count);
router.put("/:id", ctrl.update);
router.delete("/:id", ctrl.remove);

module.exports = router;
