// Kiểm kê kho (controllers/stock-count.ctrl.js)
const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/stock-count.ctrl");

router.get("/", ctrl.list);
router.get("/scope", ctrl.scope);
router.post("/", ctrl.create);
router.get("/:id", ctrl.detail);
router.put("/:id", ctrl.update);
router.delete("/:id", ctrl.remove);
router.put("/:id/items", ctrl.saveItems);
router.post("/:id/items", ctrl.addItem);
router.delete("/:id/items/:itemId", ctrl.removeItem);
router.post("/:id/items/:itemId/settle", ctrl.settleItem);
router.post("/:id/resnapshot", ctrl.resnapshot);
router.post("/:id/finish", ctrl.finish);
router.post("/:id/reopen", ctrl.reopen);
router.post("/:id/serials", ctrl.scanSerials);
router.post("/:id/balance", ctrl.balance);
router.post("/:id/unbalance", ctrl.unbalance);

module.exports = router;
