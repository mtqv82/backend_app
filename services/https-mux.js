// HTTP + HTTPS CHUNG 1 CỔNG (3456): nhìn byte đầu của kết nối — 0x16 (bắt tay TLS) -> giải mã rồi giao cho máy chủ web,
// còn lại -> HTTP thường như cũ. Nhờ vậy không phải mở thêm cổng tường lửa, máy chưa cập nhật vẫn chạy HTTP được.
// Chứng chỉ: services/tls.js. Đổi IP (DHCP) -> mỗi giờ kiểm tra, làm lại chứng chỉ và dùng ngay, không cần khởi động lại.
const net = require("net");
const tls = require("tls");
const path = require("path");
const certs = require("./tls");

const CERT_DIR = path.join(__dirname, "..", "..", "certs");
const RECHECK_MS = 60 * 60 * 1000;

const state = { enabled: false, error: "", caFingerprint: "", notAfter: "", ips: [], caPem: "" };

function load(dir) {
  const c = certs.ensure(dir);
  Object.assign(state, { enabled: true, error: "", caFingerprint: c.caFingerprint, notAfter: c.notAfter, ips: c.ips, caPem: c.caPem });
  if (c.created.length) console.log(`[HTTPS] Đã tạo chứng chỉ ${c.created.join(" + ")} (IP: ${c.ips.join(", ")})`);
  return c;
}

/**
 * Tạo máy chủ ghép. httpServer: http.Server đang gắn express + socket.io.
 * Không tạo được chứng chỉ -> trả null (gọi httpServer.listen như cũ).
 * @returns {net.Server|null}
 */
function create(httpServer, { dir = CERT_DIR } = {}) {
  let c;
  try {
    c = load(dir);
  } catch (e) {
    state.enabled = false;
    state.error = e.message;
    console.warn(`[HTTPS] Không tạo được chứng chỉ, chạy HTTP như cũ: ${e.message}`);
    return null;
  }
  const tlsServer = tls.createServer({ key: c.key, cert: c.cert, minVersion: "TLSv1.2" }, (sock) => httpServer.emit("connection", sock));
  tlsServer.on("tlsClientError", () => {}); // máy chưa tin chứng chỉ (điện thoại lần đầu) -> bỏ qua, không phải lỗi phần mềm

  const mux = net.createServer({ pauseOnConnect: true }, (sock) => {
    sock.on("error", () => {});
    sock.once("readable", () => {
      const first = sock.read(1);
      if (!first) return sock.destroy();
      sock.unshift(first);
      (first[0] === 0x16 ? tlsServer : httpServer).emit("connection", sock);
    });
  });

  // IP đổi / sắp hết hạn: làm lại chứng chỉ máy chủ (gốc giữ nguyên -> máy trạm không phải tin lại)
  const timer = setInterval(() => {
    try {
      const n = load(dir);
      if (n.created.length) tlsServer.setSecureContext({ key: n.key, cert: n.cert, minVersion: "TLSv1.2" });
    } catch (e) {
      state.error = e.message;
    }
  }, RECHECK_MS);
  timer.unref?.();
  mux.on("close", () => clearInterval(timer));
  return mux;
}

module.exports = { create, state, CERT_DIR };
