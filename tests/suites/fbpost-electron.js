// Chạy trong Electron (do fbpost-run.js khởi động). Mở src/index.html như app thật, nối vào máy chủ test
// (AI giả + Facebook giả). Không đụng clipboard / trình duyệt / hộp chọn file thật của máy.
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const API = `http://127.0.0.1:${PORT}`;
const W = 1440;
const H = 900;
app.setPath("userData", path.join(OUT, "userdata-fb"));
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
  win.webContents.on("console-message", (e, level, message, line, sourceId) => {
    const lvl = e.level ?? level;
    const msg = String(e.message ?? message);
    if (lvl !== "error" && lvl !== 3) return;
    if (msg.includes("socket.io") || msg.includes("[Socket]")) return;
    consoleErrors.push(`[${lvl}] ${msg} (${e.sourceId ?? sourceId}:${e.lineNumber ?? line})`);
  });
  // Ảnh đã bị xoá khỏi máy chủ (test cố ý) -> trình duyệt báo 404 tải ảnh: không tính là lỗi
  const expected404 = [];
  win.webContents.session.webRequest.onCompleted((d) => {
    if (d.statusCode === 404 && d.url.includes("/uploads/ai-posts/")) expected404.push(d.url);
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
    if (keyCode.length === 1 && !modifiers.length) win.webContents.sendInputEvent({ type: "char", keyCode });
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
  const typeText = async (sel, text) => {
    await js(`(() => { const el = document.querySelector(${S(sel)}); el.focus(); el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    for (const ch of text) win.webContents.sendInputEvent({ type: "char", keyCode: ch });
    await sleep(200);
  };
  const setVal = (sel, v) => js(`(() => { const el = document.querySelector(${S(sel)}); el.value = ${S(v)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const val = (sel) => js(`document.querySelector(${S(sel)})?.value`);
  const text = (sel) => js(`(document.querySelector(${S(sel)})?.textContent || "").replace(/\\s+/g, " ").trim()`);
  const count = (sel) => js(`document.querySelectorAll(${S(sel)}).length`);
  const visible = (sel) => js(`(() => { const el = document.querySelector(${S(sel)}); return !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden"; })()`);
  const goPage = async (target) => {
    await js(`document.querySelector('.sidebar .menu-item[data-target="${target}"]').click(); true`);
    await sleep(500);
  };
  const fake = (body) => js(`fetch(${S(API + "/t/fake")}, { method: "POST", headers: { "Content-Type": "application/json" }, body: ${S(JSON.stringify(body))} }).then((r) => r.ok)`);
  const state = () => js(`fetch(${S(API + "/t/state")}).then((r) => r.json())`);
  const fbGet = () => js(`fetch(${S(API + "/api/ai/fb")}).then((r) => r.json())`);
  const alertTitle = () => js(`document.querySelector("#custom-alert-overlay .alert-title")?.textContent || ""`);
  const alertMsg = () => js(`document.querySelector("#custom-alert-overlay .alert-message")?.textContent || ""`);
  const clearAlert = () => js(`document.getElementById("custom-alert-container").innerHTML = ""; true`);
  const confirmOpen = () => waitFor(`!!document.querySelector(".qv-confirm-overlay.show")`, 3000);
  const confirmText = () => text(".qv-confirm-overlay .qv-confirm-message");
  const confirmClick = async (ok) => {
    await click(`.qv-confirm-overlay .qv-confirm-${ok ? "ok" : "cancel"}`);
    await waitFor(`!document.querySelector(".qv-confirm-overlay")`, 2000);
  };
  const stored = () => js(`JSON.parse(localStorage.getItem("qv_ai_chats") || "[]")`);
  const lastBotIdx = () => js(`[...document.querySelectorAll("#ai-log .ai-msg.bot")].pop()?.dataset.idx`);
  const isBusy = () => js(`!document.getElementById("ai-stop").hidden`);
  const waitDone = (timeout = 15000) => waitFor(`document.getElementById("ai-stop").hidden && !document.querySelector("#ai-log .ai-typing")`, timeout);
  const POST = (i = 0) => `#ai-log .ai-msg.bot:last-of-type .ai-post[data-pi="${i}"]`;

  // Chặn clipboard / mở trình duyệt / hộp chọn file thật
  const installStubs = () =>
    js(`(() => {
      window.__clip = null; window.__opened = []; window.__fileClicks = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { window.__clip = t; } } });
      const orig = window.__origRequire || window.require;
      window.__origRequire = orig;
      const shell = { openExternal: (u) => window.__opened.push(u) };
      const clipboard = { writeText: (t) => { window.__clip = t; } };
      window.require = (m) => { const x = orig(m); return m === "electron" ? new Proxy(x, { get: (t, k) => (k === "shell" ? shell : k === "clipboard" ? clipboard : t[k]) }) : x; };
      if (!window.__fileStub) {
        window.__fileStub = true;
        const realClick = HTMLInputElement.prototype.click;
        HTMLInputElement.prototype.click = function () { if (this.type === "file") return window.__fileClicks.push(this.id); return realClick.call(this); };
      }
      return window.require("electron").shell === shell;
    })()`);
  // Ảnh thật vẽ bằng canvas (PNG lớn để thử thu nhỏ, JPG nhỏ...)
  const makeImages = () =>
    js(`(async () => {
      const mk = async (w, h, bg, label, type, name) => {
        const c = document.createElement("canvas"); c.width = w; c.height = h;
        const g = c.getContext("2d");
        const gr = g.createLinearGradient(0, 0, w, h); gr.addColorStop(0, bg); gr.addColorStop(1, "#111827");
        g.fillStyle = gr; g.fillRect(0, 0, w, h);
        g.fillStyle = "#fff"; g.font = "bold " + Math.round(h / 8) + "px sans-serif"; g.textAlign = "center"; g.fillText(label, w / 2, h / 2);
        const b = await new Promise((r) => c.toBlob(r, type, 0.9));
        return new File([b], name, { type });
      };
      window.__imgs = {
        big: await mk(3000, 2000, "#7c3aed", "CASE RGB", "image/png", "case-rgb.png"),
        vga: await mk(800, 600, "#0ea5e9", "RTX 4060", "image/jpeg", "vga.jpg"),
        cpu: await mk(640, 640, "#16a34a", "i5 12400F", "image/jpeg", "cpu.jpg"),
        led: await mk(900, 600, "#db2777", "LED ARGB", "image/webp", "led.webp"),
        txt: new File(["không phải ảnh"], "ghichu.txt", { type: "text/plain" }),
      };
      return Object.keys(window.__imgs).length;
    })()`);
  const putFiles = (inputId, names) =>
    js(`(() => { const dt = new DataTransfer(); for (const n of ${S(names)}) dt.items.add(window.__imgs[n]); const el = document.getElementById(${S(inputId)}); el.files = dt.files; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  const attCount = () => count("#ai-attach-list .ai-att");
  const attReady = (n) => waitFor(`document.querySelectorAll("#ai-attach-list .ai-att.ok").length === ${n} && !document.querySelector("#ai-attach-list .ai-att.up")`, 10000);

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.clear(); localStorage.setItem('qv_server_url', ${S(API)}); sessionStorage.setItem('qv_unlocked', '1'); sessionStorage.removeItem('qv_page'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && (el.hidden || getComputedStyle(el).display === "none"); })()`, 8000);
    check("Mở app + chặn clipboard / link / hộp chọn file thật", await installStubs());
    check("Tạo ảnh thử bằng canvas", (await makeImages()) === 5);
    consoleErrors.length = 0;

    // ================== TRANG TRỢ LÝ AI ==================
    await goPage("page-ai");
    check("Trang Trợ lý AI mở, có nút Fanpage (chưa kết nối: không chấm xanh)", (await visible("#ai-fb-btn")) && !(await visible("#ai-fb-dot")) && (await waitFor(`/Kết nối Fanpage/.test(document.getElementById("ai-fb-btn").title)`, 3000)));
    check("Màn chào: hướng dẫn gửi ảnh + viết bài Facebook", (await text(".ai-welcome-fb")).includes("viết bài đăng Facebook"));
    const q0 = await js(`(() => { const b = document.querySelector("#ai-quick [data-quick='0']"); return [b?.textContent.trim(), b?.classList.contains("fb"), !!b?.querySelector(".fa-facebook")]; })()`);
    check("Gợi ý đầu tiên: 'Viết bài đăng Facebook' (kiểu riêng, icon Facebook)", q0[0] === "Viết bài đăng Facebook" && q0[1] && q0[2], q0);
    await click("#ai-quick [data-quick='0']");
    check(
      "Bấm gợi ý Facebook: điền sẵn câu mở đầu, KHÔNG gửi ngay, con trỏ ở cuối",
      (await val("#ai-input")) === "Viết bài đăng Facebook cho bộ PC: " && (await count("#ai-log .ai-msg")) === 0 && (await js(`document.activeElement.id === "ai-input" && document.activeElement.selectionStart === document.activeElement.value.length`)),
    );

    // ================== ẢNH GỬI KÈM ==================
    await click("#ai-attach");
    check("Nút ảnh mở hộp chọn file (#ai-file)", S(await js("window.__fileClicks")) === S(["ai-file"]), await js("window.__fileClicks"));
    await putFiles("ai-file", ["big", "vga", "txt"]);
    check("Chọn 2 ảnh + 1 file chữ: chỉ nhận 2 ảnh, hiện xem trước + đang tải", (await attCount()) === 2);
    check("Tải xong 2 ảnh lên máy chủ", await attReady(2));
    let st = await state();
    check("Máy chủ có 2 ảnh, đều là JPG (đã chuyển định dạng)", st.files.length === 2 && st.files.every((n) => n.endsWith(".jpg")), st.files);
    const dims = await js(`Promise.all(${S(st.files)}.map((n) => new Promise((ok) => { const i = new Image(); i.onload = () => ok([i.naturalWidth, i.naturalHeight]); i.onerror = () => ok(null); i.src = ${S(API)} + "/uploads/ai-posts/" + n; })))`);
    check("Ảnh 3000x2000 thu nhỏ còn 2048x1365, ảnh nhỏ giữ nguyên 800x600", dims.some((d) => d && d[0] === 2048 && d[1] === 1365) && dims.some((d) => d && d[0] === 800 && d[1] === 600), dims);
    check("Ghi chú '2/10 ảnh'", (await text("#ai-attach-list .ai-att-note")).startsWith("2/10 ảnh"));
    await shot("fb-1-attach");
    // Bỏ 1 ảnh -> xoá luôn trên máy chủ
    await click("#ai-attach-list .ai-att:nth-child(2) [data-att-x]");
    check("Bỏ ảnh thứ 2: còn 1 ảnh", (await attCount()) === 1);
    check("Ảnh bị bỏ cũng xoá trên máy chủ", await waitFor(`fetch(${S(API + "/t/state")}).then((r) => r.json()).then((s) => s.files.length === 1)`, 5000));
    // Dán ảnh (Ctrl+V)
    const pasted = await js(`(() => { const dt = new DataTransfer(); dt.items.add(window.__imgs.cpu); const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }); document.getElementById("ai-input").dispatchEvent(ev); return ev.defaultPrevented; })()`);
    check("Dán ảnh vào ô nhập: thêm ảnh, không dán chữ rác", pasted && (await attCount()) === 2);
    // Kéo thả
    const dragOk = await js(`(() => { const dt = new DataTransfer(); dt.items.add(window.__imgs.led); const main = document.querySelector(".ai-main"); main.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true })); const on = main.classList.contains("drop"); main.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })); return on && !main.classList.contains("drop"); })()`);
    check("Kéo thả ảnh vào khung chat: viền báo thả, thả xong thêm ảnh", dragOk && (await attCount()) === 3);
    check("3 ảnh tải xong", await attReady(3));
    // Xem ảnh lớn
    await click("#ai-attach-list .ai-att:first-child img");
    check("Bấm ảnh xem trước -> xem ảnh lớn", !(await js(`document.getElementById("ai-lightbox").hidden`)));
    await key("Escape");
    check("Esc đóng ảnh lớn", await js(`document.getElementById("ai-lightbox").hidden`));

    // ================== GỬI + AI VIẾT BÀI ==================
    await fake({ queue: ["post"] });
    await typeText("#ai-input", "Viết bài đăng Facebook cho bộ PC: i5 12400F, RTX 4060, giá 15,9 triệu");
    await key("Return");
    check("Gửi: ô ảnh gửi kèm trống, câu hỏi hiện kèm 3 ảnh", (await waitFor(`document.querySelectorAll("#ai-log .ai-msg.user .ai-uimgs img").length === 3`, 3000)) && (await attCount()) === 0);
    check("Đang viết: thẻ bài đăng hiện chữ (chưa có nút / ô sửa)", await waitFor(`!!document.querySelector("#ai-log .ai-post .ai-post-text") && !document.querySelector("#ai-log .ai-post [data-pfb]")`, 8000));
    await shot("fb-2-streaming");
    check("Trả lời xong", await waitDone());
    const ai0 = (await state()).ai.pop();
    check("AI nhận 3 ảnh (JPG) cùng câu hỏi", ai0?.history[0]?.images?.length === 3 && ai0.history[0].images.every((i) => i.media_type === "image/jpeg") && ai0.history[0].content.endsWith("giá 15,9 triệu"), ai0?.history);
    check("Ảnh trong câu hỏi hiển thị được (tải từ máy chủ)", await waitFor(`[...document.querySelectorAll("#ai-log .ai-msg.user .ai-uimgs img")].every((i) => i.complete && i.naturalWidth > 0)`, 5000));
    const card = await js(`(() => {
      const bot = [...document.querySelectorAll("#ai-log .ai-msg.bot")].pop();
      return {
        posts: bot.querySelectorAll(".ai-post").length,
        ta: bot.querySelector(".ai-post [data-pedit]")?.value,
        md: [...bot.querySelectorAll(".ai-md")].map((m) => m.textContent.trim()),
        raw: bot.textContent.includes("\`\`\`"),
        head: bot.querySelector(".ai-post-head span")?.textContent.trim(),
        imgs: bot.querySelectorAll(".ai-pimg").length, off: bot.querySelectorAll(".ai-pimg.off").length,
        add: !!bot.querySelector("[data-padd]"), copy: !!bot.querySelector("[data-pcopy]"), fb: bot.querySelector("[data-pfb]")?.textContent.trim(),
      };
    })()`);
    const POST1_CLEAN = "🔥 PC GAMING RGB – CHIẾN MỌI TỰA GAME, GIÁ CHỈ 15,9 TRIỆU! 🔥\nBạn cần bộ máy chơi game mượt, lên hình đẹp?\n🎮 CẤU HÌNH CHI TIẾT:\n- CPU: Intel Core i5 12400F\n- VGA: Gigabyte RTX 4060 8GB\n- RAM: 16GB DDR4 3200\n💥 GIÁ SALE: 15.900.000Đ\n🏪 MÁY TÍNH QUỐC VƯỢNG\n📞 Hotline/Zalo: 0943.17.13.19 – 0904.115.222\n#MayTinhQuocVuong #PCGaming #RTX4060";
    check("Thẻ 'Bài đăng Facebook': 1 bài, chữ đã bỏ dấu ** (sửa được)", card.posts === 1 && card.ta === POST1_CLEAN, card.ta);
    check("Phần chữ ngoài khối hiện bình thường, không lộ dấu ```", S(card.md) === S(["Đây là bài đăng theo mẫu của cửa hàng:", "Ghi chú: giá đã gồm VAT."]) && !card.raw, card.md);
    check("Ảnh của câu hỏi tự đăng kèm: 3/3, có nút Thêm ảnh / Sao chép / Đăng lên Fanpage", card.imgs === 3 && card.off === 0 && card.head === "· đăng kèm 3/3 ảnh" && card.add && card.copy && card.fb === "Đăng lên Fanpage", card);
    const fit = await js(`(() => { const t = document.querySelector("#ai-log .ai-post-edit"); return [t.scrollHeight, t.clientHeight]; })()`);
    check("Ô sửa bài cao vừa nội dung (không thanh cuộn trong)", fit[0] <= fit[1] + 2, fit);
    const bubbleW = () => js(`Math.round([...document.querySelectorAll("#ai-log .ai-msg.bot")].pop().querySelector(".ai-bubble").getBoundingClientRect().width)`);
    const bw1 = await bubbleW();
    const logW = await js(`document.getElementById("ai-log").clientWidth`);
    check("Câu trả lời có bài đăng: khung rộng hết cỡ", bw1 >= Math.min(900, logW - 90), [bw1, logW]);
    check("Ô nhập trống: không hiện thanh cuộn (gợi ý dài)", (await val("#ai-input")) === "" && (await js(`getComputedStyle(document.getElementById("ai-input")).overflowY`)) === "hidden");
    await shot("fb-3-post-card");

    // Bỏ ảnh thứ 2
    await click(`${POST(0)} [data-pimg="1"]`);
    check("Bấm ảnh 2: bỏ đăng kèm (mờ), còn 2/3", (await count(`${POST(0)} .ai-pimg.off`)) === 1 && (await text(`${POST(0)} .ai-post-head span`)) === "· đăng kèm 2/3 ảnh");
    let saved = await stored();
    check("Lưu lựa chọn ảnh", saved[0].messages[1].posts["0"].imgs.map((x) => x.on).join() === "true,false,true", saved[0].messages[1].posts);
    // Sửa chữ
    const EDITED = POST1_CLEAN + "\n✅ TẶNG CHUỘT GAMING + LÓT CHUỘT";
    await setVal(`${POST(0)} [data-pedit]`, EDITED);
    check("Sửa chữ bài đăng: lưu lại", await waitFor(`JSON.parse(localStorage.getItem("qv_ai_chats"))[0].messages[1].posts["0"].text === ${S(EDITED)}`, 3000));
    await click(`${POST(0)} [data-pcopy]`);
    check("Sao chép bài: chép đúng bản đã sửa", (await js("window.__clip")) === EDITED && (await text(`${POST(0)} [data-pcopy]`)) === "Đã chép");

    // ================== ĐĂNG KHI CHƯA KẾT NỐI ==================
    await clearAlert();
    await click(`${POST(0)} [data-pfb]`);
    check("Đăng khi chưa kết nối: báo + mở hộp Fanpage", (await waitFor(`document.getElementById("ai-fb").classList.contains("show")`, 3000)) && /Chưa kết nối Fanpage/.test(await alertMsg()));
    check("Hộp Fanpage: 'Chưa kết nối', con trỏ ở ô App ID", (await text("#ai-fb-state")) === "Chưa kết nối" && (await waitFor(`document.activeElement.id === "ai-fb-appid"`, 2000)) && !(await visible("#ai-fb-conn")));
    const fbc = await fbGet();
    check("Hộp Fanpage: mẫu bài đăng = mẫu gốc của cửa hàng", (await val("#ai-fb-template")) === fbc.default_template && fbc.default_template.includes("156 Ngô Tất Tố"));
    check("Có hướng dẫn lấy mã (5 bước)", (await count(".ai-fb-help ol li")) === 5 || (await count(".ai-fb-help li")) >= 5, await count(".ai-fb-help li"));

    // Kết nối
    const T = await js(`fetch(${S(API + "/t/tokens")}).then((r) => r.json())`);
    await setVal("#ai-fb-appid", T.APP_ID);
    await setVal("#ai-fb-token", T.USER_TOKEN);
    await click("#ai-fb-connect");
    check("Kết nối thiếu Secret -> báo lỗi đỏ ngay trong hộp", await waitFor(`document.getElementById("ai-fb-msg").classList.contains("bad") && /App Secret/.test(document.getElementById("ai-fb-msg").textContent)`, 4000));
    await setVal("#ai-fb-secret", T.APP_SECRET);
    await js(`document.getElementById("ai-fb-secret").focus(); true`);
    await key("Return");
    check("Enter trong ô -> kết nối, hiện 2 trang để chọn", await waitFor(`!document.getElementById("ai-fb-choose").hidden && document.querySelectorAll("#ai-fb-pages option").length === 2`, 5000));
    check("Báo 'Tìm thấy 2 Fanpage'", (await text("#ai-fb-msg")) === "Tìm thấy 2 Fanpage, chọn trang để đăng bài.");
    await shot("fb-4-choose-page");
    await click("#ai-fb-pick");
    check("Chọn trang -> 'Đã kết nối Fanpage \"Máy Tính Quốc Vượng\" ✓'", await waitFor(`document.getElementById("ai-fb-msg").textContent === 'Đã kết nối Fanpage "Máy Tính Quốc Vượng" ✓'`, 4000), await text("#ai-fb-msg"));
    check(
      "Hộp: 'Đã kết nối', tên trang, ô mã + Secret được xoá, Secret 'Đã lưu'",
      (await text("#ai-fb-state")) === "Đã kết nối" && (await visible("#ai-fb-conn")) && (await text("#ai-fb-page")) === "Máy Tính Quốc Vượng" && (await val("#ai-fb-token")) === "" && (await val("#ai-fb-secret")) === "" && (await text("#ai-fb-secret-hint")).startsWith("Đã lưu") && (await js(`document.getElementById("ai-fb-choose").hidden`)),
    );
    check("Nút đổi thành 'Kết nối lại / đổi trang'", (await text("#ai-fb-connect")) === "Kết nối lại / đổi trang");
    check("Nút Fanpage có chấm xanh", await waitFor(`!document.getElementById("ai-fb-dot").hidden`, 3000));
    await shot("fb-5-connected");

    // Mẫu bài đăng
    const MY = "🎯 MẪU RIÊNG {tên máy}\n🏪 MÁY TÍNH QUỐC VƯỢNG";
    await setVal("#ai-fb-template", MY);
    await click("#ai-fb-tpl-save");
    check("Lưu mẫu riêng", (await waitFor(`/Đã lưu mẫu/.test(document.getElementById("ai-fb-tpl-msg").textContent)`, 3000)) && (await fbGet()).custom_template === true);
    await click("#ai-fb-tpl-reset");
    check("Khôi phục mẫu gốc (chưa lưu) -> ô hiện mẫu gốc", (await val("#ai-fb-template")) === fbc.default_template && /Bấm Lưu mẫu/.test(await text("#ai-fb-tpl-msg")) && (await fbGet()).custom_template === true);
    await click("#ai-fb-tpl-save");
    check("Lưu -> về mẫu gốc", await waitFor(`fetch(${S(API + "/api/ai/fb")}).then((r) => r.json()).then((f) => f.custom_template === false)`, 3000));
    await key("Escape");
    check("Esc đóng hộp Fanpage", !(await js(`document.getElementById("ai-fb").classList.contains("show")`)));

    // ================== ĐĂNG BÀI ==================
    await clearAlert();
    await click(`${POST(0)} [data-pfb]`);
    check("Bấm Đăng: hỏi xác nhận (trang, số ảnh, công khai)", (await confirmOpen()) && (await confirmText()) === 'Đăng lên trang "Máy Tính Quốc Vượng" kèm 2 ảnh. Bài hiện công khai ngay.', await confirmText());
    await confirmClick(false);
    check("Huỷ -> không gọi Facebook", (await state()).graph.filter((c) => c.ep === "photo" || c.ep === "feed").length === 0);
    await fake({ delay: 500 });
    await click(`${POST(0)} [data-pfb]`);
    await confirmOpen();
    await confirmClick(true);
    check("Đang đăng: nút 'Đang đăng...' bị khoá", await waitFor(`(() => { const b = document.querySelector(${S(POST(0) + " [data-pfb]")}); return b && b.disabled && b.textContent.includes("Đang đăng"); })()`, 2000));
    check("Đăng xong: báo thành công", await waitFor(`document.querySelector("#custom-alert-overlay .alert-title")?.textContent === "Đăng bài thành công"`, 8000), await alertTitle());
    await fake({ delay: 0 });
    st = await state();
    const photos = st.graph.filter((c) => c.ep === "photo");
    const feed = st.graph.filter((c) => c.ep === "feed").pop();
    saved = await stored();
    const imgs0 = saved[0].messages[1].posts["0"].imgs;
    check("Facebook nhận 2 ảnh (ảnh 1 và 3, bỏ ảnh 2) + bài đã sửa", photos.length === 2 && feed?.message === EDITED && feed.media.length === 2, { photos: photos.length, feed });
    const shaOf = (n) => require("crypto").createHash("sha1").update(fs.readFileSync(path.join(OUT, "ai-posts-test", n))).digest("hex");
    check("Đúng 2 ảnh đã chọn, đúng thứ tự", S(photos.map((p) => p.file.sha)) === S([shaOf(imgs0[0].name), shaOf(imgs0[2].name)]));
    const posted = await text(`${POST(0)} .ai-posted`);
    check("Thẻ bài: 'Đã đăng lên Máy Tính Quốc Vượng lúc ... · Xem bài', nút 'Đăng lại'", /^Đã đăng lên Máy Tính Quốc Vượng lúc .+ · Xem bài$/.test(posted) && (await text(`${POST(0)} [data-pfb]`)) === "Đăng lại", posted);
    check("Sau khi đăng: khung câu trả lời không đổi độ rộng", (await bubbleW()) === bw1, [bw1, await bubbleW()]);
    await shot("fb-6-posted");
    await click(`${POST(0)} .ai-posted a`);
    check("Bấm 'Xem bài' -> mở trình duyệt ngoài đúng link", S(await js("window.__opened")) === S([`https://www.facebook.com/${saved[0].messages[1].posts["0"].posted.id}`]), await js("window.__opened"));
    await clearAlert();
    await click(`${POST(0)} [data-pfb]`);
    check("Đăng lại: hỏi 'Đăng lại bài này?' + cảnh báo thành 2 bài", (await confirmOpen()) && (await text(".qv-confirm-overlay .qv-confirm-title")) === "Đăng lại bài này?" && /thành 2 bài/.test(await confirmText()));
    await confirmClick(false);

    // Thêm ảnh vào bài
    await js("window.__fileClicks = []; true");
    await click(`${POST(0)} [data-padd]`);
    check("Thêm ảnh: mở hộp chọn file riêng (#ai-post-file)", S(await js("window.__fileClicks")) === S(["ai-post-file"]));
    await putFiles("ai-post-file", ["vga"]);
    check("Thêm ảnh: tải lên, ảnh mới bật sẵn (3/4)", await waitFor(`document.querySelectorAll(${S(POST(0) + " .ai-pimg")}).length === 4 && !document.querySelector(${S(POST(0) + " [data-padd][disabled]")})`, 8000));
    check("Thêm ảnh: tiêu đề 3/4", (await text(`${POST(0)} .ai-post-head span`)) === "· đăng kèm 3/4 ảnh");
    check("Chữ đã sửa vẫn giữ sau khi vẽ lại thẻ", (await val(`${POST(0)} [data-pedit]`)) === EDITED);

    // Ảnh bị xoá khỏi máy chủ (vd xoá tay thư mục uploads) -> F5: ô xám; đăng báo lỗi rõ
    saved = await stored();
    const goneName = saved[0].messages[1].posts["0"].imgs[2].name;
    await js(`fetch(${S(API + "/api/ai/images")}, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: ${S(JSON.stringify({ names: [goneName] }))} }).then((r) => r.json())`);

    // ================== F5 ==================
    await win.loadFile(path.join(SRC, "index.html"));
    await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && (el.hidden || getComputedStyle(el).display === "none"); })()`, 8000);
    await installStubs();
    await makeImages();
    await goPage("page-ai");
    check(
      "F5: thẻ bài giữ chữ đã sửa, ảnh đã chọn, trạng thái đã đăng",
      (await waitFor(`!!document.querySelector(${S(POST(0) + " [data-pedit]")})`, 5000)) &&
        (await val(`${POST(0)} [data-pedit]`)) === EDITED &&
        (await text(`${POST(0)} .ai-post-head span`)) === "· đăng kèm 3/4 ảnh" &&
        /^Đã đăng lên Máy Tính Quốc Vượng/.test(await text(`${POST(0)} .ai-posted`)) &&
        (await text(`${POST(0)} [data-pfb]`)) === "Đăng lại",
      [await val(`${POST(0)} [data-pedit]`), await text(`${POST(0)} .ai-post-head span`), await text(`${POST(0)} .ai-posted`)],
    );
    check("F5: nút Fanpage vẫn chấm xanh", await waitFor(`!document.getElementById("ai-fb-dot").hidden`, 3000));
    const fitF5 = await js(`(() => { const t = document.querySelector("#ai-log .ai-post-edit"); return [t.scrollHeight, t.clientHeight]; })()`);
    check("F5: ô sửa bài vẫn cao vừa nội dung", fitF5[0] <= fitF5[1] + 2 && fitF5[1] > 100, fitF5);
    check("Ảnh không còn trên máy chủ: hiện ô xám (không vỡ ảnh)", await waitFor(`document.querySelectorAll("#ai-log img.gone").length === 2`, 5000), await count("#ai-log img.gone"));
    await clearAlert();
    await click(`${POST(0)} [data-pfb]`);
    await confirmOpen();
    await confirmClick(true);
    check("Đăng có ảnh đã mất -> báo 'Không đăng được' + cách xử lý", (await waitFor(`document.querySelector("#custom-alert-overlay .alert-title")?.textContent === "Không đăng được"`, 5000)) && /1 ảnh không còn trên máy chủ/.test(await alertMsg()), await alertMsg());
    check("Lỗi: nút trở lại bình thường", (await text(`${POST(0)} [data-pfb]`)) === "Đăng lại" && !(await js(`document.querySelector(${S(POST(0) + " [data-pfb]")}).disabled`)));

    // Lỗi Facebook (mã hết hạn / đổi mật khẩu)
    await click(`${POST(0)} [data-pimg="2"]`);
    await fake({ mode: "token" });
    await clearAlert();
    await click(`${POST(0)} [data-pfb]`);
    await confirmOpen();
    await confirmClick(true);
    check("Facebook báo mã hết hiệu lực -> lời báo dễ hiểu", (await waitFor(`document.querySelector("#custom-alert-overlay .alert-title")?.textContent === "Không đăng được"`, 5000)) && /mật khẩu Facebook vừa đổi/.test(await alertMsg()), await alertMsg());
    await fake({ mode: "ok" });
    check("Bỏ ảnh đã mất -> tiêu đề 2/4", (await text(`${POST(0)} .ai-post-head span`)) === "· đăng kèm 2/4 ảnh");
    check(
      "Ảnh đã mất + đã bỏ chọn: vẫn chỉ ô xám (không lộ biểu tượng ảnh vỡ)",
      await waitFor(`(() => { const i = document.querySelector(${S(POST(0) + ' .ai-pimg.off[data-pimg="2"] img')}); return !!i && i.classList.contains("gone") && getComputedStyle(i).visibility === "hidden"; })()`, 4000),
    );

    // Câu hỏi tiếp theo trong cùng cuộc: AI vẫn xem lại ảnh cũ
    await fake({ queue: ["chat"] });
    await typeText("#ai-input", "Ngắn hơn chút");
    await key("Return");
    await waitDone();
    let ai1 = (await state()).ai.pop();
    check("Câu hỏi tiếp: gửi lại lịch sử kèm tên ảnh cũ (AI vẫn xem được 3 ảnh còn lại)", ai1.history.length === 3 && ai1.history[0].images?.length === 2 && /1 ảnh gửi kèm đã bị xóa/.test(ai1.history[0].content) && !ai1.history[2].images, ai1.history.map((m) => [m.role, m.images?.length, m.content.slice(-40)]));

    // ================== NHIỀU PHƯƠNG ÁN, CHỈ GỬI ẢNH ==================
    await click("#ai-new");
    await fake({ queue: ["post2"] });
    await typeText("#ai-input", "Cho 2 phương án");
    await key("Return");
    await waitDone();
    check("2 khối bài -> 2 thẻ, mỗi thẻ 'chưa có ảnh'", (await count(`#ai-log .ai-msg.bot .ai-post`)) === 2 && (await text(`${POST(1)} .ai-post-head span`)) === "· chưa có ảnh");
    check("Khối ```fb cũng nhận là bài đăng", (await val(`${POST(1)} [data-pedit]`)).startsWith("⚡ PHƯƠNG ÁN 2"));
    await click(`${POST(1)} [data-pcopy]`);
    check("Sao chép thẻ 2: đúng bài 2", (await js("window.__clip")).startsWith("⚡ PHƯƠNG ÁN 2") && !(await js("window.__clip")).includes("PC GAMING RGB"));

    await click("#ai-new");
    await putFiles("ai-file", ["cpu"]);
    await attReady(1);
    await fake({ queue: ["post"] });
    await click("#ai-send");
    await waitDone();
    check("Chỉ gửi ảnh (không chữ) -> câu hỏi mặc định", (await text("#ai-log .ai-msg.user .ai-bubble")) === "Viết bài đăng Facebook cho sản phẩm trong ảnh." && (await text(`${POST(0)} .ai-post-head span`)) === "· đăng kèm 1/1 ảnh");
    await click("#ai-log .ai-msg.user .ai-uimgs img");
    check("Bấm ảnh trong câu hỏi -> xem ảnh lớn", !(await js(`document.getElementById("ai-lightbox").hidden`)) && (await js(`document.getElementById("ai-lightbox-img").src`)).includes("/uploads/ai-posts/"));
    await click("#ai-lightbox");
    check("Bấm ra ngoài -> đóng ảnh lớn", await js(`document.getElementById("ai-lightbox").hidden`));

    // ================== XOÁ CUỘC -> XOÁ ẢNH ==================
    const before = (await state()).files.length;
    const curImgs = (await stored())[0].messages.flatMap((m) => [...(m.images || []), ...Object.values(m.posts || {}).flatMap((p) => p.imgs.map((x) => x.name))]);
    await click("#ai-chats .ai-chat-item.active [data-del]");
    await confirmOpen();
    check("Xoá cuộc: nói rõ ảnh cũng bị xoá", /ảnh gửi kèm cũng bị xóa/.test(await confirmText()));
    await confirmClick(true);
    check("Xoá cuộc -> ảnh của cuộc đó bị xoá trên máy chủ", await waitFor(`fetch(${S(API + "/t/state")}).then((r) => r.json()).then((s) => s.files.length === ${before - new Set(curImgs).size} && !s.files.includes(${S(curImgs[0])}))`, 5000), [before, curImgs]);

    // ================== NGẮT KẾT NỐI ==================
    await click("#ai-fb-btn");
    await waitFor(`document.getElementById("ai-fb").classList.contains("show")`, 3000);
    await click("#ai-fb-disconnect");
    await confirmOpen();
    await confirmClick(true);
    check("Ngắt kết nối: 'Chưa kết nối', mất chấm xanh, giữ App ID", (await waitFor(`document.getElementById("ai-fb-state").textContent === "Chưa kết nối"`, 3000)) && (await waitFor(`document.getElementById("ai-fb-dot").hidden`, 3000)) && (await val("#ai-fb-appid")) === T.APP_ID);
    await click("#ai-fb [data-fb-close]");
    check("Nút Đóng: đóng hộp", !(await js(`document.getElementById("ai-fb").classList.contains("show")`)));

    // ================== MÀN HẸP ==================
    await js(`document.querySelector("#ai-chats .ai-chat-item:last-child")?.click(); true`);
    await sleep(300);
    win.setSize(1100, 820);
    await sleep(600);
    const lay = await js(`(() => { const p = document.querySelector("#ai-log .ai-post"); const l = document.getElementById("ai-log"); if (!p) return null; const r = p.getBoundingClientRect(), lr = l.getBoundingClientRect(); return { inside: r.right <= lr.right + 1 && r.left >= lr.left - 1, overflow: l.scrollWidth > l.clientWidth }; })()`);
    check("Màn hẹp (1100px): thẻ bài nằm gọn, không tràn ngang", lay && lay.inside && !lay.overflow, lay);
    const fitN = await js(`(() => { const t = document.querySelector("#ai-log .ai-post-edit"); return [t.scrollHeight, t.clientHeight]; })()`);
    check("Màn hẹp: ô sửa bài tự cao lên theo chữ xuống dòng (không thanh cuộn trong)", fitN[0] <= fitN[1] + 2, fitN);
    await js(`(() => { const t = document.getElementById("ai-input"); t.value = ""; t.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    const inp = await js(`(() => { const t = document.getElementById("ai-input"); return [t.offsetHeight, t.scrollHeight, t.clientHeight]; })()`);
    check("Màn hẹp: ô nhập trống cao 1 dòng (gợi ý không bị cắt nửa dòng)", inp[0] <= 44 && inp[1] <= inp[2], inp);
    await shot("fb-7-narrow");
    win.setSize(W, H);
    await sleep(300);

    check("Trình duyệt có tải ảnh đã xoá (404) -> đã hiện ô xám ở trên", expected404.length > 0, expected404.length);
    const errs = consoleErrors.filter((m) => !(m.includes("Failed to load resource") && m.includes("/uploads/ai-posts/")));
    check("Không có lỗi console (ngoài ảnh cố ý xoá)", errs.length === 0, errs.slice(0, 5));
  } catch (e) {
    check("Lỗi chạy test: " + e.message, false, e.stack);
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\nGIAO DIỆN: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
