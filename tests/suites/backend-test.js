// Chạy controller thật với DB giả: ghi lại câu SQL + tham số, trả kết quả dựng sẵn.
const path = require("path");
const assert = require("assert");

const backend = process.argv[2];
let currentConn = null;
const fakeDb = {
  getConnection: async () => currentConn,
  query: async (...a) => currentConn.query(...a),
  getConfig: () => ({ server: { api_port: 3456 }, mysql: {} }),
};
const dbKey = require.resolve(path.join(backend, "config", "db.js"));
require.cache[dbKey] = { id: dbKey, filename: dbKey, loaded: true, exports: fakeDb };

const invoiceCtrl = require(path.join(backend, "controllers", "invoice.ctrl.js"));
const customerCtrl = require(path.join(backend, "controllers", "customer.ctrl.js"));

function makeConn(rules) {
  const log = [];
  return {
    log,
    async query(sql, params) {
      const s = sql.replace(/\s+/g, " ").trim();
      log.push({ sql: s, params });
      for (const [re, result] of rules) if (re.test(s)) return typeof result === "function" ? result(params) : result;
      if (/^(UPDATE|INSERT|DELETE)/i.test(s)) return [{ affectedRows: 1 }];
      return [[]];
    },
    async beginTransaction() { log.push({ sql: "BEGIN" }); },
    async commit() { log.push({ sql: "COMMIT" }); },
    async rollback() { log.push({ sql: "ROLLBACK" }); },
    release() { log.push({ sql: "RELEASE" }); },
  };
}
const makeRes = () => {
  const r = { statusCode: 200, body: undefined };
  r.status = (c) => ((r.statusCode = c), r);
  r.json = (b) => ((r.body = b), r);
  return r;
};
const find = (log, re) => log.filter((q) => re.test(q.sql));

async function run(name, fn) {
  try {
    await fn();
    console.log("PASS", name);
  } catch (e) {
    console.log("FAIL", name, "\n   ", e.message);
    process.exitCode = 1;
  }
}

