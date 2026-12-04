// CÔNG NỢ KHÁCH HÀNG
// - invoices.paid_amount: tổng khách đã trả cho hóa đơn (lúc mua + các lần thu nợ)
//   => debt_amount = final_total - paid_amount (không âm)
// - debt_payments.receipt_code: mã phiếu thu (1 lần thu có thể trừ vào nhiều hóa đơn)
// Chạy: node backend/migrations/005_cong_no.js [--apply]
const db = require("../config/db");
const APPLY = process.argv.includes("--apply");

const has = async (conn, sql, p) => (await conn.query(sql, p))[0].length > 0;
const colExists = (conn, t, c) =>
  has(conn, "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?", [t, c]);

(async () => {
  const conn = await db.getConnection();
  console.log(APPLY ? ">>> CHẾ ĐỘ THỰC HIỆN (--apply)\n" : ">>> CHẾ ĐỘ XEM TRƯỚC (thêm --apply để thực hiện)\n");
  try {
    const steps = [
      {
        label: "invoices.paid_amount (khách đã trả)",
        done: () => colExists(conn, "invoices", "paid_amount"),
        run: async () => {
          await conn.query("ALTER TABLE invoices ADD COLUMN paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0 AFTER payment_method");
          await conn.query("UPDATE invoices SET paid_amount = GREATEST(final_total - COALESCE(debt_amount, 0), 0)");
        },
      },
      {
        label: "invoices.debt_amount không NULL",
        done: async () => !(await has(conn, "SELECT 1 FROM invoices WHERE debt_amount IS NULL LIMIT 1")) &&
          (await has(conn, "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices' AND COLUMN_NAME='debt_amount' AND IS_NULLABLE='NO'")),
        run: async () => {
          await conn.query("UPDATE invoices SET debt_amount = 0 WHERE debt_amount IS NULL");
          await conn.query("ALTER TABLE invoices MODIFY debt_amount DECIMAL(15,2) NOT NULL DEFAULT 0");
        },
      },
      {
        label: "Index invoices.debt_amount (tra khách đang nợ)",
        done: () => has(conn, "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoices' AND INDEX_NAME='idx_invoices_debt'"),
        run: () => conn.query("ALTER TABLE invoices ADD KEY idx_invoices_debt (customer_id, debt_amount)"),
      },
      {
        label: "debt_payments.receipt_code (mã phiếu thu)",
        done: () => colExists(conn, "debt_payments", "receipt_code"),
        run: async () => {
          await conn.query("ALTER TABLE debt_payments ADD COLUMN receipt_code VARCHAR(30) NULL AFTER id, ADD KEY idx_dp_receipt (receipt_code), ADD KEY idx_dp_created (created_at)");
          await conn.query("UPDATE debt_payments SET receipt_code = CONCAT('PT-OLD-', id) WHERE receipt_code IS NULL");
        },
      },
    ];

    for (const s of steps) {
      if (await s.done()) {
        console.log(`  = ${s.label} (đã có)`);
      } else {
        console.log(`  + ${s.label}`);
        if (APPLY) await s.run();
      }
    }
    console.log(APPLY ? "\n>>> HOÀN TẤT." : "\n>>> Chưa thay đổi gì. Thêm --apply để thực hiện.");
  } catch (err) {
    console.error("\n!!! LỖI:", err.message);
    process.exitCode = 1;
  } finally {
    conn.release();
    process.exit();
  }
})();
