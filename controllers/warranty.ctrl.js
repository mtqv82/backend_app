const fs = require("fs");
const db = require("../config/db");
const { getPrefixes } = require("../services/doc-codes");

exports.getWarranties = async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT * FROM warranties ORDER BY receive_date DESC",
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.addWarranty = async (req, res) => {
  try {
    const {
      customer_name,
      customer_phone,
      product_name,
      serial_number,
      issue_description,
      note,
    } = req.body;

    const now = new Date();
    const dd = String(now.getDate()).padStart(2, "0");
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const yy = String(now.getFullYear()).slice(-2);

    const random = Math.floor(1000 + Math.random() * 9000);
    const { warranty: prefix } = await getPrefixes();
    const ticket_code = `${prefix}${dd}${mm}${yy}-${random}`;

    const { receive_date, return_date, status } = req.body;
    const [result] = await db.query(
      `INSERT INTO warranties (ticket_code, customer_name, customer_phone, product_name, serial_number, issue_description, note,
         receive_date, return_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()), ?, ?)`,
      [
        ticket_code,
        customer_name || "",
        customer_phone || "",
        product_name || "",
        serial_number,
        issue_description,
        note,
        receive_date || null,
        return_date || null,
        status || "Mới tiếp nhận",
      ],
    );

    const [newRows] = await db.query("SELECT * FROM warranties WHERE id = ?", [
      result.insertId,
    ]);
    const io = req.app.get("io");
    if (io && newRows.length > 0) {
      io.emit("update-warranty-info", newRows[0]);
    }

    require("../services/notify").activity(req, {
      type: "bao-hanh",
      title: `Nhận bảo hành ${ticket_code}: ${product_name || "?"}`,
      body: `Khách: ${customer_name || "?"}${customer_phone ? ` · ${customer_phone}` : ""}${issue_description ? `\nLỗi: ${String(issue_description).slice(0, 200)}` : ""}`,
      link: "page-warranties",
    });
    res.json({
      id: result.insertId,
      ticket_code,
      message: "Tạo phiếu bảo hành thành công",
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res
        .status(400)
        .json({ error: "Mã phiếu vừa tạo bị trùng, vui lòng thử lại!" });
    }
    res.status(500).json({ error: err.message });
  }
};

exports.updateWarrantyStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const id = req.params.id;
    let query = `UPDATE warranties SET status = ?`;
    const params = [status];

    if (status === "Đã trả khách") {
      query += `, return_date = NOW()`;
    }

    query += ` WHERE id = ?`;
    params.push(id);

    await db.query(query, params);

    const [updatedRows] = await db.query(
      "SELECT * FROM warranties WHERE id = ?",
      [id],
    );
    const io = req.app.get("io");
    if (io && updatedRows.length > 0) {
      io.emit("update-warranty-info", updatedRows[0]);
    }

    res.json({ message: "Cập nhật trạng thái thành công" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.deleteWarranty = async (req, res) => {
  try {
    await db.query("DELETE FROM warranties WHERE id = ?", [req.params.id]);
    res.json({ message: "Đã xóa phiếu bảo hành" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.uploadImage = async (req, res) => {
  if (!req.file)
    return res.status(400).json({ error: "Không tìm thấy file ảnh!" });

  const ticketCode = req.body.ticket_code;
  const fileName = req.file.filename;
  // Lỗi -> xóa ảnh vừa lưu xuống đĩa (không để ảnh thừa không thuộc phiếu nào)
  const dropFile = () => fs.promises.rm(req.file.path, { force: true }).catch(() => {});

  // Khóa dòng phiếu: 2 ảnh tải lên cùng lúc không ghi đè danh sách ảnh của nhau
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [results] = await conn.query(
      "SELECT image_urls FROM warranties WHERE ticket_code = ? FOR UPDATE",
      [ticketCode],
    );
    if (!results.length) {
      await conn.rollback();
      await dropFile();
      return res.status(404).json({ error: `Không tìm thấy phiếu bảo hành ${ticketCode || ""}.`.trim() });
    }

    let currentImages = [];
    if (results.length > 0 && results[0].image_urls) {
      currentImages =
        typeof results[0].image_urls === "string"
          ? JSON.parse(results[0].image_urls)
          : results[0].image_urls;
    }

    currentImages.push(fileName);
    const newImagesJson = JSON.stringify(currentImages);

    await conn.query(
      // updated_at = updated_at: thêm ảnh không tính là "sửa đơn" (không làm máy đang sửa bị báo ghi đè)
      "UPDATE warranties SET image_urls = ?, updated_at = updated_at WHERE ticket_code = ?",
      [newImagesJson, ticketCode],
    );
    await conn.commit();

    const port = db.getConfig().server.api_port || 3456;
    const io = req.app.get("io");

    if (io) {
      io.emit("new-warranty-image", {
        ticket_code: ticketCode,
        image_url: `http://localhost:${port}/uploads/warranties/${fileName}`,
      });
    }

    res.json({ success: true, fileName });
  } catch (err) {
    await conn.rollback().catch(() => {});
    await dropFile();
    console.error("LỖI TẢI ẢNH BẢO HÀNH:", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
};

exports.getWarrantyById = async (req, res) => {
  try {
    const [rows] = await db.query("SELECT * FROM warranties WHERE id = ?", [
      req.params.id,
    ]);
    if (rows.length === 0) {
      return res.status(404).json({ error: "Không tìm thấy phiếu bảo hành" });
    }
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

exports.updateWarranty = async (req, res) => {
  try {
    const id = req.params.id;
    const { product_name, serial_number, issue_description, note, status } =
      req.body;

    const [existingRows] = await db.query(
      "SELECT * FROM warranties WHERE id = ?",
      [id],
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ error: "Không tìm thấy phiếu bảo hành" });
    }
    const current = existingRows[0];

    const nextProduct =
      product_name !== undefined ? product_name : current.product_name;
    const nextSerial =
      serial_number !== undefined ? serial_number : current.serial_number;
    const nextIssue =
      issue_description !== undefined
        ? issue_description
        : current.issue_description;
    const nextNote = note !== undefined ? note : current.note;
    const nextStatus = status !== undefined ? status : current.status;

    const pick = (k) => (req.body[k] !== undefined ? req.body[k] : current[k]);
    let query = `
      UPDATE warranties
      SET product_name = ?, serial_number = ?, issue_description = ?, note = ?, status = ?,
          customer_name = ?, customer_phone = ?, receive_date = ?, return_date = ?
    `;
    const params = [
      nextProduct || "", nextSerial, nextIssue, nextNote, nextStatus,
      pick("customer_name") || "", pick("customer_phone") || "",
      req.body.receive_date !== undefined ? req.body.receive_date || current.receive_date : current.receive_date,
      req.body.return_date !== undefined ? req.body.return_date || null : current.return_date,
    ];

    if (nextStatus === "Đã trả khách" && !params[8]) {
      query = query.replace("return_date = ?", "return_date = COALESCE(?, NOW())");
    }

    query += ` WHERE id = ?`;
    params.push(id);

    await db.query(query, params);

    const [updatedRows] = await db.query(
      "SELECT * FROM warranties WHERE id = ?",
      [id],
    );
    const updatedTicket = updatedRows[0] || {
      ...current,
      id: Number(id),
      product_name: nextProduct,
      serial_number: nextSerial,
      issue_description: nextIssue,
      note: nextNote,
      status: nextStatus,
    };

    const io = req.app.get("io");
    if (io) {
      io.emit("update-warranty-info", updatedTicket);
    }

    res.json({
      message: "Cập nhật thông tin phiếu thành công",
      data: updatedTicket,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
