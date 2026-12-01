const express = require("express");
const cors = require("cors");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const db = require("./config/db");

const productRoutes = require("./routes/product.routes");
const categoryRoutes = require("./routes/category.routes");
const brandRoutes = require("./routes/brand.routes");
const customerRoutes = require("./routes/customer.routes");
const checkoutRoutes = require("./routes/checkout.route");
const invoiceRoutes = require("./routes/invoice.route");
const warrantyRoutes = require("./routes/warranty.route");
const settingsRoutes = require("./routes/settings.routes");
const systemRoutes = require("./routes/system.routes");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.set("io", io);

app.use(cors());
app.use(express.json());

app.use(express.static(path.join(__dirname, "../src"), { index: false }));

app.get("/index.html", (req, res) => {
  res
    .status(403)
    .send(
      "<h2 style='text-align:center; padding:50px; font-family:sans-serif; color:#ef4444;'>Khu vực nội bộ. Bạn không có quyền truy cập!</h2>",
    );
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "../src/mobile.html"));
});

app.use("/uploads", express.static(path.join(__dirname, "../uploads")));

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

app.post("/api/config", async (req, res) => {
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
io.on("connection", (socket) => {
  console.log(`[Socket] Thiết bị kết nối: ${socket.id}`);
  socket.on("disconnect", () =>
    console.log(`[Socket] Thiết bị ngắt kết nối: ${socket.id}`),
  );
});

const port = db.getConfig().server.api_port || 3456;
server.listen(port, "0.0.0.0", () => {
  console.log(
    `[QuocVuongPC] LAN API Server & Socket.io đang chạy tại http://0.0.0.0:${port}`,
  );
});
