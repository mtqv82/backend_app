// CÔNG CỤ TRA CỨU DỮ LIỆU cho Trợ lý AI (chỉ đọc).
// AI không đọc thẳng database: nó gọi các hàm dưới đây, máy chủ chạy SQL rồi trả về số liệu đã tổng hợp.
// SĐT / địa chỉ / CMND luôn bị che; tên khách bị thay bằng "Khách #id" khi bật "Ẩn thông tin khách".
const db = require("../config/db");

const COST = "COALESCE(NULLIF(d.cost_price, 0), p.cost_price, 0)";
const SOLD = "(d.qty - d.returned_qty)";
const MAX_ROWS = 200;

const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
const rows = async (sql, params) => (await db.query(sql, params))[0];
const one = async (sql, params) => (await rows(sql, params))[0] || {};

// ---------- Ngày ----------
const pad = (n) => String(n).padStart(2, "0");
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(Date.parse(s));
function range(input) {
  const today = new Date();
  const to = isDay(input.to) ? input.to : localDay(today);
  const from = isDay(input.from) ? input.from : localDay(new Date(Date.parse(to) - 29 * 86400000));
  if (from > to) throw new Error("from phải <= to");
  const end = new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10);
  return { from, to, b: [`${from} 00:00:00`, `${end} 00:00:00`] };
}
const limitOf = (v, def = 10, max = 50) => Math.min(Math.max(parseInt(v, 10) || def, 1), max);

// ---------- Che thông tin khách ----------
function maskPhone(p) {
  const s = String(p || "").replace(/\D/g, "");
  if (!s) return "";
  return s.length <= 4 ? "***" : `${s.slice(0, 2)}${"x".repeat(Math.max(s.length - 5, 1))}${s.slice(-3)}`;
}
function customerLabel(ctx, id, name) {
  if (ctx.mask) return id ? `Khách #${id}` : "Khách lẻ";
  return name || (id ? `Khách #${id}` : "Khách lẻ");
}
const SENSITIVE = /phone|id_card|address|cmnd|cccd/i;
const NAME_COL = /^(customer_name|partner_name|cname|iname|name)$/i;
function scrubRow(row, ctx, tableHint) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (SENSITIVE.test(k)) out[k] = typeof v === "string" ? maskPhone(v) || "***" : v;
    else if (ctx.mask && /customer_name|partner_name/i.test(k)) out[k] = v ? "(ẩn)" : v;
    else if (ctx.mask && tableHint === "customers" && NAME_COL.test(k)) out[k] = v ? "(ẩn)" : v;
    else out[k] = v instanceof Date ? v.toISOString().slice(0, 19).replace("T", " ") : typeof v === "bigint" ? Number(v) : v;
  }
  return out;
}

