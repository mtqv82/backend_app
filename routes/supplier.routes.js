const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/supplier.ctrl");

router.get("/", ctrl.getSuppliers);
router.post("/", ctrl.addSupplier);
router.put("/:id/field", ctrl.updateSupplierField);
router.delete("/:id", ctrl.deleteSupplier);

module.exports = router;
