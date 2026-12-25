const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/supplier.ctrl");

router.get("/", ctrl.getSuppliers);
router.post("/", ctrl.addSupplier);
router.put("/:id/field", ctrl.updateSupplierField);
router.post("/:id/pay", require("../controllers/purchase.ctrl").paySupplier);
router.delete("/:id", ctrl.deleteSupplier);

module.exports = router;
