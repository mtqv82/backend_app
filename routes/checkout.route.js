const express = require("express");
const router = express.Router();
const checkoutCtrl = require("../controllers/checkout.ctrl");
const invoiceController = require("../controllers/checkout.ctrl")
// API Endpoint: POST /api/checkout
router.post("/", checkoutCtrl.processCheckout);
router.post("/pay-debt", invoiceController.payDebt)
module.exports = router;
