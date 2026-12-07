// Chạy trong Electron (do stockcount-ui-run.js khởi động): mở src/index.html như app thật, nối máy chủ test.
// In / xuất Excel được thay bằng bản ghi lại (không mở hộp thoại in / lưu file thật).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const API = `http://127.0.0.1:${PORT}`;
const W = 1440;
const H = 900;
app.setPath("userData", path.join(OUT, "userdata-kk"));
app.disableHardwareAcceleration();

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok, info });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info !== "" && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info).slice(0, 900)}` : ""}`);
}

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
  const shot = async (name) => {
    win.webContents.invalidate();
    await sleep(450);
    const img = await win.webContents.capturePage();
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
  const srv = (p, method = "GET", body, client = "test-runner") =>
    js(`fetch(${S(API + "/api/stock-counts" + p)}, { method: ${S(method)}, headers: { "Content-Type": "application/json", "X-QV-Client": ${S(client)} }${body !== undefined ? `, body: ${S(S(body))}` : ""} }).then((r) => r.json())`);
  const T = (p, body) => js(`fetch(${S(API + p)}${body !== undefined ? `, { method: "POST", headers: { "Content-Type": "application/json" }, body: ${S(S(body))} }` : ""}).then((r) => r.json())`);
  const rowsInfo = () =>
    js(`[...document.querySelectorAll("#kk-items tr.kk-row")].map((tr) => ({ id: +tr.dataset.id, sku: tr.querySelector(".kk-sku").textContent,
      sys: Number(tr.querySelector(".kk-c-app b").textContent.replace(/\\D/g, "")), st: (tr.className.match(/st-(\\w+)/) || [])[1],
      val: tr.querySelector(".kk-qty").value, diff: tr.querySelector(".kk-c-diff").textContent.replace(/\\s+/g, " ").trim() }))`);
  const activeId = () => js(`document.activeElement?.classList.contains("kk-qty") ? +document.activeElement.dataset.id : null`);
  const srvItem = async (countId, itemId) => (await srv(`/${countId}`)).items.find((x) => x.id === itemId);
  const waitSaved = (countId, itemId, prop, v) =>
    waitFor(`fetch(${S(API + "/api/stock-counts/")} + ${countId}).then((r) => r.json()).then((c) => { const it = c.items.find((x) => x.id === ${itemId}); return it && it[${S(prop)}] === ${S(v)}; })`, 6000);
  const installStubs = () =>
    js(`(() => {
      window.__printed = [];
      window.__files = [];
      if (!window.__wfOrig) window.__wfOrig = XLSX.writeFile;
      XLSX.writeFile = (wb, name) => { window.__files.push({ name, b64: XLSX.write(wb, { type: "base64", bookType: "xlsx" }) }); };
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
  const lastPrint = () => js(`window.__printed[window.__printed.length - 1] || ""`);
  const readFile = (i) =>
    js(`(() => { const f = window.__files[${i}]; if (!f) return null; const wb = XLSX.read(f.b64, { type: "base64" }); const ws = wb.Sheets[wb.SheetNames[0]];
      return { name: f.name, sheet: wb.SheetNames[0], rows: XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }), skuTypes: Object.keys(ws).filter((k) => /^B\\d+$/.test(k) && +k.slice(1) > 5).map((k) => ws[k].t) }; })()`);

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.clear(); localStorage.setItem('qv_server_url', ${S(API)}); sessionStorage.clear(); sessionStorage.setItem('qv_unlocked', '1'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && el.classList.contains("al-hidden"); })()`, 8000);
    await waitFor(`!!document.getElementById("kk-new")`, 8000);
    await sleep(800);

    // ---------- 1. Menu ----------
    phase = "1-Menu";
    const menu = await js(`(() => { const a = document.querySelector('.menu-item[data-target="page-stockcount"]'); const g = a?.closest(".menu-group");
      return { text: a?.textContent.replace(/\\s+/g, " ").trim(), group: g?.querySelector(".menu-title")?.textContent.trim(), prev: a?.previousElementSibling?.dataset.target,
        kbd: !!a?.querySelector("kbd"), pos: document.querySelector('.menu-item[data-target="page-pos"]').title, video: document.querySelector('.menu-item[data-target="page-video"]').title,
        settings: document.querySelector('.menu-item[data-target="page-settings"]').title, icon: a?.querySelector("i")?.className }; })()`);
    check("Menu: mục 'Kiểm kê kho' trong nhóm KHO & SẢN PHẨM, ngay sau Nhập hàng", menu.text === "Kiểm kê kho" && menu.group === "KHO & SẢN PHẨM" && menu.prev === "page-purchases", menu);
    check("Không chiếm phím Alt: POS vẫn Alt+6, Video vẫn Alt+0", !menu.kbd && /\(Alt\+6\)$/.test(menu.pos) && /\(Alt\+0\)$/.test(menu.video) && menu.settings === "", menu);
    await key("6", ["alt"]);
    check("Alt+6 -> Bán hàng (POS) như cũ", (await activePage()) === "page-pos");
    await key("5", ["alt"]);
    check("Alt+5 -> Nhập hàng như cũ", (await activePage()) === "page-purchases");
    await click('.menu-item[data-target="page-stockcount"]');
    check("Bấm menu -> trang Kiểm kê kho, tiêu đề trên cùng", (await activePage()) === "page-stockcount" && (await text("#header-title")) === "Kiểm kê kho");
    check("Chưa có phiếu: hiện hướng dẫn trống", await waitFor(`/Chưa có phiếu kiểm kê nào/.test(document.getElementById("kk-counts").textContent)`));
    check("4 bước hướng dẫn", (await count(".kk-steps li")) === 4);
    await shot("kk-1-empty");

    // ---------- 2. Lập phiếu ----------
    phase = "2-Lập phiếu";
    await click("#kk-new");
    check("Hộp lập phiếu: 6 loại hàng (kể cả 'Chưa phân loại')", await waitFor(`document.querySelectorAll("#kk-new-cats .kk-cat").length === 6`));
    const catTexts = () => js(`[...document.querySelectorAll("#kk-new-cats .kk-cat")].map((l) => l.querySelector("span").textContent + " " + l.querySelector("small").textContent)`);
    const cats = await catTexts();
    check("  ... đúng thứ tự danh mục, kèm số mã có tồn", cats.join("|") === "CPU 3 mã|Mainboard 2 mã|RAM 3 mã|SSD 2 mã|VGA 2 mã|Chưa phân loại 1 mã", cats);
    check("  ... tên phiếu gợi ý theo tháng", /^Kiểm kê tháng \d\d\/\d{4}$/.test(await js(`document.getElementById("kk-new-title").value`)));
    check("  ... tóm tắt: 13 mã đang có tồn", (await text("#kk-new-sum")) === "Phiếu sẽ có 13 mã hàng (đang có tồn trên app).", await text("#kk-new-sum"));
    await click("#kk-new-instock");
    check("Bỏ 'chỉ hàng có tồn' -> 16 mã, số từng loại đổi", (await text("#kk-new-sum")) === "Phiếu sẽ có 16 mã hàng." && (await catTexts()).includes("Mainboard 3 mã"), await catTexts());
    await click("#kk-new-instock");
    await click('[data-kk-cats="none"]');
    check("Bỏ chọn hết -> nhắc chọn, nút Lập phiếu tắt", (await text("#kk-new-sum")) === "Chọn ít nhất 1 loại hàng." && (await js(`document.getElementById("kk-new-ok").disabled`)));
    await click('[data-kk-cats="all"]');
    check("Chọn tất cả -> nút bật", !(await js(`document.getElementById("kk-new-ok").disabled`)));
    await key("6", ["alt"]);
    check("Đang mở hộp thoại: Alt+6 không chuyển trang", (await activePage()) === "page-stockcount");
    await shot("kk-2-new");
    await key("Escape");
    check("Esc đóng hộp lập phiếu", await waitFor(`document.getElementById("kk-new-modal").hidden`, 2000));
    await click("#kk-new");
    await waitFor(`document.querySelectorAll("#kk-new-cats .kk-cat").length === 6`);
    await js(`document.getElementById("kk-new-title").value = "Kiểm kê cuối tháng 12"; true`);
    await click("#kk-new-ok");
    check("Lập phiếu -> mở phiếu ngay", await waitFor(`!document.getElementById("kk-detail-view").hidden && document.querySelectorAll("#kk-items tr.kk-row").length === 13`, 6000));
    const a1 = await waitAlert(/Đã lập phiếu KK-\d{6}-01 \(13 mã\)/);
    check("  ... báo 'Đã lập phiếu KK-...-01 (13 mã)'", a1.ok, a1.t);
    const countId = await js(`+document.querySelector("#kk-counts tr")?.dataset.kkOpen || null`) || (await srv("")).find((c) => c.code.endsWith("-01")).id;
    check("Tiêu đề, nhãn 'Đang kiểm', 5 ô thống kê, 6 nhóm loại", (await text("#kk-d-title")) === "Kiểm kê cuối tháng 12" && (await text("#kk-d-badge")) === "Đang kiểm" && (await count("#kk-tiles .kk-tile")) === 5 && (await count("#kk-items tr.kk-group")) === 6);
    check("Ô 'Đã đếm' 0 / 13", /^Đã đếm 0 \/ 13 mã/.test(await text("#kk-tiles .kk-tile.prog")), await text("#kk-tiles .kk-tile.prog"));
    check("Giá trị lệch là giá vốn: làm mờ (qv-cost)", (await count("#kk-tiles .kk-tile.val .qv-cost")) === 3 && (await js(`document.body.classList.contains("cost-hidden")`)));
    await shot("kk-3-detail");

    // ---------- 3. Gõ số ----------
    phase = "3-Gõ số";
    let rows = await rowsInfo();
    const [r1, r2, r3, r4, r5, r6, r7] = rows;
    await click(`.kk-qty[data-id="${r1.id}"]`);
    await type(String(r1.sys));
    await key("Return");
    check("Gõ số bằng số trên app + Enter -> dòng 'Khớp', xuống dòng dưới", (await activeId()) === r2.id && (await rowsInfo())[0].st === "match" && (await rowsInfo())[0].diff === "Khớp");
    check("  ... đã lưu lên máy chủ", await waitSaved(countId, r1.id, "counted_qty", r1.sys));
    await type(String(r2.sys - 1));
    await key("Return");
    await type(String(r3.sys + 2));
    await key("Down");
    rows = await rowsInfo();
    check("Thiếu 1 -> '−1' (đỏ), thừa 2 -> '+2' (vàng), phím ↓ cũng lưu", rows[1].st === "short" && rows[1].diff === "−1" && rows[2].st === "over" && rows[2].diff === "+2" && (await activeId()) === r4.id, rows.slice(0, 3));
    await type("7");
    await key("Escape");
    check("Esc: trả lại số cũ (trống), không lưu", (await js(`document.querySelector('.kk-qty[data-id="${r4.id}"]').value`)) === "" && (await activeId()) === r4.id);
    await type("a5b");
    check("Chỉ nhận chữ số (gõ 'a5b' -> '5')", (await js(`document.activeElement.value`)) === "5");
    await key("Up");
    check("Phím ↑: lưu rồi lên dòng trên", (await activeId()) === r3.id && (await rowsInfo())[3].val === "5");
    await click(`.kk-qty[data-id="${r4.id}"]`);
    const sel = await js(`[document.activeElement.selectionStart, document.activeElement.selectionEnd, document.activeElement.value.length]`);
    check("Bấm chuột vào ô có số: chọn sẵn cả số (gõ là đè)", sel[0] === 0 && sel[1] === sel[2] && sel[2] === 1, sel);
    await key("Backspace");
    await key("Return");
    check("Xóa số + Enter -> chưa đếm", (await rowsInfo())[3].st === "none" && (await waitSaved(countId, r4.id, "counted_qty", null)));
    check("Lưu xong cả 3 dòng trên máy chủ", (await waitSaved(countId, r2.id, "counted_qty", r2.sys - 1)) && (await waitSaved(countId, r3.id, "counted_qty", r3.sys + 2)));
    check("Ô thống kê: đã đếm 3, khớp 1, thiếu 1, thừa 1", /^Đã đếm 3 \/ 13/.test(await text("#kk-tiles .prog")) && /Khớp 1 mã/.test(await text("#kk-tiles .match")) && /Thiếu 1 mã/.test(await text("#kk-tiles .short")) && /Thừa 1 mã/.test(await text("#kk-tiles .over")));
    check("Nút lọc có số: Lệch 2, Chưa đếm 10", /Lệch 2/.test(await text(".kk-seg-diff")) && /Chưa đếm 10/.test(await text(".kk-seg-none")));
    // Ghi chú
    await click(`.kk-note-in[data-id="${r2.id}"]`);
    await type("  vỏ hộp rách  ");
    await key("Tab");
    check("Ghi chú: rời ô là lưu (bỏ khoảng trắng thừa)", await waitSaved(countId, r2.id, "note", "vỏ hộp rách"));
    // Số quá lớn
    await click(`.kk-qty[data-id="${r5.id}"]`);
    await type("12345678");
    check("Ô số tối đa 7 chữ số", (await js(`document.activeElement.value`)) === "1234567");
    await key("Return");
    check("Số > 1.000.000 -> ô đỏ, không xuống dòng, không lưu", (await js(`document.querySelector('.kk-qty[data-id="${r5.id}"]').classList.contains("is-invalid")`)) && (await activeId()) === r5.id && (await srvItem(countId, r5.id)).counted_qty === null);
    await key("Escape");
    check("  ... Esc trả lại, hết đỏ", !(await js(`document.querySelector('.kk-qty[data-id="${r5.id}"]').classList.contains("is-invalid")`)) && (await js(`document.querySelector('.kk-qty[data-id="${r5.id}"]').value`)) === "");
    await shot("kk-4-typing");

    // ---------- 4. Lọc ----------
    phase = "4-Lọc";
    await click("#kk-tiles .kk-tile.short");
    check("Bấm ô 'Thiếu' -> chỉ còn mã thiếu, ô sáng", (await count("#kk-items tr.kk-row")) === 1 && (await js(`document.querySelector("#kk-tiles .short").classList.contains("on")`)) && /on/.test(await js(`document.querySelector(".kk-seg-short").className`)));
    await click("#kk-tiles .kk-tile.short");
    check("Bấm lại -> bỏ lọc", (await count("#kk-items tr.kk-row")) === 13);
    await click(".kk-seg-diff");
    check("Nút 'Lệch' -> mã thiếu + thừa", (await count("#kk-items tr.kk-row")) === 2);
    await click(".kk-seg-all");
    await click("#kk-q");
    await type("ryzen");
    check("Tìm 'ryzen' -> 1 mã", await waitFor(`document.querySelectorAll("#kk-items tr.kk-row").length === 1 && /Ryzen/.test(document.querySelector("#kk-items tr.kk-row").textContent)`, 2000));
    await js(`{ const q = document.getElementById("kk-q"); q.value = "fury"; q.dispatchEvent(new Event("input", { bubbles: true })); } true`);
    check("Tìm 'fury' -> 2 mã RAM Kingston", await waitFor(`document.querySelectorAll("#kk-items tr.kk-row").length === 2`, 2000));
    await js(`{ const q = document.getElementById("kk-q"); q.value = ""; q.dispatchEvent(new Event("input", { bubbles: true })); } true`);
    await waitFor(`document.querySelectorAll("#kk-items tr.kk-row").length === 13`, 2000);
    await js(`{ const s = document.getElementById("kk-cat"); s.value = "SSD"; s.dispatchEvent(new Event("change", { bubbles: true })); } true`);
    check("Lọc loại SSD -> 2 mã, 1 nhóm", (await count("#kk-items tr.kk-row")) === 2 && (await count("#kk-items tr.kk-group")) === 1);
    const noCat = await js(`[...document.querySelectorAll("#kk-cat option")].find((o) => o.textContent === "Chưa phân loại")?.value`);
    await js(`{ const s = document.getElementById("kk-cat"); s.value = ${S(noCat)}; s.dispatchEvent(new Event("change", { bubbles: true })); } true`);
    check("Lọc 'Chưa phân loại' -> keo tản nhiệt", (await count("#kk-items tr.kk-row")) === 1 && /Arctic/.test(await text("#kk-items tr.kk-row")));
    await js(`{ const s = document.getElementById("kk-cat"); s.value = ""; s.dispatchEvent(new Event("change", { bubbles: true })); } true`);

    // ---------- 5. Máy khác nhập số ----------
    phase = "5-Máy khác";
    await click(`.kk-qty[data-id="${r6.id}"]`);
    await type("3");
    await srv(`/${countId}/items`, "PUT", { items: [{ id: r7.id, counted: r7.sys }] }, "other-pc");
    check("Máy khác nhập số -> trang tự cập nhật dòng đó", await waitFor(`document.querySelector('.kk-qty[data-id="${r7.id}"]').value === "${r7.sys}" && document.querySelector('tr[data-id="${r7.id}"]').classList.contains("st-match")`, 4000));
    check("  ... ô đang gõ dở vẫn giữ số + con trỏ", (await activeId()) === r6.id && (await js(`document.activeElement.value`)) === "3");
    await key("Escape");
    await srv(`/${countId}/items`, "PUT", { items: [{ id: r7.id, counted: "" }] }, "other-pc");
    await waitFor(`document.querySelector('.kk-qty[data-id="${r7.id}"]').value === ""`, 4000);

    // ---------- 6. Bán sau lúc lấy số ----------
    phase = "6-Bán sau lúc lấy số";
    const cpu001 = rows.find((r) => r.sku === "CPU-001");
    await T("/t/move", { sku: "CPU-001", n: -1 });
    await click('.menu-item[data-target="page-stockcount"]');
    check("Bán 1 CPU-001 sau lúc lấy số -> 'sau đó −1' + ghi chú đầu bảng", await waitFor(`/sau đó −1/.test(document.querySelector('tr[data-id="${cpu001.id}"] .kk-c-app')?.textContent || "") && !document.getElementById("kk-later").hidden`, 4000));
    const tip = await js(`document.querySelector('tr[data-id="${cpu001.id}"] .kk-later-tag').title`);
    check("  ... rê chuột: số đúng để so", /bán \/ xuất 1/.test(tip) && new RegExp(`số đúng để so là ${cpu001.sys - 1}`).test(tip), tip);

    // ---------- 7. Thêm / bỏ mã ----------
    phase = "7-Thêm bỏ mã";
    await click("#kk-add");
    await type("ssd-003");
    check("Thêm mã: gợi ý mã chưa có trong phiếu", await waitFor(`!document.getElementById("kk-add-list").hidden && /WD Blue SN580/.test(document.getElementById("kk-add-list").textContent)`, 3000));
    await key("Return");
    check("Enter -> thêm vào phiếu, con trỏ ở ô Thực tế dòng mới", await waitFor(`document.querySelectorAll("#kk-items tr.kk-row").length === 14 && document.activeElement?.classList.contains("kk-qty") && /SSD-003/.test(document.activeElement.closest("tr").textContent)`, 4000));
    const a2 = await waitAlert(/Đã thêm SSD-003/);
    check("  ... báo đã thêm", a2.ok, a2.t);
    await type("1");
    await key("Return");
    await click("#kk-add");
    await js(`{ const a = document.getElementById("kk-add"); a.value = ""; } true`);
    await type("CPU-001");
    check("Mã đã có trong phiếu: gợi ý báo không tìm thấy", await waitFor(`/Không tìm thấy mã nào/.test(document.getElementById("kk-add-list").textContent)`, 3000));
    await key("Escape");
    await js(`document.getElementById("kk-add").value = ""; true`);
    const pk = (await rowsInfo()).find((r) => r.sku === "PK-001");
    await click(`.kk-x[data-kk-del="${pk.id}"]`);
    check("Bấm × -> hỏi trước khi bỏ", (await confirmOpen()) && /PK-001/.test(await text(".qv-confirm-overlay .qv-confirm-message")));
    await confirmClick(false);
    check("  ... 'Giữ lại' -> không bỏ", (await count("#kk-items tr.kk-row")) === 14);
    await click(`.kk-x[data-kk-del="${pk.id}"]`);
    await confirmOpen();
    await confirmClick(true);
    check("  ... 'Bỏ khỏi phiếu' -> bỏ (máy chủ cũng bỏ)", (await waitFor(`document.querySelectorAll("#kk-items tr.kk-row").length === 13`, 3000)) && !(await srv(`/${countId}`)).items.some((x) => x.sku === "PK-001"));

    // ---------- 8. In phiếu + xuất Excel ----------
    phase = "8-In + Excel";
    await installStubs();
    check("Mặc định không kèm số trên app", !(await js(`document.getElementById("kk-with-app").checked`)));
    await click("#kk-print");
    await waitFor(`window.__printed.length === 1`, 3000);
    let pr = await lastPrint();
    check("In phiếu: tiêu đề, tên cửa hàng, 13 dòng, cột Thực tế trống, chữ ký", /PHIẾU KIỂM KÊ KHO/.test(pr) && /Máy tính Quốc Vượng \(test\)/.test(pr) && (pr.match(/<td class="box"><\/td>/g) || []).length === 13 && /Người kiểm kê/.test(pr) && !/Trên app/.test(pr), pr.slice(0, 400));
    await click("#kk-with-app");
    await click("#kk-print");
    await waitFor(`window.__printed.length === 2`, 3000);
    pr = await lastPrint();
    check("Tích 'Kèm số trên app' -> phiếu in có cột Trên app; nhớ lựa chọn", /<th class="n">Trên app<\/th>/.test(pr) && (await js(`localStorage.getItem("qv_kk_with_app")`)) === "1");
    await click("#kk-with-app");
    await click("#kk-export");
    await waitFor(`window.__files.length === 1`, 3000);
    const x1 = await readFile(0);
    const hdr = x1.rows[4];
    check("Xuất Excel: tên file, trang 'KiemKe', dòng tiêu đề cột ở dòng 5", /^Kiem_ke_KK-\d{6}-01\.xlsx$/.test(x1.name) && x1.sheet === "KiemKe" && hdr.join("|") === "STT|Mã SKU|Tên sản phẩm|Loại|Hãng|Thực tế|Ghi chú", { name: x1.name, hdr });
    check("  ... 13 dòng, mã SKU dạng chữ, có sẵn số đã nhập", x1.rows.length - 5 === 13 && x1.skuTypes.every((t) => t === "s") && x1.rows.slice(5).some((r) => r[5] === r1.sys), x1.rows.slice(5, 8));

    // ---------- 9. Nhập Excel đã điền ----------
    phase = "9-Nhập Excel";
    const vga009 = "VGA-009";
    const fill = await js(`(() => {
      const f = window.__files[0]; const wb = XLSX.read(f.b64, { type: "base64" }); const ws = wb.Sheets.KiemKe;
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
      const app = ${S(Object.fromEntries((rows).map((r) => [r.sku, r.sys])))};
      const out = rows.slice(0, 5);
      const body = rows.slice(5);
      body.forEach((r, i) => {
        const sku = r[1];
        if (sku === "SSD-001" || sku === "MB-002") r[5] = null;                // để trống
        else if (sku === "RAM-001") r[5] = "mười";                              // sai
        else if (sku === ${S(r2.sku)}) r[5] = app[sku] - 1;                     // giữ như đã gõ (thiếu 1)
        else if (sku === ${S(r1.sku)}) r[5] = app[sku] + 1;                     // đổi số đã có (khớp -> thừa 1)
        else if (sku === ${S(r3.sku)}) { /* giữ số đã gõ */ }
        else if (sku === "VGA-001") { r[5] = app[sku] - 2; r[6] = "1 card bảo hành"; }
        else if (sku !== "SSD-003") r[5] = app[sku] ?? 0;
        out.push(r);
      });
      out.push([99, ${S(vga009)}, "MSI GT 1030 2GB", "VGA", "MSI", 2, "tìm thấy trong tủ"]);   // có trên app, chưa có trong phiếu
      out.push([100, "KHONG-CO-123", "Hàng lạ", null, null, 1, null]);                       // không có trên app
      out.push([101, "vga-002", null, null, null, 0, "trùng mã (dòng cuối)"]);                  // lặp mã: lấy dòng cuối
      const ws2 = XLSX.utils.aoa_to_sheet(out);
      const wb2 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb2, ws2, "KiemKe");
      const buf = XLSX.write(wb2, { type: "array", bookType: "xlsx" });
      const file = new File([buf], "Kiem_ke_da_dien.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const dt = new DataTransfer(); dt.items.add(file);
      const inp = document.getElementById("kk-import-file"); inp.files = dt.files; inp.dispatchEvent(new Event("change", { bubbles: true }));
      return out.length;
    })()`);
    check("Chọn file đã điền -> hộp xem trước", (await waitFor(`!document.getElementById("kk-imp-modal").hidden && document.querySelectorAll("#kk-imp-body li").length > 3`, 5000)) && fill > 15);
    const imp = await js(`[...document.querySelectorAll("#kk-imp-body li")].map((l) => l.className + ": " + l.textContent.replace(/\\s+/g, " ").trim())`);
    const has = (re) => imp.some((l) => re.test(l));
    check("  ... số mã sẽ nhập", has(/^ok: 11 mã có số thực tế/), imp);
    check("  ... báo mã đã có số sẽ đổi theo file", has(new RegExp(`^warn: 1 mã đã có số trong app sẽ đổi theo file: ${r1.sku}: ${r1.sys} → ${r1.sys + 1}`)), imp);
    check("  ... mã chưa có trong phiếu sẽ thêm vào", has(/^info: 1 mã có trên app nhưng chưa có trong phiếu sẽ được thêm vào phiếu: VGA-009/), imp);
    check("  ... mã không có trên app bỏ qua", has(/^err: 1 mã không có trên app, bỏ qua: KHONG-CO-123/), imp);
    check("  ... số sai, báo dòng Excel", has(/^err: 1 dòng số thực tế không hợp lệ .* dòng \d+ \(RAM-001: mười\)/), imp);
    check("  ... mã lặp, dòng để trống", has(/^warn: Mã bị lặp trong file, lấy dòng cuối: vga-002/) && has(/^muted: 2 dòng để trống cột Thực tế/), imp);
    check("  ... nút 'Nhập 11 mã'", (await text("#kk-imp-ok")) === "Nhập 11 mã");
    await shot("kk-5-import");
    await click("#kk-imp-ok");
    check("Nhập -> đóng hộp, báo kết quả", (await waitFor(`document.getElementById("kk-imp-modal").hidden`, 5000)));
    const a3 = await waitAlert(/Đã nhập số cho 11 mã, thêm 1 mã vào phiếu\. Bỏ qua 1 mã không có trên app\./);
    check("  ... 'Đã nhập số cho 11 mã, thêm 1 mã vào phiếu. Bỏ qua 1 mã...'", a3.ok, a3.t);
    let c = await srv(`/${countId}`);
    const it = (sku) => c.items.find((x) => x.sku === sku);
    check("Máy chủ: số theo file, ghi chú, mã thêm (số trên app 0, đếm 2)", it(r1.sku).counted_qty === r1.sys + 1 && it("VGA-001").note === "1 card bảo hành" && it("VGA-009")?.system_qty === 0 && it("VGA-009")?.counted_qty === 2 && it("VGA-002").counted_qty === 0 && it("VGA-002").note === "trùng mã (dòng cuối)", c.items.map((x) => [x.sku, x.system_qty, x.counted_qty, x.note]));
    check("  ... dòng để trống / sai giữ nguyên", it("SSD-001").counted_qty === null && it("MB-002").counted_qty === null && it("RAM-001").counted_qty === null && it("SSD-003").counted_qty === 1);
    check("Bảng cập nhật: 14 dòng", (await count("#kk-items tr.kk-row")) === 14);
    await shot("kk-6-after-import");

    // ---------- 9b. Đã bù đơn ----------
    phase = "9b-Đã bù đơn";
    // CPU-001 đã bán 1 sau lúc lấy số (bước 6). Đếm thiếu 1 -> làm đơn bù -> bấm "Đã bù đơn?"
    const cpuTr = `tr[data-id="${cpu001.id}"]`;
    await click(`.kk-qty[data-id="${cpu001.id}"]`);
    await type(String(cpu001.sys - 1));
    await key("Return");
    check("CPU-001 đếm thiếu 1 (có 'sau đó −1') -> nút 'Đã bù đơn?' + hướng dẫn đầu bảng", await waitFor(`!!document.querySelector('${cpuTr} [data-kk-settle]') && /Đã bù đơn\\?/.test(document.getElementById("kk-later").textContent)`, 4000));
    check("  ... chỉ dòng có 'sau đó' cùng chiều mới có nút", (await count("[data-kk-settle]")) === 1);
    await click(`${cpuTr} [data-kk-settle]`);
    const smsg = (await confirmOpen()) ? await text(".qv-confirm-overlay .qv-confirm-message") : "";
    check("Bấm -> hỏi trước, nói rõ lệch lúc đếm / sau đó / kết quả", /Lệch lúc đếm −1/.test(smsg) && /bán \/ xuất 1/.test(smsg) && /khớp/.test(smsg), smsg);
    await shot("kk-13-settle-confirm");
    await confirmClick(false);
    check("  ... 'Thôi' -> không đổi", (await srvItem(countId, cpu001.id)).settled === false);
    await click(`${cpuTr} [data-kk-settle]`);
    await confirmOpen();
    await confirmClick(true);
    check(
      "Đồng ý -> dòng 'Đã bù đơn', hết 'sau đó', máy chủ settled",
      (await waitFor(`(() => { const tr = document.querySelector('${cpuTr}'); return tr.classList.contains("st-settled") && /Đã bù đơn/.test(tr.querySelector(".kk-c-diff").textContent) && !/sau đó/.test(tr.querySelector(".kk-c-app").textContent); })()`, 4000)) &&
        (await srvItem(countId, cpu001.id)).settled === true,
    );
    check("  ... nút lọc 'Đã bù đơn 1', ô Khớp ghi thêm", /Đã bù đơn 1/.test(await text("#kk-seg")) && /Thêm 1 mã khớp sau khi bù đơn/.test(await text("#kk-tiles")), [await text("#kk-seg"), await text("#kk-tiles")]);
    await click('#kk-seg [data-kk-status="settled"]');
    check("  ... lọc 'Đã bù đơn' -> chỉ CPU-001", (await count("#kk-items tr.kk-row")) === 1 && (await rowsInfo())[0].sku === "CPU-001");
    await shot("kk-14-settled");
    await click('#kk-seg [data-kk-status="all"]');
    await srv(`/${countId}/items/${cpu001.id}/settle`, "POST", { settled: false }, "other-pc");
    check("Máy khác bỏ bù đơn -> máy này thành thiếu lại, có nút", await waitFor(`document.querySelector('${cpuTr}').classList.contains("st-short") && !!document.querySelector('${cpuTr} [data-kk-settle]')`, 4000));
    await srv(`/${countId}/items/${cpu001.id}/settle`, "POST", { settled: true }, "other-pc");
    check("Máy khác bấm bù đơn -> máy này cập nhật", await waitFor(`document.querySelector('${cpuTr}').classList.contains("st-settled")`, 4000));
    await click(`${cpuTr} [data-kk-unsettle]`);
    check("Bấm 'bỏ' -> thiếu lại", (await waitFor(`document.querySelector('${cpuTr}').classList.contains("st-short")`, 4000)) && (await srvItem(countId, cpu001.id)).settled === false);
    await click(`${cpuTr} [data-kk-settle]`);
    await confirmOpen();
    await confirmClick(true);
    await waitFor(`document.querySelector('${cpuTr}').classList.contains("st-settled")`, 4000);

    // ---------- 10. Báo cáo ----------
    phase = "10-Báo cáo";
    await click("#kk-report-print");
    await waitFor(`window.__printed.length === 3`, 3000);
    pr = await lastPrint();
    const s0 = (await rowsInfo()).reduce((a, r) => ((a[r.st] = (a[r.st] || 0) + 1), a), {});
    check("In báo cáo lệch: tiêu đề, cảnh báo chưa chốt, bảng hàng lệch + chưa đếm", /BÁO CÁO KIỂM KÊ KHO/.test(pr) && /Phiếu chưa chốt/.test(pr) && new RegExp(`Hàng lệch \\(${(s0.short || 0) + (s0.over || 0)} mã\\)`).test(pr) && new RegExp(`Chưa đếm \\(${s0.none} mã\\)`).test(pr), { s0, pr: pr.slice(0, 300) });
    check("  ... đang che giá vốn -> không in giá trị lệch", !/Giá trị lệch/.test(pr));
    check("  ... mục riêng 'Đã bù đơn (1 mã)': CPU-001, lệch lúc đếm −1, đơn bù −1", /<h2>Đã bù đơn \(1 mã\)<\/h2>/.test(pr) && /Lệch lúc đếm/.test(pr) && /CPU-001[\s\S]*?−1<\/td>[\s\S]*?−1<\/td>/.test(pr.slice(pr.indexOf("Đã bù đơn (1 mã)"))), pr.slice(pr.indexOf("Đã bù đơn"), pr.indexOf("Đã bù đơn") + 900));
    check("  ... ô tổng có cột 'Đã bù đơn'", /<th>Đã bù đơn<\/th>/.test(pr));
    await click("#kk-report-xlsx");
    await waitFor(`window.__files.length === 2`, 3000);
    const x2 = await readFile(1);
    check("Excel báo cáo: tên file, không cột giá trị (đang che)", /^Bao_cao_kiem_ke_KK-\d{6}-01\.xlsx$/.test(x2.name) && !x2.rows.some((r) => r.includes("Giá trị lệch")) && x2.rows.some((r) => r[0] === "Thiếu (mã)"), x2.rows.slice(0, 14));
    const xs = x2.rows.findIndex((r) => /^ĐÃ BÙ ĐƠN \(1 mã\)/.test(r[0] || ""));
    check("  ... Excel có mục 'ĐÃ BÙ ĐƠN': CPU-001, lệch lúc đếm -1, đơn bù -1", xs > 0 && x2.rows[xs + 2]?.[1] === "CPU-001" && x2.rows[xs + 2]?.[6] === -1 && x2.rows[xs + 2]?.[7] === -1 && x2.rows.some((r) => r[0] === "Đã bù đơn (khớp sau khi tính đơn bù)" && r[1] === 1), x2.rows.slice(Math.max(0, xs - 1), xs + 4));

    // ---------- 11. Chốt ----------
    phase = "11-Chốt";
    await click("#kk-finish");
    check("Chốt khi còn mã chưa đếm: hỏi 3 lựa chọn", (await waitFor(`!document.getElementById("kk-choice").hidden`, 3000)) && (await count("#kk-choice-btns button")) === 3 && new RegExp(`Còn ${s0.none} mã chưa nhập số`).test(await text("#kk-choice-msg")));
    await key("6", ["alt"]);
    check("  ... Alt+6 không chuyển trang khi đang hỏi", (await activePage()) === "page-stockcount");
    await shot("kk-7-finish-choice");
    await key("Escape");
    check("  ... Esc = quay lại, chưa chốt", (await waitFor(`document.getElementById("kk-choice").hidden`, 2000)) && (await srv(`/${countId}`)).status === "OPEN");
    await click("#kk-finish");
    await waitFor(`!document.getElementById("kk-choice").hidden`, 3000);
    await click('#kk-choice-btns [data-kk-choice="1"]');
    check("'Để Chưa đếm' -> Đã chốt", await waitFor(`document.getElementById("kk-d-badge").textContent.includes("Đã chốt")`, 4000));
    await dismissAlert();
    c = await srv(`/${countId}`);
    check("  ... máy chủ DONE, mã chưa đếm vẫn trống", c.status === "DONE" && c.items.filter((x) => x.counted_qty === null).length === s0.none);
    const lock = await js(`({ ro: [...document.querySelectorAll("#kk-items .kk-qty")].every((i) => i.readOnly), add: document.getElementById("kk-add-wrap").hidden,
      imp: document.getElementById("kk-import").disabled, fin: document.getElementById("kk-finish").hidden, reo: !document.getElementById("kk-reopen").hidden, x: document.querySelectorAll(".kk-x").length,
      foot: document.getElementById("kk-foot").textContent })`);
    check("Đã chốt: ô số chỉ đọc, ẩn thêm mã / nút ×, tắt nhập Excel, hiện 'Mở lại phiếu'", lock.ro && lock.add && lock.imp && lock.fin && lock.reo && lock.x === 0 && /Phiếu đã chốt lúc/.test(lock.foot), lock);
    check("  ... CPU-001 vẫn 'Đã bù đơn', không còn nút bù / bỏ", (await js(`document.querySelector('${cpuTr}').classList.contains("st-settled")`)) && (await count("[data-kk-settle],[data-kk-unsettle]")) === 0);
    await click(`.kk-qty[data-id="${r5.id}"]`);
    await type("9");
    check("  ... gõ vào ô đã chốt không đổi gì", (await js(`document.querySelector('.kk-qty[data-id="${r5.id}"]').value`)) === "" && (await srvItem(countId, r5.id)).counted_qty === null);
    await shot("kk-8-done");
    await click("#kk-reopen");
    check("Mở lại phiếu -> sửa được", (await waitFor(`document.getElementById("kk-d-badge").textContent.includes("Đang kiểm") && !document.querySelector("#kk-items .kk-qty").readOnly`, 4000)) && (await srv(`/${countId}`)).status === "OPEN");
    await click("#kk-finish");
    await waitFor(`!document.getElementById("kk-choice").hidden`, 3000);
    await click('#kk-choice-btns [data-kk-choice="2"]');
    await waitFor(`document.getElementById("kk-d-badge").textContent.includes("Đã chốt")`, 4000);
    await dismissAlert();
    c = await srv(`/${countId}`);
    check("Chốt 'Coi là 0' -> mã chưa đếm = 0 (thiếu)", c.items.every((x) => x.counted_qty !== null) && c.items.find((x) => x.sku === "SSD-001").counted_qty === 0 && /Thiếu/.test(await text("#kk-tiles .short")));

    // ---------- 12. F5, danh sách, đổi tên ----------
    phase = "12-F5";
    await win.webContents.reload();
    await waitFor(`!!document.getElementById("kk-d-title") && document.getElementById("page-stockcount").classList.contains("active")`, 8000);
    check("F5: mở lại đúng trang + đúng phiếu", await waitFor(`!document.getElementById("kk-detail-view").hidden && document.getElementById("kk-d-title").textContent === "Kiểm kê cuối tháng 12" && document.querySelectorAll("#kk-items tr.kk-row").length === 14`, 8000));
    await installStubs();
    await click("#kk-d-rename");
    await js(`document.getElementById("kk-d-title-input").value = ""; true`);
    await type("Kiểm kê tháng 12/2026 (đã chốt)");
    await key("Return");
    check("Đổi tên phiếu đã chốt (Enter lưu)", (await text("#kk-d-title")) === "Kiểm kê tháng 12/2026 (đã chốt)" && (await waitFor(`fetch(${S(API + "/api/stock-counts/")} + ${countId}).then((r) => r.json()).then((c) => c.title === "Kiểm kê tháng 12/2026 (đã chốt)")`, 3000)));
    await click("#kk-back");
    check("Về danh sách: 1 phiếu, đã chốt, số khớp / thiếu / thừa", await waitFor(`document.querySelectorAll("#kk-counts tr.kk-count-row").length === 1`, 3000));
    const lr = await js(`[...document.querySelectorAll("#kk-counts tr.kk-count-row td")].map((td) => td.textContent.replace(/\\s+/g, " ").trim())`);
    check("  ... dòng phiếu: mã, tên, Đã chốt, 14/14", /^KK-\d{6}-01$/.test(lr[0]) && lr[1] === "Kiểm kê tháng 12/2026 (đã chốt)" && lr[3] === "Đã chốt" && lr[4] === "14/14", lr);
    check("  ... cột Khớp ghi '+1 bù đơn'", /\+1 bù đơn/.test(lr[5]), lr[5]);
    await shot("kk-9-list");
    await js(`document.querySelector("#kk-counts tr.kk-count-row").focus(); true`);
    await key("Return");
    check("Enter trên dòng phiếu -> mở phiếu", await waitFor(`!document.getElementById("kk-detail-view").hidden`, 3000));

    // ---------- 13. Lập phiếu thứ 2 rồi xóa; phiếu đang mở được nhắc ----------
    phase = "13-Xóa phiếu";
    await click("#kk-back");
    await click("#kk-new");
    await waitFor(`document.querySelectorAll("#kk-new-cats .kk-cat").length === 6`);
    await click('[data-kk-cats="none"]');
    await click("#kk-new-cats .kk-cat:nth-child(5) input");
    await click("#kk-new-ok");
    await waitFor(`!document.getElementById("kk-detail-view").hidden && document.querySelectorAll("#kk-items tr.kk-row").length === 2`, 5000);
    await dismissAlert();
    check("Phiếu chỉ loại VGA: 2 mã, ghi phạm vi", (await count("#kk-items tr.kk-row")) === 2 && /Loại: VGA/.test(await text("#kk-d-meta")), await text("#kk-d-meta"));
    await click("#kk-back");
    await click("#kk-new");
    check("Lập phiếu khi đang có phiếu chưa chốt -> nhắc, có link mở", await waitFor(`!document.getElementById("kk-new-open").hidden && /1 phiếu chưa chốt/.test(document.getElementById("kk-new-open").textContent)`, 3000));
    await click("#kk-new-open [data-kk-goto]");
    check("  ... bấm link -> mở phiếu đó", await waitFor(`!document.getElementById("kk-detail-view").hidden && document.querySelectorAll("#kk-items tr.kk-row").length === 2 && document.getElementById("kk-new-modal").hidden`, 3000));
    await click("#kk-more");
    check("Nút … -> menu (lấy lại số, xóa phiếu)", await shown("#kk-menu"));
    await click("#kk-delete");
    check("Xóa phiếu: hỏi trước", (await confirmOpen()) && /Xóa phiếu KK-\d{6}-02\?/.test(await text(".qv-confirm-overlay .qv-confirm-title")));
    await confirmClick(true);
    check("  ... đã xóa, về danh sách còn 1 phiếu", (await waitFor(`!document.getElementById("kk-list-view").hidden && document.querySelectorAll("#kk-counts tr.kk-count-row").length === 1`, 4000)) && (await srv("")).length === 1);
    await dismissAlert();

    // ---------- 14. Màn hình nhỏ, tiêu đề cột dính ----------
    phase = "14-Bố cục";
    await click("#kk-counts tr.kk-count-row");
    await waitFor(`!document.getElementById("kk-detail-view").hidden`, 3000);
    win.setSize(W, 640);
    await sleep(500);
    const stick = await js(`(() => { const w = document.querySelector(".content-wrapper"); w.scrollTop = 600; const th = document.querySelector(".kk-items thead th"); return { th: Math.round(th.getBoundingClientRect().top), w: Math.round(w.getBoundingClientRect().top), scrolled: w.scrollTop }; })()`);
    check("Cuộn xuống: tiêu đề cột dính trên cùng", stick.scrolled > 0 && Math.abs(stick.th - stick.w) <= 2, stick);
    await shot("kk-10-sticky");
    await js(`document.querySelector(".content-wrapper").scrollTop = 0; true`);
    for (const [w, h] of [[1366, 768], [1100, 800]]) {
      win.setSize(w, h);
      await sleep(600);
      const lay = await js(`(() => { const p = document.querySelector(".kk-page"); const wr = document.querySelector(".content-wrapper"); const t = document.querySelector(".kk-items");
        const ths = [...t.querySelectorAll("thead th")]; const last = ths[ths.length - 1].getBoundingClientRect();
        return { over: wr.scrollWidth > wr.clientWidth + 1, table: Math.round(t.getBoundingClientRect().right), page: Math.round(p.getBoundingClientRect().right),
          name: Math.round(ths[2].getBoundingClientRect().width), headEnd: Math.round(last.right), tiles: new Set([...document.querySelectorAll("#kk-tiles .kk-tile")].map((x) => Math.round(x.getBoundingClientRect().top))).size }; })()`);
      check(`Màn ${w}px: không tràn ngang, cột tên đủ rộng, tiêu đề cột kín bảng`, !lay.over && lay.table <= lay.page + 1 && lay.name >= 200 && Math.abs(lay.headEnd - lay.table) <= 2 && lay.tiles <= 2, lay);
      await shot(`kk-11-${w}`);
    }
    win.setSize(W, H);
    await sleep(300);
    await click("#kk-back");
    win.setSize(1100, 800);
    await sleep(500);
    await shot("kk-12-list-1100");
    win.setSize(W, H);

    // ---------- 15. Serial + cân bằng kho ----------
    phase = "15-Serial";
    await T("/t/serials", { sku: "VGA-001", serials: ["VGA1-SN1", "VGA1-SN2", "VGA1-SN3"] });
    await T("/t/serials", { sku: "VGA-002", serials: ["OLD-SN"], status: "SOLD" });
    const k3 = await srv("", "POST", { title: "Kiểm serial VGA", categories: ["VGA"] });
    check("Phiếu VGA (máy khác lập) hiện trong danh sách", await waitFor(`!!document.querySelector('[data-kk-open="${k3.id}"]')`, 6000), k3);
    await click(`[data-kk-open="${k3.id}"]`);
    await waitFor(`!document.getElementById("kk-detail-view").hidden && document.querySelectorAll("#kk-items tr.kk-row").length === 2`, 5000);
    let c3 = await srv(`/${k3.id}`);
    const vid = (sku) => c3.items.find((x) => x.sku === sku)?.id;
    const v1 = vid("VGA-001");
    const v2 = vid("VGA-002");
    const chip = (id) => text(`tr[data-id="${id}"] .kk-sn`);
    const chipIs = (id, cls) => js(`!!document.querySelector('tr[data-id="${id}"] .kk-sn')?.classList.contains(${S(cls)})`);
    check("Mã có serial trong kho: nút 'S/N 0/3' ở tên hàng", (await chip(v1)) === "S/N 0/3", await chip(v1));
    check("  ... mã không có serial trong kho: không có nút S/N", (await count(`tr[data-id="${v2}"] .kk-sn`)) === 0);

    await click(`tr[data-id="${v1}"] .kk-sn`);
    check(
      "Bấm S/N -> hộp serial: 3 serial chưa thấy, có ô quét",
      (await waitFor(`!document.getElementById("kk-sn-modal").hidden && document.querySelectorAll("#kk-sn-list .kk-sn-row.wait").length === 3`, 3000)) && (await shown("#kk-sn-input")),
    );
    await click('#kk-sn-list [data-kk-sn-tick="VGA1-SN1"]');
    check(
      "Tích VGA1-SN1 -> đã thấy, Thực tế = 1 (máy chủ + ô số)",
      (await waitSaved(k3.id, v1, "counted_qty", 1)) &&
        (await waitFor(`document.querySelector('.kk-qty[data-id="${v1}"]').value === "1" && document.querySelectorAll("#kk-sn-list .kk-sn-row.ok").length === 1`, 3000)),
    );
    check("  ... nút S/N thành 1/3, màu vàng (còn chưa thấy)", (await chip(v1)) === "S/N 1/3" && (await chipIs(v1, "warn")), await chip(v1));
    await click("#kk-sn-input");
    await type("VGA1-SN2");
    await key("Return");
    check(
      "Quét VGA1-SN2 trong hộp -> báo đã thấy, Thực tế = 2, ô quét trống để quét tiếp",
      (await waitSaved(k3.id, v1, "counted_qty", 2)) && (await waitFor(`/đã thấy/.test(document.getElementById("kk-sn-msg").textContent) && document.getElementById("kk-sn-input").value === ""`, 3000)),
      await text("#kk-sn-msg"),
    );
    await type("LA-001");
    await key("Return");
    check(
      "Quét serial lạ LA-001 -> báo serial lạ, tính thừa, Thực tế = 3",
      (await waitSaved(k3.id, v1, "counted_qty", 3)) && (await waitFor(`/serial lạ/.test(document.getElementById("kk-sn-msg").textContent) && document.querySelectorAll("#kk-sn-list .kk-sn-row.extra").length === 1`, 3000)),
      await text("#kk-sn-msg"),
    );
    check("  ... nút S/N '2/3 · +1 lạ', màu đỏ", (await chip(v1)) === "S/N 2/3 · +1 lạ" && (await chipIs(v1, "bad")), await chip(v1));
    await shot("kk-13-serial");
    await click('#kk-sn-list [data-kk-sn-untick="LA-001"]');
    check("Bỏ serial lạ (quét nhầm) -> Thực tế về 2", (await waitSaved(k3.id, v1, "counted_qty", 2)) && (await waitFor(`document.querySelectorAll("#kk-sn-list .kk-sn-row.extra").length === 0`, 3000)));
    await key("Escape");
    check("Esc đóng hộp serial", await waitFor(`document.getElementById("kk-sn-modal").hidden`, 2000));
    await click("#kk-q");
    await type("sn3");
    check("Tìm theo serial (sn3) -> ra VGA-001", await waitFor(`document.querySelectorAll("#kk-items tr.kk-row").length === 1 && document.querySelector("#kk-items tr.kk-row .kk-sku").textContent === "VGA-001"`, 2000));
    await js(`(() => { const q = document.getElementById("kk-q"); q.value = ""; q.dispatchEvent(new Event("input")); return true; })()`);
    await waitFor(`document.querySelectorAll("#kk-items tr.kk-row").length === 2`, 2000);

    phase = "15-Quét cả phiếu";
    await click("#kk-scan");
    check("Nút 'Quét serial' -> hộp quét, con trỏ ở ô quét", await waitFor(`!document.getElementById("kk-scan-modal").hidden && document.activeElement?.id === "kk-scan-input"`, 3000));
    await type("OLD-SN");
    await key("Return");
    check(
      "Quét OLD-SN (đã bán, của VGA-002) -> serial lạ tính thừa cho VGA-002",
      (await waitFor(`(document.querySelector("#kk-scan-log li.warn")?.textContent || "").includes("VGA-002")`, 4000)) && (await waitSaved(k3.id, v2, "counted_qty", 1)),
      await text("#kk-scan-log"),
    );
    await type("KHONG-CO-SN");
    await key("Return");
    check("Quét serial không có trên app -> báo đỏ + ô chọn mã hàng", await waitFor(`!!document.querySelector('#kk-scan-log li.bad .kk-scan-assign[data-serial="KHONG-CO-SN"]')`, 4000));
    await click("#kk-scan-log .kk-scan-assign input");
    await type("VGA-009");
    await js(`document.querySelector("#kk-scan-log .kk-scan-assign").requestSubmit(); true`);
    check(
      "Gõ mã VGA-009 cho serial đó -> thêm VGA-009 (tồn 0) vào phiếu, tính thừa",
      await waitFor(`!document.querySelector("#kk-scan-log .kk-scan-assign") && document.querySelectorAll("#kk-items tr.kk-row").length === 3`, 6000),
      await text("#kk-scan-log"),
    );
    c3 = await srv(`/${k3.id}`);
    const v9 = vid("VGA-009");
    check(
      "  ... máy chủ: VGA-009 Thực tế 1, serial KHONG-CO-SN lạ",
      c3.items.find((x) => x.id === v9)?.counted_qty === 1 && c3.serials.some((s) => s.serial === "KHONG-CO-SN" && s.item_id === v9 && s.state === "found" && !s.on_app),
      c3.serials,
    );
    await js(`document.querySelector(".kk-scan-paste").open = true; document.getElementById("kk-scan-text").value = "VGA1-SN1\\nOLD-SN\\n"; true`);
    await click("#kk-scan-paste-ok");
    check(
      "Dán 2 serial đã quét -> tổng: quét 4, lạ 2, quét trùng 2",
      await waitFor(`(() => { const t = document.getElementById("kk-scan-sum").textContent; return /Đã quét 4/.test(t) && /lạ 2/.test(t) && /quét trùng 2/.test(t); })()`, 4000),
      await text("#kk-scan-sum"),
    );
    await shot("kk-14-scan");
    await key("Escape");
    check("Esc đóng hộp quét", await waitFor(`document.getElementById("kk-scan-modal").hidden`, 2000));

    phase = "15-Chốt + cân bằng";
    await click("#kk-finish");
    const finMsg = (await confirmOpen()) ? await text(".qv-confirm-overlay") : "";
    check("Chốt: báo 1 serial chưa thấy sẽ ghi 'không thấy', nhắc Cân bằng kho", /1 serial chưa thấy/.test(finMsg) && /Cân bằng kho/.test(finMsg), finMsg);
    await confirmClick(true);
    await waitFor(`document.getElementById("kk-d-badge").textContent.includes("Đã chốt")`, 4000);
    await dismissAlert();
    check(
      "Đã chốt: hiện 'Cân bằng kho' + 'Mở lại phiếu'; S/N VGA-001 ghi 1 không thấy",
      (await shown("#kk-balance")) && (await shown("#kk-reopen")) && (await chip(v1)) === "S/N 2/3 · 1 không thấy",
      await chip(v1),
    );
    await click("#kk-balance");
    await waitFor(`!document.getElementById("kk-bal-modal").hidden`, 4000);
    const bal = await js(`({ rows: [...document.querySelectorAll("#kk-bal-body tbody tr")].map((tr) => tr.textContent.replace(/\\s+/g, " ").trim()),
      checked: document.querySelectorAll("#kk-bal-body [data-kk-bal]:checked").length, btn: document.getElementById("kk-bal-ok").textContent.trim() })`);
    check(
      "Hộp cân bằng: VGA-001 3 → 2 mất 1 serial; VGA-009 0 → 1 thêm 1 serial; VGA-002 (khớp) không có",
      bal.rows.length === 2 && /VGA-001.*3 → 2.*mất 1/.test(bal.rows[0]) && /VGA-009.*0 → 1.*thêm 1/.test(bal.rows[1]) && bal.checked === 2 && bal.btn === "Cân bằng 2 mã",
      bal,
    );
    await shot("kk-15-balance");
    await js(`document.querySelector('#kk-bal-body [data-kk-bal="${v9}"]').click(); true`);
    check("  ... bỏ chọn 1 mã -> nút 'Cân bằng 1 mã'", (await text("#kk-bal-ok")) === "Cân bằng 1 mã");
    await js(`document.getElementById("kk-bal-all").click(); true`);
    check("  ... chọn tất cả -> 'Cân bằng 2 mã'", (await text("#kk-bal-ok")) === "Cân bằng 2 mã");
    await click("#kk-bal-ok");
    const balA = await waitAlert(/Đã cân bằng kho 2 mã/);
    check("Cân bằng -> báo xong (2 mã, 1 serial mất, thêm 1 serial)", balA.ok && /1 serial đánh dấu mất/.test(balA.t) && /thêm 1 serial/.test(balA.t), balA.t);
    const stockOf = async (sku) => (await T("/t/stock")).find((x) => x.sku === sku)?.stock;
    const serialOf = async (sn) => (await T("/t/serials")).find((x) => x.serial === sn);
    check("  ... tồn kho: VGA-001 3 → 2, VGA-009 0 → 1, VGA-002 giữ 1", (await stockOf("VGA-001")) === 2 && (await stockOf("VGA-009")) === 1 && (await stockOf("VGA-002")) === 1);
    check(
      "  ... serial: VGA1-SN3 mất, KHONG-CO-SN vào kho VGA-009, OLD-SN vẫn đã bán",
      (await serialOf("VGA1-SN3"))?.status === "LOST" && (await serialOf("KHONG-CO-SN"))?.sku === "VGA-009" && (await serialOf("KHONG-CO-SN"))?.status === "IN_STOCK" && (await serialOf("OLD-SN"))?.status === "SOLD",
    );
    const head = await js(`({ reo: document.getElementById("kk-reopen").hidden, bal: document.getElementById("kk-balance").hidden, unb: document.getElementById("kk-unbalance").hidden,
      del: document.getElementById("kk-delete").disabled, meta: document.getElementById("kk-d-meta").textContent, diff: document.querySelector('tr[data-id="${v1}"] .kk-c-diff').textContent,
      foot: document.getElementById("kk-foot").textContent })`);
    check(
      "  ... ẩn 'Mở lại' + 'Cân bằng kho', menu có 'Hoàn tác', khóa 'Xóa phiếu'; ghi 'Cân bằng kho lúc', cột Lệch ghi đã cân bằng",
      head.reo && head.bal && !head.unb && head.del && /Cân bằng kho lúc/.test(head.meta) && /đã cân bằng kho .1/.test(head.diff) && /Hoàn tác cân bằng kho/.test(head.foot),
      head,
    );
    await installStubs();
    const nPrint = await js(`window.__printed.length`);
    await click("#kk-report-print");
    await waitFor(`window.__printed.length > ${nPrint}`, 4000);
    const rep = await lastPrint();
    check(
      "Báo cáo in: có 'Serial không thấy' (VGA1-SN3), 'Serial lạ' (KHONG-CO-SN, OLD-SN), giờ cân bằng kho",
      /Serial không thấy/.test(rep) && rep.includes("VGA1-SN3") && /Serial lạ/.test(rep) && rep.includes("KHONG-CO-SN") && rep.includes("OLD-SN") && /Đã cân bằng kho lúc/.test(rep),
    );
    await click("#kk-back");
    check("Danh sách: phiếu ghi 'đã cân bằng kho'", await waitFor(`!!document.querySelector('[data-kk-open="${k3.id}"] .kk-bal-tag')`, 4000));
    await click(`[data-kk-open="${k3.id}"]`);
    await waitFor(`!document.getElementById("kk-detail-view").hidden && document.querySelectorAll("#kk-items tr.kk-row").length === 3`, 4000);

    phase = "15-Hoàn tác";
    await click("#kk-more");
    await click("#kk-unbalance");
    check("Hoàn tác cân bằng kho: hỏi trước", (await confirmOpen()) && /Hoàn tác cân bằng kho\?/.test(await text(".qv-confirm-overlay .qv-confirm-title")));
    await confirmClick(true);
    const unA = await waitAlert(/Đã hoàn tác cân bằng kho 2 mã/);
    check("  ... báo đã hoàn tác 2 mã", unA.ok, unA.t);
    check(
      "  ... tồn kho + serial trở về như trước",
      (await stockOf("VGA-001")) === 3 && (await stockOf("VGA-009")) === 0 && (await serialOf("VGA1-SN3"))?.status === "IN_STOCK" && !(await serialOf("KHONG-CO-SN")),
    );
    check(
      "  ... hiện lại 'Mở lại phiếu', 'Cân bằng kho'; mở khóa 'Xóa phiếu'",
      await waitFor(`!document.getElementById("kk-reopen").hidden && !document.getElementById("kk-balance").hidden && document.getElementById("kk-unbalance").hidden && !document.getElementById("kk-delete").disabled`, 3000),
    );
    await click("#kk-reopen");
    check(
      "Mở lại phiếu: serial không thấy trở về 'chưa thấy' (S/N 2/3)",
      await waitFor(`document.getElementById("kk-d-badge").textContent.includes("Đang kiểm") && document.querySelector('tr[data-id="${v1}"] .kk-sn')?.textContent.trim() === "S/N 2/3"`, 4000),
      await chip(v1),
    );
    await click("#kk-more");
    await click("#kk-delete");
    await confirmOpen();
    await confirmClick(true);
    check("Xóa phiếu serial -> về danh sách còn 1 phiếu", await waitFor(`!document.getElementById("kk-list-view").hidden && document.querySelectorAll("#kk-counts tr.kk-count-row").length === 1`, 4000));
    await dismissAlert();

    const boot = consoleErrors.filter((m) => m.startsWith("{0-"));
    check("Không có lỗi console", consoleErrors.length === boot.length, consoleErrors.filter((m) => !boot.includes(m)).slice(0, 6));
    if (boot.length) console.log("  (lúc tải đầu, trước khi trỏ tới máy chủ test:", boot.length, "lỗi - không tính)");
  } catch (e) {
    check("Lỗi chạy test: " + e.message, false, e.stack);
    try {
      await shot("kk-error");
    } catch {}
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\nGIAO DIỆN: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