// ---------- Định nghĩa công cụ (gửi cho Claude) ----------
const DATE_PROPS = {
  from: { type: "string", description: "Ngày bắt đầu YYYY-MM-DD (tính cả ngày này). Bỏ trống = 30 ngày gần nhất." },
  to: { type: "string", description: "Ngày kết thúc YYYY-MM-DD (tính cả ngày này). Bỏ trống = hôm nay." },
};
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const TOOLS = [
  {
    name: "revenue_summary",
    description:
      "Tổng hợp doanh thu trong khoảng ngày: số đơn, doanh thu (đã trừ chiết khấu và hàng trả), VAT, chiết khấu, giá vốn, lãi gộp, nợ phát sinh, tiền thu nợ, tiền nhập hàng. group_by=day|month trả thêm chuỗi theo ngày/tháng để so sánh xu hướng.",
    input_schema: obj({ ...DATE_PROPS, group_by: { type: "string", enum: ["none", "day", "month"] } }),
  },
  {
    name: "top_products",
    description: "Sản phẩm bán chạy trong khoảng ngày, xếp theo doanh thu, số lượng hoặc lãi gộp. Có thể lọc theo danh mục (vd CPU, VGA, RAM).",
    input_schema: obj({
      ...DATE_PROPS,
      sort_by: { type: "string", enum: ["revenue", "qty", "profit"] },
      category: { type: "string", description: "Tên danh mục, bỏ trống = tất cả" },
      limit: { type: "integer", description: "1-50, mặc định 10" },
    }),
  },
  {
    name: "category_breakdown",
    description: "Doanh thu, số lượng bán, lãi gộp và tỉ suất lãi theo từng danh mục sản phẩm trong khoảng ngày.",
    input_schema: obj({ ...DATE_PROPS }),
  },
  {
    name: "inventory",
    description:
      "Tình trạng kho. mode: summary (tổng giá trị tồn theo danh mục), low_stock (sắp hết theo ngưỡng cài đặt), out_of_stock, slow_moving (còn tồn nhưng không bán được trong `days` ngày), top_value (vốn tồn lớn nhất).",
    input_schema: obj(
      {
        mode: { type: "string", enum: ["summary", "low_stock", "out_of_stock", "slow_moving", "top_value"] },
        category: { type: "string" },
        days: { type: "integer", description: "Cho slow_moving, mặc định 60" },
        limit: { type: "integer", description: "1-50, mặc định 20" },
      },
      ["mode"],
    ),
  },
  {
    name: "search_products",
    description: "Tìm sản phẩm trong kho theo tên/mã (không phân biệt dấu): tồn kho, giá vốn, giá thợ, giá lẻ, bảo hành, tình trạng.",
    input_schema: obj({
      query: { type: "string" },
      category: { type: "string" },
      in_stock_only: { type: "boolean" },
      limit: { type: "integer", description: "1-50, mặc định 20" },
    }),
  },
  {
    name: "customer_insights",
    description: "Khách mua nhiều nhất trong khoảng ngày (doanh thu, số đơn, lần mua gần nhất) và tỉ lệ khách quay lại. Tên khách có thể bị ẩn.",
    input_schema: obj({ ...DATE_PROPS, limit: { type: "integer" } }),
  },
  {
    name: "debts",
    description: "Công nợ khách hàng đang còn: tổng nợ, danh sách khách nợ nhiều nhất, nợ lâu nhất (tuổi nợ tính theo ngày).",
    input_schema: obj({ limit: { type: "integer" } }),
  },
  {
    name: "warranty_stats",
    description: "Thống kê bảo hành: phiếu theo trạng thái, phiếu tồn lâu, sản phẩm hay bị bảo hành nhất trong khoảng ngày nhận.",
    input_schema: obj({ ...DATE_PROPS }),
  },
  {
    name: "purchases_summary",
    description: "Nhập hàng / thu mua lại trong khoảng ngày: tổng tiền theo loại, theo nhà cung cấp, còn nợ nhà cung cấp.",
    input_schema: obj({ ...DATE_PROPS }),
  },
  {
    name: "quotations_summary",
    description: "Báo giá / build PC trong khoảng ngày: số báo giá theo trạng thái, tổng giá trị, tỉ lệ chốt.",
    input_schema: obj({ ...DATE_PROPS }),
  },
  {
    name: "run_sql",
    description:
      "Chạy 1 câu SELECT chỉ-đọc trên database MariaDB khi các công cụ khác không đủ. Tối đa 200 dòng, 10 giây. Cột SĐT/địa chỉ bị che. Ưu tiên GROUP BY / tổng hợp thay vì lấy dòng thô.",
    input_schema: obj({ sql: { type: "string", description: "Một câu SELECT (hoặc WITH ... SELECT)" } }, ["sql"]),
  },
].map((t) => ({ ...t, eager_input_streaming: true }));

// ---------- Kiểm tra đầu vào (input có thể bị cắt khi stream) ----------
function validate(tool, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "Input phải là object";
  const schema = TOOLS.find((t) => t.name === tool)?.input_schema;
  if (!schema) return `Không có công cụ ${tool}`;
  for (const r of schema.required) if (input[r] === undefined || input[r] === "") return `Thiếu ${r}`;
  for (const [k, v] of Object.entries(input)) {
    const def = schema.properties[k];
    if (!def) return `Tham số lạ: ${k}`;
    if (def.type === "string" && typeof v !== "string") return `${k} phải là chuỗi`;
    if (def.type === "integer" && !Number.isInteger(v)) return `${k} phải là số nguyên`;
    if (def.type === "boolean" && typeof v !== "boolean") return `${k} phải là true/false`;
    if (def.enum && !def.enum.includes(v)) return `${k} phải là một trong: ${def.enum.join(", ")}`;
  }
  return null;
}

