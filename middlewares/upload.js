const multer = require("multer");
const path = require("path");
const fs = require("fs");

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, "../../uploads/warranties");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ticketCode = req.body.ticket_code || "UNK";
    const ext = path.extname(file.originalname);

    // 1. Tạo chuỗi Thời gian (VD: 301126_1745)
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yy = String(now.getFullYear()).slice(-2); // Lấy 2 số cuối của năm
    const hh = String(now.getHours()).padStart(2, '0'); // Dùng hệ 24h (17h thay vì 5h) để tránh trùng sáng/chiều
    const min = String(now.getMinutes()).padStart(2, '0');
    const timeString = `${dd}${mm}${yy}_${hh}${min}`;

    // 2. Tìm Số thứ tự ảnh của mã đơn này
    const dir = path.join(__dirname, "../../uploads/warranties");
    let imageIndex = 1;
    
    if (fs.existsSync(dir)) {
      // Đọc toàn bộ file trong thư mục, lọc ra những file có chứa mã đơn này (VD: BH105)
      const files = fs.readdirSync(dir);
      const ticketFiles = files.filter(f => f.includes(ticketCode));
      // Số thứ tự mới = Số lượng file cũ + 1
      imageIndex = ticketFiles.length + 1;
    }

    // 3. Ghép tên file hoàn chỉnh (VD: 301126_1745_BH105_1.jpg)
    const finalFileName = `${timeString}_${ticketCode}_${imageIndex}${ext}`;
    
    cb(null, finalFileName);
  }
});

module.exports = multer({ storage });