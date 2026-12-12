// Cài đặt → Thiết bị (services/devices.js): xem / duyệt / chặn / đổi tên / xóa máy.
// Máy tính nào đã được duyệt cũng làm được (dùng chung, chưa phân quyền); không tự chặn / xóa máy đang dùng.
// Đổi mã chung, đổi PIN, tắt mã chung: chỉ trên chính máy chủ.
const devices = require("../services/devices");
const appVersion = require("../services/app-version");
const { isLocalReq } = require("../middlewares/auth");

const httpsState = () => require("../services/https-mux").state;
const fail = (res, e) => res.status(e.status || 500).json({ ok: false, error: e.message });
const local = (req) => isLocalReq(req);

exports.list = async (req, res) => {
  try {
    const data = await devices.list();
    res.json({
      ok: true,
      ...data,
      latest_version: appVersion.serverVersion(),
      me: req.qvDevice?.id ?? null,
      on_server: local(req),
      // HTTPS: có chạy không, vân tay gốc (so với máy trạm), máy này đang kết nối có mã hóa không
      https: { enabled: httpsState().enabled, error: httpsState().error, fingerprint: httpsState().caFingerprint, ips: httpsState().ips, not_after: httpsState().notAfter },
      secure_now: !!req.socket?.encrypted,
      pc_idle_days: devices.PC_IDLE_DAYS,
      mobile_idle_days: devices.MOBILE_IDLE_DAYS,
    });
  } catch (e) {
    fail(res, e);
  }
};

// PUT /api/devices/:id  { name?, status?: "approved" | "blocked" }
exports.update = async (req, res) => {
  try {
    const { name, status } = req.body || {};
    res.json({ ok: true, device: await devices.update(req.params.id, { name, status }, req.qvDevice) });
  } catch (e) {
    fail(res, e);
  }
};

exports.remove = async (req, res) => {
  try {
    await devices.remove(req.params.id, req.qvDevice);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
};

// PUT /api/devices/settings  { allow_shared_key }  — chỉ trên máy chủ
exports.settings = (req, res) => {
  if (!local(req)) return res.status(403).json({ ok: false, error: "Chỉ đổi được trên máy chủ." });
  try {
    if (req.body?.allow_shared_key !== undefined) devices.setAllowShared(req.body.allow_shared_key);
    if (req.body?.https_only !== undefined) {
      if (req.body.https_only && !httpsState().enabled) {
        return res.status(400).json({ ok: false, error: "Máy chủ chưa chạy được HTTPS nên không bật được (xem lỗi ở mục HTTPS)." });
      }
      devices.setHttpsOnly(req.body.https_only);
    }
    res.json({ ok: true, allow_shared_key: devices.allowShared(), https_only: devices.httpsOnly() });
  } catch (e) {
    fail(res, e);
  }
};

// POST /api/devices/rotate  { what: "key" | "pin" }  — chỉ trên máy chủ
exports.rotate = (req, res) => {
  if (!local(req)) return res.status(403).json({ ok: false, error: "Chỉ đổi được trên máy chủ." });
  try {
    res.json({ ok: true, ...devices.rotate(req.body?.what === "pin" ? "pin" : "key") });
  } catch (e) {
    fail(res, e);
  }
};