// ---------- Cài đặt từng công cụ ----------
const impl = {
  async revenue_summary(input) {
    const { from, to, b } = range(input);
    const [inv, cost, paid, po] = await Promise.all([
      one(
        `SELECT COUNT(*) orders, COALESCE(SUM(final_total),0) revenue, COALESCE(SUM(vat_amount),0) vat,
                COALESCE(SUM(discount),0) discount, COALESCE(SUM(debt_amount),0) new_debt
         FROM invoices WHERE created_at >= ? AND created_at < ?`,
        b,
      ),
      one(
        `SELECT COALESCE(SUM(${SOLD} * ${COST}),0) cogs, COALESCE(SUM(${SOLD}),0) items,
                COALESCE(SUM(d.returned_qty),0) returned_items
         FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id LEFT JOIN products p ON p.sku = d.product_sku
         WHERE i.created_at >= ? AND i.created_at < ?`,
        b,
      ),
      one("SELECT COALESCE(SUM(amount_paid),0) v FROM debt_payments WHERE created_at >= ? AND created_at < ?", b),
      one(
        "SELECT COALESCE(SUM(total_amount),0) v FROM purchase_orders WHERE status = 'COMPLETED' AND created_at >= ? AND created_at < ?",
        b,
      ),
    ]);
    const revenue = num(inv.revenue);
    const gross = revenue - num(inv.vat) - num(cost.cogs);
    const out = {
      range: { from, to },
      currency: "VND",
      orders: num(inv.orders),
      items_sold: num(cost.items),
      items_returned: num(cost.returned_items),
      revenue,
      vat: num(inv.vat),
      discount: num(inv.discount),
      cost_of_goods: num(cost.cogs),
      gross_profit: gross,
      gross_margin_pct: revenue ? num((gross / (revenue - num(inv.vat) || 1)) * 100) : 0,
      avg_order_value: inv.orders ? Math.round(revenue / num(inv.orders)) : 0,
      new_debt: num(inv.new_debt),
      debt_collected: num(paid.v),
      purchase_spend: num(po.v),
    };
    if (input.group_by === "day" || input.group_by === "month") {
      const fmt = input.group_by === "day" ? "%Y-%m-%d" : "%Y-%m";
      const [a, c] = await Promise.all([
        rows(
          `SELECT DATE_FORMAT(created_at, ?) k, COUNT(*) orders, SUM(final_total) revenue, SUM(vat_amount) vat
           FROM invoices WHERE created_at >= ? AND created_at < ? GROUP BY k ORDER BY k`,
          [fmt, ...b],
        ),
        rows(
          `SELECT DATE_FORMAT(i.created_at, ?) k, SUM(${SOLD} * ${COST}) cogs
           FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id LEFT JOIN products p ON p.sku = d.product_sku
           WHERE i.created_at >= ? AND i.created_at < ? GROUP BY k`,
          [fmt, ...b],
        ),
      ]);
      const cogs = new Map(c.map((r) => [r.k, num(r.cogs)]));
      out.series = a.slice(0, 400).map((r) => ({
        period: r.k,
        orders: num(r.orders),
        revenue: num(r.revenue),
        gross_profit: num(r.revenue) - num(r.vat) - (cogs.get(r.k) || 0),
      }));
    }
    return out;
  },

  async top_products(input) {
    const { from, to, b } = range(input);
    const order = { qty: "sold", profit: "gross" }[input.sort_by] || "amount";
    const params = [...b];
    let catSql = "";
    if (input.category) {
      catSql = " AND p.category = ?";
      params.push(input.category);
    }
    params.push(limitOf(input.limit));
    const list = await rows(
      `SELECT d.product_sku sku, MAX(d.product_name) name, MAX(p.category) category, SUM(${SOLD}) sold,
              SUM(${SOLD} * d.price) amount, SUM(${SOLD} * (d.price - ${COST})) gross, MAX(p.stock) stock_now
       FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id LEFT JOIN products p ON p.sku = d.product_sku
       WHERE i.created_at >= ? AND i.created_at < ?${catSql}
       GROUP BY d.product_sku HAVING sold > 0 ORDER BY ${order} DESC LIMIT ?`,
      params,
    );
    return {
      range: { from, to },
      sort_by: input.sort_by || "revenue",
      products: list.map((r) => ({
        sku: r.sku,
        name: r.name,
        category: r.category,
        sold: num(r.sold),
        revenue: num(r.amount),
        gross_profit: num(r.gross),
        stock_now: r.stock_now == null ? null : num(r.stock_now),
      })),
    };
  },

  async category_breakdown(input) {
    const { from, to, b } = range(input);
    const list = await rows(
      `SELECT COALESCE(NULLIF(TRIM(p.category), ''), 'Khác') cat, SUM(${SOLD}) sold, SUM(${SOLD} * d.price) amount,
              SUM(${SOLD} * (d.price - ${COST})) gross
       FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id LEFT JOIN products p ON p.sku = d.product_sku
       WHERE i.created_at >= ? AND i.created_at < ? GROUP BY cat ORDER BY amount DESC`,
      b,
    );
    const total = list.reduce((s, r) => s + num(r.amount), 0);
    return {
      range: { from, to },
      note: "Doanh thu theo dòng hàng (trước chiết khấu đơn và VAT)",
      categories: list.map((r) => ({
        category: r.cat,
        sold: num(r.sold),
        revenue: num(r.amount),
        share_pct: total ? num((num(r.amount) / total) * 100) : 0,
        gross_profit: num(r.gross),
        margin_pct: num(r.amount) ? num((num(r.gross) / num(r.amount)) * 100) : 0,
      })),
    };
  },

  async inventory(input) {
    const limit = limitOf(input.limit, 20);
    const cat = input.category ? " AND category = ?" : "";
    const cp = input.category ? [input.category] : [];
    const pick = "sku, name, category, item_condition, stock, cost_price, retail_price";
    const shape = (r) => ({
      sku: r.sku,
      name: r.name,
      category: r.category,
      condition: r.item_condition,
      stock: num(r.stock),
      cost_price: num(r.cost_price),
      retail_price: num(r.retail_price),
      stock_value: num(r.stock) * num(r.cost_price),
      ...(r.last_sold !== undefined ? { last_sold: r.last_sold ? localDay(new Date(r.last_sold)) : "chưa từng bán" } : {}),
    });
    switch (input.mode) {
      case "summary": {
        const [tot, byCat] = await Promise.all([
          one(
            `SELECT COUNT(*) skus, COALESCE(SUM(stock > 0),0) in_stock_skus, COALESCE(SUM(stock <= 0),0) out_skus,
                    COALESCE(SUM(GREATEST(stock,0)),0) units, COALESCE(SUM(GREATEST(stock,0) * cost_price),0) value
             FROM products WHERE 1=1${cat}`,
            cp,
          ),
          rows(
            `SELECT COALESCE(NULLIF(TRIM(category),''),'Khác') category, COUNT(*) skus, SUM(GREATEST(stock,0)) units,
                    SUM(GREATEST(stock,0) * cost_price) value, SUM(stock <= 0) out_skus
             FROM products WHERE 1=1${cat} GROUP BY category ORDER BY value DESC`,
            cp,
          ),
        ]);
        return {
          total: { skus: num(tot.skus), in_stock_skus: num(tot.in_stock_skus), out_of_stock_skus: num(tot.out_skus), units: num(tot.units), stock_value_at_cost: num(tot.value) },
          by_category: byCat.map((r) => ({ category: r.category, skus: num(r.skus), units: num(r.units), stock_value_at_cost: num(r.value), out_of_stock_skus: num(r.out_skus) })),
        };
      }
      case "low_stock": {
        const s = await one("SELECT low_stock_limit FROM store_settings WHERE id = 1");
        const th = Number(s.low_stock_limit) || 2;
        const list = await rows(`SELECT ${pick} FROM products WHERE stock > 0 AND stock <= ?${cat} ORDER BY stock, name LIMIT ?`, [th, ...cp, limit]);
        return { threshold: th, products: list.map(shape) };
      }
      case "out_of_stock": {
        const list = await rows(
          `SELECT ${pick}, (SELECT MAX(i.created_at) FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id WHERE d.product_sku = products.sku) last_sold
           FROM products WHERE stock <= 0${cat} ORDER BY last_sold DESC LIMIT ?`,
          [...cp, limit],
        );
        return { note: "Hết hàng, món bán gần đây nhất lên đầu", products: list.map(shape) };
      }
      case "slow_moving": {
        const days = Math.min(Math.max(parseInt(input.days, 10) || 60, 7), 730);
        const list = await rows(
          `SELECT * FROM (
             SELECT ${pick}, (SELECT MAX(i.created_at) FROM invoice_details d JOIN invoices i ON i.id = d.invoice_id WHERE d.product_sku = products.sku) last_sold
             FROM products WHERE stock > 0${cat}) x
           WHERE last_sold IS NULL OR last_sold < DATE_SUB(NOW(), INTERVAL ? DAY)
           ORDER BY stock * cost_price DESC LIMIT ?`,
          [...cp, days, limit],
        );
        return { days, note: "Còn tồn nhưng không bán được trong số ngày này, vốn tồn lớn nhất lên đầu", products: list.map(shape) };
      }
      case "top_value": {
        const list = await rows(`SELECT ${pick} FROM products WHERE stock > 0${cat} ORDER BY stock * cost_price DESC LIMIT ?`, [...cp, limit]);
        return { products: list.map(shape) };
      }
      default:
        throw new Error("mode không hợp lệ");
    }
  },

  async search_products(input) {
    const tokens = String(input.query || "").trim().split(/\s+/).filter(Boolean).slice(0, 6);
    const where = [];
    const params = [];
    for (const t of tokens) {
      where.push("(name LIKE ? OR sku LIKE ? OR brand LIKE ?)");
      params.push(`%${t}%`, `%${t}%`, `%${t}%`);
    }
    if (input.category) {
      where.push("category = ?");
      params.push(input.category);
    }
    if (input.in_stock_only) where.push("stock > 0");
    params.push(limitOf(input.limit, 20));
    const list = await rows(
      `SELECT sku, name, category, brand, item_condition, stock, cost_price, dealer_price, retail_price, warranty
       FROM products ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY stock > 0 DESC, retail_price LIMIT ?`,
      params,
    );
    return {
      count: list.length,
      products: list.map((r) => ({
        sku: r.sku,
        name: r.name,
        category: r.category,
        brand: r.brand,
        condition: r.item_condition,
        stock: num(r.stock),
        cost_price: num(r.cost_price),
        dealer_price: num(r.dealer_price),
        retail_price: num(r.retail_price),
        warranty: r.warranty,
      })),
    };
  },

  async customer_insights(input, ctx) {
    const { from, to, b } = range(input);
    const [list, rep] = await Promise.all([
      rows(
        `SELECT i.customer_id cid, MAX(COALESCE(c.name, i.customer_name)) cname, MAX(c.type) ctype, COUNT(*) orders,
                SUM(i.final_total) revenue, SUM(i.debt_amount) debt, DATE_FORMAT(MAX(i.created_at), '%Y-%m-%d') last_order
         FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
         WHERE i.created_at >= ? AND i.created_at < ? AND i.customer_id IS NOT NULL
         GROUP BY i.customer_id ORDER BY revenue DESC LIMIT ?`,
        [...b, limitOf(input.limit)],
      ),
      one(
        `SELECT COUNT(DISTINCT customer_id) buyers,
                COUNT(DISTINCT CASE WHEN customer_id IN (SELECT customer_id FROM invoices WHERE created_at < ? AND customer_id IS NOT NULL) THEN customer_id END) returning_buyers,
                SUM(customer_id IS NULL) walk_in_orders
         FROM invoices WHERE created_at >= ? AND created_at < ?`,
        [b[0], ...b],
      ),
    ]);
    return {
      range: { from, to },
      names_hidden: ctx.mask,
      buyers_with_profile: num(rep.buyers),
      returning_buyers: num(rep.returning_buyers),
      walk_in_orders: num(rep.walk_in_orders),
      top_customers: list.map((r) => ({
        customer: customerLabel(ctx, r.cid, r.cname),
        type: r.ctype,
        orders: num(r.orders),
        revenue: num(r.revenue),
        debt_in_range: num(r.debt),
        last_order: r.last_order,
      })),
    };
  },

  async debts(input, ctx) {
    const [tot, list] = await Promise.all([
      one("SELECT COALESCE(SUM(debt_amount),0) total, COUNT(*) invoices FROM invoices WHERE debt_amount > 0"),
      rows(
        `SELECT i.customer_id cid, MAX(COALESCE(c.name, i.customer_name)) cname, SUM(i.debt_amount) debt, COUNT(*) invoices,
                DATE_FORMAT(MIN(i.created_at), '%Y-%m-%d') oldest, DATEDIFF(NOW(), MIN(i.created_at)) age_days
         FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id
         WHERE i.debt_amount > 0 GROUP BY COALESCE(i.customer_id, CONCAT('n:', i.customer_name)) ORDER BY debt DESC LIMIT ?`,
        [limitOf(input.limit, 15)],
      ),
    ]);
    return {
      total_debt: num(tot.total),
      debt_invoices: num(tot.invoices),
      names_hidden: ctx.mask,
      customers: list.map((r) => ({
        customer: customerLabel(ctx, r.cid, r.cname),
        debt: num(r.debt),
        invoices: num(r.invoices),
        oldest_invoice: r.oldest,
        age_days: num(r.age_days),
      })),
    };
  },

  async warranty_stats(input) {
    const { from, to } = range(input);
    const [byStatus, stale, products, recv] = await Promise.all([
      rows(`SELECT COALESCE(NULLIF(TRIM(status),''),'Đang xử lý') status, COUNT(*) n FROM warranties GROUP BY status ORDER BY n DESC`),
      rows(
        `SELECT ticket_code, product_name, status, DATE_FORMAT(receive_date,'%Y-%m-%d') received, DATEDIFF(NOW(), receive_date) days_open
         FROM warranties WHERE COALESCE(status,'') NOT IN ('Đã trả khách','Đã xong') ORDER BY receive_date LIMIT 10`,
      ),
      rows(
        `SELECT product_name, COUNT(*) n FROM warranties WHERE receive_date >= ? AND receive_date <= ?
         GROUP BY product_name ORDER BY n DESC LIMIT 10`,
        [from, `${to} 23:59:59`],
      ),
      one(
        `SELECT COUNT(*) received, COALESCE(SUM(return_date IS NOT NULL),0) returned,
                AVG(CASE WHEN return_date IS NOT NULL THEN DATEDIFF(return_date, receive_date) END) avg_days
         FROM warranties WHERE receive_date >= ? AND receive_date <= ?`,
        [from, `${to} 23:59:59`],
      ),
    ]);
    return {
      range: { from, to },
      all_time_by_status: byStatus.map((r) => ({ status: r.status, count: num(r.n) })),
      in_range: { received: num(recv.received), returned: num(recv.returned), avg_turnaround_days: recv.avg_days == null ? null : num(recv.avg_days) },
      oldest_open_tickets: stale.map((r) => ({ ...r, days_open: num(r.days_open) })),
      most_warrantied_products: products.map((r) => ({ product: r.product_name, tickets: num(r.n) })),
    };
  },

  async purchases_summary(input) {
    const { from, to, b } = range(input);
    const [byType, bySupplier, owed] = await Promise.all([
      rows(
        `SELECT type, status, COUNT(*) n, SUM(total_amount) total, SUM(debt_amount) debt
         FROM purchase_orders WHERE created_at >= ? AND created_at < ? GROUP BY type, status`,
        b,
      ),
      rows(
        `SELECT COALESCE(s.name, 'Không rõ') supplier, COUNT(*) orders, SUM(po.total_amount) total, SUM(po.debt_amount) debt
         FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id
         WHERE po.type = 'PURCHASE' AND po.status = 'COMPLETED' AND po.created_at >= ? AND po.created_at < ?
         GROUP BY supplier ORDER BY total DESC LIMIT 10`,
        b,
      ),
      one("SELECT COALESCE(SUM(debt_amount),0) v FROM purchase_orders WHERE status = 'COMPLETED' AND debt_amount > 0"),
    ]);
    return {
      range: { from, to },
      note: "type PURCHASE = nhập từ nhà cung cấp, BUYBACK = thu mua lại của khách",
      by_type: byType.map((r) => ({ type: r.type, status: r.status, orders: num(r.n), total: num(r.total), unpaid: num(r.debt) })),
      top_suppliers: bySupplier.map((r) => ({ supplier: r.supplier, orders: num(r.orders), total: num(r.total), unpaid: num(r.debt) })),
      total_owed_to_suppliers: num(owed.v),
    };
  },

  async quotations_summary(input) {
    const { from, to, b } = range(input);
    const list = await rows(
      `SELECT status, COUNT(*) n, SUM(total) total, SUM(total - cost_total) margin
       FROM quotations WHERE created_at >= ? AND created_at < ? GROUP BY status`,
      b,
    );
    const all = list.reduce((s, r) => s + num(r.n), 0);
    const won = num(list.find((r) => r.status === "Đã chốt")?.n);
    return {
      range: { from, to },
      total_quotes: all,
      close_rate_pct: all ? num((won / all) * 100) : 0,
      by_status: list.map((r) => ({ status: r.status, count: num(r.n), total_value: num(r.total), est_margin: num(r.margin) })),
    };
  },

  async run_sql(input, ctx) {
    let sql = String(input.sql || "").trim().replace(/;\s*$/, "");
    if (!/^(select|with)\b/i.test(sql)) throw new Error("Chỉ cho phép SELECT");
    if (sql.includes(";")) throw new Error("Chỉ 1 câu lệnh");
    if (/\b(into\s+(out|dump)file|load_file|sleep|benchmark|for\s+update|lock\s+in|insert|update|delete|replace|drop|alter|create|truncate|grant|set\s+@)\b/i.test(sql))
      throw new Error("Câu lệnh có từ khóa không được phép");
    const hint = /\bfrom\s+`?customers`?\b/i.test(sql) ? "customers" : "";
    const conn = await db.getConnection();
    try {
      await conn.query("START TRANSACTION READ ONLY");
      const [list] = await conn.query(`SET STATEMENT max_statement_time=10 FOR ${sql} `);
      const arr = Array.isArray(list) ? list : [];
      return {
        row_count: arr.length,
        truncated: arr.length > MAX_ROWS,
        rows: arr.slice(0, MAX_ROWS).map((r) => scrubRow(r, ctx, hint)),
      };
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
    }
  },
};

/** Chạy 1 công cụ -> chuỗi JSON (hoặc ném lỗi) */
async function runTool(name, input, ctx) {
  const bad = validate(name, input);
  if (bad) throw new Error(bad);
  const result = await impl[name](input, ctx);
  let text = JSON.stringify(result);
  if (text.length > 60000) text = text.slice(0, 60000) + '..."(cắt bớt do quá dài)"';
  return text;
}

const TOOL_LABELS = {
  revenue_summary: "Đang tổng hợp doanh thu",
  top_products: "Đang xem hàng bán chạy",
  category_breakdown: "Đang phân tích theo danh mục",
  inventory: "Đang kiểm tra kho",
  search_products: "Đang tìm sản phẩm",
  customer_insights: "Đang phân tích khách hàng",
  debts: "Đang xem công nợ",
  warranty_stats: "Đang xem bảo hành",
  purchases_summary: "Đang xem nhập hàng",
  quotations_summary: "Đang xem báo giá",
  run_sql: "Đang truy vấn database",
};

module.exports = { TOOLS, TOOL_LABELS, runTool, maskPhone };
