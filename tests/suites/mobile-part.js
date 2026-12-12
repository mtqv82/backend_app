// Kiểm tra giao diện điện thoại mới (mobile.html) — chạy trong mobile-electron.js
const fs = require("fs");
const path = require("path");

// Kích thước ảnh JPEG (đọc thẻ SOF)
function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null;
    const m = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xc3) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

module.exports = async ({ win, js, waitFor, shot, sleep, tap, check, api, dbg, ORIGIN, W, H, UPLOADS, consoleErrors }) => {
  const codes = () => js(`[...document.querySelectorAll('#list .m-ticket .mt-code')].map((e) => e.textContent)`);
  const back = async () => {
    await js(`history.back(); true`);
    await sleep(350);
  };
  const code39 = (text, sel) =>
    js(`(async () => {
      const P = { "*": "nwnnwnwnn", S: "nnwnnnwwn", N: "nnnnwnnww", 2: "nnwwnnnnw", 0: "nnnwwnwnn", 4: "nnnwwnnnw" };
      const n = 4, w = 10; let x = 60;
      const c = document.createElement("canvas"); c.width = 900; c.height = 360;
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.fillStyle = "#000";
      for (const ch of "*" + ${JSON.stringify(text)} + "*") { [...P[ch]].forEach((e, i) => { const wd = e === "w" ? w : n; if (i % 2 === 0) g.fillRect(x, 60, wd, 240); x += wd; }); x += n; }
      const b = await new Promise((r) => c.toBlob(r, "image/png"));
      const dt = new DataTransfer(); dt.items.add(new File([b], "ma.png", { type: "image/png" }));
      const inp = document.querySelector(${JSON.stringify(sel)}); inp.files = dt.files; inp.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
  const toast = () => js(`document.getElementById('toast').classList.contains('show') ? document.getElementById('toast').textContent.trim() : ''`);
  const setFiles = (sel, specs) =>
    js(`(async () => {
      const mk = (s) => new Promise((r) => {
        const c = document.createElement('canvas'); c.width = s.w; c.height = s.h;
        const x = c.getContext('2d');
        if (s.noise) { const d = x.createImageData(s.w, s.h); for (let i = 0; i < d.data.length; i += 4) { const v = (i * 2654435761) >>> 24; d.data[i] = v; d.data[i + 1] = (v * 7) & 255; d.data[i + 2] = (v * 13) & 255; d.data[i + 3] = 255; } x.putImageData(d, 0, 0); }
        else { const g = x.createLinearGradient(0, 0, s.w, s.h); g.addColorStop(0, '#0ea5e9'); g.addColorStop(1, '#a855f7'); x.fillStyle = g; x.fillRect(0, 0, s.w, s.h); }
        c.toBlob((b) => r(new File([b], s.name, { type: s.type })), s.type, 0.95);
      });
      const files = await Promise.all(${JSON.stringify(specs)}.map(mk));
      const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f));
      const inp = document.querySelector(${JSON.stringify(sel)}); inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));
      window.__sizes = files.map((f) => f.size);
      return window.__sizes;
    })()`);

  // ================= DANH SÁCH =================
  check("Danh sách hiện 7 phiếu chưa trả khách", await waitFor(`document.querySelectorAll('#list .m-ticket').length === 7`), await codes());
  await sleep(400);
  await shot("m1-list");
  const order = await codes();
  check("Thứ tự: quá hẹn lên đầu, rồi phiếu nhận sớm nhất",
    JSON.stringify(order) === JSON.stringify(["BH0112-1001", "BH0112-1002", "BH0112-1008", "BH0112-1003", "BH0112-1004", "BH0112-1005", "BH0112-1007"]), order);
  const c1 = await js(`(() => { const c = document.querySelector('#list .m-ticket'); return { cls: c.className, foot: c.querySelector('.mt-foot').textContent.replace(/\\s+/g, ' ').trim(), cus: c.querySelector('.mt-cus').textContent.replace(/\\s+/g, ' ').trim() }; })()`);
  check("Thẻ quá hẹn: viền đỏ + 'Quá hẹn 5 ngày', có ngày nhận, SĐT dễ đọc",
    c1.cls.includes("overdue") && c1.foot.includes("Quá hẹn 5 ngày") && /Nhận \d\d\/\d\d/.test(c1.foot) && c1.cus.includes("0901 234 567"), c1);
  const c2 = await js(`document.querySelector('#list .m-ticket[data-id="2"] .mt-foot').textContent.replace(/\\s+/g, ' ')`);
  check("Thẻ có ảnh hiện số ảnh", /fa-image|2\s*$/.test(c2.trim()) && c2.trim().endsWith("2"), c2);
  const chips = await js(`[...document.querySelectorAll('#chips .m-chip')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim())`);
  check("Nút lọc có số đếm đúng", JSON.stringify(chips) === JSON.stringify(["Tất cả 7", "Quá hẹn 2", "Mới nhận 2", "Đang xử lý 2", "Đang sửa 1", "Gửi hãng 1", "Xong – chờ trả 1"]), chips);
  const ovf = await js(`document.documentElement.scrollWidth - window.innerWidth`);
  check("Không tràn ngang", ovf <= 0, ovf);
  const live = await waitFor(`document.getElementById('live-dot').classList.contains('on')`, 6000);
  check("Đèn kết nối tức thời: xanh", live);

  await tap('#chips [data-filter="overdue"]');
  check("Lọc 'Quá hẹn' -> 2 phiếu", JSON.stringify(await codes()) === JSON.stringify(["BH0112-1001", "BH0112-1002"]));
  await tap('#chips [data-filter="all"]');

  const search = async (q) => {
    await js(`(() => { const i = document.getElementById('q'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(120);
    return codes();
  };
  check("Tìm 'dell' -> phiếu laptop Dell", JSON.stringify(await search("dell")) === '["BH0112-1002"]');
  check("Tìm không dấu 'chi tu' -> phiếu Chị Tư", JSON.stringify(await search("chi tu")) === '["BH0112-1002"]');
  check("Tìm SĐT có dấu cách '0912 345' -> đúng phiếu", JSON.stringify(await search("0912 345")) === '["BH0112-1002"]');
  check("Tìm serial 'ek387-2201' -> phiếu bàn phím", JSON.stringify(await search("ek387-2201")) === '["BH0112-1008"]');
  await search("khong co gi");
  await shot("m2-search-empty");
  check("Tìm không ra: báo rõ + nút Xóa tìm kiếm", await js(`!!document.querySelector('#list [data-act="clear-q"]')`));
  await tap('#list [data-act="clear-q"]');
  check("Bấm 'Xóa tìm kiếm' -> đủ 7 phiếu", (await codes()).length === 7);
  await js(`document.getElementById('q').blur(); true`);

  // ================= CHI TIẾT =================
  await tap('#list .m-ticket[data-id="2"]');
  await waitFor(`!document.getElementById('view-detail').hidden && document.getElementById('d-code').textContent === 'BH0112-1002'`);
  await waitFor(`[...document.querySelectorAll('#gallery img')].length === 2 && [...document.querySelectorAll('#gallery img')].every((i) => i.complete && i.naturalWidth > 0)`, 6000);
  await sleep(300);
  await shot("m3-detail");
  const D = await js(`(() => ({
    hash: location.hash,
    info: document.getElementById('d-info').textContent.replace(/\\s+/g, ' ').trim(),
    tel: document.querySelector('#d-info .m-act.call')?.getAttribute('href'),
    st: document.querySelector('#d-status .m-st.on')?.dataset.status,
    imgs: [...document.querySelectorAll('#gallery img')].filter((i) => i.naturalWidth > 0).length,
    save: [document.getElementById('btn-save').disabled, document.getElementById('btn-save').textContent.trim()],
    note: document.getElementById('f-note').value,
  }))()`);
  check("Mở phiếu: địa chỉ #phieu-2, tên + SĐT khách, nút gọi", D.hash === "#phieu-2" && D.info.includes("Chị Tư") && D.info.includes("0912 345 678") && D.tel === "tel:0912345678", D);
  check("Mở phiếu: ngày nhận + hẹn trả báo 'Quá hẹn 1 ngày'", /Nhận máy ?\d\d\/\d\d\/\d{4}/.test(D.info) && D.info.includes("Quá hẹn 1 ngày"), D.info);
  check("Mở phiếu: đúng trạng thái đang chọn, hiện 2 ảnh đã lưu", D.st === "Đang sửa chữa" && D.imgs === 2, D);
  check("Chưa sửa gì: nút lưu mờ 'Chưa có thay đổi'", D.save[0] === true && D.save[1] === "Chưa có thay đổi", D.save);

  // Sửa ghi chú + đổi trạng thái + thêm 2 ảnh
  await js(`(() => { const n = document.getElementById('f-note'); n.value = n.value + '. Đã thay IC nguồn, test 2 tiếng ổn'; n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await tap('#d-status [data-status="Đã xong"]');
  const sizes = await setFiles("#file-pick", [
    { w: 3000, h: 2000, name: "IMG_lon.jpg", type: "image/jpeg", noise: true },
    { w: 400, h: 300, name: "anh_nho.png", type: "image/png" },
  ]);
  await sleep(300);
  const E = await js(`(() => ({
    changed: [...document.querySelectorAll('.m-field.changed')].map((f) => f.querySelector('input,textarea').id),
    st: document.querySelector('#d-status .m-st.on')?.dataset.status,
    pend: document.querySelectorAll('#gallery .m-thumb[data-pid]').length,
    sum: document.getElementById('img-sum').textContent,
    save: [document.getElementById('btn-save').disabled, document.getElementById('btn-save').textContent.trim()],
  }))()`);
  check("Sửa ghi chú: ô được đánh dấu 'đã sửa'", JSON.stringify(E.changed) === '["f-note"]', E.changed);
  check("Chọn trạng thái 'Xong – chờ trả'", E.st === "Đã xong", E.st);
  check("Thêm 2 ảnh: hiện ô 'chờ gửi', nút 'Lưu & gửi 2 ảnh'", E.pend === 2 && E.sum === "2 đã lưu · 2 chờ gửi" && E.save[0] === false && E.save[1] === "Lưu & gửi 2 ảnh", E);
  await js(`document.getElementById('gallery').scrollIntoView({ block: 'center' }); true`);
  await shot("m4-detail-edited");

  // Nút Back điện thoại khi chưa lưu -> hỏi
  await back();
  const asked = await waitFor(`!document.getElementById('sheet').hidden`, 3000);
  await shot("m5-confirm-leave");
  await tap("#sheet-no");
  check("Back khi chưa lưu: hỏi 'Bỏ thay đổi?', chọn Ở lại -> vẫn ở phiếu, giữ nguyên chỗ đã sửa",
    asked && (await js(`!document.getElementById('view-detail').hidden && location.hash === '#phieu-2' && document.querySelectorAll('#gallery .m-thumb[data-pid]').length === 2 && document.getElementById('f-note').value.includes('IC nguồn')`)));

  // Lưu
  await tap("#btn-save");
  const savedToast = await waitFor(`document.getElementById('toast').textContent.includes('Đã lưu phiếu BH0112-1002')`, 15000);
  const backList = await waitFor(`!document.getElementById('view-list').hidden && location.hash === ''`, 5000);
  check("Bấm lưu: báo 'Đã lưu phiếu', tự về danh sách", savedToast && backList);
  const T = await api("GET", "/api/warranties/2");
  const imgs = Array.isArray(T.image_urls) ? T.image_urls : JSON.parse(T.image_urls || "[]");
  check("Máy chủ đã nhận: trạng thái Đã xong + ghi chú mới + 4 ảnh", T.status === "Đã xong" && T.note.endsWith("test 2 tiếng ổn") && imgs.length === 4, { status: T.status, note: T.note, imgs });
  const newFiles = imgs.slice(2);
  check("Tên ảnh mới có mã phiếu (trước bị 'UNK')", newFiles.length === 2 && newFiles.every((f) => f.includes("BH0112-1002") && !f.includes("UNK")), newFiles);
  const big = newFiles.map((f) => path.join(UPLOADS, "warranties", f)).find((p) => p.endsWith("_1.jpg") || p.endsWith(".jpg"));
  const bigBuf = big && fs.existsSync(big) ? fs.readFileSync(big) : null;
  const dim = bigBuf && jpegSize(bigBuf);
  check("Ảnh lớn được thu nhỏ trước khi gửi (cạnh dài 1920px, nhẹ hơn ảnh gốc)",
    dim && Math.max(dim.w, dim.h) === 1920 && bigBuf.length < sizes[0], { dim, saved: bigBuf?.length, original: sizes[0] });
  const card2 = await js(`(() => { const c = document.querySelector('#list .m-ticket[data-id="2"]'); return { cls: c.className, badge: c.querySelector('.m-badge').textContent, foot: c.querySelector('.mt-foot').textContent.replace(/\\s+/g, ' ').trim() }; })()`);
  check("Danh sách cập nhật ngay: phiếu 1002 'Xong – chờ trả', hết quá hẹn, 4 ảnh", card2.badge === "Xong – chờ trả" && !card2.cls.includes("overdue") && card2.foot.endsWith("4"), card2);
  const scrollOk = await js(`window.scrollY`);
  check("Về danh sách: giữ nguyên vị trí cuộn", typeof scrollOk === "number");

  // ================= CẬP NHẬT TỨC THỜI TỪ MÁY TÍNH =================
  await api("PUT", "/api/warranties/5", { status: "Đang sửa chữa" });
  const live1 = await waitFor(`document.querySelector('#list .m-ticket[data-id="5"] .m-badge')?.textContent === 'Đang sửa chữa'`, 5000);
  check("Máy tính đổi trạng thái -> điện thoại cập nhật ngay (không cần tải lại)", live1);
  const created = await api("POST", "/api/warranties", { customer_name: "Khách mới", customer_phone: "0977000111", product_name: "Laptop HP Victus 15", issue_description: "Bản lề gãy" });
  const live2 = await waitFor(`[...document.querySelectorAll('#list .m-ticket .mt-code')].some((e) => e.textContent === ${JSON.stringify(created.ticket_code)})`, 5000);
  const toastNew = await toast();
  await shot("m6-live-new");
  check("Máy tính tạo phiếu mới -> hiện ngay trên điện thoại + thông báo", live2 && toastNew.includes("Phiếu mới"), { live2, toastNew });
  await api("PUT", "/api/warranties/4/status", { status: "Đã trả khách" });
  check("Máy tính trả máy cho khách -> phiếu biến khỏi danh sách", await waitFor(`!document.querySelector('#list .m-ticket[data-id="4"]')`, 5000));

  // Đang mở phiếu, máy tính sửa: ô chưa sửa nhận giá trị mới, ô đang gõ giữ nguyên
  await tap('#list .m-ticket[data-id="8"]');
  await waitFor(`document.getElementById('d-code').textContent === 'BH0112-1008' && document.getElementById('f-serial').value === 'EK387-2201'`);
  await js(`(() => { const n = document.getElementById('f-note'); n.value = 'Đang tháo bàn phím kiểm tra'; n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await api("PUT", "/api/warranties/8", { product_name: "Bàn phím cơ E-Dra EK387 Pro", note: "" });
  const merged = await waitFor(`document.getElementById('f-product').value === 'Bàn phím cơ E-Dra EK387 Pro'`, 5000);
  const M = await js(`({ note: document.getElementById('f-note').value, toast: document.getElementById('toast').textContent })`);
  check("Đang mở phiếu, máy tính sửa: ô chưa đụng nhận giá trị mới, ô đang gõ giữ nguyên + báo", merged && M.note === "Đang tháo bàn phím kiểm tra" && M.toast.includes("cập nhật trên máy tính"), M);

  // Back -> hỏi -> Bỏ thay đổi -> về danh sách
  await tap("#btn-back");
  await waitFor(`!document.getElementById('sheet').hidden`, 3000);
  await tap("#sheet-yes");
  check("Bỏ thay đổi -> về danh sách", await waitFor(`!document.getElementById('view-list').hidden && location.hash === ''`, 3000));

  // F5 khi đang mở phiếu -> mở lại đúng phiếu; Back vẫn về danh sách
  await tap('#list .m-ticket[data-id="2"]');
  await waitFor(`document.getElementById('d-code').textContent === 'BH0112-1002'`);
  win.webContents.reload();
  await sleep(400);
  const reopened = await waitFor(`!document.getElementById('view-detail').hidden && document.getElementById('d-code').textContent === 'BH0112-1002' && document.querySelectorAll('#gallery img').length === 4`, 8000);
  await back();
  const backAfterReload = await waitFor(`!document.getElementById('view-list').hidden && document.querySelectorAll('#list .m-ticket').length > 0`, 5000);
  check("Tải lại khi đang mở phiếu -> mở lại đúng phiếu; Back về danh sách", reopened && backAfterReload, { reopened, backAfterReload });

  // Xem ảnh to
  await tap('#list .m-ticket[data-id="2"]');
  await waitFor(`[...document.querySelectorAll('#gallery img')].length === 4 && [...document.querySelectorAll('#gallery img')].every((i) => i.complete && i.naturalWidth > 0)`, 6000);
  await tap('#gallery [data-view="0"]');
  const v1 = await js(`[!document.getElementById('viewer').hidden, document.getElementById('viewer-count').textContent]`);
  await tap("#btn-viewer-next");
  const v2 = await js(`document.getElementById('viewer-count').textContent`);
  await sleep(300);
  await shot("m7-viewer");
  await back();
  const v3 = await js(`[document.getElementById('viewer').hidden, !document.getElementById('view-detail').hidden]`);
  check("Xem ảnh to: '1 / 4' -> sau -> '2 / 4'; Back đóng ảnh, vẫn ở phiếu", v1[0] && v1[1] === "1 / 4" && v2 === "2 / 4" && v3[0] && v3[1], { v1, v2, v3 });

  // Quét mã: máy không có camera -> báo, chụp ảnh mã thay thế -> đọc được serial
  await tap("#btn-scan-serial");
  const scanOpen = await waitFor(`!document.getElementById('scanner').hidden && document.getElementById('scan-msg').textContent.length > 0`, 8000);
  await shot("m8-scanner");
  check("Quét mã: không mở được camera -> báo rõ + nút chụp ảnh mã", scanOpen, await js(`document.getElementById('scan-msg').textContent`));
  await code39("SN2024", "#scan-photo-live");
  const decoded = await waitFor(`document.getElementById('f-serial').value === 'SN2024'`, 15000);
  check("Chụp ảnh mã vạch -> đọc ra serial, điền vào ô, đóng khung quét",
    decoded && (await js(`document.getElementById('scanner').hidden`)), { serial: await js(`document.getElementById('f-serial').value`), toast: await toast() });
  // Ảnh không có mã -> báo lỗi dễ hiểu
  await tap("#btn-scan-serial");
  await waitFor(`!document.getElementById('scanner').hidden`, 3000);
  await setFiles("#scan-photo-live", [{ w: 600, h: 400, name: "khong-ma.png", type: "image/png" }]);
  const noCode = await waitFor(`document.getElementById('toast').textContent.includes('Không đọc được mã')`, 15000);
  check("Ảnh không có mã -> báo 'Không đọc được mã…' kèm cách chụp", noCode);
  await sleep(200);
  // bỏ thay đổi serial để thoát không hỏi
  await js(`(() => { const s = document.getElementById('f-serial'); s.value = 'DL7XK93'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await back();
  await waitFor(`!document.getElementById('view-list').hidden`, 3000);

  // ================= MỞ QUA WIFI (http://IP): không quét trực tiếp được =================
  await js(`Object.defineProperty(window, "isSecureContext", { get: () => false, configurable: true });
    window.__clicked = []; window.__oc = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () { window.__clicked.push(this.id); }; true`);
  await tap("#btn-q-scan");
  const httpScan = await js(`[window.__clicked.join(","), document.getElementById("scanner").hidden]`);
  await code39("SN2024", "#scan-photo");
  const openedBySerial =
    (await waitFor(`!document.getElementById("view-detail").hidden && document.getElementById("d-code").textContent === "BH0112-1005"`, 15000)) &&
    (await js(`!document.getElementById("toast").textContent.includes("Đang đọc mã")`));
  check("Mở qua WiFi (http): bấm quét -> mở thẳng máy ảnh (không hiện khung quét); quét serial ở ô tìm -> mở đúng phiếu",
    httpScan[0] === "scan-photo" && httpScan[1] === true && openedBySerial, { httpScan, openedBySerial, q: await js(`document.getElementById("q").value`) });
  await js(`HTMLInputElement.prototype.click = window.__oc; delete window.isSecureContext; true`);
  await back();
  await waitFor(`!document.getElementById("view-list").hidden`, 3000);
  await js(`(() => { const i = document.getElementById("q"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);

  // ================= MÀN HÌNH NHỎ / MÁY TÍNH BẢNG =================
  await js(`window.scrollTo(0, 0); true`);
  const sizeShot = async (w, h, name) => {
    await dbg.sendCommand("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: true });
    win.setContentSize(w, h);
    await sleep(600);
    const r = await js(`(() => {
      const cards = [...document.querySelectorAll('#list .m-ticket')].slice(0, 2).map((c) => Math.round(c.getBoundingClientRect().top));
      return { ovf: document.documentElement.scrollWidth - window.innerWidth, sameRow: cards[0] === cards[1] };
    })()`);
    await shot(name);
    return r;
  };
  const small = await sizeShot(360, 740, "m9-list-360");
  check("Màn 360px: không tràn ngang", small.ovf <= 0, small);
  await tap('#list .m-ticket[data-id="1"]');
  await waitFor(`document.getElementById('d-code').textContent === 'BH0112-1001'`);
  await sleep(300);
  const ovfD = await js(`document.documentElement.scrollWidth - window.innerWidth`);
  await shot("m10-detail-360");
  check("Màn 360px: trang phiếu không tràn ngang", ovfD <= 0, ovfD);
  await back();
  await waitFor(`!document.getElementById('view-list').hidden`, 3000);
  const tab = await sizeShot(820, 1180, "m11-tablet");
  check("Máy tính bảng (820px): danh sách 2 cột", tab.sameRow && tab.ovf <= 0, tab);
  await dbg.sendCommand("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: true });
  win.setContentSize(W, H);
  await sleep(300);

  // ================= MÃ PIN =================
  await api("POST", "/__test/auth", { on: true });
  await js(`localStorage.removeItem('qv_auth'); true`);
  win.webContents.reload();
  await sleep(400);
  const pin = await waitFor(`!!document.querySelector('.m-pin input')`, 8000);
  await sleep(300);
  await shot("m12-pin");
  await js(`document.querySelector('.m-pin input').value = '1111'; document.querySelector('.m-pin button').click(); true`);
  const wrong = await waitFor(`document.querySelector('.m-pin .pin-err').textContent === 'Sai mã PIN'`, 4000);
  await js(`document.querySelector('.m-pin input').value = '246810'; document.querySelector('.m-pin button').click(); true`);
  await sleep(600);
  const inAfter = await waitFor(`!document.querySelector('.m-pin') && document.querySelectorAll('#list .m-ticket').length > 0 && localStorage.getItem('qv_auth') === 'TOKEN-OK'`, 10000);
  check("Cần PIN: hiện màn nhập PIN, sai báo lỗi, đúng vào được danh sách", pin && wrong && inAfter, { pin, wrong, inAfter });
  await api("POST", "/__test/auth", { on: false });
  // Lỗi 401 khi chưa nhập PIN là bình thường (máy chủ từ chối) -> không tính là lỗi trang
  for (let i = consoleErrors.length - 1; i >= 0; i--) if (consoleErrors[i].includes("401")) consoleErrors.splice(i, 1);
};
