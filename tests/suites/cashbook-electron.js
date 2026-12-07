// Chạy trong Electron (do cashbook-ui-run.js khởi động): mở src/index.html như app thật, nối máy chủ test.
// Xuất Excel được thay bằng bản ghi lại (không ghi file thật).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const API = `http://127.0.0.1:${PORT}`;
const W = 1440;
const H = 900;
app.setPath("userData", path.join(OUT, "userdata-cb"));
app.disableHardwareAcceleration();

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok, info });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info !== "" && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info).slice(0, 900)}` : ""}`);
}
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const D0 = new Date();
const TODAY = ymd(D0);
const YESTERDAY = ymd(new Date(D0.getFullYear(), D0.getMonth(), D0.getDate() - 1));
const TOMORROW = ymd(new Date(D0.getFullYear(), D0.getMonth(), D0.getDate() + 1));
const dmy = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
const code6 = (s) => s.slice(2).replace(/-/g, "");
const C = code6(TODAY);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: W, height: H,
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: true },
  });
  win.webContents.setFrameRate(30);
  const consoleErrors = [];
  let phase = "0-tải trang đầu";
  win.webContents.on("console-message", (e, level, message, line, sourceId) => {
    const lvl = e.level ?? level;
    const msg = String(e.message ?? message);
    if (lvl !== "error" && lvl !== 3) return;
    consoleErrors.push(`{${phase}} ${msg} (${e.sourceId ?? sourceId}:${e.lineNumber ?? line})`);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const S = JSON.stringify;
  const waitFor = async (code, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        if (await js(code)) return true;
      } catch {}
      await sleep(100);
    }
    return false;
  };
  const shot = async (name, w = win) => {
    w.webContents.invalidate();
    await sleep(450);
    const img = await w.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, `${name}.png`), img.toPNG());
  };
  const key = async (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(220);
  };
  const type = async (t) => {
    win.webContents.insertText(t);
    await sleep(150);
  };
  const mouseAt = async (x, y) => {
    win.webContents.sendInputEvent({ type: "mouseMove", x, y });
    win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    await sleep(280);
  };
  const click = async (sel) => {
    const pos = (scroll) => js(`(() => { const el = document.querySelector(${S(sel)}); if (!el) return null; ${scroll ? 'el.scrollIntoView({ block: "center" });' : ""} const r = el.getBoundingClientRect(); const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2); const hit = document.elementFromPoint(x, y); return [x, y, !!hit && (hit === el || el.contains(hit)), hit ? hit.tagName + "." + hit.className : ""]; })()`);
    let p = await pos(true);
    if (!p) throw new Error("không thấy " + sel);
    for (let i = 0; i < 12; i++) {
      win.webContents.invalidate();
      await sleep(70);
      const q = await pos(false);
      if (q && q[0] === p[0] && q[1] === p[1] && q[2]) break;
      p = q && q[2] ? q : await pos(true);
    }
    if (!p[2]) console.log(`  (bấm ${sel} tại ${p[0]},${p[1]} trúng phần tử khác: ${p[3]})`);
    await mouseAt(p[0], p[1]);
  };
  const text = (sel) => js(`(document.querySelector(${S(sel)})?.textContent || "").replace(/\\s+/g, " ").trim()`);
  const val = (sel) => js(`document.querySelector(${S(sel)})?.value ?? null`);
  const count = (sel) => js(`document.querySelectorAll(${S(sel)}).length`);
  const shown = (sel) => js(`(() => { const el = document.querySelector(${S(sel)}); return !!el && !el.hidden && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"; })()`);
  const disabled = (sel) => js(`!!document.querySelector(${S(sel)})?.disabled`);
  const activePage = () => js(`document.querySelector('.page-section.active')?.id`);
  const alertText = () => text("#custom-alert-overlay .alert-message");
  const dismissAlert = () => js(`(() => { const c = document.getElementById("custom-alert-container"); if (c) c.innerHTML = ""; return true; })()`);
  const waitAlert = async (re, timeout = 5000) => {
    const ok = await waitFor(`/${re.source}/.test(document.querySelector("#custom-alert-overlay .alert-message")?.textContent || "")`, timeout);
    const t = await alertText();
    await dismissAlert();
    return { ok, t };
  };
  const confirmOpen = () => waitFor(`!!document.querySelector(".qv-confirm-overlay.show")`, 3000);
  const confirmClick = async (ok) => {
    await click(`.qv-confirm-overlay .qv-confirm-${ok ? "ok" : "cancel"}`);
    await waitFor(`!document.querySelector(".qv-confirm-overlay")`, 2000);
  };
  const api = (p, method = "GET", body, client = "test-runner") =>
    js(`fetch(${S(API + "/api" + p)}, { method: ${S(method)}, headers: { "Content-Type": "application/json", "X-QV-Client": ${S(client)} }${body !== undefined ? `, body: ${S(S(body))}` : ""} }).then((r) => r.json())`);
  const TP = (p, body) => js(`fetch(${S(API + p)}, { method: "POST", headers: { "Content-Type": "application/json" }, body: ${S(S(body))} }).then((r) => r.json())`);
  const modalOpen = (id) => waitFor(`!!document.querySelector(${S(`#${id}.show`)})`, 3000);
  const modalClosed = (id) => waitFor(`document.getElementById(${S(id)}).hidden`, 3000);
  const fillIn = async (sel, v) => {
    await click(sel);
    await js(`(() => { const el = document.querySelector(${S(sel)}); el.select?.(); return true; })()`);
    await type(v);
  };
  const setVal = (sel, v) => js(`(() => { const el = document.querySelector(${S(sel)}); el.value = ${S(v)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  const goMenu = async (target) => {
    await click(`.menu-item[data-target="${target}"]`);
    await waitFor(`document.querySelector(".page-section.active")?.id === ${S(target)}`, 3000);
  };
  // Sổ: các dòng (mới nhất trước), ô số liệu kỳ, số dư 2 quỹ. Chữ trong 1 ô: từng phần cách nhau 1 dấu cách
  // (vd "Khách lẻ HĐ #1 khách chuyển khoản", "Bán hàng tự ghi")
  const CELL = `(td) => [...td.childNodes].map((n) => n.textContent.replace(/\\s+/g, " ").trim()).filter(Boolean).join(" ")`;
  const bookRows = () =>
    js(`[...document.querySelectorAll("#cb-rows tr.cb-row")].map((tr) => ({ id: +tr.dataset.cbId, move: tr.classList.contains("is-move"), c: [...tr.cells].map(${CELL}) }))`);
  const tiles = () => js(`[...document.querySelectorAll("#cb-period .cb-tile")].map((t) => t.querySelector("b").textContent + " | " + t.querySelector("em").textContent)`);
  const bal = () => js(`({ cash: document.getElementById("cb-bal-cash").textContent, bank: document.getElementById("cb-bal-bank").textContent, total: document.getElementById("cb-bal-total").textContent })`);
  const waitBal = (cash, bank, timeout = 6000) =>
    waitFor(`document.getElementById("cb-bal-cash").textContent === ${S(cash)} && document.getElementById("cb-bal-bank").textContent === ${S(bank)}`, timeout);
  const waitRows = (n, timeout = 6000) => waitFor(`document.querySelectorAll("#cb-rows tr.cb-row").length === ${n}`, timeout);
  const rowOf = async (re) => (await bookRows()).find((r) => re.test(r.c.join(" | ")));
  const openRowOf = async (re) => {
    const r = await rowOf(re);
    if (!r) throw new Error("không thấy dòng " + re);
    await click(`#cb-rows tr[data-cb-id="${r.id}"]`);
    await modalOpen("cb-entry-modal");
    await sleep(150);
    return r;
  };
  const pnlLines = () =>
    js(`[...document.querySelectorAll("#cb-pnl .cb-pl")].map((d) => d.querySelector("span").textContent.replace(/\\s+/g, " ").trim() + " = " + d.querySelector("b").textContent.trim())`);
  const tableRows = (id) => js(`[...document.querySelectorAll("#${id} tr")].map((tr) => [...tr.cells].map(${CELL}).filter(Boolean).join(" "))`);

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.clear(); localStorage.setItem('qv_server_url', ${S(API)}); sessionStorage.clear(); sessionStorage.setItem('qv_unlocked', '1'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && el.classList.contains("al-hidden"); })()`, 8000);
    await waitFor(`!!document.getElementById("cb-new-in") && !!document.getElementById("pos-product-list")?.dataset.bound`, 8000);
    await sleep(800);
    // Xuất Excel: ghi lại thay vì lưu file
    await js(`(() => { window.__xlsx = []; XLSX.writeFile = (wb, name) => { const ws = wb.Sheets[wb.SheetNames[0]];
      window.__xlsx.push({ name, sheet: wb.SheetNames[0], rows: XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", blankrows: true }), z: Object.values(ws).filter((c) => c && c.z === "#,##0").length }); }; return true; })()`);

    // ================= 1. Menu + sổ trống =================
    phase = "1-Menu";
    const menu = await js(`(() => { const a = document.querySelector('.menu-item[data-target="page-cashbook"]'); const g = a?.closest(".menu-group");
      return { text: a?.textContent.replace(/\\s+/g, " ").trim(), group: g?.querySelector(".menu-title")?.textContent.trim(), prev: a?.previousElementSibling?.dataset.target,
        title: a?.title || "", ai: document.querySelector('.menu-item[data-target="page-ai"]').title }; })()`);
    check("Menu: 'Sổ quỹ thu chi' trong ĐIỀU HÀNH & THỐNG KÊ, ngay sau Tổng quan", menu.text === "Sổ quỹ thu chi" && menu.group === "ĐIỀU HÀNH & THỐNG KÊ" && menu.prev === "page-dashboard", menu);
    check("Không chiếm phím Alt (Trợ lý AI vẫn Alt+2)", !/Alt/.test(menu.title) && /\(Alt\+2\)$/.test(menu.ai), menu);
    await goMenu("page-cashbook");
    check("Bấm menu -> trang Sổ quỹ thu chi, tiêu đề trên cùng", (await activePage()) === "page-cashbook" && (await text("#header-title")) === "Sổ quỹ thu chi");
    check("Sổ trống: hướng dẫn 'Chưa có thu chi nào', mặc định 'Hôm nay'", (await waitFor(`/Chưa có thu chi nào trong khoảng này/.test(document.getElementById("cb-rows").textContent)`)) && (await text("#cb-presets .active")) === "Hôm nay" && (await val("#cb-from")) === TODAY && (await val("#cb-to")) === TODAY);
    let b = await bal();
    check("Số dư 0 ₫ cả 2 quỹ", b.cash === "0 ₫" && b.bank === "0 ₫" && b.total === "0 ₫", b);
    check(
      "Thẻ quỹ nhắc 'Chưa kiểm quỹ' (màu cảnh báo)",
      /^Chưa kiểm quỹ/.test(await text("#cb-last-cash")) && /^Chưa kiểm quỹ/.test(await text("#cb-last-bank")) && (await count("#cb-funds .is-warn")) === 2,
    );
    await shot("cb-1-empty");

    // ================= 2. Kiểm quỹ lần đầu = số dư đầu =================
    phase = "2-Kiểm quỹ";
    await click('[data-cb-count="CASH"]');
    check("Kiểm quỹ tiền mặt: hộp mở, sổ đang ghi 0 ₫", (await modalOpen("cb-count-modal")) && (await text("#cb-cm-title span")) === "Kiểm quỹ tiền mặt" && (await text("#cb-cm-book")) === "0 ₫" && /két/.test(await text("#cb-cm-label")));
    await sleep(150);
    await click("#cb-cm-save");
    check("Để trống bấm Xác nhận -> nhắc nhập (không có thì nhập 0)", (await text("#cb-cm-err")) === "Nhập số tiền thực tế (không có thì nhập 0)");
    await fillIn('#cb-count-modal [name="actual"]', "5000000");
    check("Gõ 5000000 -> '5.000.000', báo thừa 5.000.000 so với sổ", (await val('#cb-count-modal [name="actual"]')) === "5.000.000" && /Thừa 5\.000\.000 ₫ so với sổ/.test(await text("#cb-cm-diff")) && (await js(`document.getElementById("cb-cm-diff").classList.contains("over")`)));
    await shot("cb-2-count");
    await click("#cb-cm-save");
    let a = await waitAlert(/Tiền mặt: thừa 5\.000\.000 ₫/);
    check("Lưu -> báo đã ghi chênh lệch, số dư mới 5.000.000", a.ok && new RegExp(`PT-${C}-01\\. Số dư mới 5\\.000\\.000 ₫`).test(a.t), a.t);
    check("  ... thẻ tiền mặt 5.000.000 ₫, 'Kiểm lần cuối: giờ ngày'", (await waitBal("5.000.000 ₫", "0 ₫")) && /^Kiểm lần cuối: \d{2}:\d{2} \d{2}\/\d{2}$/.test(await text("#cb-last-cash")), [await bal(), await text("#cb-last-cash")]);
    await click('[data-cb-count="BANK"]');
    await modalOpen("cb-count-modal");
    await sleep(150);
    check("Kiểm quỹ ngân hàng: nhãn 'Số dư tài khoản thực tế'", (await text("#cb-cm-title span")) === "Kiểm quỹ ngân hàng" && /Số dư tài khoản thực tế/.test(await text("#cb-cm-label")));
    await type("0");
    check("Gõ 0 -> giữ '0', báo 'Khớp sổ'", (await val('#cb-count-modal [name="actual"]')) === "0" && (await text("#cb-cm-diff")) === "Khớp sổ");
    await click("#cb-cm-save");
    a = await waitAlert(/Ngân hàng: khớp sổ \(0 ₫\)/);
    check("Lưu -> 'Ngân hàng: khớp sổ (0 ₫)', hết cảnh báo ở 2 thẻ", a.ok && (await waitFor(`document.querySelectorAll("#cb-funds .is-warn").length === 0`, 4000)), a.t);
    check("Sổ: 2 dòng kiểm quỹ; dòng 0 đ ghi 'khớp sổ'", (await waitRows(2)) && /khớp sổ/.test((await bookRows())[0].c.join(" ")), await bookRows());

    // ================= 3. Máy khác bán hàng -> sổ tự cập nhật =================
    phase = "3-Bán hàng";
    const sell = (sku, price, paymentMethod = "Tiền mặt") =>
      api("/checkout", "POST", { customer: {}, cart: [{ sku, name: sku, qty: 1, price, warranty: "" }], totals: { subTotal: price, discount: 0, vatAmount: 0, finalTotal: price, paymentMethod } }, "may-khac");
    const inv1 = (await sell("CPU-001", 3000000)).invoiceId;
    check("Máy khác bán tiền mặt 3.000.000 -> tự hiện, tiền mặt 8.000.000", (await waitBal("8.000.000 ₫", "0 ₫")) && (await waitRows(3)), await bal());
    let r = (await bookRows())[0];
    check(
      "  ... dòng: Bán hàng + nhãn 'tự ghi', Khách lẻ, HĐ #, quỹ Tiền mặt, cột Thu",
      /Bán hàng/.test(r.c[2]) && /tự ghi/.test(r.c[2]) && /Khách lẻ/.test(r.c[3]) && r.c[3].includes(`HĐ #${inv1}`) && /Tiền mặt/.test(r.c[4]) && r.c[5] === "3.000.000" && r.c[6] === "" && r.c[7] === "8.000.000",
      r,
    );
    const inv2 = (await sell("RAM-001", 900000, "Chuyển khoản NH (QR)")).invoiceId;
    check("Bán chuyển khoản QR 900.000 -> vào quỹ ngân hàng, tồn quỹ chạy 8.900.000", (await waitBal("8.000.000 ₫", "900.000 ₫")) && (await waitRows(4)) && (await bookRows())[0].c[7] === "8.900.000", await bookRows());
    check("Tổng tiền 8.900.000 ₫", (await bal()).total === "8.900.000 ₫");

    // ================= 4. Phiếu chi / phiếu thu tự nhập =================
    phase = "4-Phiếu chi";
    await click("#cb-new-out");
    await modalOpen("cb-entry-modal");
    await sleep(150);
    check(
      "Phiếu chi: hộp mở, ngày hôm nay, quỹ tiền mặt, tích 'Tính vào lãi lỗ', không có nút Xóa",
      (await text("#cb-em-title span")) === "Phiếu chi" && (await val('#cb-entry-modal [name="date"]')) === TODAY && (await js(`document.querySelector('#cb-em-fund [data-fund="CASH"]').classList.contains("on")`)) &&
        (await js(`document.querySelector('#cb-entry-modal [name="pnl"]').checked`)) && !(await shown("#cb-em-delete")) && (await js(`document.activeElement?.name`)) === "amount",
    );
    check("  ... 12 loại chi gợi ý (Mặt bằng, Tiền điện, Lương...)", (await count("#cb-em-quick [data-cb-cat]")) === 12 && (await count('#cb-em-quick [data-cb-cat="Tiền điện"]')) === 1);
    await click("#cb-em-save");
    check("Lưu khi trống -> 'Nhập số tiền'; ô số tiền có dấu * bắt buộc", (await text("#cb-em-err")) === "Nhập số tiền" && !(await js(`document.querySelector('#cb-entry-modal [name="amount"]').closest("label").querySelector("em").hidden`)));
    await fillIn('#cb-entry-modal [name="amount"]', "1200000");
    check("Gõ 1200000 -> '1.200.000'", (await val('#cb-entry-modal [name="amount"]')) === "1.200.000");
    await click("#cb-em-save");
    check("Chưa chọn loại -> 'Chọn hoặc nhập loại chi'", (await text("#cb-em-err")) === "Chọn hoặc nhập loại chi");
    await click('#cb-em-quick [data-cb-cat="Tiền điện"]');
    check("Bấm 'Tiền điện' -> điền loại, con trỏ sang Người nhận, hết báo lỗi cũ", (await val('#cb-entry-modal [name="category"]')) === "Tiền điện" && (await js(`document.activeElement?.name`)) === "partner" && (await text("#cb-em-err")) === "");
    await type("Điện lực Ninh Bình");
    await fillIn('#cb-entry-modal [name="note"]', "tiền điện tháng 11");
    await shot("cb-3-entry-modal");
    await click("#cb-em-save");
    a = await waitAlert(/Đã ghi phiếu chi/);
    check("Lưu -> 'Đã ghi phiếu chi PC-ngày-01: 1.200.000 ₫', đóng hộp", a.ok && a.t === `Đã ghi phiếu chi PC-${C}-01: 1.200.000 ₫` && (await modalClosed("cb-entry-modal")), a.t);
    check("  ... tiền mặt 6.800.000, dòng mới có người nhận + ghi chú", (await waitBal("6.800.000 ₫", "900.000 ₫")) && (await waitRows(5)), await bal());
    r = (await bookRows())[0];
    check("  ... nội dung dòng", r.c[1] === `PC-${C}-01` && r.c[2] === "Tiền điện" && /Điện lực Ninh Bình/.test(r.c[3]) && /tiền điện tháng 11/.test(r.c[3]) && r.c[6] === "1.200.000" && r.c[7] === "7.700.000", r);

    await click("#cb-new-out");
    await modalOpen("cb-entry-modal");
    await sleep(150);
    await type("500000");
    await click('#cb-em-quick [data-cb-cat="Chủ rút tiền"]');
    check("Loại 'Chủ rút tiền' -> tự bỏ tích 'Tính vào lãi lỗ'", !(await js(`document.querySelector('#cb-entry-modal [name="pnl"]').checked`)));
    await click("#cb-em-save");
    a = await waitAlert(/Đã ghi phiếu chi PC-/);
    check("Lưu phiếu rút tiền -> dòng có nhãn 'ngoài lãi lỗ', tiền mặt 6.300.000", a.ok && (await waitBal("6.300.000 ₫", "900.000 ₫")) && /ngoài lãi lỗ/.test((await bookRows())[0].c[2]), [a.t, (await bookRows())[0]]);

    phase = "4-Phiếu thu";
    await click("#cb-new-in");
    await modalOpen("cb-entry-modal");
    await sleep(150);
    check(
      "Phiếu thu: tiêu đề, nhãn 'Loại thu' / 'Người nộp', 2 gợi ý",
      (await text("#cb-em-title span")) === "Phiếu thu" && /^Loại thu/.test(await text("#cb-em-cat-label")) && (await text("#cb-em-partner-label")) === "Người nộp" && (await count("#cb-em-quick [data-cb-cat]")) === 2 && (await js(`document.querySelector("#cb-entry-modal form").classList.contains("is-in")`)),
    );
    await type("100000");
    await click('#cb-em-fund [data-fund="BANK"]');
    await click('#cb-em-quick [data-cb-cat="Thu khác"]');
    await fillIn('#cb-entry-modal [name="note"]', "bán thùng carton cũ");
    await click("#cb-em-save");
    a = await waitAlert(/Đã ghi phiếu thu/);
    check("Phiếu thu 100.000 vào ngân hàng -> ngân hàng 1.000.000", a.ok && /^Đã ghi phiếu thu PT-\d{6}-\d{2}: 100\.000 ₫$/.test(a.t) && (await waitBal("6.300.000 ₫", "1.000.000 ₫")), [a.t, await bal()]);

    phase = "4-Phiếu ngày cũ";
    await click("#cb-new-out");
    await modalOpen("cb-entry-modal");
    await sleep(150);
    const quick = await js(`[...document.querySelectorAll("#cb-em-quick [data-cb-cat]")].map((x) => x.dataset.cbCat)`);
    check("Gợi ý: loại đã dùng lên đầu, không trùng", S(quick.slice(0, 2).sort()) === S(["Chủ rút tiền", "Tiền điện"]) && new Set(quick).size === quick.length && quick.length === 12, quick);
    await type("2000000");
    await fillIn('#cb-entry-modal [name="category"]', "Lương nhân viên");
    await fillIn('#cb-entry-modal [name="partner"]', "Chị Hoa");
    await setVal('#cb-entry-modal [name="date"]', TOMORROW);
    await click("#cb-em-save");
    check("Chọn ngày mai -> 'Không ghi phiếu cho ngày chưa tới'", (await text("#cb-em-err")) === "Không ghi phiếu cho ngày chưa tới");
    await setVal('#cb-entry-modal [name="date"]', YESTERDAY);
    await click("#cb-em-save");
    a = await waitAlert(/Đã ghi phiếu chi/);
    check("Phiếu lương ghi ngày hôm qua: mã theo ngày hôm qua", a.ok && a.t === `Đã ghi phiếu chi PC-${code6(YESTERDAY)}-01: 2.000.000 ₫`, a.t);
    check("  ... tiền mặt 4.300.000; sổ 'Hôm nay' không thêm dòng, tồn đầu kỳ −2.000.000", (await waitBal("4.300.000 ₫", "1.000.000 ₫")) && (await waitRows(7)) && /^−2\.000\.000 ₫/.test((await tiles())[0]), await tiles());

    // ================= 5. Sửa phiếu =================
    phase = "5-Sửa phiếu";
    await openRowOf(/Tiền điện/);
    check(
      "Mở phiếu tiền điện: mã, số tiền, loại, người nhận; có nút 'Xóa phiếu'",
      (await text("#cb-em-code")) === `PC-${C}-01` && (await val('#cb-entry-modal [name="amount"]')) === "1.200.000" && (await val('#cb-entry-modal [name="category"]')) === "Tiền điện" &&
        (await val('#cb-entry-modal [name="partner"]')) === "Điện lực Ninh Bình" && (await shown("#cb-em-delete")) && (await text("#cb-em-delete")) === "Xóa phiếu",
    );
    await fillIn('#cb-entry-modal [name="amount"]', "1300000");
    await click("#cb-em-save");
    a = await waitAlert(/Đã lưu/);
    check("Sửa 1.300.000 -> 'Đã lưu PC-ngày-01', tiền mặt 4.200.000", a.ok && a.t === `Đã lưu PC-${C}-01` && (await waitBal("4.200.000 ₫", "1.000.000 ₫")), [a.t, await bal()]);
    check("  ... dòng giữ nguyên mã, số mới", (await rowOf(/Tiền điện/))?.c[6] === "1.300.000", await rowOf(/Tiền điện/));

    phase = "5-Phiếu tự ghi";
    await openRowOf(new RegExp(`Bán hàng.*HĐ #${inv1}\\b`));
    check(
      "Mở dòng bán hàng tự ghi: ghi rõ theo hóa đơn, số tiền / loại / ngày / người nộp khóa, không Xóa",
      (await text("#cb-em-title span")) === "Phiếu thu" && (await shown("#cb-em-auto")) && (await text("#cb-em-auto")).includes(`Phần mềm tự ghi theo hóa đơn bán hàng HĐ #${inv1}`) &&
        (await disabled('#cb-entry-modal [name="amount"]')) && (await disabled('#cb-entry-modal [name="category"]')) && (await disabled('#cb-entry-modal [name="date"]')) &&
        (await disabled('#cb-entry-modal [name="partner"]')) && !(await disabled('#cb-entry-modal [name="note"]')) && !(await shown("#cb-em-delete")) && !(await shown("#cb-em-quick")) && !(await shown("#cb-em-pnl-row")) &&
        !(await disabled('#cb-em-fund [data-fund="BANK"]')) && (await js(`document.querySelector('#cb-entry-modal [name="amount"]').closest("label").querySelector("em").hidden`)),
    );
    await shot("cb-4-auto-entry");
    await click('#cb-em-fund [data-fund="BANK"]');
    await fillIn('#cb-entry-modal [name="note"]', "khách chuyển khoản");
    await click("#cb-em-save");
    a = await waitAlert(/Đã lưu PT-/);
    check("Đổi quỹ sang ngân hàng (khách thật ra chuyển khoản): 3.000.000 chuyển từ tiền mặt sang ngân hàng", a.ok && (await waitBal("1.200.000 ₫", "4.000.000 ₫")), [a.t, await bal()]);
    r = await rowOf(new RegExp(`HĐ #${inv1}\\b`));
    check("  ... dòng: quỹ Ngân hàng, vẫn 'tự ghi', có ghi chú", /Ngân hàng/.test(r.c[4]) && /tự ghi/.test(r.c[2]) && /khách chuyển khoản/.test(r.c[3]), r);

    phase = "5-Hủy sửa";
    await click("#cb-new-out");
    await modalOpen("cb-entry-modal");
    await sleep(150);
    await type("123");
    await key("Escape");
    check("Đã gõ rồi bấm Esc -> hỏi 'Bỏ thay đổi chưa lưu?'", (await confirmOpen()) && /Bỏ thay đổi chưa lưu/.test(await text(".qv-confirm-overlay .qv-confirm-title")));
    await confirmClick(false);
    check("  ... 'Ở lại' -> hộp vẫn mở, còn số đã gõ", (await js(`document.getElementById("cb-entry-modal").classList.contains("show")`)) && (await val('#cb-entry-modal [name="amount"]')) === "123");
    await key("Escape");
    await confirmOpen();
    await confirmClick(true);
    check("  ... 'Bỏ thay đổi' -> đóng, không ghi gì", (await modalClosed("cb-entry-modal")) && (await waitRows(7, 1000)));
    await click("#cb-new-in");
    await modalOpen("cb-entry-modal");
    await sleep(150);
    await key("Escape");
    check("Chưa gõ gì bấm Esc -> đóng luôn, không hỏi", (await modalClosed("cb-entry-modal")) && !(await js(`!!document.querySelector(".qv-confirm-overlay")`)));

    // ================= 6. Chuyển quỹ =================
    phase = "6-Chuyển quỹ";
    const tilesBefore = await tiles();
    await click("#cb-new-transfer");
    await modalOpen("cb-transfer-modal");
    await sleep(150);
    check("Chuyển quỹ: mặc định tiền mặt -> ngân hàng, hiện số đang có", (await js(`document.querySelector('#cb-tm-dir [data-from="CASH"]').classList.contains("on")`)) && (await text("#cb-tm-hint")) === "Tiền mặt sổ đang ghi: 1.200.000 ₫");
    await type("9999999");
    check("Gõ quá số đang có -> nhắc 'lớn hơn số đang có trên sổ'", /lớn hơn số đang có trên sổ/.test(await text("#cb-tm-hint")));
    await fillIn('#cb-transfer-modal [name="amount"]', "1000000");
    await fillIn('#cb-transfer-modal [name="note"]', "nộp tiền cuối ngày");
    check("  ... sửa lại 1.000.000 -> hết nhắc", !/lớn hơn/.test(await text("#cb-tm-hint")));
    await shot("cb-5-transfer");
    await click("#cb-tm-save");
    a = await waitAlert(/Đã chuyển/);
    check("Chuyển 1.000.000 -> 'từ tiền mặt sang ngân hàng'", a.ok && a.t === "Đã chuyển 1.000.000 ₫ từ tiền mặt sang ngân hàng" && (await waitBal("200.000 ₫", "5.000.000 ₫")), [a.t, await bal()]);
    let rows = await bookRows();
    const moves = rows.filter((x) => x.c[2] === "Chuyển quỹ");
    check("  ... 2 dòng 'Chuyển quỹ' (chi tiền mặt, thu ngân hàng), ghi chú có chiều chuyển", (await waitRows(9)) && moves.length === 2 && moves.every((x) => x.move && /Tiền mặt → Ngân hàng: nộp tiền cuối ngày/.test(x.c[3])), moves);
    const tilesAfter = await tiles();
    check("  ... xem cả 2 quỹ: Tổng thu / Tổng chi không tính chuyển quỹ", tilesAfter[1] === tilesBefore[1] && tilesAfter[2] === tilesBefore[2] && /không tính chuyển quỹ/.test(tilesAfter[1]), [tilesBefore, tilesAfter]);
    await openRowOf(/Chuyển quỹ/);
    check(
      "Mở dòng chuyển quỹ: không sửa được (ẩn Lưu, khóa ô), nút 'Xóa lần chuyển'",
      (await text("#cb-em-title span")) === "Chuyển quỹ" && !(await shown("#cb-em-save")) && (await text("#cb-em-delete")) === "Xóa lần chuyển" && (await disabled('#cb-entry-modal [name="note"]')) &&
        (await disabled('#cb-em-fund [data-fund="CASH"]')) && /gồm 2 dòng/.test(await text("#cb-em-auto")),
    );
    await click("#cb-em-delete");
    check("Bấm xóa -> hỏi, ghi rõ xóa cả 2 dòng", (await confirmOpen()) && /Xóa cả 2 dòng của lần chuyển 1\.000\.000 ₫ \(Tiền mặt → Ngân hàng: nộp tiền cuối ngày\)/.test(await text(".qv-confirm-overlay .qv-confirm-message")));
    await confirmClick(true);
    a = await waitAlert(/Đã xóa lần chuyển quỹ/);
    check("  ... xóa -> mất cả 2 dòng, tiền về như cũ", a.ok && (await waitRows(7)) && (await waitBal("1.200.000 ₫", "4.000.000 ₫")) && !(await bookRows()).some((x) => x.c[2] === "Chuyển quỹ"), [a.t, await bal()]);
    await openRowOf(/Kiểm quỹ.*khớp sổ/);
    check("Mở dòng kiểm quỹ: tiêu đề 'Kiểm quỹ', không sửa (chỉ xóa)", (await text("#cb-em-title span")) === "Kiểm quỹ" && !(await shown("#cb-em-save")) && (await text("#cb-em-delete")) === "Xóa phiếu");
    await key("Escape");
    await modalClosed("cb-entry-modal");

    await click("#cb-new-transfer");
    await modalOpen("cb-transfer-modal");
    await click('#cb-tm-dir [data-from="BANK"]');
    check("Đổi chiều: ngân hàng -> tiền mặt, hiện số ngân hàng đang có", (await text("#cb-tm-hint")) === "Ngân hàng sổ đang ghi: 4.000.000 ₫");
    await fillIn('#cb-transfer-modal [name="amount"]', "2000000");
    await click("#cb-tm-save");
    a = await waitAlert(/Đã chuyển/);
    check("Rút 2.000.000 về két -> tiền mặt 3.200.000, ngân hàng 2.000.000", a.ok && a.t === "Đã chuyển 2.000.000 ₫ từ ngân hàng sang tiền mặt" && (await waitBal("3.200.000 ₫", "2.000.000 ₫")), [a.t, await bal()]);

    // ================= 7. Hàng bán hôm qua, hôm nay khách trả (máy khác) =================
    phase = "7-Trả hàng";
    const inv3 = (await sell("VGA-001", 8000000)).invoiceId;
    check("Máy khác bán VGA 8.000.000 tiền mặt -> tiền mặt 11.200.000", await waitBal("11.200.000 ₫", "2.000.000 ₫"), await bal());
    const bd = await TP("/t/backdate", { inv: inv3 });
    check("(dời hóa đơn đó về hôm qua 15:00)", bd.ok && bd.when.startsWith(YESTERDAY), bd);
    const ret = await api("/invoices/return", "POST", { invoiceId: inv3, itemsToReturn: [{ sku: "VGA-001", name: "ASUS Dual RTX 4060 8GB", qty: 1 }] }, "may-khac");
    check("Khách trả VGA hôm nay (máy khác) -> hoàn 8.000.000, tiền mặt 3.200.000", ret.success === true && ret.cash_back === 8000000 && (await waitBal("3.200.000 ₫", "2.000.000 ₫")), [ret, await bal()]);
    r = await rowOf(/Hoàn tiền trả hàng/);
    check(
      "  ... sổ hôm nay: dòng 'Hoàn tiền trả hàng' tự ghi ở cột Chi, theo HĐ; dòng bán (hôm qua) không ở hôm nay",
      !!r && /tự ghi/.test(r.c[2]) && r.c[3].includes(`HĐ #${inv3}`) && /Trả: /.test(r.c[3]) && r.c[6] === "8.000.000" && !(await bookRows()).some((x) => x.c[2].startsWith("Bán hàng") && x.c[3].includes(`HĐ #${inv3}`)),
      await bookRows(),
    );

    // ================= 8. Kiểm quỹ cuối ngày: thiếu tiền =================
    phase = "8-Kiểm cuối ngày";
    await click('[data-cb-count="CASH"]');
    await modalOpen("cb-count-modal");
    await sleep(150);
    check("Sổ đang ghi 3.200.000 ₫", (await text("#cb-cm-book")) === "3.200.000 ₫");
    await type("3150000");
    check("Đếm 3.150.000 -> 'Thiếu 50.000 ₫ so với sổ: ghi giảm quỹ'", /Thiếu 50\.000 ₫ so với sổ: ghi giảm quỹ/.test(await text("#cb-cm-diff")) && (await js(`document.getElementById("cb-cm-diff").classList.contains("short")`)));
    await fillIn('#cb-count-modal [name="note"]', "kiểm cuối ngày");
    await click("#cb-cm-save");
    a = await waitAlert(/Tiền mặt: thiếu 50\.000 ₫/);
    check("Lưu -> báo thiếu, đã ghi phiếu chi chênh lệch, số dư mới 3.150.000", a.ok && new RegExp(`đã ghi PC-${C}-\\d{2}\\. Số dư mới 3\\.150\\.000 ₫$`).test(a.t), a.t);
    check("Số dư cuối: tiền mặt 3.150.000, ngân hàng 2.000.000, tổng 5.150.000", (await waitBal("3.150.000 ₫", "2.000.000 ₫")) && (await bal()).total === "5.150.000 ₫", await bal());

    // ================= 9. Sổ hôm nay: số liệu kỳ + lọc + tìm + Excel =================
    phase = "9-Sổ";
    await waitRows(11);
    rows = await bookRows();
    let t = await tiles();
    check(
      "Hôm nay (2 quỹ): tồn đầu 6.000.000, thu 9.000.000, chi 9.850.000, tồn cuối 5.150.000 'hiện tại'",
      rows.length === 11 && t[0] === `6.000.000 ₫ | đầu ngày ${dmy(TODAY)} · tiền mặt + ngân hàng` && /^9\.000\.000 ₫/.test(t[1]) && /^9\.850\.000 ₫/.test(t[2]) && t[3] === "5.150.000 ₫ | hiện tại",
      t,
    );
    check("  ... dòng mới nhất tồn quỹ 5.150.000; chân bảng '11 dòng'", rows[0].c[7] === "5.150.000" && (await text("#cb-rows-foot")) === "11 dòng", [rows[0], await text("#cb-rows-foot")]);
    const srv = await api(`/cashbook?from=${TODAY}&to=${TODAY}`);
    check("  ... khớp máy chủ (mã + tồn từng dòng)", S(rows.map((x) => x.c[1])) === S(srv.entries.map((x) => x.code)) && rows.every((x, i) => x.c[x.c.length - 1] === srv.entries[i].balance.toLocaleString("vi-VN")), { ui: rows.map((x) => x.c[1] + " " + x.c[x.c.length - 1]), srv: srv.entries.map((x) => x.code + " " + x.balance) });
    await shot("cb-6-book");

    await click('[data-cb-fund="CASH"]');
    check("Lọc 'Tiền mặt': 6 dòng, tồn đầu 6.000.000, thu 7.000.000 (có tiền chuyển về), tồn cuối 3.150.000", (await waitRows(6)) && /^3\.150\.000 ₫/.test((await tiles())[3]) && /^7\.000\.000 ₫ \| Tiền mặt$/.test((await tiles())[1]) && /^6\.000\.000 ₫/.test((await tiles())[0]), await tiles());
    rows = await bookRows();
    check("  ... chỉ dòng tiền mặt, tồn quỹ theo riêng tiền mặt", rows.every((x) => /Tiền mặt/.test(x.c[4])) && rows[0].c[7] === "3.150.000", rows);
    await click("#cb-export");
    const xl = (await js(`window.__xlsx`))[0];
    const head = xl ? xl.rows.findIndex((x) => x[0] === "Ngày" && x[2] === "Mã phiếu") : -1;
    const data = xl ? xl.rows.slice(head + 1).filter((x) => x[2]) : [];
    check(
      "Xuất Excel (lọc tiền mặt): tên file, tiêu đề, tồn đầu kỳ, dòng cũ trước, tồn từng dòng, định dạng số",
      !!xl && xl.name === `So_quy_tien_mat_${TODAY}_${TODAY}.xlsx` && xl.rows[0][0] === "SỔ QUỸ THU CHI: TIỀN MẶT" && xl.rows.some((x) => x[0] === "Tồn đầu kỳ" && x[1] === 6000000) &&
        data.length === 6 && data[0][2] === `PT-${C}-01` && data[0][8] === 5000000 && data[0][10] === 11000000 && data[5][9] === 50000 && data[5][10] === 3150000 && xl.z >= 6 * 2 + 4,
      xl ? { name: xl.name, head, data, z: xl.z } : "không xuất",
    );
    await click('[data-cb-dir="OUT"]');
    check("Thêm lọc 'Chỉ chi': 4 dòng, chân bảng '4 dòng (trên 6) · thu 0 ₫ · chi 9.850.000 ₫'", (await waitRows(4)) && (await text("#cb-rows-foot")) === "4 dòng (trên 6) · thu 0 ₫ · chi 9.850.000 ₫", await text("#cb-rows-foot"));
    await click('[data-cb-dir="ALL"]');
    await click('[data-cb-fund="ALL"]');
    await waitRows(11);
    await click("#cb-q");
    await type("dien luc");
    check("Tìm không dấu 'dien luc' -> đúng dòng Điện lực", (await waitRows(1)) && /Điện lực Ninh Bình/.test((await bookRows())[0].c[3]) && (await text("#cb-rows-foot")).startsWith("1 dòng (trên 11)"), await bookRows());
    await click("#cb-q-clear");
    await waitRows(11);
    await click("#cb-q");
    await type(`#${inv1}`);
    check("Tìm '#số hóa đơn' -> dòng bán của hóa đơn đó", (await waitRows(1)) && (await bookRows())[0].c[3].includes(`HĐ #${inv1}`));
    await click("#cb-q-clear");
    await click("#cb-q");
    await type("khong co dong nay");
    check("Tìm không ra -> 'Không có dòng nào khớp bộ lọc'", await waitFor(`/Không có dòng nào khớp bộ lọc/.test(document.getElementById("cb-rows").textContent)`, 3000));
    await click("#cb-q-clear");
    await waitRows(11);

    await click('[data-cb-preset="yesterday"]');
    check("Hôm qua: 2 dòng (bán VGA lúc 15:00, lương), tồn cuối 6.000.000 'cuối ngày ...'", (await waitRows(2)) && (await tiles())[3] === `6.000.000 ₫ | cuối ngày ${dmy(YESTERDAY)}`, [await bookRows(), await tiles()]);
    await setVal("#cb-from", TOMORROW);
    check("Từ ngày > đến ngày -> 'Chọn khoảng ngày hợp lệ', bỏ chọn nút nhanh", (await waitFor(`/Chọn khoảng ngày hợp lệ/.test(document.getElementById("cb-period").textContent)`, 3000)) && !(await count("#cb-presets .active")));
    await click('[data-cb-preset="today"]');
    await waitRows(11);

    // ================= 10. Lãi lỗ: hàng trả tính vào ngày trả =================
    phase = "10-Lãi lỗ";
    await click('[data-cb-tab="pnl"]');
    check("Tab Lãi lỗ: mặc định 'Tháng này' (khoảng ngày riêng với sổ)", (await waitFor(`!!document.querySelector("#cb-pnl .cb-pl")`, 4000)) && (await text("#cb-presets .active")) === "Tháng này" && (await shown("#cb-view-pnl")) && !(await shown("#cb-view-book")));
    const [mFrom, mTo] = [await val("#cb-from"), await val("#cb-to")];
    const mRep = await api(`/cashbook/report?from=${mFrom}&to=${mTo}`);
    let lines = await pnlLines();
    check("  ... Tháng này khớp máy chủ (lãi/lỗ ròng)", lines[lines.length - 1] === `${mRep.net_profit < 0 ? "Lỗ ròng" : "Lãi ròng"} = ${Math.abs(mRep.net_profit).toLocaleString("vi-VN")} ₫`, { lines, net: mRep.net_profit });
    await click('[data-cb-preset="today"]');
    await waitFor(`document.getElementById("cb-pnl-range").textContent === ${S(dmy(TODAY))}`, 4000);
    await sleep(300);
    lines = await pnlLines();
    const want = [
      "Doanh thu bán hàng2 hóa đơn = 3.900.000 ₫",
      "− Hàng khách trả lại1 lần, tính vào ngày trả = −8.000.000 ₫",
      "Doanh thu thuần = −4.100.000 ₫",
      "− Giá vốn hàng bánhàng trả về kho nhiều hơn hàng bán ra = +3.920.000 ₫",
      "Lãi gộp = −180.000 ₫",
      "− Chi phí cửa hàng1 loại = −1.300.000 ₫",
      "+ Thu nhập khác = +100.000 ₫",
      "Lỗ ròng = 1.380.000 ₫",
    ];
    check("Hôm nay: bán 3.900.000, trả 8.000.000 (hàng bán hôm qua), giá vốn hoàn lại, chi phí, lỗ ròng 1.380.000", S(lines) === S(want), { lines, want });
    check("  ... 'Lỗ ròng' tô đỏ, không có dấu trừ chồng ('−-' / 'Lỗ ròng −')", (await js(`document.querySelector("#cb-pnl .cb-pl.net").classList.contains("is-neg")`)) && !lines.some((x) => /−-|\+-|Lỗ ròng = −/.test(x)), lines);
    check("  ... chi phí theo loại: chỉ 'Tiền điện 1 1.300.000' (rút tiền không phải chi phí)", S(await tableRows("cb-exp")) === S(["Tiền điện 1 1.300.000"]) && (await text("#cb-exp-n")) === "1.300.000 ₫", await tableRows("cb-exp"));
    check(
      "  ... tiền vào / ra theo loại (không tính chuyển quỹ)",
      S(await tableRows("cb-flow-in")) === S(["Kiểm quỹ 2 5.000.000", "Bán hàng 2 3.900.000", "Thu khác 1 100.000"]) &&
        S(await tableRows("cb-flow-out")) === S(["Hoàn tiền trả hàng 1 8.000.000", "Tiền điện 1 1.300.000", "Chủ rút tiền 1 500.000", "Kiểm quỹ 1 50.000"]),
      [await tableRows("cb-flow-in"), await tableRows("cb-flow-out")],
    );
    await shot("cb-7-pnl-today");
    await click('[data-cb-preset="yesterday"]');
    await waitFor(`document.getElementById("cb-pnl-range").textContent === ${S(dmy(YESTERDAY))}`, 4000);
    await sleep(300);
    lines = await pnlLines();
    const wantY = [
      "Doanh thu bán hàng1 hóa đơn = 8.000.000 ₫",
      "Doanh thu thuần = 8.000.000 ₫",
      "− Giá vốn hàng bángiá nhập hàng + chi phí dịch vụ = −7.350.000 ₫",
      "Lãi gộp = 650.000 ₫",
      "− Chi phí cửa hàng1 loại = −2.000.000 ₫",
      "Lỗ ròng = 1.350.000 ₫",
    ];
    check("Hôm qua: doanh thu vẫn 8.000.000 dù hôm nay khách trả (không trừ ngược ngày bán)", S(lines) === S(wantY), { lines, want: wantY });
    check("  ... chi phí hôm qua: Lương nhân viên 2.000.000", S(await tableRows("cb-exp")) === S(["Lương nhân viên 1 2.000.000"]), await tableRows("cb-exp"));
    await shot("cb-8-pnl-yesterday");
    await click('[data-cb-tab="book"]');
    check("Về tab Sổ: vẫn 'Hôm nay' (mỗi tab nhớ khoảng ngày riêng)", (await text("#cb-presets .active")) === "Hôm nay" && (await waitRows(11)));
    await click('[data-cb-tab="pnl"]');
    await goMenu("page-dashboard");
    await goMenu("page-cashbook");
    check("Rời trang rồi mở lại: vẫn ở tab Lãi lỗ, khoảng 'Hôm qua'", (await shown("#cb-view-pnl")) && (await text("#cb-presets .active")) === "Hôm qua" && (await waitFor(`/Lương/.test(document.getElementById("cb-exp").textContent)`, 3000)));
    await click('[data-cb-tab="book"]');

    // ================= 11. Bố cục =================
    phase = "11-Bố cục";
    for (const [w, h] of [[1366, 768], [1100, 800]]) {
      win.setSize(w, h);
      await sleep(500);
      const lay = [];
      for (const tab of ["book", "pnl"]) {
        await click(`[data-cb-tab="${tab}"]`);
        await sleep(400);
        lay.push(await js(`(() => { const wr = document.querySelector(".content-wrapper"); const p = document.querySelector(".cb-page"); return { tab: ${S(tab)}, over: wr.scrollWidth > wr.clientWidth + 1, page: Math.round(p.getBoundingClientRect().right), wr: Math.round(wr.getBoundingClientRect().right) }; })()`));
        await shot(`cb-9-${w}-${tab}`);
      }
      check(`Màn ${w}px: 2 tab không tràn ngang`, lay.every((x) => !x.over && x.page <= x.wr + 1), lay);
    }
    await click('[data-cb-tab="book"]');
    await click("#cb-new-out");
    await modalOpen("cb-entry-modal");
    const box = await js(`(() => { const b = document.querySelector("#cb-entry-modal .cb-modal-box").getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: innerHeight }; })()`);
    check("Màn 1100x800: hộp phiếu chi nằm gọn trong màn", box.top >= 0 && box.bottom <= box.h, box);
    await shot("cb-10-modal-1100");
    await key("Escape");
    await modalClosed("cb-entry-modal");
    win.setSize(W, H);
    await sleep(300);

    const boot = consoleErrors.filter((m) => m.startsWith("{0-"));
    check("Không có lỗi console", consoleErrors.length === boot.length, consoleErrors.filter((m) => !boot.includes(m)).slice(0, 6));
    if (boot.length) console.log("  (lúc tải đầu, trước khi trỏ tới máy chủ test:", boot.length, "lỗi - không tính)");
  } catch (e) {
    check("Lỗi chạy test: " + e.message, false, e.stack);
    try {
      await shot("cb-error");
    } catch {}
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\nGIAO DIỆN: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
