const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/debt.ctrl");

router.get("/", ctrl.getDebtors);
router.get("/payments", ctrl.getPayments);
router.get("/receipt/:code", ctrl.getReceipt);
router.get("/customer/:id", ctrl.getCustomerDebt);
router.post("/pay", ctrl.payDebt);

module.exports = router;
