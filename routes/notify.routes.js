const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/notify.ctrl");

router.get("/", ctrl.list);
router.post("/", ctrl.create);
router.post("/read", ctrl.read);
router.get("/:id/readers", ctrl.readers);
router.post("/:id/handle", ctrl.handle);

module.exports = router;
