const express = require("express");
const router = express.Router();
const warrantyCtrl = require("../controllers/warranty.ctrl");
const upload = require("../middlewares/upload");

router.get("/", warrantyCtrl.getWarranties);
// Tra cứu hạn bảo hành hàng đã bán (đặt trước "/:id")
router.get("/lookup", require("../controllers/warranty-lookup.ctrl").lookup);
router.get("/:id", warrantyCtrl.getWarrantyById);
router.post("/", warrantyCtrl.addWarranty);
router.put("/:id", warrantyCtrl.updateWarranty);
router.put("/:id/status", warrantyCtrl.updateWarrantyStatus);
router.delete("/:id", warrantyCtrl.deleteWarranty);
router.post("/upload-image", upload.single("image"), warrantyCtrl.uploadImage);

module.exports = router;