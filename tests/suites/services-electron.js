// Chạy trong Electron (do services-ui-run.js khởi động): mở src/index.html như app thật, nối máy chủ test.
// In được thay bằng bản ghi lại (không mở hộp thoại in thật).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const API = `http://127.0.0.1:${PORT}`;
const W = 1440;
const H = 900;
app.setPath("userData", path.join(OUT, "userdata-sv"));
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
    if (keyCode === "Return" && !modifiers.length) win.webContents.sendInputEvent({ type: "char", keyCode: String.fromCharCode(13) });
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
  const shown = (sel) => js(`(() => { const el = document.querySelector(${S(sel)}); return !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"; })()`);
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
  const T = (p) => js(`fetch(${S(API + p)}).then((r) => r.json())`);
  const installStubs = () =>
    js(`(() => {
      window.__printed = window.__printed || [];
      if (!window.__appendOrig) {
        window.__appendOrig = document.body.appendChild;
        document.body.appendChild = function (el) {
          const r = window.__appendOrig.call(this, el);
          if (el && el.tagName === "IFRAME") el.contentWindow.print = () => window.__printed.push(el.contentDocument.documentElement.outerHTML);
          return r;
        };
      }
      return true;
    })()`);
  const printedCount = () => js(`(window.__printed || []).length`);
  const lastPrint = () => js(`(window.__printed || [])[(window.__printed || []).length - 1] || ""`);
  const svModal = (id) => `#${id}.show`;
  const modalOpen = (id) => waitFor(`!!document.querySelector(${S(svModal(id))})`, 3000);
  const modalClosed = (id) => waitFor(`document.getElementById(${S(id)}).hidden`, 3000);
  const fillIn = async (sel, v) => {
    await click(sel);
    await js(`(() => { const el = document.querySelector(${S(sel)}); el.select?.(); return true; })()`);
    await type(v);
  };
  const svcRows = () => js(`[...document.querySelectorAll("#sv-services tr[data-sv-service]")].map((tr) => tr.textContent.replace(/\\s+/g, " ").trim())`);
  const repairRows = () =>
    js(`[...document.querySelectorAll("#sv-repairs tr[data-sv-repair]")].map((tr) => ({ id: +tr.dataset.svRepair, late: tr.classList.contains("is-late"), t: tr.textContent.replace(/\\s+/g, " ").trim() }))`);
  const cartRows = () =>
    js(`[...document.querySelectorAll("#pos-cart-body .qp-ci")].map((r) => ({ svc: r.classList.contains("is-svc"), tag: !!r.querySelector(".qp-svc-tag"), name: r.querySelector(".qp-ci-name").textContent.replace(/\\s+/g, " ").trim(),
      price: r.querySelector(".qp-ci-price").value, qty: +r.querySelector(".qp-ci-qty").value, max: r.querySelector(".qp-ci-qty").getAttribute("max") }))`);
  const goMenu = async (target) => {
    await click(`.menu-item[data-target="${target}"]`);
    await waitFor(`document.querySelector(".page-section.active")?.id === ${S(target)}`, 3000);
  };

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.clear(); localStorage.setItem('qv_server_url', ${S(API)}); sessionStorage.clear(); sessionStorage.setItem('qv_unlocked', '1'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && el.classList.contains("al-hidden"); })()`, 8000);
    await waitFor(`!!document.getElementById("sv-new-repair") && !!document.getElementById("pos-product-list")?.dataset.bound`, 8000);
    await sleep(800);
    await installStubs();

    // ================= 1. Menu =================
    phase = "1-Menu";
    const menu = await js(`(() => { const a = document.querySelector('.menu-item[data-target="page-services"]'); const g = a?.closest(".menu-group");
      return { text: a?.textContent.replace(/\\s+/g, " ").trim(), group: g?.querySelector(".menu-title")?.textContent.trim(), prev: a?.previousElementSibling?.dataset.target,
        kbd: !!a?.querySelector("kbd"), pos: document.querySelector('.menu-item[data-target="page-pos"]').title, warr: document.querySelector('.menu-item[data-target="page-warranties"]').title,
        video: document.querySelector('.menu-item[data-target="page-video"]').title, settings: document.querySelector('.menu-item[data-target="page-settings"]').title }; })()`);
    check("Menu: 'Sửa chữa & Dịch vụ' trong KINH DOANH & HẬU MÃI, ngay sau Bảo hành", menu.text === "Sửa chữa & Dịch vụ" && menu.group === "KINH DOANH & HẬU MÃI" && menu.prev === "page-warranties", menu);
    check("Không chiếm phím Alt: Bán hàng Alt+6, Bảo hành Alt+9, Video Alt+0 như cũ", !menu.kbd && /\(Alt\+6\)$/.test(menu.pos) && /\(Alt\+9\)$/.test(menu.warr) && /\(Alt\+0\)$/.test(menu.video) && menu.settings === "", menu);
    await goMenu("page-services");
    check("Bấm menu -> trang Sửa chữa & Dịch vụ, tiêu đề trên cùng", (await activePage()) === "page-services" && (await text("#header-title")) === "Sửa chữa & Dịch vụ");
    check("Tab 'Phiếu sửa chữa' mở sẵn, chưa có máy: hướng dẫn trống", await waitFor(`/Không có máy nào đang ở tiệm/.test(document.getElementById("sv-repairs").textContent)`));
    check("Chip trạng thái: 6 chip (ẩn 'Quá hẹn' khi không có)", (await count("#sv-status-chips button")) === 6 && !(await count(".sv-chip-late")));
    await shot("sv-1-empty");

    // ================= 2. Danh sách dịch vụ =================
    phase = "2-Dịch vụ";
    await click('[data-sv-tab="services"]');
    check("Tab Danh sách dịch vụ: chưa có -> gợi ý 10 dịch vụ hay làm", await waitFor(`/Chưa có dịch vụ nào/.test(document.getElementById("sv-services").textContent) && document.querySelectorAll("[data-sv-suggest]").length === 10`));
    await click('[data-sv-suggest="Cài Windows"]');
    check("Bấm gợi ý -> hộp Thêm dịch vụ, điền sẵn tên, con trỏ ở Giá lẻ", (await modalOpen("sv-service-modal")) && (await val('#sv-service-modal [name="name"]')) === "Cài Windows" && (await js(`document.activeElement?.name`)) === "retail_price" && (await text("#sv-sm-title span")) === "Thêm dịch vụ" && !(await shown("#sv-sm-delete")));
    await type("150000");
    check("Gõ giá -> tự chấm nghìn '150.000'", (await val('#sv-service-modal [name="retail_price"]')) === "150.000");
    await fillIn('#sv-service-modal [name="dealer_price"]', "100000");
    await fillIn('#sv-service-modal [name="warranty"]', "1 Tháng");
    await shot("sv-3-service-modal");
    await click("#sv-sm-save");
    let a = await waitAlert(/Đã thêm dịch vụ "Cài Windows"/);
    check("Lưu -> báo 'Đã thêm dịch vụ', đóng hộp", a.ok && (await modalClosed("sv-service-modal")), a.t);
    check("  ... bảng 1 dòng: mã DV-001, giá lẻ / giá thợ / bảo hành, chưa làm; số trên tab = 1", await waitFor(`document.querySelectorAll("#sv-services tr[data-sv-service]").length === 1 && document.getElementById("sv-tab-svc").textContent === "1"`), await svcRows());
    let rows = await svcRows();
    check("  ... nội dung dòng", /DV-001/.test(rows[0]) && /Cài Windows/.test(rows[0]) && /150\.000/.test(rows[0]) && /100\.000/.test(rows[0]) && /1 Tháng/.test(rows[0]) && /chưa làm/.test(rows[0]), rows);
    let list = await api("/services");
    check("  ... máy chủ: giá 150000 / 100000", list.length === 1 && list[0].retail_price === 150000 && list[0].dealer_price === 100000, list);

    await click("#sv-new-service");
    await modalOpen("sv-service-modal");
    check("Thêm dịch vụ: gợi ý bỏ tên đã có (còn 9)", (await count("#sv-sm-quick [data-sv-name]")) === 9 && !(await count('#sv-sm-quick [data-sv-name="Cài Windows"]')));
    await click('#sv-sm-quick [data-sv-name="Vệ sinh laptop + tra keo tản nhiệt"]');
    check("  ... bấm gợi ý điền tên, con trỏ sang Giá lẻ", (await val('#sv-service-modal [name="name"]')) === "Vệ sinh laptop + tra keo tản nhiệt" && (await js(`document.activeElement?.name`)) === "retail_price");
    await type("250000");
    await fillIn('#sv-service-modal [name="cost_price"]', "30000");
    await click("#sv-sm-save");
    a = await waitAlert(/Đã thêm dịch vụ/);
    check("Thêm dịch vụ 2 (chi phí 30.000)", a.ok && (await waitFor(`document.querySelectorAll("#sv-services tr[data-sv-service]").length === 2`)), a.t);

    await click("#sv-new-service");
    await modalOpen("sv-service-modal");
    await click("#sv-sm-save");
    check("Lưu khi chưa có tên -> báo 'Nhập tên dịch vụ', ô tên đỏ", (await text("#sv-sm-err")) === "Nhập tên dịch vụ" && (await js(`document.querySelector('#sv-service-modal [name="name"]').classList.contains("invalid")`)));
    await key("Escape");
    check("Esc (chưa nhập gì) -> đóng luôn", await modalClosed("sv-service-modal"));
    await click("#sv-new-service");
    await modalOpen("sv-service-modal");
    await type("Thử bỏ dở");
    await key("Escape");
    check("Esc khi đang nhập dở -> hỏi 'Bỏ thay đổi chưa lưu?'", (await confirmOpen()) && (await text(".qv-confirm-title")) === "Bỏ thay đổi chưa lưu?");
    await confirmClick(false);
    check("  ... 'Ở lại' -> hộp vẫn mở, giữ chữ đã gõ", (await shown("#sv-service-modal.show")) && (await val('#sv-service-modal [name="name"]')) === "Thử bỏ dở");
    await key("Escape");
    await confirmOpen();
    await confirmClick(true);
    check("  ... 'Bỏ thay đổi' -> đóng", await modalClosed("sv-service-modal"));
    await click("#sv-new-service");
    await modalOpen("sv-service-modal");
    await type("cài windows");
    await click("#sv-sm-save");
    check("Trùng tên (khác hoa thường) -> báo lỗi trong hộp", await waitFor(`/Đã có dịch vụ/.test(document.getElementById("sv-sm-err").textContent)`), await text("#sv-sm-err"));
    await key("Escape");
    await confirmOpen();
    await confirmClick(true);
    await modalClosed("sv-service-modal");

    // Sửa giá
    await click("#sv-services tr[data-sv-service]");
    check("Bấm dòng -> hộp 'Sửa dịch vụ DV-001', có nút Xóa", (await modalOpen("sv-service-modal")) && (await text("#sv-sm-title span")) === "Sửa dịch vụ DV-001" && (await shown("#sv-sm-delete")) && (await val('#sv-service-modal [name="retail_price"]')) === "150.000");
    await fillIn('#sv-service-modal [name="retail_price"]', "200000");
    await click("#sv-sm-save");
    a = await waitAlert(/Đã lưu dịch vụ/);
    check("Sửa giá lẻ 200.000 -> bảng cập nhật", a.ok && (await waitFor(`/200\\.000/.test(document.querySelector("#sv-services tr[data-sv-service]").textContent)`)), a.t);
    // Ngừng làm / làm lại
    await click("#sv-services tr[data-sv-service]:nth-child(2)");
    await modalOpen("sv-service-modal");
    await click("#sv-sm-active-row input");
    await click("#sv-sm-save");
    await waitAlert(/Đã lưu dịch vụ/);
    check("Bỏ tick 'Đang làm' -> ẩn khỏi bảng, hiện ô 'Hiện cả dịch vụ đã ngừng làm'", (await waitFor(`document.querySelectorAll("#sv-services tr[data-sv-service]").length === 1`)) && (await shown("#sv-svc-all")) && (await text("#sv-tab-svc")) === "1");
    await click("#sv-svc-all");
    check("  ... tick ô đó -> hiện lại, mờ, nhãn 'Ngừng làm'", (await count("#sv-services tr.is-off")) === 1 && /Ngừng làm/.test(await text("#sv-services tr.is-off")));
    await click("#sv-services tr.is-off");
    await modalOpen("sv-service-modal");
    await click("#sv-sm-active-row input");
    await click("#sv-sm-save");
    await waitAlert(/Đã lưu dịch vụ/);
    await click("#sv-svc-all");
    check("  ... làm lại -> 2 dịch vụ đang làm", (await waitFor(`document.querySelectorAll("#sv-services tr[data-sv-service]:not(.is-off)").length === 2 && document.getElementById("sv-tab-svc").textContent === "2"`)) && !(await shown("#sv-svc-all")));
    // Xóa
    await click("#sv-new-service");
    await modalOpen("sv-service-modal");
    await type("Test xóa");
    await click("#sv-sm-save");
    await waitAlert(/Đã thêm dịch vụ/);
    await waitFor(`document.querySelectorAll("#sv-services tr[data-sv-service]").length === 3`);
    const delRow = await js(`[...document.querySelectorAll("#sv-services tr[data-sv-service]")].find((tr) => /Test xóa/.test(tr.textContent))?.dataset.svService`);
    await click(`#sv-services tr[data-sv-service="${delRow}"]`);
    await modalOpen("sv-service-modal");
    await click("#sv-sm-delete");
    check("Xóa dịch vụ: hỏi trước", (await confirmOpen()) && /Xóa dịch vụ "Test xóa"\?/.test(await text(".qv-confirm-title")));
    await confirmClick(true);
    a = await waitAlert(/Đã xóa dịch vụ/);
    check("  ... đã xóa, còn 2", a.ok && (await waitFor(`document.querySelectorAll("#sv-services tr[data-sv-service]").length === 2`)), a.t);
    await click("#sv-svc-q");
    await type("keo");
    check("Ô tìm dịch vụ (không dấu cũng được)", (await count("#sv-services tr[data-sv-service]")) === 1);
    await js(`(() => { const i = document.getElementById("sv-svc-q"); i.value = ""; i.dispatchEvent(new Event("input")); return true; })()`);
    await shot("sv-2-services");
    const tblCheck = (tb) =>
      js(`(() => { const tb = document.querySelector(${S(tb)}); const ths = [...tb.closest("table").querySelectorAll("thead th")].map((th) => Math.round(th.getBoundingClientRect().left));
        const bad = []; for (const tr of tb.querySelectorAll("tr")) { if (getComputedStyle(tr).display !== "table-row") bad.push("display " + getComputedStyle(tr).display);
          const tds = [...tr.children]; if (tds.length === ths.length) tds.forEach((td, i) => { const l = Math.round(td.getBoundingClientRect().left); if (Math.abs(l - ths[i]) > 1) bad.push("cột " + i + ": " + l + " vs " + ths[i]); }); }
        return bad; })()`);
    let bad = await tblCheck("#sv-services");
    check("Bảng dịch vụ: dòng là hàng bảng thật, các cột thẳng tiêu đề", bad.length === 0, bad);

    // ================= 3. Bán hàng: dịch vụ chung hóa đơn =================
    phase = "3-Bán hàng";
    await key("6", ["alt"]);
    check("Alt+6 -> Bán hàng", (await activePage()) === "page-pos");
    check("Chip 'Dịch vụ' (2) đứng sau 'Tất cả'", await waitFor(`(() => { const c = document.querySelector("#pos-cat-chips .qp-chip-svc"); return !!c && /Dịch vụ/.test(c.textContent) && c.querySelector("span").textContent === "2" && c.previousElementSibling?.dataset.cat === "all"; })()`, 5000), await text("#pos-cat-chips"));
    await click("#pos-cat-chips .qp-chip-svc");
    check("Bấm chip -> 2 thẻ dịch vụ + thẻ 'Dịch vụ khác...'", (await count("#pos-product-list .qp-svc")) === 3 && (await count("#pos-product-list .qp-svc-custom")) === 1 && /2 dịch vụ/.test(await text("#pos-product-foot")));
    await click('#pos-product-list [data-svc="DV-001"]');
    let cr = await cartRows();
    check("Bấm 'Cài Windows' -> vào đơn: nhãn DV, giá lẻ 200.000, không giới hạn tồn", cr.length === 1 && cr[0].svc && cr[0].tag && cr[0].price === "200.000" && cr[0].max === null, cr);
    await click('#pos-product-list [data-svc="DV-001"]');
    check("Bấm lại -> số lượng 2 (không báo hết hàng)", (await cartRows())[0].qty === 2 && !(await alertText()));
    await click("#pos-cart-body .qp-ci .qp-minus");
    await click("#price-dealer");
    check("Chuyển 'Giá thợ' -> giá dịch vụ 100.000", (await cartRows())[0].price === "100.000");
    await click("#price-retail");
    check("  ... về 'Giá lẻ' -> 200.000", (await cartRows())[0].price === "200.000" && (await cartRows())[0].qty === 1);
    await click('#pos-product-list [data-svc="DV-KHAC"]');
    check("Bấm 'Dịch vụ khác...' -> hộp tự nhập", await waitFor(`!!document.querySelector("#qp-svc-modal.show")`, 3000));
    await click('#qp-svc-modal button[type="submit"]');
    check("  ... chưa nhập tên -> báo 'Nhập tên dịch vụ'", (await text("#qp-svc-err")) === "Nhập tên dịch vụ");
    await type("Thay bản lề");
    await click("#qp-svc-price");
    await type("200000");
    await key("Return");
    cr = await cartRows();
    check("  ... Enter -> thêm dòng 'Thay bản lề' 200.000", (await waitFor(`!document.getElementById("qp-svc-modal")`, 2000)) && cr.length === 2 && cr[1].name.endsWith("Thay bản lề") && cr[1].price === "200.000" && cr[1].svc, cr);
    await click('#pos-product-list [data-svc="DV-KHAC"]');
    await waitFor(`!!document.querySelector("#qp-svc-modal.show")`, 3000);
    await key("Escape");
    check("  ... Esc -> đóng, đơn giữ nguyên", (await waitFor(`!document.getElementById("qp-svc-modal")`, 2000)) && (await cartRows()).length === 2);
    await click('#pos-cat-chips [data-cat="all"]');
    await click("#pos-search");
    await type("cai");
    await sleep(400);
    check("Gõ tìm 'cai' ở 'Tất cả' -> dịch vụ 'Cài Windows' đứng đầu", await waitFor(`document.querySelector("#pos-product-list .qp-prod")?.dataset.svc === "DV-001"`, 3000));
    await js(`(() => { const s = document.getElementById("pos-search"); s.value = ""; return true; })()`);
    await type("DV-002");
    await key("Return");
    cr = await cartRows();
    check("Gõ đúng mã 'DV-002' + Enter -> thêm dịch vụ", cr.length === 3 && /Vệ sinh laptop/.test(cr[2].name) && cr[2].price === "250.000", cr);
    await js(`(() => { const s = document.getElementById("pos-search"); s.value = ""; return true; })()`);
    await type("8GB");
    await sleep(400);
    await click('#pos-product-list .qp-prod[data-sku="RAM-002"]');
    cr = await cartRows();
    check("Thêm linh kiện RAM-002 vào cùng đơn (có giới hạn tồn)", cr.length === 4 && !cr[3].svc && cr[3].max === "9", cr);
    await click("#pos-search-clear");
    await click("#pos-cart-body .qp-ci.is-svc .qp-ci-sn");
    check("Ô ghi chú dịch vụ gợi ý 'Win 11 Pro, thay keo'", /Win 11 Pro/.test(await js(`document.activeElement.placeholder`)));
    await type("Win 11 Pro");
    check("Tổng đơn 1.133.000 ₫", (await text("#cart-final-total")) === "1.133.000 ₫", await text("#cart-final-total"));
    await shot("sv-4-pos");
    await click("#btn-checkout");
    check("Thanh toán -> xem trước hóa đơn có dòng dịch vụ", (await waitFor(`!!document.querySelector("#invoice-modal.active")`, 4000)) && (await waitFor(`/Thay bản lề/.test(document.getElementById("invoice-modal").textContent)`)));
    await shot("sv-4b-invoice");
    const invBody = await text("#inv-table-body");
    check("  ... ghi chú dịch vụ in là 'Win 11 Pro' (không có 'S/N:')", /Win 11 Pro/.test(invBody) && !/S\/N/.test(invBody), invBody);
    await click("#btn-save-invoice");
    a = await waitAlert(/Đã lưu HĐ #\d+/, 6000);
    const inv1 = Number((a.t.match(/HĐ #(\d+)/) || [])[1]);
    check("Lưu hóa đơn -> báo 'Đã lưu HĐ #...'", a.ok && inv1 > 0, a.t);
    let lines = await T(`/t/lines?inv=${inv1}`);
    check(
      "  ... máy chủ: 3 dòng dịch vụ (is_service=1, ghi chú, chi phí), 1 dòng RAM",
      lines.length === 4 && lines.filter((l) => l.is_service).length === 3 && lines.find((l) => l.product_sku === "DV-001").serials === "Win 11 Pro" &&
        Number(lines.find((l) => l.product_sku === "DV-002").cost_price) === 30000 && lines.find((l) => l.product_name === "Thay bản lề").product_sku === "DV-KHAC" && lines.find((l) => l.product_sku === "RAM-002").is_service === 0,
      lines,
    );
    check("  ... đơn đã làm mới", (await cartRows()).length === 0);
    await click("#tab-pos-history");
    const histOk = await waitFor(`!!document.querySelector('#pos-history-tbody tr[data-inv="${inv1}"]')`, 6000);
    const hist = await js(`(() => { const tr = document.querySelector('#pos-history-tbody tr[data-inv="${inv1}"]'); if (!tr) return null;
      return { svc: tr.querySelectorAll(".qp-li-cat.is-svc").length, svcEditable: [...tr.querySelectorAll(".qp-li-cat.is-svc")].some((x) => x.classList.contains("editable-cell")),
        cats: [...tr.querySelectorAll(".qp-li-cat")].map((x) => x.textContent.trim()), note: !!tr.querySelector(".qp-li-sn .fa-note-sticky") }; })()`);
    check("Hóa đơn & Lợi nhuận: 3 dòng dịch vụ nhãn 'Dịch vụ' (không sửa nhóm), ghi chú có biểu tượng ghi chú", histOk && hist?.svc === 3 && !hist.svcEditable && hist.note && hist.cats.filter((c) => c === "RAM").length === 1, hist);
    await shot("sv-4c-history");
    await click("#tab-pos-sell");

    // ================= 4. Phiếu nhận máy sửa =================
    phase = "4-Phiếu sửa";
    await goMenu("page-services");
    await click('[data-sv-tab="repairs"]');
    await click("#sv-new-repair");
    check(
      "Nhận máy sửa: hộp mới, chưa có phần sửa / trạng thái, có 10 chip lỗi hay gặp, con trỏ ở Tên khách",
      (await modalOpen("sv-repair-modal")) && (await text("#sv-rm-title span")) === "Nhận máy sửa" && !(await shown("#sv-rm-work")) && !(await shown("#sv-rm-steps")) && (await count("#sv-rm-quick [data-sv-issue]")) === 10 && (await js(`document.activeElement?.name`)) === "customer_name",
    );
    await click('#sv-rm-foot [data-sv-act="save"]');
    check("Lưu khi trống -> 'Nhập tên khách', ô đỏ", (await text("#sv-rm-err")) === "Nhập tên khách" && (await js(`document.querySelector('#sv-repair-modal [name="customer_name"]').classList.contains("invalid")`)));
    await waitFor(`document.querySelectorAll("#sv-cus-list option").length >= 1`, 4000);
    await fillIn('#sv-repair-modal [name="customer_phone"]', "0912345678");
    check("Gõ SĐT khách quen -> tự điền tên, bỏ đỏ + lời nhắc", (await text("#sv-rm-err")) === "" && (await val('#sv-repair-modal [name="customer_name"]')) === "Anh Tuấn" && !(await js(`document.querySelector('#sv-repair-modal [name="customer_name"]').classList.contains("invalid")`)));
    await fillIn('#sv-repair-modal [name="device"]', "Laptop Dell Latitude 5490");
    await fillIn('#sv-repair-modal [name="device_serial"]', "7XK2Q12");
    await fillIn('#sv-repair-modal [name="accessories"]', "sạc, túi chống sốc");
    await fillIn('#sv-repair-modal [name="condition_note"]', "trầy vỏ, nứt góc màn");
    await click('#sv-rm-quick [data-sv-issue="Vệ sinh + tra keo"]');
    await click('#sv-rm-quick [data-sv-issue="Cài lại Win"]');
    check("Bấm chip lỗi -> nối vào ô 'Lỗi khách báo'", (await val('#sv-repair-modal [name="issue"]')) === "Vệ sinh + tra keo, cài lại win", await val('#sv-repair-modal [name="issue"]'));
    await fillIn('#sv-repair-modal [name="estimate"]', "300000");
    check("Báo giá tự chấm nghìn", (await val('#sv-repair-modal [name="estimate"]')) === "300.000");
    await js(`(() => { const d = document.querySelector('#sv-repair-modal [name="promised_at"]'); d.value = ${S(TOMORROW)}; d.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await fillIn('#sv-repair-modal [name="technician"]', "Hùng");
    await shot("sv-5-repair-new");
    const reqBad = await js(`[...document.querySelectorAll("#sv-repair-modal .sv-field em, #sv-service-modal .sv-field em")].filter((em) => {
      const cap = em.parentElement; return cap.tagName !== "SPAN" || cap.getClientRects().length > 1 || Math.abs(em.getBoundingClientRect().bottom - cap.getBoundingClientRect().bottom) > 2; }).length`);
    check("Dấu * bắt buộc nằm cùng dòng với tên ô", reqBad === 0 && (await count("#sv-repair-modal .sv-field em")) === 3, reqBad);
    check("Hàng ô trong hộp không bị tô nền khi rê chuột (không dùng lẫn lớp dòng bảng)", (await count("#sv-repair-modal .sv-row, #sv-service-modal .sv-row")) === 0 && (await count("#sv-repair-modal .sv-frow")) === 4);
    const p0 = await printedCount();
    await click('#sv-rm-foot [data-sv-act="save-print"]');
    a = await waitAlert(/Đã nhận máy, phiếu SC-\d{6}-01/);
    check("'Lưu & in biên nhận' -> báo 'Đã nhận máy, phiếu SC-...-01', đóng hộp", a.ok && (await modalClosed("sv-repair-modal")), a.t);
    check("  ... đã in biên nhận", await waitFor(`(window.__printed || []).length > ${p0}`, 4000));
    const rec = await lastPrint();
    check(
      "Biên nhận: tên cửa hàng, tiêu đề, mã phiếu, khách, máy, phụ kiện, tình trạng, báo giá, hẹn trả",
      /Máy tính Quốc Vượng \(test\)/.test(rec) && /BIÊN NHẬN MÁY SỬA CHỮA/.test(rec) && /SC-\d{6}-01/.test(rec) && /Anh Tuấn/.test(rec) && /0912345678/.test(rec) &&
        /Laptop Dell Latitude 5490/.test(rec) && /7XK2Q12/.test(rec) && /sạc, túi chống sốc/.test(rec) && /trầy vỏ, nứt góc màn/.test(rec) && /300\.000 ₫/.test(rec) && rec.includes(dmy(TOMORROW)),
      rec.slice(0, 400),
    );
    fs.writeFileSync(path.join(OUT, "sv-receipt.html"), rec);
    let rr = await repairRows();
    check("Bảng phiếu: 1 dòng, số trên tab = 1", (await waitFor(`document.querySelectorAll("#sv-repairs tr[data-sv-repair]").length === 1 && document.getElementById("sv-tab-open").textContent === "1"`)) && /Anh Tuấn/.test((await repairRows())[0].t), rr);
    const id1 = (await repairRows())[0].id;
    let t1 = await api(`/repairs/${id1}`);
    check("  ... máy chủ: đủ trường, khớp khách quen", t1.status === "RECEIVED" && t1.estimate === 300000 && t1.promised_at === TOMORROW && t1.customer_id > 0 && t1.technician === "Hùng", t1);

    // Máy khác nhận máy (quá hẹn) -> tự hiện
    const other = await api("/repairs", "POST", { customer_name: "Chị Lan", customer_phone: "0988000111", device: "PC văn phòng", issue: "Không lên nguồn", promised_at: YESTERDAY }, "may-khac");
    const id2 = other.ticket.id;
    check("Máy khác nhận máy -> bảng tự cập nhật (2 dòng)", await waitFor(`document.querySelectorAll("#sv-repairs tr[data-sv-repair]").length === 2`, 5000));
    rr = await repairRows();
    const late = rr.find((x) => x.id === id2);
    check("Phiếu quá hẹn: viền đỏ, ghi 'quá hẹn 1 ngày', chip 'Quá hẹn 1'", late?.late && /quá hẹn 1 ngày/.test(late.t) && /Quá hẹn 1/.test(await text(".sv-chip-late")), { rr, chip: await text("#sv-status-chips") });
    await click(".sv-chip-late");
    check("  ... lọc Quá hẹn -> 1 phiếu", await waitFor(`document.querySelectorAll("#sv-repairs tr[data-sv-repair]").length === 1`));
    await click('[data-sv-status="open"]');
    await waitFor(`document.querySelectorAll("#sv-repairs tr[data-sv-repair]").length === 2`);
    await click("#sv-repair-q");
    await type("Latitude");
    check("Tìm theo tên máy -> 1 phiếu", await waitFor(`document.querySelectorAll("#sv-repairs tr[data-sv-repair]").length === 1`, 3000));
    await click("#sv-repair-q-clear");
    await waitFor(`document.querySelectorAll("#sv-repairs tr[data-sv-repair]").length === 2`, 3000);
    await shot("sv-6-repairs");
    bad = await tblCheck("#sv-repairs");
    check("Bảng phiếu: dòng là hàng bảng thật, các cột thẳng tiêu đề", bad.length === 0, bad);

    // Mở phiếu 1: đổi trạng thái, ghi chú
    await click(`#sv-repairs tr[data-sv-repair="${id1}"]`);
    check(
      "Mở phiếu: tiêu đề mã phiếu, nhãn 'Đã nhận máy', 3 bước, phần 'Sửa chữa', nút Tính tiền",
      (await modalOpen("sv-repair-modal")) && /^Phiếu sửa SC-\d{6}-01$/.test(await text("#sv-rm-title span")) && /Đã nhận máy/.test(await text("#sv-rm-badge")) &&
        (await count("#sv-rm-steps [data-sv-step]")) === 3 && (await shown("#sv-rm-work")) && !(await shown("#sv-rm-quick")) && (await shown('#sv-rm-foot [data-sv-act="checkout"]')) && /Nhận lúc/.test(await text("#sv-rm-state")),
    );
    await click('#sv-rm-steps [data-sv-step="REPAIRING"]');
    check("Bấm 'Đang sửa' -> lưu luôn, nhãn đổi", (await waitFor(`/Đang sửa/.test(document.getElementById("sv-rm-badge").textContent)`, 4000)) && (await api(`/repairs/${id1}`)).status === "REPAIRING");
    await click('#sv-repair-modal [name="work_note"]');
    await type("Thay keo MX4, vệ sinh quạt");
    await click('#sv-rm-foot [data-sv-act="save"]');
    a = await waitAlert(/Đã lưu phiếu/);
    check("Ghi 'Đã làm gì' + Lưu", a.ok && (await api(`/repairs/${id1}`)).work_note === "Thay keo MX4, vệ sinh quạt", a.t);
    await click('#sv-rm-steps [data-sv-step="DONE"]');
    check("Bấm 'Sửa xong' -> 'Sửa xong, chờ trả', có giờ sửa xong", (await waitFor(`/Sửa xong, chờ trả/.test(document.getElementById("sv-rm-badge").textContent) && /sửa xong/.test(document.getElementById("sv-rm-state").textContent)`, 4000)) && (await api(`/repairs/${id1}`)).status === "DONE");
    await shot("sv-7-repair-detail");
    await click('#sv-repair-modal [name="technician"]');
    await type(" + Nam");
    await key("Escape");
    check("Sửa dở rồi Esc -> hỏi bỏ thay đổi", (await confirmOpen()) && (await text(".qv-confirm-title")) === "Bỏ thay đổi chưa lưu?");
    await confirmClick(true);
    check("  ... bỏ -> máy chủ giữ 'Hùng'", (await modalClosed("sv-repair-modal")) && (await api(`/repairs/${id1}`)).technician === "Hùng");

    // In lại từ phiếu đang mở
    await click(`#sv-repairs tr[data-sv-repair="${id1}"]`);
    await modalOpen("sv-repair-modal");
    const p1 = await printedCount();
    await click('#sv-rm-foot [data-sv-act="print"]');
    check("Nút 'In biên nhận' trong phiếu -> in", await waitFor(`(window.__printed || []).length > ${p1}`, 4000));

    // ---- Tính tiền & trả máy ----
    phase = "4b-Tính tiền phiếu";
    await click('#sv-rm-foot [data-sv-act="checkout"]');
    check("'Tính tiền & trả máy' -> sang Bán hàng", await waitFor(`document.querySelector(".page-section.active")?.id === "page-pos"`, 4000));
    a = await waitAlert(/Báo giá dự kiến lúc nhận máy: 300\.000/, 4000);
    check("  ... nhắc báo giá lúc nhận máy", a.ok, a.t);
    check(
      "  ... thanh 'Tính tiền phiếu sửa', sẵn tên + SĐT khách, ghi chú đơn, mở chip Dịch vụ",
      (await shown("#pos-repair-link")) && /Tính tiền phiếu sửa SC-\d{6}-01/.test(await text("#pos-repair-link")) && (await val("#pos-cus-name")) === "Anh Tuấn" &&
        (await val("#pos-cus-phone")) === "0912345678" && /^Sửa Laptop Dell Latitude 5490 \(phiếu SC-\d{6}-01\)$/.test(await val("#cart-note")) && (await count("#pos-cat-chips .qp-chip-svc.active")) === 1,
      { bar: await text("#pos-repair-link"), note: await val("#cart-note") },
    );
    await click('#pos-product-list [data-svc="DV-002"]');
    await click('#pos-product-list [data-svc="DV-KHAC"]');
    await waitFor(`!!document.querySelector("#qp-svc-modal.show")`, 3000);
    await type("Thay quạt tản nhiệt");
    await click("#qp-svc-price");
    await type("150000");
    await key("Return");
    await waitFor(`!document.getElementById("qp-svc-modal")`, 2000);
    await shot("sv-8-pos-repair");
    check("Đơn phiếu sửa: 400.000 ₫", (await text("#cart-final-total")) === "400.000 ₫", await text("#cart-final-total"));
    await click("#btn-checkout");
    await waitFor(`!!document.querySelector("#invoice-modal.active")`, 4000);
    await click("#btn-save-invoice");
    a = await waitAlert(/Đã lưu HĐ #\d+\. Phiếu sửa SC-\d{6}-01: đã trả máy\./, 6000);
    const inv2 = Number((a.t.match(/HĐ #(\d+)/) || [])[1]);
    check("Thanh toán -> báo 'Đã lưu HĐ #... Phiếu sửa ...: đã trả máy.'", a.ok && inv2 > inv1, a.t);
    check("  ... thanh phiếu sửa ẩn, đơn mới trống", !(await shown("#pos-repair-link")) && (await cartRows()).length === 0 && (await val("#pos-cus-name")) === "");
    t1 = await api(`/repairs/${id1}`);
    check("  ... máy chủ: phiếu 'Đã trả máy', gắn hóa đơn 400.000", t1.status === "RETURNED" && t1.invoice_id === inv2 && t1.invoice_total === 400000, t1);

    await goMenu("page-services");
    check("Trang sửa chữa: máy đang ở tiệm còn 1 (phiếu 2)", await waitFor(`document.querySelectorAll("#sv-repairs tr[data-sv-repair]").length === 1 && document.getElementById("sv-tab-open").textContent === "1"`, 4000), await repairRows());
    await click('[data-sv-status="closed"]');
    check("Chip 'Đã trả máy' -> phiếu 1 với 'HĐ #' + tiền đã thu", await waitFor(`(() => { const tr = document.querySelector('#sv-repairs tr[data-sv-repair="${id1}"]'); return tr && /400\\.000/.test(tr.textContent) && /HĐ #${inv2}/.test(tr.textContent) && /Đã trả máy/.test(tr.textContent); })()`, 3000), await repairRows());
    await click(`#sv-repairs tr[data-sv-repair="${id1}"]`);
    await modalOpen("sv-repair-modal");
    check(
      "Phiếu đã tính tiền: ghi 'Đã tính tiền ở hóa đơn #...', không có bước / Mở lại / Tính tiền",
      new RegExp(`Đã tính tiền ở hóa đơn #${inv2}`).test(await text("#sv-rm-state")) && !(await shown("#sv-rm-steps")) && !(await count('#sv-rm-foot [data-sv-act="reopen"]')) && !(await count('#sv-rm-foot [data-sv-act="checkout"]')),
      await text("#sv-rm-state"),
    );
    await click("#sv-rm-foot [data-sv-close]");
    await modalClosed("sv-repair-modal");

    // Phiếu 2: trả máy không thu tiền, mở lại, xóa
    await click('[data-sv-status="open"]');
    await waitFor(`!!document.querySelector('#sv-repairs tr[data-sv-repair="${id2}"]')`, 3000);
    await click(`#sv-repairs tr[data-sv-repair="${id2}"]`);
    await modalOpen("sv-repair-modal");
    check("Phiếu quá hẹn: dòng cảnh báo đỏ trong phiếu", /Quá hẹn trả 1 ngày/.test(await text("#sv-rm-state")));
    await click('#sv-rm-foot [data-sv-act="return-free"]');
    check("'Trả máy không thu tiền' -> hỏi trước", (await confirmOpen()) && /Trả máy SC-\d{6}-02 không thu tiền\?/.test(await text(".qv-confirm-title")));
    await confirmClick(true);
    a = await waitAlert(/Đã trả máy, phiếu SC-\d{6}-02/);
    check("  ... đã trả, đóng hộp, máy chủ 'RETURNED' không có hóa đơn", a.ok && (await modalClosed("sv-repair-modal")) && (await api(`/repairs/${id2}`)).status === "RETURNED", a.t);
    await click('[data-sv-status="closed"]');
    await waitFor(`!!document.querySelector('#sv-repairs tr[data-sv-repair="${id2}"]')`, 3000);
    await click(`#sv-repairs tr[data-sv-repair="${id2}"]`);
    await modalOpen("sv-repair-modal");
    check("Phiếu trả không thu tiền: ghi rõ, có nút 'Mở lại phiếu'", /Đã trả máy, không thu tiền/.test(await text("#sv-rm-state")) && (await shown('#sv-rm-foot [data-sv-act="reopen"]')));
    await click('#sv-rm-foot [data-sv-act="reopen"]');
    a = await waitAlert(/Đã mở lại phiếu/);
    check("  ... mở lại -> 'Sửa xong, chờ trả', hiện lại 3 bước", a.ok && /Sửa xong, chờ trả/.test(await text("#sv-rm-badge")) && (await shown("#sv-rm-steps")) && (await api(`/repairs/${id2}`)).status === "DONE", a.t);
    await click('#sv-rm-foot [data-sv-act="delete"]');
    check("Xóa phiếu: hỏi trước", (await confirmOpen()) && /Xóa phiếu SC-\d{6}-02\?/.test(await text(".qv-confirm-title")));
    await confirmClick(true);
    a = await waitAlert(/Đã xóa phiếu/);
    check("  ... đã xóa (máy chủ 404)", a.ok && (await modalClosed("sv-repair-modal")) && /Không tìm thấy/.test((await api(`/repairs/${id2}`)).error || ""), a.t);

    // Phiếu 3: quầy đang có đơn dở -> hỏi trước; bỏ liên kết
    phase = "4c-Đơn dở";
    const t3 = (await api("/repairs", "POST", { customer_name: "Anh Minh", customer_phone: "0977000222", device: "Laptop HP 240 G8", issue: "Cài lại Win" })).ticket;
    await key("6", ["alt"]);
    await click('#pos-cat-chips [data-cat="all"]');
    await click('#pos-product-list .qp-prod[data-sku="RAM-001"]');
    await goMenu("page-services");
    await click('[data-sv-status="open"]');
    await waitFor(`!!document.querySelector('#sv-repairs tr[data-sv-repair="${t3.id}"]')`, 4000);
    await click(`#sv-repairs tr[data-sv-repair="${t3.id}"]`);
    await modalOpen("sv-repair-modal");
    await click('#sv-rm-foot [data-sv-act="checkout"]');
    check("Quầy đang có đơn dở -> hỏi 'Làm mới đơn đang nhập?'", (await confirmOpen()) && (await text(".qv-confirm-title")) === "Làm mới đơn đang nhập?");
    await confirmClick(false);
    check("  ... 'Giữ đơn đang nhập' -> giữ RAM, không gắn phiếu", (await cartRows()).length === 1 && !(await shown("#pos-repair-link")));
    await goMenu("page-services");
    await click(`#sv-repairs tr[data-sv-repair="${t3.id}"]`);
    await modalOpen("sv-repair-modal");
    await click('#sv-rm-foot [data-sv-act="checkout"]');
    await confirmOpen();
    await confirmClick(true);
    check("  ... đồng ý -> đơn mới cho phiếu 3", (await waitFor(`!document.getElementById("pos-repair-link").hidden`, 3000)) && (await cartRows()).length === 0 && (await val("#pos-cus-name")) === "Anh Minh");
    await dismissAlert();
    await click("#pos-repair-unlink");
    check("Bấm × trên thanh -> bỏ liên kết phiếu (đơn bán thường)", !(await shown("#pos-repair-link")));
    await click("#btn-clear-cart");
    if (await confirmOpen()) await confirmClick(true);

    // ================= 5. Doanh thu dịch vụ =================
    phase = "5-Doanh thu";
    await goMenu("page-services");
    await click('[data-sv-tab="report"]');
    check("Tab Doanh thu dịch vụ: 4 ô, mặc định 'Tháng này'", (await waitFor(`document.querySelectorAll("#sv-rp-tiles .sv-tile").length === 4`, 4000)) && /Tháng này/.test(await text("#sv-rp-presets .active")));
    await click('[data-sv-preset="today"]');
    await sleep(500);
    const rep = await api(`/services/report?from=${TODAY}&to=${TODAY}`);
    const tiles = await js(`[...document.querySelectorAll("#sv-rp-tiles .sv-tile")].map((t) => t.textContent.replace(/\\s+/g, " ").trim())`);
    check(
      "Hôm nay: doanh thu DV 1.050.000 (68% tổng 1.533.000), 5 lượt / 2 HĐ, lãi 990.000",
      rep.summary.revenue === 1050000 && rep.summary.all_revenue === 1533000 && /1\.050\.000 ₫/.test(tiles[0]) && /68% tổng doanh thu \(1\.533\.000 ₫\)/.test(tiles[0]) &&
        /dịch vụ\s*5\s*trên 2 hóa đơn/.test(tiles[1]) && /990\.000 ₫/.test(tiles[2]) && /đã trừ chi phí 60\.000 ₫/.test(tiles[2]),
      { tiles, s: rep.summary },
    );
    check("  ... ô Máy sửa khớp máy chủ", new RegExp(`nhận ${rep.summary.repairs_received} · trả ${rep.summary.repairs_returned}`).test(tiles[3]) && /đang ở tiệm: 1 máy/.test(tiles[3]), tiles[3]);
    const by = await js(`[...document.querySelectorAll("#sv-rp-by tr")].map((tr) => tr.textContent.replace(/\\s+/g, " ").trim())`);
    check("Theo dịch vụ: 4 dòng, đầu là 'Vệ sinh...' 500.000; dịch vụ tự nhập có nhãn", by.length === 4 && /Vệ sinh laptop/.test(by[0]) && /500\.000/.test(by[0]) && (await count("#sv-rp-by .sv-tag")) === 2, by);
    check("Các lần làm: 5 dòng", (await count("#sv-rp-recent tr")) === 5);
    await shot("sv-9-report");
    await click('[data-sv-preset="lastmonth"]');
    check("Tháng trước: 0 ₫, 'Chưa bán dịch vụ nào'", await waitFor(`/Chưa bán dịch vụ nào/.test(document.getElementById("sv-rp-by").textContent) && /^0 ₫/.test(document.querySelector("#sv-rp-tiles .sv-tile b").textContent)`, 4000));
    await js(`(() => { const f = document.getElementById("sv-rp-from"), t = document.getElementById("sv-rp-to"); f.value = ${S(TOMORROW)}; t.value = ${S(TODAY)}; f.dispatchEvent(new Event("change")); return true; })()`);
    check("Chọn từ ngày > đến ngày -> báo khoảng ngày sai, bỏ chọn nút nhanh", (await waitFor(`/Chọn khoảng ngày hợp lệ/.test(document.getElementById("sv-rp-tiles").textContent)`, 2000)) && !(await count("#sv-rp-presets .active")));
    await click('[data-sv-preset="month"]');

    // ================= 6. Máy khác đổi dịch vụ -> quầy Bán hàng tự cập nhật =================
    phase = "6-Đồng bộ";
    await api("/services", "POST", { name: "Cứu dữ liệu", retail_price: 500000 }, "may-khac");
    check("Máy khác thêm dịch vụ -> chip 'Dịch vụ' ở Bán hàng thành 3", await waitFor(`document.querySelector("#pos-cat-chips .qp-chip-svc span")?.textContent === "3"`, 5000));

    // ================= 7. Bố cục =================
    phase = "7-Bố cục";
    for (const [w, h] of [[1366, 768], [1100, 800]]) {
      win.setSize(w, h);
      await sleep(500);
      const lay = [];
      for (const tab of ["repairs", "services", "report"]) {
        await click(`[data-sv-tab="${tab}"]`);
        await sleep(400);
        lay.push(await js(`(() => { const wr = document.querySelector(".content-wrapper"); const p = document.querySelector(".sv-page"); return { tab: ${S(tab)}, over: wr.scrollWidth > wr.clientWidth + 1, page: Math.round(p.getBoundingClientRect().right), wr: Math.round(wr.getBoundingClientRect().right) }; })()`));
        await shot(`sv-10-${w}-${tab}`);
      }
      check(`Màn ${w}px: 3 tab không tràn ngang`, lay.every((x) => !x.over && x.page <= x.wr + 1), lay);
    }
    await click('[data-sv-tab="repairs"]');
    await click("#sv-new-repair");
    await modalOpen("sv-repair-modal");
    const box = await js(`(() => { const b = document.querySelector("#sv-repair-modal .sv-modal-box").getBoundingClientRect(); const body = document.querySelector("#sv-repair-modal .sv-modal-body"); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: innerHeight, scroll: body.scrollHeight > body.clientHeight }; })()`);
    check("Màn 1100x800: hộp nhận máy nằm gọn trong màn, phần thân cuộn được", box.top >= 0 && box.bottom <= box.h, box);
    await shot("sv-11-modal-1100");
    await key("Escape");
    await modalClosed("sv-repair-modal");
    win.setSize(W, H);
    await sleep(300);

    // Ảnh biên nhận
    const pw = new BrowserWindow({ show: false, width: 620, height: 880, webPreferences: { offscreen: true } });
    await pw.loadFile(path.join(OUT, "sv-receipt.html"));
    await sleep(400);
    await shot("sv-12-receipt", pw);
    pw.destroy();

    const boot = consoleErrors.filter((m) => m.startsWith("{0-"));
    check("Không có lỗi console", consoleErrors.length === boot.length, consoleErrors.filter((m) => !boot.includes(m)).slice(0, 6));
    if (boot.length) console.log("  (lúc tải đầu, trước khi trỏ tới máy chủ test:", boot.length, "lỗi - không tính)");
  } catch (e) {
    check("Lỗi chạy test: " + e.message, false, e.stack);
    try {
      await shot("sv-error");
    } catch {}
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\nGIAO DIỆN: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
