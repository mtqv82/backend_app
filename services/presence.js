// "QUẦY X ĐANG SỬA ĐƠN NÀY": máy mở form sửa thì báo qua socket, các máy khác đang mở cùng đơn thấy ngay.
// Giao diện: src/js/editing.js (watchEditing). Chỉ để nhắc, không khóa — chặn ghi đè do middlewares/stale-guard.js lo.
// Sự kiện: client -> "edit:start" { type, id } | "edit:stop" { type, id } ; server -> phòng "edit:<type>:<id>" nhận "edit:presence" { key, editors }
// 1 máy có thể mở nhiều đơn cùng lúc (vd báo giá đang soạn + phiếu sửa chữa).
const TYPES = new Set(["products", "quotations", "services", "repairs", "cashbook", "warranties", "customers", "purchases"]);
const MAX_PER_SOCKET = 10;
const rooms = new Map(); // key -> Map(socketId -> { sid, name, since })

const keyOf = (p) => {
  const type = String(p?.type || "");
  const id = String(p?.id ?? "").trim();
  return TYPES.has(type) && /^[\w.-]{1,40}$/.test(id) ? `${type}:${id}` : null;
};
const editorsOf = (key) => [...(rooms.get(key)?.values() || [])];

function attach(io) {
  const broadcast = (key) => io.to(`edit:${key}`).emit("edit:presence", { key, editors: editorsOf(key) });
  const leave = (socket, key) => {
    if (!socket.data.editKeys?.has(key)) return;
    socket.data.editKeys.delete(key);
    socket.leave(`edit:${key}`);
    const m = rooms.get(key);
    if (m) {
      m.delete(socket.id);
      if (!m.size) rooms.delete(key);
    }
    broadcast(key);
  };
  io.on("connection", (socket) => {
    socket.data.editKeys = new Set();
    socket.on("edit:start", (p) => {
      const key = keyOf(p);
      if (!key) return;
      if (socket.data.editKeys.has(key)) return broadcast(key);
      if (socket.data.editKeys.size >= MAX_PER_SOCKET) leave(socket, socket.data.editKeys.values().next().value);
      socket.data.editKeys.add(key);
      socket.join(`edit:${key}`);
      if (!rooms.has(key)) rooms.set(key, new Map());
      const name = socket.data.deviceName || String(socket.handshake.address || "?").replace(/^::ffff:/, "");
      rooms.get(key).set(socket.id, { sid: socket.id, name, since: new Date().toISOString() });
      broadcast(key);
    });
    socket.on("edit:stop", (p) => {
      const key = keyOf(p);
      if (key) leave(socket, key);
      else for (const k of [...socket.data.editKeys]) leave(socket, k);
    });
    socket.on("disconnect", () => {
      for (const k of [...(socket.data.editKeys || [])]) leave(socket, k);
    });
  });
}

module.exports = { attach, editorsOf, keyOf, TYPES };
