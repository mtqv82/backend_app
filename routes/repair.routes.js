// Phiếu nhận máy sửa (controllers/repair.ctrl.js)
const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/repair.ctrl");
const multer = require("multer");
const path = require("path");
const fs = require("fs");

// Ảnh phiếu sửa: lưu ở uploads/repairs, chỉ nhận file ảnh, tối đa 15MB
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(__dirname, "../../uploads/repairs");
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, "") || ".jpg").slice(0, 8);
      cb(null, `${Date.now()}_${String(req.params.id).replace(/\D/g, "")}_${Math.random().toString(36).slice(2, 7)}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});
const uploadImage = (req, res, next) =>
  upload.single("image")(req, res, (err) =>
    err ? res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Ảnh lớn quá 15MB" : err.message }) : next(),
  );

router.get("/", ctrl.list);
router.get("/:id", ctrl.detail);
router.post("/", ctrl.create);
router.put("/:id", ctrl.update);
router.delete("/:id", ctrl.remove);
router.post("/:id/images", uploadImage, ctrl.addImage);
router.delete("/:id/images/:name", ctrl.removeImage);

module.exports = router;
