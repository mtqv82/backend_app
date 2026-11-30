const express = require("express");
const router = express.Router();
const warrantyCtrl = require("../controllers/warranty.ctrl");
const upload = require("../middlewares/upload");
router.get("/", warrantyCtrl.getWarranties);
router.post("/", warrantyCtrl.addWarranty);
router.put("/:id/status", warrantyCtrl.updateWarrantyStatus);
router.delete("/:id", warrantyCtrl.deleteWarranty);
router.post("/upload-image", upload.single("image"), warrantyCtrl.uploadImage);
module.exports = router;

// ALTER TABLE warranties ADD COLUMN image_urls JSON DEFAULT NULL;