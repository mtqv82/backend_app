const express = require("express");
const router = express.Router();
const checkoutCtrl = require("../controllers/checkout.ctrl");
const debtCtrl = require("../controllers/debt.ctrl");

// API Endpoint: POST /api/checkout
router.post("/", checkoutCtrl.processCheckout);
// Giữ đường cũ cho tương thích: thu nợ 1 hóa đơn
router.post("/pay-debt", debtCtrl.payDebt);
module.exports = router;
