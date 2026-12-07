// Danh sách dịch vụ + báo cáo doanh thu dịch vụ (controllers/service.ctrl.js)
const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/service.ctrl");

router.get("/", ctrl.list);
router.get("/report", ctrl.report);
router.post("/", ctrl.create);
router.put("/:id", ctrl.update);
router.delete("/:id", ctrl.remove);

module.exports = router;
