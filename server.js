const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const db = require("./config/db");
const {
  mobileLogin,
  register,
  me,
  requireApiAuth,
  requireUploadAuth,
  authInfo,
  socketAuth,
  requireHttps,
  isLoopback,
} = require("./middlewares/auth");

const productRoutes = require("./routes/product.routes");
const categoryRoutes = require("./routes/category.routes");
const brandRoutes = require("./routes/brand.routes");
const customerRoutes = require("./routes/customer.routes");
const checkoutRoutes = require("./routes/checkout.route");
const invoiceRoutes = require("./routes/invoice.route");
const warrantyRoutes = require("./routes/warranty.route");
const settingsRoutes = require("./routes/settings.routes");
const systemRoutes = require("./routes/system.routes");
const supplierRoutes = require("./routes/supplier.routes");
const purchaseRoutes = require("./routes/purchase.routes");
const debtRoutes = require("./routes/debt.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const quotationRoutes = require("./routes/quotation.routes");
const appLockRoutes = require("./routes/app-lock.routes");
const costLockRoutes = require("./routes/cost-lock.routes");
const aiRoutes = require("./routes/ai.routes");
const newsRoutes = require("./routes/news.routes");
const backupRoutes = require("./routes/backup.routes");
const videoRoutes = require("./routes/video.routes");
const stockCountRoutes = require("./routes/stock-count.routes");
const serviceRoutes = require("./routes/service.routes");
const repairRoutes = require("./routes/repair.routes");
const cashbookRoutes = require("./routes/cashbook.routes");
const telegramRoutes = require("./routes/telegram.routes");
const notifyRoutes = require("./routes/notify.routes");
const notify = require("./services/notify");
const devicesRoutes = require("./routes/devices.routes");
const devices = require("./services/devices");
const errorReport = require("./services/error-report");
const { dedupe } = require("./middlewares/dedupe");
const { dupGuard } = require("./middlewares/dup-guard");
const { staleGuard } = require("./middlewares/stale-guard");
const { notifyDelete } = require("./middlewares/notify-delete");

// Báo lỗi về Telegram: bắt console.error + máy chủ sập (xem services/error-report.js)
errorReport.init();

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.set("io", io);
notify.setIo(io); // chuông thông báo: báo mọi máy ngay khi có thông báo mới
require("./services/presence").attach(io); // "Quầy X đang sửa đơn này"
devices.setIo(io); // chặn máy -> ngắt socket ngay; báo các máy khi có máy mới xin kết nối

app.use(cors());
// HTTPS (đợt 4, services/https-mux.js): bật "chỉ HTTPS" thì kết nối thường từ máy khác bị từ chối / chuyển sang https
app.use(requireHttps);
// Chứng chỉ gốc của cửa hàng (công khai, không có khóa bí mật): điện thoại tải về cài 1 lần để hết cảnh báo "không an toàn"
app.get("/ca.crt", (req, res) => {
  const s = require("./services/https-mux").state;
  if (!s.caPem) return res.status(404).send("Máy chủ chưa bật HTTPS.");
  res.type("application/x-x509-ca-cert").set("Content-Disposition", 'attachment; filename="QuocVuongPC-goc.crt"').send(s.caPem);
});
// Nhập Excel gửi cả file trong 1 lần (vài trăm dòng đã quá mức mặc định 100kb)
app.use("/api/products/import", express.json({ limit: "20mb" }));
app.use("/api/ai/chat", express.json({ limit: "2mb" }));
app.use("/api/ai/fb", express.json({ limit: "1mb" })); // bài đăng Facebook dài (tối đa 60.000 ký tự tiếng Việt)
app.use("/api/stock-counts", express.json({ limit: "5mb" })); // nhập file Excel kiểm kê (vài nghìn dòng)
app.use("/api/video", express.json({ limit: "2mb" })); // mẫu video tối đa 60 cảnh, mỗi cảnh có hướng dẫn quay + chữ
app.use(express.json());

// Trang quản lý (index.html) chỉ mở được ngay trên máy chủ (127.0.0.1).
// Các máy khác trong LAN/WiFi chỉ vào được trang mobile ("/").
// Phải đặt TRƯỚC express.static, nếu không static sẽ trả file trước khi kịp chặn.
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if ((p === "/index.html" || p === "/index.htm") && !isLoopback(req.socket.remoteAddress)) {
    return res
      .status(403)
      .send(
        "<h2 style='text-align:center; padding:50px; font-family:sans-serif; color:#ef4444;'>Khu vực nội bộ. Bạn không có quyền truy cập!</h2>",
      );
  }
  next();
});

// no-cache: trình duyệt luôn hỏi lại máy chủ (ETag) -> cập nhật giao diện là thấy ngay, không dính file JS/CSS cũ
app.use(
  express.static(path.join(__dirname, "../src"), {
    index: false,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
  }),
);

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "../src/mobile.html"));
});

// Ảnh (bảo hành, ảnh AI): phải có mã kết nối (?qv_auth= hoặc header), máy chủ không cần
app.use("/uploads", requireUploadAuth, express.static(path.join(__dirname, "../uploads")));

