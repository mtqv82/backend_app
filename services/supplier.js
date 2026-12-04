// Tìm NCC theo tên, chưa có thì tạo mới. Tên rỗng -> null.
async function findOrCreateSupplier(conn, rawName) {
  const name = String(rawName ?? "").trim();
  if (!name) return null;
  const [[s]] = await conn.query("SELECT id FROM suppliers WHERE name = ?", [name]);
  if (s) return s.id;
  const [r] = await conn.query("INSERT INTO suppliers (name) VALUES (?)", [name]);
  return r.insertId;
}

module.exports = { findOrCreateSupplier };
