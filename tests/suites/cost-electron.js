// Chạy trong Electron (do cost-run.js khởi động). Mở src/index.html như app thật, nối vào máy chủ test.
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const W = 1440;
const H = 900;
app.setPath("userData", path.join(OUT, "userdata"));
app.disableHardwareAcceleration();

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok, info });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info)}` : ""}`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: W, height: H,
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: true },
  });
  win.webContents.setFrameRate(30);
  const consoleErrors = [];
  win.webContents.on("console-message", (e, level, message, line, sourceId) => {
    const lvl = e.level ?? level;
    const msg = e.message ?? message;
    if ((lvl === "error" || lvl === 3) && !String(msg).includes("socket.io") && !String(msg).includes("[Socket]")) consoleErrors.push(`[${lvl}] ${msg} (${e.sourceId ?? sourceId}:${e.lineNumber ?? line})`);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const S = JSON.stringify;
  const waitFor = async (code, timeout = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (await js(code)) return true; } catch {}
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
    if (keyCode.length === 1 && !modifiers.length) win.webContents.sendInputEvent({ type: "char", keyCode });
    if (keyCode === "Return" && !modifiers.length) win.webContents.sendInputEvent({ type: "char", keyCode: String.fromCharCode(13) }); // bàn phím thật: keydown + keypress
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(250);
  };
  const mouseAt = async (x, y, clicks = 1) => {
    win.webContents.sendInputEvent({ type: "mouseMove", x, y });
    for (let c = 1; c <= clicks; c++) {
      win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: c });
      win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: c });
    }
    await sleep(300);
  };
  const click = async (sel, clicks = 1) => {
    const p = await js(`(() => { const el = document.querySelector(${S(sel)}); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
    if (!p) throw new Error("không thấy " + sel);
    await sleep(80);
    await mouseAt(p[0], p[1], clicks);
  };
  const typeText = async (sel, text) => {
    await js(`(() => { const el = document.querySelector(${S(sel)}); el.focus(); el.value = ""; return true; })()`);
    for (const ch of text) win.webContents.sendInputEvent({ type: "char", keyCode: ch });
    await sleep(120);
  };
  const val = (sel) => js(`document.querySelector(${S(sel)})?.value`);
  const text = (sel) => js(`(document.querySelector(${S(sel)})?.textContent || "").trim()`);
  const hidden = () => js(`document.body.classList.contains("cost-hidden")`);
  const dialogOpen = () => js(`!document.getElementById("cg-dialog").hidden`);
  const noChip = () => js(`!document.getElementById("cg-chip") && !document.querySelector(".cg-chip")`);
  const hideNow = () => js(`window.dispatchEvent(new Event("qv-app-locked")); true`); // như lúc khóa app: mờ lại ngay
  const visibleEl = (sel) => js(`(() => { const el = document.querySelector(${S(sel)}); return !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== "none"; })()`);
  const filterOf = (sel) => js(`getComputedStyle(document.querySelector(${S(sel)})).filter`);
  const goPage = async (target) => {
    await js(`document.querySelector('.sidebar .menu-item[data-target="${target}"]').click(); true`);
    await sleep(400);
  };
  const activePage = () => js(`document.querySelector(".page-section.active")?.id`);
  const appLocked = () => js(`(() => { const el = document.getElementById("app-lock"); return !!el && !el.hidden && getComputedStyle(el).display !== "none"; })()`);
  const unlockApp = async () => {
    await js(`document.getElementById("al-pass").value = "mo-app"; document.getElementById("al-submit").click(); true`);
    return waitFor(`(() => { const el = document.getElementById("app-lock"); return el.hidden || getComputedStyle(el).display === "none"; })()`, 6000);
  };
  const COST_TD = "#inventory-tbody td[data-cost]";
  const COST_SPAN = "#inventory-tbody td[data-cost] .qv-cost";

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.setItem('qv_server_url', 'http://127.0.0.1:${PORT}'); localStorage.removeItem('qv_auth'); sessionStorage.setItem('qv_unlocked', '1'); sessionStorage.removeItem('qv_page'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    consoleErrors.length = 0;
    check("Mở app (không khóa)", await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && (el.hidden || getComputedStyle(el).display === "none"); })()`, 8000));
    check("Ngay từ đầu body có class cost-hidden (giá vốn mờ)", await hidden());
    check("Đã dựng hộp mật khẩu (đang đóng), không có thanh đếm ngược", (await js(`!!document.getElementById("cg-dialog")`)) && !(await dialogOpen()) && (await noChip()));

    // ---------- Cài đặt khi CHƯA có mật khẩu ----------
    await goPage("page-settings");
    check("Cài đặt: mục 'Giá vốn' trên thanh mục", (await text('#st-nav a[href="#st-sec-cost"]')) === "Giá vốn");
    check("Cài đặt: trạng thái 'Chưa đặt'", await waitFor(`document.getElementById("st-cost-state")?.textContent === "Chưa đặt"`, 5000), await text("#st-cost-state"));
    check("Cài đặt (chưa đặt): ẩn ô 'mật khẩu hiện tại', nút 'Đặt mật khẩu'",
      !(await visibleEl("#set-cost-current-row")) && (await text("#set-cost-new-label")) === "Mật khẩu xem giá vốn *" && (await text("#st-cost-save")) === "Đặt mật khẩu",
      [await visibleEl("#set-cost-current-row"), await text("#set-cost-new-label"), await text("#st-cost-save")]);
    check("Cài đặt: chọn thời gian hiện mặc định 2 phút", (await val("#set-cost-reveal")) === "2");
    await js(`document.getElementById("st-sec-cost").scrollIntoView({ block: "center" }); true`);
    await shot("cost-settings-chua-dat");

    // ---------- Kho: giá vốn mờ ----------
    await goPage("page-inventory");
    check("Kho: có ô giá vốn data-cost", await waitFor(`!!document.querySelector(${S(COST_TD)})`, 8000));
    await js(`document.querySelector(".content-wrapper").scrollTop = 0; true`);
    check("Kho: số giá vốn bị làm mờ (blur)", /blur\(5px\)/.test(await filterOf(COST_SPAN)), await filterOf(COST_SPAN));
    check("Kho: hiện ổ khóa nhỏ cạnh số mờ", await visibleEl(`${COST_TD} .cg-lock`));
    check("Kho: 'vốn tồn' ở đầu bảng cũng mờ", /blur/.test(await filterOf("#inventory-total ~ * .qv-cost, .qv-cost[title^='Bấm để xem']")), await filterOf(".qv-cost[title^='Bấm để xem']"));
    check("Kho: tiêu đề cột có nút con mắt gạch (đang ẩn)", (await visibleEl("[data-cost-toggle] .cg-ic-hidden")) && !(await visibleEl("[data-cost-toggle] .cg-ic-shown")));
    check("Kho: các cột khác (giá bán) KHÔNG mờ", (await filterOf("#inventory-tbody td.inv-price-retail")) === "none");
    await shot("cost-kho-an");

    // Nhấp đúp ô giá vốn khi đang ẩn: không mở ô sửa, mà hỏi mật khẩu
    await click(COST_TD, 2);
    check("Nhấp đúp ô giá vốn khi ẩn: KHÔNG mở ô sửa", !(await js(`!!document.querySelector("#inventory-tbody .inline-edit-input")`)));
    check("Nhấp vào giá vốn khi ẩn: mở hộp hỏi mật khẩu", await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000));
    check("Chưa có mật khẩu -> hộp ở chế độ ĐẶT mật khẩu (2 ô)", (await text("#cg-title")) === "Đặt mật khẩu xem giá vốn" && (await visibleEl("#cg-pass2")), await text("#cg-title"));
    check("Con trỏ ở ô mật khẩu", await waitFor(`document.activeElement?.id === "cg-pass"`, 2000));
    await shot("cost-hop-dat-mat-khau");

    // Alt+2 khi hộp đang mở: không chuyển trang
    const before = await activePage();
    await key("2", ["alt"]);
    check("Alt+số khi hộp đang mở: không chuyển trang", (await activePage()) === before && (await dialogOpen()), await activePage());

    await typeText("#cg-pass", "12");
    await typeText("#cg-pass2", "12");
    await click("#cg-ok");
    check("Đặt mật khẩu 2 ký tự: báo lỗi, hộp vẫn mở", /ít nhất 4/.test(await text("#cg-err")) && (await dialogOpen()), await text("#cg-err"));
    await typeText("#cg-pass", "4321");
    await typeText("#cg-pass2", "1234");
    await click("#cg-ok");
    check("Hai lần nhập khác nhau: báo lỗi", /không giống/.test(await text("#cg-err")), await text("#cg-err"));
    await typeText("#cg-pass", "4321");
    await typeText("#cg-pass2", "4321");
    await key("Return");
    check("Enter: đặt mật khẩu xong -> hộp đóng, giá vốn hiện", await waitFor(`document.getElementById("cg-dialog").hidden && !document.body.classList.contains("cost-hidden")`, 5000));
    check("Giá vốn hết mờ", (await filterOf(COST_SPAN)) === "none", await filterOf(COST_SPAN));
    check("Ổ khóa nhỏ biến mất, con mắt mở", !(await visibleEl(`${COST_TD} .cg-lock`)) && (await visibleEl("[data-cost-toggle] .cg-ic-shown")));
    check("Đang hiện giá vốn: KHÔNG hiện thanh 'Đang hiện giá vốn' / đếm ngược", await noChip());
    await shot("cost-kho-hien");
    const st = await js(`fetch("http://127.0.0.1:${PORT}/api/cost-lock/status").then((r) => r.json())`);
    check("Máy chủ: đã có mật khẩu", st.has_password === true, st);

    // Đang hiện: nhấp đúp sửa được, ô sửa có class qv-cost
    await click(COST_TD, 2);
    check("Đang hiện: nhấp đúp mở ô sửa giá vốn (có class qv-cost)", await waitFor(`!!document.querySelector("#inventory-tbody td[data-cost] input.inline-edit-input.qv-cost")`, 3000));
    check("Ô sửa nhận đúng giá trị số", /^\d+(\.\d+)?$/.test(await val("#inventory-tbody td[data-cost] input.inline-edit-input")), await val("#inventory-tbody td[data-cost] input.inline-edit-input"));
    await key("Escape");
    check("Escape: thoát ô sửa", await waitFor(`!document.querySelector("#inventory-tbody .inline-edit-input")`, 3000));

    // Mờ lại trước hạn: bấm con mắt ở tiêu đề cột Giá vốn
    await click("[data-cost-toggle]");
    check("Đang hiện mà bấm con mắt -> mờ lại ngay, không hỏi mật khẩu", (await hidden()) && !(await dialogOpen()));

    // Con mắt ở tiêu đề cột -> hỏi mật khẩu (chế độ mở)
    await click("[data-cost-toggle]");
    check("Bấm con mắt ở tiêu đề: mở hộp chế độ XEM (1 ô)", (await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000)) && (await text("#cg-title")) === "Xem giá vốn" && !(await visibleEl("#cg-pass2")));
    check("Hộp ghi '2 phút' và cách xử lý quên mật khẩu", /2 phút/.test(await text("#cg-sub")) && /cost_lock/.test(await text("#cg-foot")), [await text("#cg-sub"), await text("#cg-foot")]);
    await typeText("#cg-pass", "0000");
    await click("#cg-ok");
    check("Sai mật khẩu: báo 'Còn 4 lần thử', ô mật khẩu xoá trắng", (await waitFor(`/Còn 4 lần/.test(document.getElementById("cg-err").textContent)`, 4000)) && (await val("#cg-pass")) === "", await text("#cg-err"));
    check("Sai mật khẩu: giá vốn vẫn mờ", await hidden());
    await shot("cost-hop-sai-mat-khau");

    // Phím trong hộp không lọt ra ngoài
    await js(`window.__keys = 0; window.__kh = (e) => { if (e.key === "Escape" || e.key === "Enter") window.__keys++; }; document.addEventListener("keydown", window.__kh); true`);
    await js(`document.getElementById("cg-pass").focus(); true`);
    await key("Escape");
    check("Escape: đóng hộp, vẫn mờ", !(await dialogOpen()) && (await hidden()));
    check("Escape trong hộp không lọt ra document (không đóng hóa đơn/hộp khác)", (await js(`window.__keys`)) === 0, await js(`window.__keys`));
    await js(`document.removeEventListener("keydown", window.__kh); true`);

    // Bấm 1 lần vào ô -> mật khẩu đúng -> hiện; bấm con mắt -> ẩn ngay (không hỏi)
    await click(COST_SPAN);
    await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000);
    await typeText("#cg-pass", "4321");
    await click("#cg-ok");
    check("Mật khẩu đúng -> hiện giá vốn", await waitFor(`!document.body.classList.contains("cost-hidden")`, 4000));
    check("Bấm vào số khi đang hiện: không hỏi lại", (await click(COST_SPAN), !(await dialogOpen())));
    await click("[data-cost-toggle]");
    check("Bấm con mắt khi đang hiện -> ẩn ngay, không hỏi", (await hidden()) && !(await dialogOpen()));

    // Ctrl+L (khóa app) -> mờ lại
    await click("[data-cost-toggle]");
    await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000);
    await typeText("#cg-pass", "4321");
    await key("Return");
    await waitFor(`!document.body.classList.contains("cost-hidden")`, 4000);
    await js(`document.activeElement?.blur(); true`);
    await key("L", ["control"]);
    check("Ctrl+L: app khóa và giá vốn mờ lại ngay", (await waitFor(`!!document.getElementById("app-lock") && getComputedStyle(document.getElementById("app-lock")).display !== "none" && !document.getElementById("app-lock").hidden`, 3000)) && (await hidden()) && (await noChip()));
    check("Mở khóa app: giá vốn vẫn mờ", (await unlockApp()) && (await hidden()));

    // Hộp đang mở mà khóa app -> hộp đóng
    await click(COST_SPAN);
    await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000);
    await key("L", ["control"]);
    check("Hộp mật khẩu đang mở + Ctrl+L: hộp đóng, app khóa", (await waitFor(`document.getElementById("cg-dialog").hidden`, 3000)) && (await appLocked()));
    check("Mở khóa app lần 2", await unlockApp());

    // Hộp nằm TRÊN các hộp thoại khác (vd. lịch sử hóa đơn POS z-index 100000)
    await js(`document.body.insertAdjacentHTML("beforeend", '<div id="t-ov" style="position:fixed;inset:0;z-index:100000;background:#fff"><span class="qv-cost" id="t-cost" style="position:absolute;left:300px;top:200px;font-size:20px">1.234.000</span></div>'); true`);
    check("Giá vốn trong hộp thoại khác cũng mờ", /blur/.test(await filterOf("#t-cost")));
    await click("#t-cost");
    await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000);
    check("Hộp mật khẩu hiện TRÊN hộp thoại z-index 100000", await js(`(() => { const r = document.getElementById("cg-form").getBoundingClientRect(); return !!document.elementFromPoint(r.left + r.width / 2, r.top + 20)?.closest("#cg-dialog"); })()`));
    await click("#cg-cancel");
    await js(`document.getElementById("t-ov").remove(); true`);
    check("Hủy: hộp đóng", !(await dialogOpen()));

    // ---------- Form thêm sản phẩm: KHÔNG che (chỉ che ở trang Kho) ----------
    check("Đang ẩn giá vốn (trước khi mở form)", await hidden());
    await click("#btn-add-product");
    check("Mở form thêm sản phẩm", await waitFor(`(() => { const el = document.getElementById("add-cost"); return !!el && el.getClientRects().length > 0; })()`, 4000));
    await js(`document.getElementById("add-cost").value = "2.450.000"; true`);
    check("Form thêm: ô Giá vốn KHÔNG mờ (không class qv-cost, chữ hiện rõ)",
      !(await js(`document.getElementById("add-cost").classList.contains("qv-cost")`)) && (await js(`getComputedStyle(document.getElementById("add-cost")).color`)) !== "rgba(0, 0, 0, 0)" && (await filterOf("#add-cost")) === "none",
      [await js(`getComputedStyle(document.getElementById("add-cost")).color`), await filterOf("#add-cost")]);
    await shot("cost-form-them-khong-che");
    await click("#add-cost");
    await sleep(300);
    check("Form thêm: bấm ô Giá vốn -> KHÔNG hỏi mật khẩu, con trỏ vào ô", !(await dialogOpen()) && (await js(`document.activeElement?.id`)) === "add-cost");
    await js(`(() => { const el = document.getElementById("add-cost"); el.value = ""; el.focus(); return true; })()`);
    await key("5");
    check("Form thêm: gõ được vào ô Giá vốn, không bị chặn", /5/.test(await val("#add-cost")) && !(await dialogOpen()), await val("#add-cost"));
    await click("#btn-close-modal");
    await sleep(300);

    // ---------- Kho: hết giờ xem khi đang sửa giá vốn -> ô sửa mờ, gõ phím bị chặn ----------
    await click(COST_SPAN);
    await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000);
    await typeText("#cg-pass", "4321");
    await key("Return");
    await waitFor(`!document.body.classList.contains("cost-hidden")`, 4000);
    await click(COST_TD, 2);
    check("Kho (đang hiện): mở ô sửa giá vốn", await waitFor(`document.activeElement?.matches?.("#inventory-tbody td[data-cost] input.inline-edit-input.qv-cost")`, 3000));
    const SEL_EDIT = "#inventory-tbody td[data-cost] input.inline-edit-input";
    const before5 = await val(SEL_EDIT);
    await hideNow();
    check("Hết giờ khi đang sửa: ô sửa giá vốn mờ (chữ trong suốt)", await waitFor(`getComputedStyle(document.querySelector(${S(SEL_EDIT)})).color === "rgba(0, 0, 0, 0)"`, 2000), await js(`getComputedStyle(document.querySelector(${S(SEL_EDIT)})).color`));
    // Cửa sổ test ẩn không có focus nên Chromium không phát focusin; app thật thì có -> (1) gõ phím bị chặn, (2) focusin giả.
    await key("5");
    check("Gõ phím vào ô sửa giá vốn khi ẩn: bị chặn, bị đẩy ra + hỏi mật khẩu",
      (await waitFor(`!document.getElementById("cg-dialog").hidden`, 3000)) && !(await js(`document.activeElement?.matches?.(${S(SEL_EDIT)}) || false`)) && (await val(SEL_EDIT) ?? before5) === before5,
      [before5, await val(SEL_EDIT), await js("document.activeElement?.id")]);
    await key("Escape");
    check("Escape: đóng hộp mật khẩu", !(await dialogOpen()));
    // App thật: ô bị đẩy ra thì có sự kiện blur -> thoát ô sửa (giá trị không đổi nên không lưu). Cửa sổ test ẩn không phát blur -> phát giả.
    await js(`(() => { const el = document.querySelector(${S(SEL_EDIT)}); if (el) el.dispatchEvent(new FocusEvent("blur")); return true; })()`);
    check("Ô sửa thoát, giá vốn trong bảng không đổi", (await waitFor(`!document.querySelector("#inventory-tbody .inline-edit-input")`, 3000)) && (await js(`document.querySelector(${S(COST_SPAN)})?.textContent.replace(/\\D/g, "")`)) === String(before5).replace(/\D/g, ""), [before5, await text(COST_SPAN)]);
    await js(`document.getElementById("page-inventory").insertAdjacentHTML("afterbegin", '<input id="t-in" class="qv-cost" value="1.000.000">'); true`);
    await js(`(() => { const el = document.getElementById("t-in"); el.focus(); el.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); return true; })()`);
    check("focusin vào ô nhập giá vốn (qv-cost) khi ẩn: bị đẩy ra + hỏi mật khẩu", (await waitFor(`!document.getElementById("cg-dialog").hidden`, 3000)) && (await js(`document.activeElement?.id`)) !== "t-in");
    await key("Escape");
    await js(`document.getElementById("t-in").remove(); true`);
    check("Escape đóng hộp mật khẩu", !(await dialogOpen()));

    // ---------- Cài đặt khi ĐÃ có mật khẩu ----------
    await goPage("page-settings");
    check("Cài đặt: trạng thái 'Đã đặt'", await waitFor(`document.getElementById("st-cost-state")?.textContent === "Đã đặt"`, 5000), await text("#st-cost-state"));
    check("Cài đặt (đã đặt): hiện ô 'mật khẩu hiện tại', nút 'Lưu'", (await visibleEl("#set-cost-current-row")) && (await text("#set-cost-new-label")) === "Mật khẩu mới" && (await text("#st-cost-save")) === "Lưu");
    await js(`window.__submits = 0; document.getElementById("form-settings").addEventListener("submit", () => window.__submits++, true); document.getElementById("st-sec-cost").scrollIntoView({ block: "center" }); true`);
    await click("#st-cost-save");
    check("Lưu khi thiếu mật khẩu hiện tại: báo lỗi", /hiện tại/.test(await text("#st-cost-msg")) && (await js(`document.getElementById("st-cost-msg").classList.contains("err")`)), await text("#st-cost-msg"));
    await typeText("#set-cost-current", "9999");
    await js(`document.getElementById("set-cost-reveal").value = "1"; true`);
    await click("#st-cost-save");
    check("Mật khẩu hiện tại sai: báo lỗi", await waitFor(`/không đúng/.test(document.getElementById("st-cost-msg").textContent)`, 4000), await text("#st-cost-msg"));
    await typeText("#set-cost-current", "4321");
    await js(`document.getElementById("set-cost-reveal").value = "1"; true`);
    await click("#st-cost-save");
    check("Đổi thời gian hiện -> 1 phút: báo đã lưu", await waitFor(`/Đã lưu thời gian/.test(document.getElementById("st-cost-msg").textContent)`, 4000), await text("#st-cost-msg"));
    check("Sau khi lưu: các ô mật khẩu xoá trắng, chọn 1 phút", (await val("#set-cost-current")) === "" && (await val("#set-cost-reveal")) === "1");
    await typeText("#set-cost-current", "4321");
    await typeText("#set-cost-new", "abcd");
    await typeText("#set-cost-new2", "abce");
    await click("#st-cost-save");
    check("Mật khẩu mới nhập lại khác: báo lỗi", /không giống/.test(await text("#st-cost-msg")), await text("#st-cost-msg"));
    await typeText("#set-cost-new2", "abcd");
    await key("Return");
    check("Enter: đổi mật khẩu -> 'Đã đổi mật khẩu xem giá vốn'", await waitFor(`/Đã đổi mật khẩu/.test(document.getElementById("st-cost-msg").textContent)`, 4000), await text("#st-cost-msg"));
    check("Enter trong ô mật khẩu giá vốn KHÔNG lưu form cấu hình chung", (await js(`window.__submits`)) === 0, await js(`window.__submits`));
    check("Đang ở trang Cài đặt (không bị tải lại)", (await activePage()) === "page-settings");
    await shot("cost-settings-da-dat");

    // ---------- Mật khẩu mới + tự mờ lại sau 1 phút ----------
    await goPage("page-inventory");
    await waitFor(`!!document.querySelector(${S(COST_TD)})`, 6000);
    await click(COST_SPAN);
    await waitFor(`!document.getElementById("cg-dialog").hidden`, 4000);
    check("Hộp ghi thời gian mới '1 phút'", /1 phút/.test(await text("#cg-sub")), await text("#cg-sub"));
    await typeText("#cg-pass", "4321");
    await key("Return");
    check("Mật khẩu cũ bị từ chối", (await waitFor(`/Sai mật khẩu/.test(document.getElementById("cg-err").textContent)`, 4000)) && (await hidden()), await text("#cg-err"));
    await typeText("#cg-pass", "abcd");
    await key("Return");
    check("Mật khẩu mới mở được", await waitFor(`!document.body.classList.contains("cost-hidden")`, 4000));
    console.log("     ... chờ 1 phút để xem tự mờ lại");
    if (process.env.QV_FAST) { console.log("     (bỏ qua chờ 1 phút)"); throw new Error("QV_FAST: dừng trước bước chờ"); }
    await sleep(55000);
    check("Sau 55 giây: vẫn đang hiện", !(await hidden()));
    check("Hết 1 phút: tự mờ lại", await waitFor(`document.body.classList.contains("cost-hidden")`, 9000));

    check("Không có lỗi console", consoleErrors.length === 0, consoleErrors.slice(0, 5));
  } catch (e) {
    check("Không lỗi khi chạy", false, e.stack);
    await shot("cost-loi").catch(() => {});
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\nGIAO DIỆN: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
