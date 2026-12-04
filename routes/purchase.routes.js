const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/purchase.ctrl");

router.get("/stock-movements", ctrl.getStockMovements);
router.get("/", ctrl.getPurchases);
router.post("/", ctrl.createPurchase);
router.get("/:id", ctrl.getPurchaseById);
router.post("/:id/cancel", ctrl.cancelPurchase);

module.exports = router;
