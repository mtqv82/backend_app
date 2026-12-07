// Chạy trong Electron (do ui-run.js khởi động). Mở src/index.html như app thật, nối vào máy chủ test.
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
app.setPath("userData", path.join(OUT, "userdata")); // không đụng dữ liệu Electron thật
app.disableHardwareAcceleration();

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok, info });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info)}` : ""}`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1440,
    height: 900,
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: true }, // giống main.js của app (+ vẽ ngầm để chụp)
  });
  win.webContents.setFrameRate(30);
  const consoleErrors = [];
  win.webContents.on("console-message", (e, level, message, line, sourceId) => {
    const lvl = e.level ?? level;
    const msg = e.message ?? message;
    if (lvl === "error" || lvl === 3 || lvl === "warning" || lvl === 2) consoleErrors.push(`[${lvl}] ${msg} (${e.sourceId ?? sourceId}:${e.lineNumber ?? line})`);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const waitFor = async (code, timeout = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        if (await js(code)) return true;
      } catch {}
      await sleep(120);
    }
    return false;
  };
  const shot = async (name) => {
    win.webContents.invalidate();
    await sleep(450);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, `${name}.png`), img.toPNG());
  };
  const scrollTo = (sel, offset = 0) =>
    js(`(() => { const w = document.querySelector('.content-wrapper'); const el = ${sel ? `document.querySelector(${JSON.stringify(sel)})` : "null"};
      w.scrollTop = el ? el.getBoundingClientRect().top - w.getBoundingClientRect().top + w.scrollTop - ${offset} : ${offset}; return w.scrollTop; })()`);

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.setItem('qv_server_url', 'http://127.0.0.1:${PORT}'); localStorage.removeItem('qv_auth'); sessionStorage.setItem('qv_unlocked', '1'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    consoleErrors.length = 0; // lỗi của lần tải đầu (chưa trỏ sang máy chủ test) không tính

    // ================= DASHBOARD =================
    const ready = await waitFor(`!!document.querySelector('#db-kpis .db-kpi') && !document.getElementById('db-page').classList.contains('is-loading')`);
    check("Dashboard tải được số liệu thật", ready, await js(`document.getElementById('db-error-text')?.textContent || ''`));

    const cmp = await js(`(async () => {
      const m = await import('./js/dashboard.js');
      const api = await import('./js/api.js');
      const pad = (n) => String(n).padStart(2, '0');
      const t = new Date();
      const today = t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate());
      const p = m.computePeriod('month', '', today);
      const d = await api.fetchDashboard(p);
      const money = (n) => Math.round(n).toLocaleString('vi-VN') + ' ₫';
      const kpi = [...document.querySelectorAll('#db-kpis .db-kpi-val')].map((e) => e.textContent.trim());
      const chart = Chart.getChart(document.getElementById('db-chart'));
      return {
        today, p, kpi,
        want: [money(d.current.revenue), money(d.current.profit), d.current.orders.toLocaleString('vi-VN'), money(d.current.debt)],
        range: document.getElementById('db-range').textContent,
        chartLen: chart ? chart.data.labels.length : -1,
        chartSum: chart ? chart.data.datasets[0].data.reduce((s, v) => s + v, 0) : -1,
        revenue: d.current.revenue,
        todayFig: [...document.querySelectorAll('.db-today-figs b')].map((e) => e.textContent),
        todayWant: [money(d.today.revenue), money(d.today.profit), String(d.today.orders), money(d.today.debtCollected)],
        recent: [...document.querySelectorAll('#db-recent [data-inv]')].map((e) => Number(e.dataset.inv)),
        recentWant: d.recent.map((r) => r.id),
        stockNum: document.querySelector('#db-stock-card .db-alert-num')?.textContent,
        stockWant: String(d.stock.lowCount),
        wNum: document.querySelector('#db-warranty-card .db-alert-num')?.textContent,
        wWant: String(d.warranties.openTotal), overdue: d.warranties.overdue,
        wText: document.getElementById('db-warranty-card').textContent.replace(/\\s+/g, ' '),
        debtNum: document.querySelector('#db-debt-card .db-alert-num')?.textContent,
        debtWant: money(d.receivables.total),
        cats: document.querySelectorAll('#db-cats .db-cat').length, catsWant: Math.min(d.categories.filter(c => c.name !== 'Khác').length, 6) + (d.categories.length > 6 || d.categories.some(c => c.name === 'Khác') ? 1 : 0),
        top: document.querySelectorAll('#db-top tbody tr').length, topWant: d.topProducts.length,
        noCostWarn: !!document.querySelector('#db-kpis .db-kpi-warn'), noCost: d.current.noCostItems,
        deltas: [...document.querySelectorAll('#db-kpis .db-delta')].map((e) => e.className + ' ' + e.textContent.trim()),
      };
    })()`);
    check("Thẻ chỉ số khớp API (doanh thu, lãi, đơn, nợ)", JSON.stringify(cmp.kpi) === JSON.stringify(cmp.want), { got: cmp.kpi, want: cmp.want });
    check("Kỳ mặc định = tháng này đến hôm nay", cmp.p.from === cmp.today.slice(0, 8) + "01" && cmp.p.to === cmp.today, cmp.p);
    check("Biểu đồ: 1 cột / ngày, tổng cột = doanh thu", cmp.chartLen === Number(cmp.today.slice(8)) && Math.round(cmp.chartSum) === Math.round(cmp.revenue), cmp);
    check("Ô Hôm nay khớp API", JSON.stringify(cmp.todayFig) === JSON.stringify(cmp.todayWant), { got: cmp.todayFig, want: cmp.todayWant });
    check("Hóa đơn mới nhất khớp API", JSON.stringify(cmp.recent) === JSON.stringify(cmp.recentWant), cmp.recent);
    check("Thẻ Sắp hết hàng / Bảo hành / Công nợ khớp API",
      cmp.stockNum === cmp.stockWant && cmp.wNum === cmp.wWant && cmp.debtNum === cmp.debtWant && cmp.overdue === 2 && cmp.wText.includes("2 quá hẹn trả"),
      { stock: [cmp.stockNum, cmp.stockWant], w: [cmp.wNum, cmp.wWant, cmp.overdue], debt: [cmp.debtNum, cmp.debtWant] });
    check("Loại hàng (tối đa 6 + Khác) và top sản phẩm hiển thị", cmp.cats === cmp.catsWant && cmp.top === cmp.topWant, { cats: [cmp.cats, cmp.catsWant], top: [cmp.top, cmp.topWant] });
    check("Có cảnh báo món chưa có giá vốn", cmp.noCost > 0 ? cmp.noCostWarn : !cmp.noCostWarn, cmp.noCost);
    console.log("     range:", cmp.range, "| deltas:", cmp.deltas.join(" | "));

    await scrollTo(null, 0);
    await shot("dash-1-top");
    await scrollTo("#db-report", 8);
    await shot("dash-2-report");
    await scrollTo(".db-grid-bottom", 8);
    await shot("dash-3-bottom");

    // Tháng trước
    const before = await js(`document.getElementById('db-range').textContent`);
    await js(`document.querySelector('#db-presets [data-preset="lastMonth"]').click(); true`);
    await waitFor(`document.getElementById('db-range').textContent !== ${JSON.stringify(before)} && !document.getElementById('db-page').classList.contains('is-loading')`);
    const last = await js(`(async () => {
      const api = await import('./js/api.js'); const m = await import('./js/dashboard.js');
      const pad = (n) => String(n).padStart(2, '0'); const t = new Date();
      const today = t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate());
      const p = m.computePeriod('lastMonth', '', today); const d = await api.fetchDashboard(p);
      return { p, range: document.getElementById('db-range').textContent, kpi: document.querySelector('#db-kpis .db-kpi-val').textContent,
        want: Math.round(d.current.revenue).toLocaleString('vi-VN') + ' ₫', active: document.querySelector('#db-presets .active')?.dataset.preset,
        month: document.getElementById('db-month').value, points: Chart.getChart(document.getElementById('db-chart')).data.labels.length };
    })()`);
    check("Bấm 'Tháng trước': đổi kỳ + số liệu khớp API", last.kpi === last.want && last.active === "lastMonth" && last.range.startsWith(`01/${last.p.from.slice(5, 7)}`), last);

    // Ô tháng: bấm chỗ nào trong khung cũng trúng ô nhập (mở lịch)
    const hit = await js(`(() => { const r = document.querySelector('.db-month').getBoundingClientRect();
      const pts = [[r.left + 12, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2], [r.right - 8, r.top + r.height / 2]];
      return pts.map(([x, y]) => document.elementFromPoint(x, y)?.id || '?'); })()`);
    check("Ô tháng: bấm trái/giữa/phải khung đều trúng ô chọn tháng", hit.every((id) => id === "db-month"), hit);

    // Chọn tháng bằng ô tháng
    const pickMonth = await js(`(() => { const t = new Date(); const d = new Date(t.getFullYear(), t.getMonth() - 2, 1);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); })()`);
    await js(`(() => { const el = document.getElementById('db-month'); el.value = ${JSON.stringify(pickMonth)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`document.getElementById('db-range').textContent.startsWith('01/${pickMonth.slice(5)}') && !document.getElementById('db-page').classList.contains('is-loading')`);
    const picked = await js(`({ range: document.getElementById('db-range').textContent, active: document.querySelectorAll('#db-presets .active').length,
      labelActive: document.querySelector('.db-month').classList.contains('active'), text: document.getElementById('db-month-text').textContent })`);
    check("Chọn tháng bằng ô Tháng", picked.range.startsWith(`01/${pickMonth.slice(5)}`) && picked.active === 0 && picked.labelActive
      && picked.text === `Tháng ${pickMonth.slice(5)}/${pickMonth.slice(0, 4)}`, picked);

    // Năm nay -> theo tháng
    await js(`document.querySelector('#db-presets [data-preset="year"]').click(); true`);
    await waitFor(`document.getElementById('db-chart-title').textContent.includes('tháng') && !document.getElementById('db-page').classList.contains('is-loading')`);
    const year = await js(`({ labels: Chart.getChart(document.getElementById('db-chart')).data.labels, title: document.getElementById('db-chart-title').textContent })`);
    year.monthText = await js(`document.getElementById('db-month-text').textContent`);
    check("Năm nay: biểu đồ theo tháng (T1..tháng hiện tại), ô tháng ghi 'Chọn tháng'", year.labels[0] === "T1" && year.labels.length === new Date().getMonth() + 1 && year.monthText === "Chọn tháng", year);
    await scrollTo("#db-report", 8);
    await shot("dash-4-year");

    // Bảng thay biểu đồ
    await js(`document.querySelector('#db-view-seg [data-view="table"]').click(); true`);
    const table = await js(`({ rows: document.querySelectorAll('#db-series-table tbody tr').length, chartHidden: document.getElementById('db-chart-box').hidden,
      tableHidden: document.getElementById('db-series-table').hidden, foot: document.querySelector('#db-series-table tfoot')?.textContent.replace(/\\s+/g, ' ') })`);
    check("Chuyển sang dạng Bảng", table.rows > 0 && table.chartHidden && !table.tableHidden, table);
    await shot("dash-5-table");
    await js(`document.querySelector('#db-view-seg [data-view="chart"]').click(); document.querySelector('#db-presets [data-preset="month"]').click(); true`);
    await waitFor(`!document.getElementById('db-page').classList.contains('is-loading') && document.querySelector('#db-presets .active')?.dataset.preset === 'month'`);
    await sleep(400);

    // In báo cáo: chặn hộp thoại in, lấy HTML
    await js(`(() => {
      window.__printed = null;
      new MutationObserver((list, obs) => {
        for (const m of list) for (const n of m.addedNodes) if (n.tagName === 'IFRAME') {
          n.contentWindow.print = () => { window.__printed = n.contentWindow.document.documentElement.outerHTML; };
          obs.disconnect();
        }
      }).observe(document.body, { childList: true });
      document.getElementById('db-btn-print').click(); return true; })()`);
    const printed = await waitFor(`!!window.__printed`, 8000);
    const html = printed ? await js(`window.__printed`) : "";
    fs.writeFileSync(path.join(OUT, "print.html"), html);
    check("In báo cáo: có tiêu đề, tên cửa hàng, ảnh biểu đồ, các bảng",
      /BÁO CÁO KINH DOANH/.test(html) && /MÁY TÍNH QUỐC VƯỢNG/.test(html) && /<img class="chart" src="data:image\/png/.test(html) && (html.match(/<table/g) || []).length >= 6,
      html.slice(0, 200));

    // Thẻ "Cần chú ý" -> mở đúng trang + bộ lọc
    await js(`document.querySelector('#db-stock-card [data-go="stock"]').click(); true`);
    await waitFor(`document.getElementById('page-inventory').classList.contains('active') && document.querySelectorAll('#inventory-tbody tr').length > 0 && !document.querySelector('#inventory-tbody .empty-state')`);
    await sleep(300);
    const inv = await js(`({ sel: document.getElementById('inv-filter-stock').value, opt: document.querySelector('#inv-filter-stock option[value="low"]').textContent,
      rows: document.querySelectorAll('#inventory-tbody tr').length, title: document.getElementById('header-title').textContent })`);
    check("Sắp hết hàng -> trang Kho, lọc 'Sắp hết'", inv.sel === "low" && inv.opt === "Sắp hết (tồn ≤ 3)" && String(inv.rows) === cmp.stockWant, { ...inv, want: cmp.stockWant });
    await shot("inv-low-filter");
    await js(`(() => { const s = document.getElementById('inv-filter-stock'); s.value = ''; s.dispatchEvent(new Event('change')); return true; })()`);

    await js(`document.querySelector('.menu-item[data-target="page-dashboard"]').click(); true`);
    await waitFor(`document.getElementById('page-dashboard').classList.contains('active') && !document.getElementById('db-page').classList.contains('is-loading')`);
    await js(`document.querySelector('#db-warranty-card [data-go="warranty"]').click(); true`);
    await sleep(500);
    const w = await js(`({ active: document.getElementById('page-warranties').classList.contains('active'), tab: document.querySelector('.wv-tabs .w-tab.active')?.dataset.status })`);
    check("Bảo hành -> trang Bảo hành, tab Quá hẹn", w.active && w.tab === "overdue", w);

    await js(`document.querySelector('.menu-item[data-target="page-dashboard"]').click(); true`);
    await waitFor(`!document.getElementById('db-page').classList.contains('is-loading')`);
    await js(`document.querySelector('#db-debt-card [data-go="debt"]').click(); true`);
    await sleep(500);
    const c = await js(`({ active: document.getElementById('page-customers').classList.contains('active'),
      tab: document.querySelector('#page-customers .tab-btn.active')?.dataset.type })`);
    check("Khách nợ -> trang Khách hàng, tab Đang nợ", c.active && c.tab === "debt", c);

    // ================= CÀI ĐẶT =================
    await js(`document.querySelector('.menu-item[data-target="page-settings"]').click(); true`);
    await waitFor(`document.getElementById('page-settings').classList.contains('active') && /lưu/.test(document.getElementById('set-message').textContent)`);
    await scrollTo(null, 0);
    const s0 = await js(`({ name: document.getElementById('set-name').value,
      low: document.getElementById('set-low-stock').value, msg: document.getElementById('set-message').textContent.trim(),
      saveDisabled: document.getElementById('btn-save-settings').disabled, server: !document.getElementById('server-conn-box').hidden,
      auth: document.getElementById('server-auth-info').textContent.includes('TEST-KEY-1234'),
      prevName: document.getElementById('prev-name').textContent, paper: document.querySelector('input[name="paper_size"]:checked')?.value,
      papers: [...document.querySelectorAll('input[name="paper_size"]')].map((r) => r.value).join(','),
      bank: !!document.querySelector('#st-sec-bank, #set-bank-id, #qv-vietqr-img') || [...document.querySelectorAll('#st-nav a')].some((a) => /Chuyển khoản/.test(a.textContent)),
      wSample: document.getElementById('st-sample-warranty').textContent })`);
    check("Cài đặt: nạp đúng dữ liệu, khổ mặc định A5, chưa có gì để lưu",
      s0.name === "MÁY TÍNH QUỐC VƯỢNG" && s0.low === "3" && s0.saveDisabled && s0.prevName === "MÁY TÍNH QUỐC VƯỢNG" && s0.paper === "A5", s0);
    check("Cài đặt: đã bỏ mục Chuyển khoản; khổ giấy chỉ A5 / A4; mã BH mẫu đúng dạng máy chủ tạo",
      !s0.bank && s0.papers === "A5,A4" && /^BH\d{6}-4821$/.test(s0.wSample), s0);
    check("Cài đặt: hiện mục Kết nối máy chủ + mã của máy chủ", s0.server && s0.auth, s0);
    await shot("set-1-top");
    await waitFor(`document.querySelector('#st-receipt .rcp-logo').complete`, 5000);
    const rc = await js(`(() => { const r = document.getElementById('st-receipt'); const logo = r.querySelector('.rcp-logo');
      const L = logo.getBoundingClientRect(), I = r.querySelector('.rcp-info').getBoundingClientRect();
      return { logo: logo.naturalWidth > 0, logoLeft: L.right <= I.left + 1 && L.top < I.bottom && L.bottom > I.top,
        heads: [...r.querySelectorAll('.rcp-table thead th')].map((t) => t.textContent.trim()).join('|'),
        bh: [...r.querySelectorAll('.rcp-table tbody tr')].map((tr) => tr.lastElementChild.textContent.trim()),
        bhInName: [...r.querySelectorAll('.rcp-table tbody td:first-child')].some((td) => /BH/.test(td.textContent)),
        bank: /Chuyển khoản/.test(r.textContent) || !!r.querySelector('img[alt="QR"]') }; })()`);
    check("Xem trước phiếu: có logo bên trái, cột BH sau Thành tiền, không có ô Chuyển khoản",
      rc.logo && rc.logoLeft && rc.heads === "Sản phẩm|SL|Thành tiền|BH" && rc.bh.every((t) => /Tháng$/.test(t)) && !rc.bhInName && !rc.bank, rc);

    // Sửa -> có thay đổi chưa lưu -> hoàn tác
    const type = (id, v, ev = "input") =>
      js(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(v)};
        el.dispatchEvent(new Event(${JSON.stringify(ev)}, { bubbles: true })); return el.value; })()`);
    await type("set-name", "MÁY TÍNH QUỐC VƯỢNG PC");
    const d1 = await js(`({ dirty: document.getElementById('st-savebar').classList.contains('is-dirty'), msg: document.getElementById('set-message').textContent.trim(),
      save: !document.getElementById('btn-save-settings').disabled, undo: !document.getElementById('btn-undo-settings').hidden, prev: document.getElementById('prev-name').textContent })`);
    check("Sửa tên: báo 1 mục chưa lưu, xem trước đổi theo", d1.dirty && d1.save && d1.undo && /1 mục/.test(d1.msg) && d1.prev === "MÁY TÍNH QUỐC VƯỢNG PC", d1);
    await js(`document.getElementById('btn-undo-settings').click(); true`);
    const d2 = await js(`({ name: document.getElementById('set-name').value, dirty: document.getElementById('st-savebar').classList.contains('is-dirty') })`);
    check("Hoàn tác trả về giá trị đã lưu", d2.name === "MÁY TÍNH QUỐC VƯỢNG" && !d2.dirty, d2);

    // Nhập sai -> chặn lưu
    await type("set-name", "QUỐC VƯỢNG COMPUTER");
    await type("set-low-stock", "2000");
    await js(`document.getElementById('btn-save-settings').click(); true`);
    await sleep(300);
    const bad = await js(`({ err: document.querySelector('[data-err-for="set-low-stock"]').textContent, msg: document.getElementById('set-message').textContent.trim(),
      invalid: document.getElementById('set-low-stock').classList.contains('is-invalid') })`);
    check("Số tồn kho 2000 -> báo lỗi tại ô, không lưu", bad.invalid && /0 đến 1000/.test(bad.err) && /chưa hợp lệ/.test(bad.msg), bad);
    await scrollTo("#st-sec-print", 60);
    await shot("set-2-error");

    // Sửa đúng + các ô tự chuẩn hóa; chọn A4, nhập MST + lời cảm ơn
    await type("set-low-stock", "4");
    await js(`document.querySelector('.st-stepper [data-step="1"]').click(); true`);
    const prefix = await type("set-prefix-order", "hđ-1");
    await js(`document.querySelector('input[name="paper_size"][value="A4"]').closest('label').click(); true`);
    await type("set-tax-code", "0601234567");
    await type("set-footer-note", "Cảm ơn quý khách đã tin tưởng Quốc Vượng PC!");
    const norm = await js(`({ low: document.getElementById('set-low-stock').value, paper: document.getElementById('st-receipt').dataset.paper,
      badge: document.getElementById('prev-paper-badge').textContent, sample: document.getElementById('prev-code-sample').textContent,
      tax: document.getElementById('prev-tax').hidden ? '' : document.getElementById('prev-tax').textContent,
      thanks: document.getElementById('prev-thanks').hidden ? '' : document.getElementById('prev-thanks').textContent,
      err: document.querySelector('[data-err-for="set-low-stock"]').textContent, msg: document.getElementById('set-message').textContent.trim() })`);
    check("Ô tự chuẩn hóa: tiền tố 'hđ-1' -> HD1, nút + tăng số", prefix === "HD1" && norm.low === "5" && norm.err === "", { prefix, ...norm });
    check("Xem trước: khổ A4, mã HD1-000128, MST, lời cảm ơn",
      norm.paper === "A4" && norm.badge === "Khổ A4" && norm.sample === "HD1-000128" && norm.tax === "MST: 0601234567"
        && norm.thanks === "Cảm ơn quý khách đã tin tưởng Quốc Vượng PC!", norm);
    await scrollTo("#st-sec-print", 60);
    await shot("set-3-dirty");

    // Ctrl+S
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })); true`);
    const saved = await waitFor(`/Đã lưu lúc/.test(document.getElementById('set-message').textContent)`, 8000);
    const s1 = await js(`({ msg: document.getElementById('set-message').textContent.trim(), dirty: document.getElementById('st-savebar').classList.contains('is-dirty'),
      save: document.getElementById('btn-save-settings').disabled })`);
    check("Ctrl+S lưu cấu hình", saved && !s1.dirty && s1.save, s1);

    // Tải lại khi đang sửa -> hỏi xác nhận
    await type("set-slogan", "Đang sửa dở");
    await js(`document.getElementById('btn-reload-settings').click(); true`);
    const asked = await waitFor(`!!document.querySelector('.qv-confirm-overlay')`, 3000);
    await shot("set-4-confirm");
    await js(`document.querySelector('.qv-confirm-cancel')?.click(); true`);
    await sleep(300);
    const kept = await js(`document.getElementById('set-slogan').value`);
    check("Tải lại khi còn thay đổi -> hỏi trước, bấm Ở lại thì giữ nguyên", asked && kept === "Đang sửa dở", { asked, kept });
    await js(`document.getElementById('btn-undo-settings').click(); true`);

    // Bấm mục trên thanh điều hướng
    await js(`document.querySelector('#st-nav a[href="#st-sec-stock"]').click(); true`);
    await sleep(900);
    const nav = await js(`({ active: document.querySelector('#st-nav a.active')?.getAttribute('href'),
      top: Math.round(document.getElementById('st-sec-stock').getBoundingClientRect().top - document.querySelector('.content-wrapper').getBoundingClientRect().top) })`);
    check("Thanh mục: bấm 'Kho hàng' cuộn tới đúng mục", nav.active === "#st-sec-stock" && nav.top >= 0 && nav.top < 200, nav);
    await shot("set-5-bottom");
    await sleep(1200);
    await scrollTo("#st-sec-contact", 60);
    await sleep(400);
    const spy = await js(`document.querySelector("#st-nav a.active")?.getAttribute("href")`);
    check("Thanh mục: tự sáng mục đang xem khi cuộn tay", spy === "#st-sec-contact", spy);

    // ================= IN PHIẾU THẬT (theo cấu hình vừa lưu: HD1, A4, MST, lời cảm ơn) =================
    // Chặn hộp thoại in, lấy HTML gửi ra máy in
    const capturePrint = async (trigger) => {
      await js(`(async () => {
        window.__printed = null;
        new MutationObserver((list, obs) => {
          for (const m of list) for (const n of m.addedNodes) if (n.tagName === 'IFRAME') {
            n.contentWindow.print = () => { window.__printed = n.contentWindow.document.documentElement.outerHTML; };
            obs.disconnect();
          }
        }).observe(document.body, { childList: true });
        ${trigger}
        return true; })()`);
      return (await waitFor(`!!window.__printed`, 8000)) ? js(`window.__printed`) : "";
    };
    // In ra PDF đúng khổ giấy của phiếu (logo lấy từ thư mục src như trong app), trả về số trang
    const pdfPages = async (html, name) => {
      const base = require("url").pathToFileURL(SRC + path.sep).href;
      const file = path.join(OUT, `${name}.html`);
      fs.writeFileSync(file, html.replace("<head>", `<head><base href="${base}">`));
      const pw = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { contextIsolation: true } });
      await pw.loadFile(file);
      await sleep(700);
      const pdf = await pw.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
      fs.writeFileSync(path.join(OUT, `${name}.pdf`), pdf);
      pw.destroy();
      return (pdf.toString("latin1").match(/\/Type\s*\/Page(?!s)/g) || []).length;
    };

    // Hóa đơn: số in trên phiếu theo tiền tố, slogan / MST / lời cảm ơn, đúng khổ giấy, vừa trang
    const mkInvoice = (items, extra = {}) => {
      const sub = items.reduce((s, it) => s + it.qty * it.price, 0);
      return {
        mode: "reprint", invoiceId: 12, createdAt: new Date().toISOString(), items,
        totals: { subTotal: sub, discount: 0, vatAmount: 0, finalTotal: sub, paymentMethod: "Tiền mặt", note: "", ...(extra.totals || {}) },
        customer: { cusName: "Nguyễn Văn An", cusPhone: "0901234567", cusAddress: "12 Trần Hưng Đạo, P. Bà Triệu, TP Nam Định" },
        debt: extra.debt || {},
      };
    };
    const TYPICAL = mkInvoice([
      { name: "CPU Intel Core i5-12400F", serial_note: "BX8071512400F-U3K21", qty: 1, price: 2750000, warranty: "36 Tháng" },
      { name: "RAM Kingston Fury Beast 16GB DDR4 3200MHz", serial_note: "KF432C16BB/16-001", qty: 1, price: 950000, warranty: "36 Tháng" },
      { name: "SSD Samsung 980 500GB NVMe", serial_note: "", qty: 1, price: 1150000, warranty: "60 Tháng" },
    ], { totals: { discount: 50000, finalTotal: 4800000 } });
    const BIG = mkInvoice([
      { name: "CPU Intel Core i5-12400F (2.5GHz turbo 4.4GHz, 6 nhân 12 luồng)", serial_note: "BX8071512400F-U3K21", qty: 1, price: 2750000, warranty: "36 Tháng" },
      { name: "Mainboard ASUS PRIME B760M-A WIFI D4", serial_note: "R7M0KC123456", qty: 1, price: 3190000, warranty: "36 Tháng" },
      { name: "RAM Kingston Fury Beast 16GB DDR4 3200MHz", serial_note: "KF432C16BB/16-001, KF432C16BB/16-002", qty: 2, price: 950000, warranty: "36 Tháng" },
      { name: "SSD Samsung 980 500GB NVMe PCIe Gen 3.0", serial_note: "S64DNX0T123456", qty: 1, price: 1150000, warranty: "60 Tháng" },
      { name: "Nguồn Corsair CV650 650W 80 Plus Bronze", serial_note: "", qty: 1, price: 1290000, warranty: "36 Tháng" },
      { name: "Vỏ case Xigmatek NYX 3F (kèm 3 fan RGB)", serial_note: "", qty: 1, price: 690000, warranty: "12 Tháng" },
    ], {
      totals: { discount: 200000, vatAmount: 161550, finalTotal: 10931550, paymentMethod: "Chuyển khoản", note: "Giao lắp tận nơi, cài Win bản quyền" },
      debt: { paid: 7931550, debt: 3000000, previousDebt: 1200000 },
    });
    const printInvoice = (inv) => capturePrint(`const m = await import('./js/invoice.js'); await m.openInvoiceModal(${JSON.stringify(inv)});
      document.getElementById('btn-print-invoice').click();`);
    const closeInvoice = () => js(`document.getElementById('btn-close-invoice')?.click(); true`);

    // Khổ A4 (vừa chọn và lưu ở trên)
    const a4 = await printInvoice(TYPICAL);
    const a4Ui = await js(`({ no: document.getElementById('inv-no').textContent, btn: document.getElementById('btn-print-invoice').textContent.trim(),
      badge: document.getElementById('inv-status').textContent.trim() })`);
    await shot("inv-modal-a4");
    await closeInvoice();
    const shown = (id) => new RegExp(`id="${id}"(?![^>]*hidden)`).test(a4);
    check("Hóa đơn in khổ A4: số HD1-000012, slogan, MST, lời cảm ơn, nút ghi (A4)",
      a4.includes("size: A4 portrait") && a4Ui.no === "HD1-000012" && a4Ui.badge.includes("HD1-000012") && /In hóa đơn \(A4\)/.test(a4Ui.btn)
        && shown("inv-store-slogan") && a4.includes("PC Gaming • Đồ họa • Linh kiện")
        && shown("inv-store-tax-line") && a4.includes(">0601234567<")
        && shown("inv-thanks") && a4.includes("Cảm ơn quý khách đã tin tưởng Quốc Vượng PC!"), a4Ui);
    const a4Pages = await pdfPages(a4, "invoice-a4");
    const a4Big = await printInvoice(BIG);
    await closeInvoice();
    const a4BigPages = await pdfPages(a4Big, "invoice-a4-big");
    check("Khổ A4 vừa 1 trang: hóa đơn 3 món, và cả hóa đơn 6 món đủ dòng tổng tiền + nợ", a4Pages === 1 && a4BigPages === 1, { a4Pages, a4BigPages });

    // Khổ A5 (khổ đang dùng)
    await js(`(async () => { const api = await import('./js/api.js'); return api.updateSettings({ paper_size: 'A5' }); })()`);
    const a5 = await printInvoice(TYPICAL);
    const a5Btn = await js(`document.getElementById('btn-print-invoice').textContent.trim()`);
    await closeInvoice();
    check("Hóa đơn in khổ A5 khi chọn A5", a5.includes("size: A5 portrait") && /In hóa đơn \(A5\)/.test(a5Btn) && a5.includes("HD1-000012"), a5Btn);
    const a5Pages = await pdfPages(a5, "invoice-a5");
    const a5Big = await printInvoice(BIG);
    await closeInvoice();
    const a5BigPages = await pdfPages(a5Big, "invoice-a5-big");
    check("Khổ A5: hóa đơn 3 món (slogan, MST, lời cảm ơn, 4 điều khoản) vừa 1 trang; hóa đơn 6 món đủ dòng tổng + nợ thì 2 trang",
      a5Pages === 1 && a5BigPages === 2, { a5Pages, a5BigPages });

    // Số dòng hàng tối đa vừa 1 trang A5: có và không có 3 dòng mới (slogan, MST, lời cảm ơn)
    const stripNew = (h) => h.replace(/<p id="inv-store-slogan"[^>]*>.*?<\/p>|<p id="inv-store-tax-line"[^>]*>.*?<\/p>|<p id="inv-thanks"[^>]*>.*?<\/p>/gs, "");
    const cap = { now: 0, before: 0 };
    for (let n = 4; n <= 16; n++) {
      if (cap.now && cap.before && cap.now < n - 1 && cap.before < n - 1) break;
      const items = Array.from({ length: n }, (_, i) => ({ name: `Linh kiện máy tính mẫu số ${i + 1}`, serial_note: "", qty: 1, price: 500000, warranty: "36 Tháng" }));
      const h = await printInvoice(mkInvoice(items));
      await closeInvoice();
      if ((await pdfPages(h, "cap-now")) === 1) cap.now = n;
      if ((await pdfPages(stripNew(h), "cap-before")) === 1) cap.before = n;
    }
    console.log(`     A5 vừa 1 trang: tối đa ${cap.now} dòng hàng (nếu bỏ slogan / MST / lời cảm ơn: ${cap.before})`);
    check("Khổ A5: thêm slogan + MST + lời cảm ơn chỉ bớt tối đa 2 dòng hàng mỗi trang", cap.now >= 5 && cap.now >= cap.before - 2, cap);

    // Phiếu bảo hành + phiếu thu nợ: slogan, MST, lời cảm ơn; phiếu thu ghi mã hóa đơn như trên phiếu
    const wt = await capturePrint(`const m = await import('./js/warranty/warranty-print.js');
      await m.printWarrantyTicket({ ticket_code: 'BH051226-1234', customer_name: 'Anh Ba', customer_phone: '0901', product_name: 'VGA RTX 3060',
        issue_description: 'Không lên hình', status: 'Mới tiếp nhận', receive_date: new Date().toISOString() });`);
    check("Phiếu bảo hành: có slogan, MST, lời cảm ơn",
      wt.includes('class="slogan">PC Gaming') && wt.includes("MST: 0601234567") && wt.includes('class="thanks">Cảm ơn quý khách'), wt.length);
    const wtPages = await pdfPages(wt, "warranty-ticket");
    const dr = await capturePrint(`const m = await import('./js/pos/pos-debt-pay.js');
      await m.printDebtReceipt({ receipt_code: 'PT000123', created_at: new Date().toISOString(), amount: 500000, debt_before: 1500000, debt_after: 1000000,
        payment_method: 'Tiền mặt', customer: { name: 'Anh Ba', phone: '0901' },
        allocations: [{ invoice_id: 12, amount: 500000, created_at: new Date().toISOString() }] });`);
    check("Phiếu thu nợ: ghi 'Hóa đơn HD1-000012', có slogan, MST, lời cảm ơn",
      dr.includes("Hóa đơn HD1-000012") && dr.includes('class="slogan">PC Gaming') && dr.includes("MST: 0601234567") && dr.includes('class="thanks">Cảm ơn quý khách'), dr.length);
    const drPages = await pdfPages(dr, "debt-receipt");
    check("Phiếu bảo hành, phiếu thu nợ vừa 1 trang A5", wtPages === 1 && drPages === 1, { wtPages, drPages });

    // Mã phiếu bảo hành theo tiền tố mới; tìm theo mã in trên hóa đơn
    const codes = await js(`(async () => {
      const api = await import('./js/api.js');
      await api.updateSettings({ prefix_warranty: 'BHQV' });
      const w = await api.createWarranty({ customer_name: 'Khách test', customer_phone: '0909000111', product_name: 'SSD 512GB' });
      const ids = (rows) => [...new Set(rows.map((x) => x.invoice_id))].join(',');
      return {
        ticket: w.ticket_code,
        byCode: ids(await api.lookupWarranty('HD1-000012')),
        byOldPrefix: ids(await api.lookupWarranty('hd-000012')),
        byNumber: (await api.lookupWarranty('12')).some((x) => x.invoice_id === 12),
        history: ids(await api.fetchInvoices({ keyword: 'HD1-000012' })),
        historyNum: (await api.fetchInvoices({ keyword: '12' })).some((r) => r.invoice_id === 12),
      };
    })()`);
    check("Phiếu bảo hành mới dùng tiền tố ở Cài đặt (BHQV + ngày + số)", /^BHQV\d{6}-\d{4}$/.test(codes.ticket), codes);
    check("Tra cứu bảo hành theo mã in trên hóa đơn: HD1-000012, HD-000012, 12", codes.byCode === "12" && codes.byOldPrefix === "12" && codes.byNumber, codes);
    check("Lịch sử hóa đơn: gõ HD1-000012 ra đúng hóa đơn 12, gõ 12 vẫn ra", codes.history === "12" && codes.historyNum, codes);

    // Dashboard nhận mức cảnh báo mới (5)
    await js(`document.querySelector('.menu-item[data-target="page-dashboard"]').click(); true`);
    await waitFor(`/Tồn ≤ 5/.test(document.getElementById('db-stock-card').textContent)`, 8000);
    const dash5 = await js(`({ t: document.querySelector('#db-stock-card .db-alert-title small').textContent,
      opt: document.querySelector('#inv-filter-stock option[value="low"]').textContent })`);
    check("Dashboard + bộ lọc Kho dùng mức cảnh báo mới (5)", dash5.t.startsWith("Tồn ≤ 5") && dash5.opt === "Sắp hết (tồn ≤ 5)", dash5);

    // Màn hình nhỏ hơn
    win.setSize(1280, 760);
    await sleep(600);
    await scrollTo(null, 0);
    await shot("dash-6-1280");
    await js(`document.querySelector('.menu-item[data-target="page-settings"]').click(); true`);
    await sleep(500);
    await scrollTo(null, 0);
    await shot("set-6-1280");

    // Ảnh bản in
    if (html) {
      const pw = new BrowserWindow({ show: false, width: 820, height: 1160, webPreferences: { contextIsolation: true } });
      await pw.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      await sleep(500);
      fs.writeFileSync(path.join(OUT, "print-preview.png"), (await pw.webContents.capturePage()).toPNG());
      const pdf = await pw.webContents.printToPDF({ pageSize: "A4", printBackground: true });
      fs.writeFileSync(path.join(OUT, "print.pdf"), pdf);
      pw.destroy();
    }
  } catch (e) {
    check("Không lỗi khi chạy test", false, e.stack);
  }

  const relevant = consoleErrors.filter((m) => !/socket\.io|img\.vietqr\.io|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|Autofill|Electron Security Warning|DevTools/i.test(m));
  check("Không có lỗi console (bỏ qua socket.io / ảnh QR mạng)", relevant.length === 0, relevant.slice(0, 8).join("\n     "));
  fs.writeFileSync(path.join(OUT, "console.txt"), consoleErrors.join("\n"));
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} FAIL / ${results.length}` : `\nALL PASS (${results.length})`);
  app.exit(failed ? 1 : 0);
});
