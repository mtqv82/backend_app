// Chạy trong Electron (do backup-run.js khởi động). Mở src/index.html như app thật, nối vào máy chủ test
// (database tạm, thư mục tạm). Không mở Explorer thật (shell.openPath bị thay).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const HDD = process.env.QV_HDD;
const DEF = process.env.QV_DEF;
const API = `http://127.0.0.1:${PORT}`;
const W = 1440;
const H = 900;
app.setPath("userData", path.join(OUT, "userdata-bk"));
app.disableHardwareAcceleration();

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok, info });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info !== "" && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info).slice(0, 700)}` : ""}`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: W, height: H,
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: true },
  });
  win.webContents.setFrameRate(30);
  const consoleErrors = [];
  const reloadNoise = []; // yêu cầu đang chạy bị cắt khi trang tự tải lại (sau khôi phục) -> "Failed to fetch": không tính
  let reloading = false;
  let phase = "0-tải trang đầu";
  win.webContents.on("console-message", (e, level, message, line, sourceId) => {
    const lvl = e.level ?? level;
    const msg = String(e.message ?? message);
    if (lvl !== "error" && lvl !== 3) return;
    if (reloading && /Failed to fetch/.test(msg)) return reloadNoise.push(msg);
    consoleErrors.push(`{${phase}} [${lvl}] ${msg} (${e.sourceId ?? sourceId}:${e.lineNumber ?? line})`);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const S = JSON.stringify;
  const waitFor = async (code, timeout = 10000) => {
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
    await sleep(250);
  };
  const mouseAt = async (x, y) => {
    win.webContents.sendInputEvent({ type: "mouseMove", x, y });
    win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    await sleep(300);
  };
  const click = async (sel) => {
    const pos = (scroll) => js(`(() => { const el = document.querySelector(${S(sel)}); if (!el) return null; ${scroll ? 'el.scrollIntoView({ block: "center" });' : ""} const r = el.getBoundingClientRect(); const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2); const hit = document.elementFromPoint(x, y); return [x, y, !!hit && (hit === el || el.contains(hit)), hit ? hit.tagName + "." + hit.className : ""]; })()`);
    let p = await pos(true);
    if (!p) throw new Error("không thấy " + sel);
    for (let i = 0; i < 12; i++) {
      win.webContents.invalidate();
      await sleep(80);
      const q = await pos(false);
      if (q && q[0] === p[0] && q[1] === p[1] && q[2]) break;
      p = q && q[2] ? q : await pos(true);
    }
    if (!p[2]) console.log(`  (bấm ${sel} tại ${p[0]},${p[1]} trúng phần tử khác: ${p[3]})`);
    await mouseAt(p[0], p[1]);
  };
  const setVal = (sel, v) => js(`(() => { const el = document.querySelector(${S(sel)}); el.value = ${S(v)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  const val = (sel) => js(`document.querySelector(${S(sel)})?.value`);
  const text = (sel) => js(`(document.querySelector(${S(sel)})?.textContent || "").replace(/\\s+/g, " ").trim()`);
  const count = (sel) => js(`document.querySelectorAll(${S(sel)}).length`);
  const visible = (sel) => js(`(() => { const el = document.querySelector(${S(sel)}); return !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden"; })()`);
  const goPage = async (target) => {
    await js(`document.querySelector('.sidebar .menu-item[data-target="${target}"]').click(); true`);
    await sleep(600);
  };
  const T = (p, body) => js(`fetch(${S(API + p)}${body !== undefined ? `, { method: "POST", headers: { "Content-Type": "application/json" }, body: ${S(S(body))} }` : ""}).then((r) => r.json())`);
  const confirmOpen = () => waitFor(`!!document.querySelector(".qv-confirm-overlay.show")`, 3000);
  const confirmTitle = () => text(".qv-confirm-overlay .qv-confirm-title");
  const confirmText = () => js(`document.querySelector(".qv-confirm-overlay .qv-confirm-message")?.textContent || ""`);
  const confirmClick = async (ok) => {
    await click(`.qv-confirm-overlay .qv-confirm-${ok ? "ok" : "cancel"}`);
    await waitFor(`!document.querySelector(".qv-confirm-overlay")`, 2000);
  };
  const msg = () => text("#bk-msg");
  const msgCls = () => js(`document.getElementById("bk-msg").className`);
  const rows = () => count("#bk-list tbody tr");
  const installStubs = () =>
    js(`(() => {
      window.__opened = [];
      const orig = window.__origRequire || window.require;
      window.__origRequire = orig;
      const shell = { openPath: async (p) => { window.__opened.push(p); return ""; }, openExternal: (u) => window.__opened.push(u) };
      window.require = (m) => { const x = orig(m); return m === "electron" ? new Proxy(x, { get: (t, k) => (k === "shell" ? shell : t[k]) }) : x; };
      return window.require("electron").shell === shell;
    })()`);
  const load = async () => {
    await win.loadFile(path.join(SRC, "index.html"));
    await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && el.classList.contains("al-hidden"); })()`, 8000);
  };

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.clear(); localStorage.setItem('qv_server_url', ${S(API)}); sessionStorage.setItem('qv_unlocked', '1'); sessionStorage.removeItem('qv_page'); true`);
    await load();

    // ---------- 1. Mở phần mềm khi sao lưu đang lỗi ----------
    phase = "1-Mở phần mềm khi sao lưu đang lỗi";
    check("Mở phần mềm: hộp báo 'Sao lưu dữ liệu có vấn đề'", await waitFor(`document.querySelector(".qv-confirm-overlay.show .qv-confirm-title")?.textContent === "Sao lưu dữ liệu có vấn đề"`, 12000));
    const m1 = await confirmText();
    check("... nội dung là lỗi lần gần nhất", m1.includes("• Lần sao lưu gần nhất bị lỗi: Sao lưu database lỗi: Không kết nối được MySQL (thử)"), m1);
    check("... nút 'Xem sao lưu' / 'Để sau', kiểu đỏ", (await text(".qv-confirm-overlay .qv-confirm-ok")) === "Xem sao lưu" && (await text(".qv-confirm-overlay .qv-confirm-cancel")) === "Để sau" && (await count(".qv-confirm-overlay .qv-confirm-danger")) === 1);
    await shot("bk-1-startup-alert");
    await confirmClick(true);
    check(
      "Bấm 'Xem sao lưu' -> mở Cài đặt, cuộn tới thẻ Sao lưu",
      await waitFor(`document.getElementById("page-settings").classList.contains("active") && (() => { const r = document.getElementById("st-sec-backup").getBoundingClientRect(); return r.top > -5 && r.top < 200; })()`, 4000),
      await js(`document.getElementById("st-sec-backup").getBoundingClientRect().top`),
    );
    check("Thanh mục có 'Sao lưu'", (await text('#st-nav a[href="#st-sec-backup"]')) === "Sao lưu");
    const navVis = () => js(`(() => { const n = document.getElementById("st-nav"), a = n.querySelector('a[href="#st-sec-backup"]'); const nr = n.getBoundingClientRect(), ar = a.getBoundingClientRect(); return { full: ar.left >= nr.left - 1 && ar.right <= nr.right + 1, active: a.classList.contains("active"), over: n.scrollWidth > n.clientWidth, sl: n.scrollLeft }; })()`);
    check("Thanh mục: 'Sao lưu' sáng + hiện đủ (thanh dài thì tự cuộn ngang)", await waitFor(`(() => { const n = document.getElementById("st-nav"), a = n.querySelector('a[href="#st-sec-backup"]'); const nr = n.getBoundingClientRect(), ar = a.getBoundingClientRect(); return a.classList.contains("active") && ar.left >= nr.left - 1 && ar.right <= nr.right + 1; })()`, 3000), await navVis());
    const wheel = await js(`(() => { const n = document.getElementById("st-nav"); if (n.scrollWidth <= n.clientWidth) return "vừa"; const b = n.scrollLeft; n.dispatchEvent(new WheelEvent("wheel", { deltaY: b > 0 ? -300 : 300, bubbles: true, cancelable: true })); return n.scrollLeft !== b ? "cuộn" : "không"; })()`);
    check("Lăn chuột trên thanh mục -> cuộn ngang", wheel !== "không", wheel);

    // ---------- 2. Thẻ khi đang lỗi ----------
    phase = "2-Thẻ khi đang lỗi";
    check("Nhãn 'Có lỗi' (đỏ)", (await text("#bk-state")) === "Có lỗi" && (await js(`document.getElementById("bk-state").classList.contains("bad")`)));
    check("Dòng báo đỏ ghi lỗi", (await count("#bk-notes .bk-note.alert")) === 1 && (await text("#bk-notes .bk-note.alert")).includes("Không kết nối được MySQL (thử)"));
    check("Ô 'Lần sao lưu gần nhất': Hôm nay HH:MM", /^Hôm nay \d\d:\d\d$/.test(await text("#bk-newest")), await text("#bk-newest"));
    check("Ô ảnh: số ảnh + dung lượng", /^\d+ ảnh$/.test(await text("#bk-images")) && /anh_quocvuong\.zip/.test(await text("#bk-images-sub")), [await text("#bk-images"), await text("#bk-images-sub")]);
    check("Ô ổ lưu: còn trống", /còn trống/.test(await text("#bk-disk")) && /đã sao lưu/.test(await text("#bk-disk-sub")), await text("#bk-disk"));
    check("Thư mục mặc định: ô để trống, gợi ý ghi đường dẫn mặc định", (await val("#set-backup-dir")) === "" && (await js(`document.getElementById("set-backup-dir").placeholder`)).includes(DEF));
    check("Giờ: danh sách 24 giờ (00:00 → 23:30, mỗi 30 phút)", (await count("#set-backup-time option")) === 48 && (await js(`[...document.querySelectorAll("#set-backup-time option")].map((o) => o.textContent).slice(-3).join()`)) === "22:30,23:00,23:30");
    check("Bật lúc 22:00, nút Lưu tắt (chưa sửa)", (await val("#set-backup-enabled")) === "1" && (await val("#set-backup-time")) === "22:00" && (await js(`document.getElementById("bk-save").disabled`)));
    check("Máy chủ: có nút 'Mở' thư mục", await visible("#bk-open"));
    const rows0 = await rows();
    check("Danh sách: có các bản, nút Khôi phục (máy chủ)", rows0 >= 5 && (await count("#bk-list .bk-restore")) === rows0 && /^\(\d+ bản · /.test(await text("#bk-count")), [rows0, await text("#bk-count")]);
    await shot("bk-2-card-error");

    // ---------- 3. Chọn ổ ----------
    phase = "3-Chọn ổ";
    check("Danh sách ổ của máy chủ hiện khi xem thẻ", await waitFor(`document.querySelectorAll("#bk-drives .bk-drive").length > 0 && !document.getElementById("bk-drives").hidden`, 10000));
    const sysChip = await js(`(() => { const b = [...document.querySelectorAll("#bk-drives .bk-drive")].find((x) => x.classList.contains("sys")); return b ? [b.dataset.drive, b.textContent] : null; })()`);
    check("Ổ Windows ghi rõ 'ổ Windows'", sysChip && /ổ Windows/.test(sysChip[1]), sysChip);
    await click(`#bk-drives .bk-drive[data-drive="${sysChip[0]}"]`);
    check("Bấm ổ -> điền <ổ>\\SaoLuu_QuocVuong, nút Lưu sáng", (await val("#set-backup-dir")) === `${sysChip[0]}\\SaoLuu_QuocVuong` && !(await js(`document.getElementById("bk-save").disabled`)) && (await js(`document.getElementById("bk-save").classList.contains("dirty")`)));
    check("Chọn ổ Windows -> nhắc nên chọn ổ khác", /ổ cài Windows/.test(await msg()), await msg());
    await setVal("#set-backup-dir", "");
    check("Xoá ô -> hết 'đang sửa', chưa lưu gì", (await js(`document.getElementById("bk-save").disabled`)) && (await T("/t/info")).backup.dir === "");

    // ---------- 4. Enter + đường dẫn sai ----------
    phase = "4-Enter + đường dẫn sai";
    const w0 = (await T("/t/info")).settingsWrites;
    await setVal("#set-backup-dir", "abc");
    await js(`document.getElementById("set-backup-dir").focus(); true`);
    await key("Return");
    check("Enter trong ô thư mục -> hỏi đổi thư mục (không lưu cấu hình cửa hàng)", (await confirmOpen()) && (await confirmTitle()) === "Đổi thư mục sao lưu?" && (await T("/t/info")).settingsWrites === w0);
    await confirmClick(false);
    check("Bấm 'Thôi' -> không đổi", (await T("/t/info")).backup.dir === "" && (await val("#set-backup-dir")) === "abc");
    await click("#bk-save");
    await confirmOpen();
    await confirmClick(true);
    check("Đường dẫn sai -> báo đỏ 'Nhập đường dẫn đầy đủ...'", await waitFor(`/đường dẫn đầy đủ/.test(document.getElementById("bk-msg").textContent) && document.getElementById("bk-msg").classList.contains("err")`, 5000), await msg());
    check("... không lưu", (await T("/t/info")).backup.dir === "");
    await setVal("#set-backup-dir", "");

    // ---------- 5. Sao lưu ngay ----------
    phase = "5-Sao lưu ngay";
    await T("/t/state", { last: null });
    await click("#bk-run");
    check("Sao lưu ngay: xong -> 'Đã sao lưu xong lúc ...' (xanh)", await waitFor(`/Đã sao lưu xong lúc \\d\\d:\\d\\d: database/.test(document.getElementById("bk-msg").textContent) && document.getElementById("bk-msg").classList.contains("ok")`, 30000), await msg());
    check("... danh sách thêm 1 bản 'Bấm tay' ở đầu", (await rows()) === rows0 + 1 && (await text("#bk-list tbody tr:first-child .bk-type")) === "Bấm tay");
    check("... hết lỗi: nhãn 'Tự sao lưu lúc 22:00', không còn dòng đỏ", (await text("#bk-state")) === "Tự sao lưu lúc 22:00" && (await js(`document.getElementById("bk-notes").hidden`)));
    await shot("bk-3-after-run");

    // ---------- 6. Mở thư mục ----------
    phase = "6-Mở thư mục";
    check("Thay mở Explorer bằng bản giả", await installStubs());
    await click("#bk-open");
    check("Nút 'Mở' -> mở đúng thư mục sao lưu trên máy chủ", (await js(`window.__opened`))[0] === DEF, await js(`window.__opened`));

    // ---------- 7. Đổi sang ổ HDD ----------
    phase = "7-Đổi sang ổ HDD";
    const before = await rows();
    await setVal("#set-backup-dir", HDD);
    await click("#bk-save");
    check("Đổi thư mục: hỏi lại, ghi rõ Từ / Sang", (await confirmOpen()) && (await confirmText()).includes(`Từ: ${DEF}`) && (await confirmText()).includes(`Sang: ${HDD}`) && (await confirmText()).includes(`Các bản sao lưu cũ (${before} file + file ảnh)`), await confirmText());
    await shot("bk-4-confirm-move");
    await confirmClick(true);
    check("Đổi xong -> 'đã chép N file cũ sang thư mục mới'", await waitFor(`/đã chép \\d+ file cũ sang thư mục mới/.test(document.getElementById("bk-msg").textContent)`, 30000), await msg());
    let info = await T("/t/info");
    check("Cấu hình lưu thư mục mới; file ảnh + các bản cũ đã sang", info.backup.dir === HDD && info.dir === HDD && info.files.includes("anh_quocvuong.zip") && info.files.filter((f) => f.endsWith(".sql")).length === before + 1, info);
    check("Ô thư mục hiện đường dẫn mới, danh sách thêm 1 bản", (await val("#set-backup-dir")) === HDD && (await rows()) === before + 1 && (await text("#bk-restore-help")).includes(HDD));

    // ---------- 8. Tắt / đổi giờ ----------
    phase = "8-Tắt / đổi giờ";
    await setVal("#set-backup-enabled", "0");
    await setVal("#set-backup-time", "21:30");
    await click("#bk-save");
    await sleep(500);
    check("Đổi giờ / tắt: không hỏi lại, báo 'Đã lưu.'", (await count(".qv-confirm-overlay")) === 0 && (await waitFor(`document.getElementById("bk-msg").textContent.includes("Đã lưu.")`, 4000)));
    info = await T("/t/info");
    check("Giờ đã lưu hiện kiểu 24 giờ", (await js(`document.getElementById("set-backup-time").selectedOptions[0].textContent`)) === "21:30");
    check("... lưu đúng (thư mục giữ nguyên)", JSON.stringify(info.backup) === JSON.stringify({ dir: HDD, enabled: false, time: "21:30" }), info.backup);
    check("... nhãn 'Tự sao lưu đang tắt' + ghi chú", (await text("#bk-state")) === "Tự sao lưu đang tắt" && (await js(`document.getElementById("bk-state").classList.contains("off")`)) && (await text("#bk-notes .bk-note.info")).includes("Tự sao lưu đang tắt."));
    await setVal("#set-backup-enabled", "1");
    await click("#bk-save");
    check("Bật lại -> 'Tự sao lưu lúc 21:30'", await waitFor(`document.getElementById("bk-state").textContent === "Tự sao lưu lúc 21:30"`, 4000));

    // ---------- 9. Máy khác (không phải máy chủ) ----------
    phase = "9-Máy khác (không phải máy chủ)";
    await T("/t/state", { local: false });
    await goPage("page-settings");
    check("Máy khác: không có nút Khôi phục, không có nút Mở, ghi rõ khôi phục trên máy chủ", await waitFor(`!document.querySelector("#bk-list .bk-restore") && document.getElementById("bk-open").hidden && /chỉ làm được trên máy chủ/.test(document.getElementById("bk-restore-help").textContent)`, 4000));
    check("Máy khác: vẫn xem được danh sách", (await rows()) === before + 1);
    await T("/t/state", { local: null });
    await goPage("page-settings");
    await waitFor(`!!document.querySelector("#bk-list .bk-restore")`, 4000);

    // ---------- 10. Máy chủ đang khôi phục (máy khác nhận tin) ----------
    phase = "10-Máy chủ đang khôi phục (máy khác nhận tin)";
    await T("/t/emit", { event: "backup:restoring" });
    check("Tin 'đang khôi phục' -> màn chờ che phần mềm", await waitFor(`document.querySelector(".bk-wait h3")?.textContent === "Máy chủ đang khôi phục dữ liệu"`, 5000));
    await shot("bk-5-remote-wait");
    await T("/t/emit", { event: "backup:restore-failed" });
    check("Tin 'khôi phục lỗi' -> bỏ màn chờ, báo lỗi", (await waitFor(`!document.querySelector(".bk-wait")`, 4000)) && (await waitFor(`document.querySelector("#custom-alert-overlay .alert-title")?.textContent === "Khôi phục lỗi"`, 3000)));

    // ---------- 11. Khôi phục trên máy chủ ----------
    phase = "11-Khôi phục trên máy chủ";
    const m0 = (await T("/t/info")).marker;
    const m1x = (await T("/t/db/modify", {})).marker;
    check("(Thêm dữ liệu sau bản sao lưu mới nhất)", m1x !== m0 && m1x.includes("41:"));
    await js(`document.getElementById("bk-list-wrap").open = true; true`);
    const restoreFile = await js(`document.querySelector("#bk-list tbody tr:first-child .bk-restore").dataset.file`);
    await click("#bk-list tbody tr:first-child .bk-restore");
    check("Bấm Khôi phục -> hộp xác nhận đỏ, nút Khôi phục chưa bấm được", (await waitFor(`!!document.querySelector(".bk-restore-dialog.show")`, 3000)) && (await js(`document.querySelector(".bk-restore-dialog .qv-confirm-ok").disabled`)));
    check("... tiêu đề có thời điểm sao lưu", /^Khôi phục dữ liệu về lúc \d\d:\d\d \d\d\/\d\d\/\d{4}\?$/.test(await text(".bk-restore-dialog .qv-confirm-title")), await text(".bk-restore-dialog .qv-confirm-title"));
    check("Nút được chọn sẵn là 'Thôi'", (await js(`document.activeElement?.className`)) === "qv-confirm-cancel");
    await shot("bk-6-restore-dialog");
    await key("Return");
    check("Enter = 'Thôi': đóng hộp, KHÔNG khôi phục", (await waitFor(`!document.querySelector(".bk-restore-dialog")`, 2000)) && (await T("/t/info")).marker === m1x && !(await js(`!!document.querySelector(".bk-wait")`)));
    await click("#bk-list tbody tr:first-child .bk-restore");
    await waitFor(`!!document.querySelector(".bk-restore-dialog.show")`, 3000);
    await click(".bk-restore-dialog .bk-restore-ok");
    check("Tích 'Tôi hiểu' -> nút Khôi phục bấm được", !(await js(`document.querySelector(".bk-restore-dialog .qv-confirm-ok").disabled`)));
    await js(`window.__mark = 1; true`);
    reloading = true;
    await click(".bk-restore-dialog .qv-confirm-ok");
    check("Khôi phục xong -> màn 'Đã khôi phục xong', ghi file dữ liệu trước khi khôi phục", await waitFor(`document.querySelector(".bk-wait-box.ok h3")?.textContent === "Đã khôi phục xong" && /Dữ liệu trước khi khôi phục được lưu ở file .*_truoc-khoi-phuc\\.sql/.test(document.querySelector(".bk-wait-box p").textContent)`, 60000), await text(".bk-wait-box"));
    await shot("bk-7-restored");
    check("... tự tải lại phần mềm", await waitFor(`window.__mark === undefined && !!document.getElementById("st-sec-backup")`, 15000));
    await sleep(2000);
    reloading = false;
    info = await T("/t/info");
    check("Dữ liệu về đúng bản đã chọn (dòng thêm sau đã mất)", info.marker === m0, [info.marker, m0, restoreFile]);
    check("Có bản 'Trước khi khôi phục' trong thư mục", info.files.some((f) => /_truoc-khoi-phuc\.sql$/.test(f)));
    await sleep(2500);
    check("Sau khi tải lại: không báo lỗi sao lưu", (await count(".qv-confirm-overlay")) === 0);

    // ---------- 12. Máy khác nhận 'đã khôi phục' -> tự tải lại ----------
    await js(`window.__mark2 = 1; true`);
    reloading = true;
    await T("/t/emit", { event: "backup:restoring" });
    await waitFor(`!!document.querySelector(".bk-wait")`, 5000);
    await T("/t/emit", { event: "backup:restored" });
    check("Tin 'đã khôi phục' -> báo rồi tự tải lại", (await waitFor(`document.querySelector(".bk-wait-box.ok h3")?.textContent === "Đã khôi phục dữ liệu"`, 4000)) && (await waitFor(`window.__mark2 === undefined`, 10000)));
    await waitFor(`!!document.getElementById("st-sec-backup")`, 8000);
    await sleep(2000);
    reloading = false;
    console.log(`  (lúc tự tải lại: ${reloadNoise.length} yêu cầu bị cắt ngang, không tính lỗi)`);

    // ---------- 13. Màn hẹp ----------
    phase = "13-Màn hẹp";
    await goPage("page-settings");
    await js(`document.getElementById("st-sec-backup").scrollIntoView(); true`);
    win.setSize(1100, 820);
    await sleep(700);
    const lay = await js(`(() => { const c = document.getElementById("st-sec-backup"); const t = [...c.querySelectorAll(".bk-tile")].map((x) => x.getBoundingClientRect()); const cr = c.getBoundingClientRect(); return { over: c.scrollWidth > c.clientWidth + 1, inside: t.every((r) => r.right <= cr.right + 1), oneRow: new Set(t.map((r) => Math.round(r.top))).size === 1 }; })()`);
    check("Màn hẹp (1100px): thẻ gọn, 3 ô cùng 1 hàng, không tràn ngang", lay && !lay.over && lay.inside && lay.oneRow, lay);
    await shot("bk-8-narrow");
    win.setSize(1366, 768);
    await sleep(500);
    await js(`document.querySelector('#st-nav a[href="#st-sec-backup"]').click(); true`);
    check("Màn 1366px (có thêm mục 'Kết nối'): bấm 'Sao lưu' -> mục hiện đủ, đang sáng", await waitFor(`(() => { const n = document.getElementById("st-nav"), a = n.querySelector('a[href="#st-sec-backup"]'); const nr = n.getBoundingClientRect(), ar = a.getBoundingClientRect(); return a.classList.contains("active") && ar.left >= nr.left - 1 && ar.right <= nr.right + 1; })()`, 3000), await navVis());
    await sleep(900);
    await shot("bk-9-1366");
    win.setSize(W, H);
    await sleep(300);

    const boot = consoleErrors.filter((m) => m.startsWith("{0-")); // lần tải đầu: chưa trỏ tới máy chủ test (địa chỉ mặc định 192.168.1.2)
    check("Lần tải đầu (chưa trỏ máy chủ test): không lỗi nào từ phần Sao lưu", !boot.some((m) => /backup/i.test(m)), boot);
    check("Không có lỗi console (sau khi trỏ tới máy chủ test)", consoleErrors.length === boot.length, consoleErrors.filter((m) => !boot.includes(m)).slice(0, 5));
  } catch (e) {
    check("Lỗi chạy test: " + e.message, false, e.stack);
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\nGIAO DIỆN: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
