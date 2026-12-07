// Kiểm tra: nhớ trang khi tải lại (6), phím tắt Alt + số (7), bố cục Dashboard mới.
module.exports = async ({ win, js, waitFor, shot, sleep, key, check, activePage, dashReady, scrollY, W }) => {
  // Alt + số theo thứ tự menu, bỏ mục có data-no-key (Sổ quỹ, Kiểm kê kho, Sửa chữa & Dịch vụ); Alt+0 = mục thứ 10, Cài đặt (thứ 11) không có số
  const LABELS = ["Tổng quan (Dashboard)", "Trợ lý AI", "Tin tức & Phân tích", "Kho Linh kiện & Laptop", "Nhập hàng & Thu mua",
    "Bán hàng & Hóa đơn", "Báo giá & Build PC", "Khách hàng", "Bảo hành", "Video (cắt ghép)"];
  const PAGES = ["page-dashboard", "page-ai", "page-news", "page-inventory", "page-purchases", "page-pos", "page-quotes", "page-customers", "page-warranties", "page-video"];

  // ---------- Bố cục Dashboard ----------
  const L = await js(`(() => {
    const r = (sel) => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height), left: Math.round(b.left), w: Math.round(b.width) }; };
    const w = document.querySelector('.content-wrapper');
    const figs = [...document.querySelectorAll('.db-today-figs .db-fig')].map((e) => Math.round(e.getBoundingClientRect().top));
    const tracks = [...document.querySelectorAll('.db-prod-track > i')].map((i) => i.style.width);
    return {
      recent: r('#db-recent-card'), stock: r('#db-stock-card'), warranty: r('#db-warranty-card'), debt: r('#db-debt-card'),
      chart: r('.db-chart-card'), cats: r('.db-cat-card'), canvas: r('#db-chart'), top: r('.db-grid-bottom > .qp-card:first-child'), pl: r('.db-grid-bottom > .qp-card:last-child'),
      figs, notes: ['db-t-revenue-note', 'db-t-profit-note', 'db-t-orders-note', 'db-t-collected-note'].map((id) => document.getElementById(id)?.textContent || ''),
      tracks, overflowX: w.scrollWidth - w.clientWidth, total: w.scrollHeight,
      title: document.getElementById('header-title').textContent.trim(),
      menuText: document.querySelector('.menu-item[data-target="page-dashboard"]').textContent.replace(/\\s+/g, ' ').trim(),
    };
  })()`);
  const wide = W > 1100;
  check("Mở app: tiêu đề trên cùng đúng trang Tổng quan (trước ghi 'Quản lý Kho Linh kiện')", L.title === LABELS[0], L.title);
  check("Ô Hôm nay: 4 ô cùng 1 hàng, có dòng phụ", (wide ? new Set(L.figs).size === 1 : L.figs.length === 4) && L.figs.length === 4 && L.notes.every(Boolean), { figs: L.figs, notes: L.notes });
  if (wide) {
    check("Lưới 2 x 2: hóa đơn mới / sắp hết hàng cùng hàng, cao bằng nhau",
      L.recent.top === L.stock.top && L.recent.h === L.stock.h && L.recent.left < L.stock.left, { recent: L.recent, stock: L.stock });
    check("Lưới 2 x 2: bảo hành / khách nợ cùng hàng, cao bằng nhau, ngay dưới hàng trên",
      L.warranty.top === L.debt.top && L.warranty.h === L.debt.h && L.warranty.top - L.recent.bottom <= 20, { warranty: L.warranty, debt: L.debt });
    check("Biểu đồ và 'theo loại hàng' cao bằng nhau, biểu đồ cao >= 280px",
      L.chart.h === L.cats.h && L.canvas.h >= 280, { chart: L.chart, cats: L.cats, canvas: L.canvas });
    check("Bán chạy và Tóm tắt kỳ cao bằng nhau", L.top.h === L.pl.h, { top: L.top, pl: L.pl });
  }
  check("Bảng bán chạy có thanh doanh số (món đầu dài nhất 100%)", L.tracks.length > 0 && parseFloat(L.tracks[0]) === 100, L.tracks);
  check("Không bị tràn ngang", L.overflowX <= 0, L.overflowX);
  console.log(`     Chiều cao trang Tổng quan (${W}px): ${L.total}px`);

  // Biểu đồ không tự to dần khi đổi cỡ cửa sổ
  const h1 = await js(`document.getElementById('db-chart').getBoundingClientRect().height`);
  win.setSize(W - 120, 900);
  await sleep(700);
  win.setSize(W, Number(process.env.QV_H) || 900);
  await sleep(900);
  const h2 = await js(`document.getElementById('db-chart').getBoundingClientRect().height`);
  await sleep(600);
  const h3 = await js(`document.getElementById('db-chart').getBoundingClientRect().height`);
  check("Biểu đồ giữ chiều cao ổn định sau khi đổi cỡ cửa sổ", Math.abs(h2 - h3) < 1 && Math.abs(h1 - h2) < 2, { h1, h2, h3 });

  // Rê chuột: hiện gợi ý phím, tiêu đề không dính chữ "Alt+"
  const menuKeys = await js(`[...document.querySelectorAll('.sidebar .menu-key')].map((k) => k.textContent).join(',')`);
  const noKey = await js(`['page-cashbook', 'page-stockcount', 'page-services', 'page-settings'].map((t) => { const a = document.querySelector('.menu-item[data-target="' + t + '"]'); return !!a && !a.querySelector('.menu-key') && !a.title; })`);
  check("Menu có ô số 1..9, 0 + chú thích (Alt+N); Sổ quỹ / Kiểm kê / Sửa chữa / Cài đặt không có số; tiêu đề trang không dính số",
    menuKeys === "1,2,3,4,5,6,7,8,9,0" && (await js(`document.querySelector('.menu-item[data-target="page-quotes"]').title`)) === "Báo giá & Build PC (Alt+7)" &&
      noKey.every(Boolean) && L.title === LABELS[0], { menuKeys, noKey });

  // Ô số không đè lên chữ của mục menu (kể cả mục dài nhất)
  const overlap = await js(`(() => {
    const out = [];
    document.querySelectorAll('.sidebar .menu-item[data-target]').forEach((it) => {
      const kEl = it.querySelector('.menu-key');
      if (!kEl) return; // mục không có phím tắt
      const k = kEl.getBoundingClientRect();
      const rg = document.createRange();
      [...it.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).forEach((n) => {
        rg.selectNodeContents(n);
        const t = rg.getBoundingClientRect();
        if (t.right > k.left - 4) out.push(it.dataset.target + ': ' + Math.round(t.right) + ' > ' + Math.round(k.left));
      });
    });
    return out;
  })()`);
  check("Ô số phím tắt không che chữ menu", overlap.length === 0, overlap);

  const mh = await js(`[...document.querySelectorAll('.sidebar .menu-item')].map((e) => Math.round(e.getBoundingClientRect().height))`);
  check("Tên mục menu không bị xuống dòng (các mục cao bằng nhau)", new Set(mh).size === 1 && mh[0] < 50, mh);

  // ---------- (7) Phím tắt ----------
  // Chỉ các trang máy chủ test có API (Trợ lý AI / Tin tức / Video không bật ở nav-run)
  for (const n of [7, 4, 9, 8, 6, 1]) {
    await key(String(n), ["alt"]);
    await sleep(200);
    const [page, menu, title] = await activePage();
    check(`Alt+${n} -> ${LABELS[n - 1]}`, page === PAGES[n - 1] && menu === PAGES[n - 1] && title === LABELS[n - 1], { page, menu, title });
  }
  await key("3", ["alt", "control"]);
  check("Ctrl+Alt+3 -> không chuyển trang", (await activePage())[0] === "page-dashboard");

  // Giữ Alt -> hiện số trên menu, nhả ra thì ẩn
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Alt" });
  await sleep(600);
  const showing = await js(`document.querySelector('.sidebar').classList.contains('show-keys')`);
  await shot(`menu-alt-${W}`);
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Alt" });
  await sleep(250);
  const hidden = !(await js(`document.querySelector('.sidebar').classList.contains('show-keys')`));
  check("Giữ Alt: hiện số trên menu; nhả Alt: ẩn", showing && hidden, { showing, hidden });

  // Đang mở hóa đơn (hộp thoại) -> Alt+2 không chuyển trang
  await js(`document.querySelector('#db-recent .db-inv')?.click(); true`);
  const opened = await waitFor(`!!document.querySelector('#invoice-modal.active, .qp-invoice-modal.active')`, 5000);
  await key("2", ["alt"]);
  const stay = (await activePage())[0];
  await js(`document.getElementById('btn-close-invoice')?.click(); true`);
  await sleep(300);
  check("Đang mở hóa đơn: Alt+2 không chuyển trang", opened && stay === "page-dashboard", { opened, stay });

  // Màn hình khóa (Ctrl+L) -> Alt+5 không chuyển trang; mở khóa xong dùng lại được
  await key("L", ["control"]);
  const locked = await waitFor(`!document.getElementById('app-lock').classList.contains('al-hidden')`, 3000);
  await key("5", ["alt"]);
  const stayLocked = (await activePage())[0];
  await js(`document.getElementById('al-pass').value = '1234'; document.getElementById('al-submit').click(); true`);
  const unlocked = await waitFor(`document.getElementById('app-lock').classList.contains('al-hidden')`, 3000);
  await key("5", ["alt"]);
  check("Khóa app: Alt+5 không chuyển trang; mở khóa xong Alt+5 -> Nhập hàng",
    locked && stayLocked === "page-dashboard" && unlocked && (await activePage())[0] === "page-purchases", { locked, stayLocked, unlocked });

  // ---------- (6) Tải lại vẫn ở trang đang mở ----------
  await key("8", ["alt"]);
  win.webContents.reload();
  await sleep(500);
  await waitFor(`document.readyState === 'complete'`);
  const custOk = await waitFor(`document.querySelectorAll('#page-customers tbody tr').length >= 6`, 15000);
  const [p1, m1, t1] = await activePage();
  check("F5 khi đang ở Khách hàng -> mở lại Khách hàng, có dữ liệu, đúng tiêu đề + mục menu",
    p1 === "page-customers" && m1 === "page-customers" && t1 === "Khách hàng" && custOk, { p1, m1, t1, custOk });
  await shot(`reload-customers-${W}`);

  await js(`document.querySelector('.menu-item[data-target="page-settings"]').click(); true`); // Cài đặt không có phím tắt
  await sleep(300);
  win.webContents.reload();
  await sleep(500);
  await waitFor(`document.readyState === 'complete'`);
  const setOk = await waitFor(`(document.getElementById('set-name')?.value || '') === 'MÁY TÍNH QUỐC VƯỢNG'`, 15000);
  check("F5 khi đang ở Cài đặt -> mở lại Cài đặt, đã nạp cấu hình", (await activePage())[0] === "page-settings" && setOk, { setOk });

  await key("4", ["alt"]);
  win.webContents.reload();
  await sleep(500);
  const invOk = await waitFor(`document.querySelector('#page-inventory.active') && document.querySelectorAll('#page-inventory tbody tr').length >= 5`, 15000);
  check("F5 khi đang ở Kho -> mở lại Kho, có danh sách hàng", invOk);

  // Phiên mới (tắt app mở lại) -> về Tổng quan
  await js(`sessionStorage.removeItem('qv_page'); true`);
  win.webContents.reload();
  await sleep(500);
  await dashReady();
  check("Mở app mới (chưa có trang đã lưu) -> Tổng quan", (await activePage())[0] === "page-dashboard");
};
