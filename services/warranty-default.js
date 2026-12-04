// Bảo hành mặc định theo tình trạng hàng (khớp với form Thêm sản phẩm)
const WARRANTY_BY_CONDITION = {
  "Mới 100%": "24 Tháng",
  "Like New 99%": "12 Tháng",
  "Hàng Cũ (2nd)": "1 Tháng",
};

const defaultWarranty = (condition) => WARRANTY_BY_CONDITION[condition] || "";

module.exports = { WARRANTY_BY_CONDITION, defaultWarranty };
