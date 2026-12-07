// Chạy trong Electron (do mobile-run.js khởi động): mở trang điện thoại như trên máy thật (390 x 844, cảm ứng),
// chạy mobile-part.js (kiểm tra + chụp giao diện).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const W = Number(process.env.QV_W) || 390;
const H = Number(process.env.QV_H) || 844;
const ORIGIN = `http://127.0.0.1:${PORT}`;
app.setPath("userData", path.join(OUT, "userdata"));
delete process.env.ELECTRON_ENABLE_LOGGING;
app.disableHardwareAcceleration();

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, info = "") {
  results.push({ name, ok: !!ok, info });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${info && !ok ? `\n     ${typeof info === "string" ? info : JSON.stringify(info)}` : ""}`);
}

app.whenReady().then(async () => {
  const step = (s) => process.env.QV_DEBUG && console.log("  [step]", s);
  const win = new BrowserWindow({
    show: false, width: W, height: H, useContentSize: true,
    webPreferences: { offscreen: true, contextIsolation: true },
  });
  win.webContents.setFrameRate(30);
  win.webContents.setUserAgent("Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36");
  const dbg = win.webContents.debugger;
  dbg.attach("1.3");
  const emulate = async () => {
    await dbg.sendCommand("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: true });
    await dbg.sendCommand("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  };

  const consoleErrors = [];
  win.webContents.on("console-message", (e, level, message, line, sourceId) => {
    const lvl = e.level ?? level;
    const msg = e.message ?? message;
    if (lvl === "error" || lvl === 3) consoleErrors.push(`[${lvl}] ${msg} (${e.sourceId ?? sourceId}:${e.lineNumber ?? line})`);
  });
  const js = (code) => win.webContents.executeJavaScript(code, true);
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
  // Chạm thật (sự kiện cảm ứng qua DevTools), toạ độ giữa phần tử
  const tap = async (sel) => {
    const r = await js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    if (!r) throw new Error("Không thấy " + sel);
    await sleep(120);
    const p = [{ x: r.x, y: r.y }];
    await dbg.sendCommand("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: p });
    await dbg.sendCommand("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(250);
  };
  const api = async (method, url, body) => {
    const res = await fetch(`${ORIGIN}${url}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return res.json().catch(() => ({}));
  };

  try {
    step("load 1");
    await win.loadURL(ORIGIN + "/");
    step("loaded 1");
    await emulate();
    step("emulated");
    await js(`localStorage.setItem('qv_server_url', '${ORIGIN}'); true`);
    step("set storage");
    await win.loadURL(ORIGIN + "/");
    step("loaded 2");
    await sleep(300);
    consoleErrors.length = 0;

    const part = require(path.join(__dirname, "mobile-part.js"));
    await part({ win, js, waitFor, shot, sleep, tap, check, api, dbg, emulate, ORIGIN, OUT, W, H, UPLOADS: process.env.QV_UPLOADS, consoleErrors });
    check("Không có lỗi console", consoleErrors.length === 0, consoleErrors.slice(0, 5));
  } catch (e) {
    check("Không lỗi khi chạy", false, e.stack);
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\n${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
