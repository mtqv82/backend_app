// Chạy trong Electron (do nav-run.js khởi động). Mở src/index.html như app thật, nối vào máy chủ test.
// Chụp Dashboard + kiểm tra nhớ trang, phím tắt (nav-part.js).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const W = Number(process.env.QV_W) || 1440;
const H = Number(process.env.QV_H) || 900;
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
  const waitFor = async (code, timeout = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (await js(code)) return true; } catch {}
      await sleep(120);
    }
    return false;
  };
  const shot = async (name) => {
    win.webContents.invalidate();
    await sleep(500);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, `${name}.png`), img.toPNG());
  };
  const scrollY = (y) => js(`(() => { const w = document.querySelector('.content-wrapper'); w.scrollTop = ${y}; return w.scrollTop; })()`);
  const key = async (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(250);
  };
  const activePage = () => js(`[document.querySelector('.page-section.active')?.id, document.querySelector('.menu-item.active')?.dataset.target, document.getElementById('header-title')?.textContent.trim()]`);
  const dashReady = () => waitFor(`!!document.querySelector('#db-kpis .db-kpi') && !document.getElementById('db-page').classList.contains('is-loading')`);

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.setItem('qv_server_url', 'http://127.0.0.1:${PORT}'); localStorage.removeItem('qv_auth'); sessionStorage.setItem('qv_unlocked', '1'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    consoleErrors.length = 0;
    check("Mở app: không khóa (đã mở trong phiên)", await waitFor(`document.getElementById('app-lock')?.hidden || getComputedStyle(document.getElementById('app-lock')).display === 'none'`, 8000));
    check("Dashboard tải được số liệu", await dashReady(), await js(`document.getElementById('db-error-text')?.textContent || ''`));
    await sleep(900);

    // Chụp Dashboard từng đoạn
    const total = await js(`document.querySelector('.content-wrapper').scrollHeight`);
    const view = await js(`document.querySelector('.content-wrapper').clientHeight`);
    let i = 0;
    for (let y = 0; y < total && i < 6; y += view - 80, i++) {
      await scrollY(y);
      await shot(`dash-${W}-${i}`);
    }
    await scrollY(0);
    console.log(`     Trang Tổng quan cao: ${total}px (cửa sổ ${W}x${H})`);

    const part = require(path.join(__dirname, "nav-part.js"));
    await part({ win, js, waitFor, shot, sleep, key, check, activePage, dashReady, scrollY, SRC, OUT, W });
    check("Không có lỗi console", consoleErrors.length === 0, consoleErrors.slice(0, 5));
  } catch (e) {
    check("Không lỗi khi chạy", false, e.stack);
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\n${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