// ---- Xác thực: mọi /api phía dưới đều cần mã (trừ khi gọi từ chính máy chủ) ----
// Lỗi trả về từ /api -> báo Telegram (đặt trước mọi route /api)
app.use("/api", errorReport.track);
app.post("/api/auth/mobile-login", mobileLogin);
app.post("/api/auth/register", register); // PC xin kết nối bằng mã riêng (services/devices.js)
app.get("/api/auth/me", me);
app.get("/api/auth/info", authInfo);
app.use("/api", requireApiAuth);
io.use(socketAuth);
// Bấm đúp / gửi lại cùng 1 đơn -> trả kết quả lần đầu, không tạo thêm (middlewares/dedupe.js)
app.use("/api", dedupe);
app.use("/api", dupGuard); // 2 máy cùng tạo 1 đơn: hỏi "Vẫn tạo?" (kiểm kê: chỉ 1 phiếu đang mở)
app.use("/api", notifyDelete); // máy nào xóa gì -> báo chuông + Telegram
app.use("/api", staleGuard); // máy khác vừa sửa đơn này: hỏi trước khi ghi đè

app.get("/api/status", async (req, res) => {
  try {
    await db.query("SELECT 1");
    const config = db.getConfig();
    res.json({
      ok: true,
      host: config.mysql.host,
      database: config.mysql.database,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Đổi kết nối MySQL: chỉ trên chính máy chủ (máy khác đổi nhầm là cả hệ thống mất database)
app.post("/api/config", async (req, res) => {
  if (!isLoopback(req.socket.remoteAddress)) {
    return res.status(403).json({ ok: false, error: "Chỉ đổi kết nối MySQL được trên máy chủ." });
  }
  try {
    const { host, port, user, password, database } = req.body;
    db.updateConfig({
      host,
      port: Number(port) || 3306,
      user,
      password,
      database,
    });
    await db.query("SELECT 1");
    res.json({ ok: true, message: "Kết nối MySQL LAN thành công!" });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use("/api/products", productRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/brands", brandRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/checkout", checkoutRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use("/api/warranties", warrantyRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/system", systemRoutes);
app.use("/api/suppliers", supplierRoutes);
app.use("/api/purchases", purchaseRoutes);
app.use("/api/debts", debtRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/quotations", quotationRoutes);
app.use("/api/app-lock", appLockRoutes);
app.use("/api/cost-lock", costLockRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/news", newsRoutes);
app.use("/api/backup", backupRoutes);
app.use("/api/video", videoRoutes);
app.use("/api/stock-counts", stockCountRoutes);
app.use("/api/services", serviceRoutes);
app.use("/api/repairs", repairRoutes);
app.use("/api/cashbook", cashbookRoutes);
app.use("/api/telegram", telegramRoutes);
app.use("/api/notifications", notifyRoutes);
app.use("/api/devices", devicesRoutes);
io.on("connection", (socket) => {
  console.log(`[Socket] Thiết bị kết nối: ${socket.id}`);
  socket.on("disconnect", () =>
    console.log(`[Socket] Thiết bị ngắt kết nối: ${socket.id}`),
  );
});

const port = db.getConfig().server.api_port || 3456;
let started = false;

// Dùng được cả 2 cách: `node backend/server.js` và Electron (main.js gọi startBackendServer()).
function startBackendServer() {
  if (started) return server;
  started = true;

  // HTTP + HTTPS chung cổng (services/https-mux.js); không tạo được chứng chỉ -> HTTP như cũ
  const listener = require("./services/https-mux").create(server) || server;
  listener.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      // Đã có server khác chạy trên cổng này (vd. đã bật bằng file .bat) -> dùng chung, không crash.
      console.warn(
        `[QuocVuongPC] Cổng ${port} đang được dùng — có thể server đã chạy sẵn. Bỏ qua khởi động lần 2.`,
      );
    } else {
      console.error("[QuocVuongPC] Lỗi server:", err);
    }
  });

  listener.listen(port, "0.0.0.0", () => {
    console.log(
      `[QuocVuongPC] LAN API Server & Socket.io đang chạy tại cổng ${port} (http${listener === server ? "" : " + https"})`,
    );
    require("./services/backup").startSchedule(); // tự sao lưu hằng ngày (Cài đặt → Sao lưu)
    notify.startJobs(); // nhắc thông báo khẩn chưa xử lý qua Telegram + dọn thông báo cũ
    require("./services/telegram-bot").start(io); // nhận lệnh từ Telegram (khi bật trong Cài đặt)
    require("./services/video").cleanup(); // dọn file xuất dở / thư mục tạm của video (+ xóa video xuất quá hạn nếu bật keepDays)
    require("./services/pm2-log-watch").start(); // log của pm2 có dòng mới -> gửi Telegram (chỉ khi chạy bằng pm2)
  });
  return server;
}

module.exports = { startBackendServer, app, server, io };

// `node backend/server.js`: đồng bộ cấu trúc database theo code trước (migrations/dong_bo_cau_truc.js,
// chỉ khi MySQL ở chính máy này), xong mới mở cổng. Lỗi đồng bộ thì báo rồi vẫn chạy server như cũ.
// Bỏ qua bước đồng bộ: node backend/server.js --khong-dong-bo
if (require.main === module) {
  (async () => {
    if (!process.argv.includes("--khong-dong-bo")) {
      try {
        await require("./migrations/dong_bo_cau_truc").syncSchema({ apply: true, auto: true });
      } catch (err) {
        console.error(`[QuocVuongPC] Đồng bộ cấu trúc database không thành công: ${err.message}`);
        console.error("[QuocVuongPC] Server vẫn chạy với database hiện tại.");
      }
    }
    startBackendServer();
  })();
}