(async () => {
  // ---------- Mục 1: sửa nhanh hóa đơn ----------
  const detailRules = [
    [/^SELECT invoice_id FROM invoice_details/, [[{ invoice_id: 5 }]]],
    [/^SELECT qty, product_sku, invoice_id, is_service, serials FROM invoice_details/, [[{ qty: 1, product_sku: "RAM-ABC", invoice_id: 5, is_service: 0 }]]],
    [/^SELECT SUM\(qty \* price\)/, [[{ new_sub_total: "3200000.00" }]]],
    [/^SELECT discount, vat_amount, .* FROM invoices/, [[{ discount: "0.00", vat_amount: "0.00", final_total: "1000000.00", paid_amount: "0.00", payment_method: "Tiền mặt", customer_name: "Khách" }]]],
  ];

  for (const [input, expected] of [["1.600.000", 1600000], ["160.000", 160000], ["1,600,000 đ", 1600000], ["1600000", 1600000], ["", 0]]) {
    await run(`price "${input}" -> ${expected}`, async () => {
      currentConn = makeConn(detailRules);
      const res = makeRes();
      await invoiceCtrl.updateInvoiceField({ params: { id: "10" }, body: { field: "price", value: input } }, res);
      assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
      const [upd] = find(currentConn.log, /^UPDATE invoice_details SET price = \?/);
      assert.deepStrictEqual(upd.params, [expected, "10"]);
      assert.ok(find(currentConn.log, /^UPDATE invoices SET sub_total = \?, final_total = \?/).length === 1, "tổng HĐ được tính lại");
      assert.ok(currentConn.log.some((q) => q.sql === "COMMIT"));
    });
  }

  await run('discount "50.000" -> 50000', async () => {
    currentConn = makeConn(detailRules);
    const res = makeRes();
    await invoiceCtrl.updateInvoiceField({ params: { id: "5" }, body: { field: "discount", value: "50.000" } }, res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    const [upd] = find(currentConn.log, /^UPDATE invoices SET discount = \?/);
    assert.deepStrictEqual(upd.params, [50000, "5"]);
  });

  await run('qty "2" (từ 1): trừ thêm 1 trong kho', async () => {
    currentConn = makeConn(detailRules);
    const res = makeRes();
    await invoiceCtrl.updateInvoiceField({ params: { id: "10" }, body: { field: "qty", value: "2" } }, res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    const [stock] = find(currentConn.log, /^UPDATE products SET stock = stock - \?/);
    assert.deepStrictEqual(stock.params, [1, "RAM-ABC", 1]);
    const [upd] = find(currentConn.log, /^UPDATE invoice_details SET qty = \?/);
    assert.deepStrictEqual(upd.params, [2, "10"]);
  });

  await run('price "-5" bị từ chối, không ghi gì', async () => {
    currentConn = makeConn(detailRules);
    const res = makeRes();
    await invoiceCtrl.updateInvoiceField({ params: { id: "10" }, body: { field: "price", value: "-5" } }, res);
    assert.strictEqual(res.body.error, "Không được nhập số âm.");
    assert.strictEqual(find(currentConn.log, /^UPDATE/).length, 0);
    assert.ok(currentConn.log.some((q) => q.sql === "ROLLBACK"));
  });

  await run("customer_name vẫn lưu nguyên chữ (không bị đổi thành số)", async () => {
    currentConn = makeConn([[/^SELECT i.customer_id, c.customer_code/, [[{ customer_id: 3, customer_code: "KH-LE" }]]]]);
    const res = makeRes();
    await invoiceCtrl.updateInvoiceField({ params: { id: "5" }, body: { field: "customer_name", value: "Anh Bình 2" } }, res);
    const [upd] = find(currentConn.log, /^UPDATE invoices SET customer_name = \? WHERE id = \?/);
    assert.deepStrictEqual(upd.params, ["Anh Bình 2", "5"]);
    assert.strictEqual(find(currentConn.log, /^UPDATE customers/).length, 0, "KH-LE không lan sang danh bạ");
  });

  // ---------- Mục 4: trả hàng ----------
  // Dòng hóa đơn có id (trả theo đúng dòng), is_service, giá vốn (sổ quỹ ghi lần trả); req.app.get("io") để báo máy khác
  const returnCase = (detail, inv) => [
    [/^SELECT d\.id, d\.qty, d\.price, d\.is_service/, [[{ id: 31, is_service: 0, unit_cost: 0, ...detail }]]],
    [/^SELECT final_total, paid_amount/, [[inv]]],
  ];
  const app = { get: () => null };
  const lastInvoiceUpdate = (log) => find(log, /^UPDATE invoices SET final_total = \?/)[0];

  await run("trả hết HĐ có chiết khấu: final_total = 0 (trước đây -100.000)", async () => {
    currentConn = makeConn(returnCase({ qty: 1, price: "1000000.00" }, { final_total: "900000.00", paid_amount: "900000.00" }));
    const res = makeRes();
    await invoiceCtrl.returnInvoiceItems({ app, body: { invoiceId: 7, itemsToReturn: [{ sku: "VGA-1", name: "VGA", qty: 1, serials: [] }] } }, res);
    assert.strictEqual(res.body.success, true, JSON.stringify(res.body));
    const upd = lastInvoiceUpdate(currentConn.log);
    assert.strictEqual(upd.params[0], 0);
    assert.match(upd.sql, /sub_total = \(SELECT COALESCE\(SUM\(d.qty \* d.price\), 0\) FROM invoice_details d WHERE d.invoice_id = \?\)/);
    assert.deepStrictEqual(upd.params.slice(1), [7, upd.params[2], "VGA (x1)", 7]);
    const [paid] = find(currentConn.log, /^UPDATE invoices SET paid_amount = \?, debt_amount = \?/);
    assert.deepStrictEqual(paid.params, [0, 0, 7]);
    assert.strictEqual(res.body.cash_back, 900000);
  });

  await run("trả 1 trong 2 món (HĐ đã trả đủ): final 400.000, hoàn 500.000", async () => {
    currentConn = makeConn(returnCase({ qty: 2, price: "500000.00" }, { final_total: "900000.00", paid_amount: "900000.00" }));
    const res = makeRes();
    await invoiceCtrl.returnInvoiceItems({ app, body: { invoiceId: 8, itemsToReturn: [{ sku: "RAM-1", name: "RAM", qty: 1, serials: [] }] } }, res);
    assert.strictEqual(lastInvoiceUpdate(currentConn.log).params[0], 400000);
    assert.strictEqual(res.body.cash_back, 500000);
    const [det] = find(currentConn.log, /^UPDATE invoice_details SET qty = \?/);
    assert.deepStrictEqual(det.params, [1, 1, 31]); // còn giữ 1, trả 1, theo id dòng
  });

  await run("trả hàng ở HĐ ghi nợ: trừ vào nợ, không hoàn tiền", async () => {
    currentConn = makeConn(returnCase({ qty: 2, price: "500000.00" }, { final_total: "900000.00", paid_amount: "0.00" }));
    const res = makeRes();
    await invoiceCtrl.returnInvoiceItems({ app, body: { invoiceId: 9, itemsToReturn: [{ sku: "RAM-1", name: "RAM", qty: 1, serials: [] }] } }, res);
    assert.strictEqual(lastInvoiceUpdate(currentConn.log).params[0], 400000);
    assert.strictEqual(res.body.cash_back, 0);
    assert.strictEqual(res.body.debt_reduced, 500000);
  });

  // ---------- Mục 2: hồ sơ KH-LE ----------
  await run("sửa tên KH-LE bị từ chối, không đụng hóa đơn", async () => {
    currentConn = makeConn([[/^SELECT customer_code FROM customers/, [[{ customer_code: "KH-LE" }]]]]);
    const res = makeRes();
    await customerCtrl.updateCustomerField({ params: { id: "1" }, body: { field: "name", value: "Anh Tuấn" } }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.match(res.body.error, /hồ sơ chung/);
    assert.strictEqual(find(currentConn.log, /^UPDATE/).length, 0);
    assert.ok(currentConn.log.some((q) => q.sql === "RELEASE"), "trả kết nối về pool");
  });

  await run("sửa tên khách thường vẫn đồng bộ sang hóa đơn", async () => {
    currentConn = makeConn([[/^SELECT customer_code FROM customers/, [[{ customer_code: "KH123456" }]]]]);
    const res = makeRes();
    await customerCtrl.updateCustomerField({ params: { id: "9" }, body: { field: "name", value: "Anh Tuấn" } }, res);
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(find(currentConn.log, /^UPDATE customers SET name = \?/)[0].params, ["Anh Tuấn", "9"]);
    assert.deepStrictEqual(find(currentConn.log, /^UPDATE invoices SET customer_name = \?/)[0].params, ["Anh Tuấn", "9"]);
  });

  await run("khách không tồn tại -> 404", async () => {
    currentConn = makeConn([]);
    const res = makeRes();
    await customerCtrl.updateCustomerField({ params: { id: "999" }, body: { field: "note", value: "x" } }, res);
    assert.strictEqual(res.statusCode, 404);
  });
})();
