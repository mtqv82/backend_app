// Chạy trong Electron (do video-ui-run.js khởi động): mở src/index.html như app thật, nối máy chủ test.
// Trang Video: thẻ "Mẫu video" (tạo / sửa / lưu mẫu, kịch bản quay) + "Làm theo mẫu" (dự án, gắn clip từng cảnh,
// xem trước từng cảnh dựng THẬT bằng FFmpeg, duyệt / cần sửa, sửa cảnh, hoàn tác, nháp, xuất).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");

const PORT = process.env.QV_PORT;
const OUT = process.env.QV_OUT;
const SRC = process.env.QV_SRC;
const API = `http://127.0.0.1:${PORT}`;
const W = 1440;
const H = 900;
app.setPath("userData", path.join(OUT, "userdata-vd"));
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
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: true, autoplayPolicy: "no-user-gesture-required" },
  });
  win.webContents.setFrameRate(30);
  win.webContents.setAudioMuted(true);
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
  const alertText = () => text("#custom-alert-overlay .alert-message");
  const dismissAlert = () => js(`(() => { const c = document.getElementById("custom-alert-container"); if (c) c.innerHTML = ""; return true; })()`);
  const waitAlert = async (re, timeout = 5000) => {
    const ok = await waitFor(`/${re.source}/.test(document.querySelector("#custom-alert-overlay .alert-message")?.textContent || "")`, timeout);
    const t = await alertText();
    await dismissAlert();
    return { ok, t };
  };
  const confirmOpen = () => waitFor(`!!document.querySelector(".qv-confirm-overlay.show")`, 4000);
  const confirmMsg = () => text(".qv-confirm-overlay .qv-confirm-message");
  const confirmClick = async (ok) => {
    await click(`.qv-confirm-overlay .qv-confirm-${ok ? "ok" : "cancel"}`);
    await waitFor(`!document.querySelector(".qv-confirm-overlay")`, 2000);
  };
  const api = (p, method = "GET", body, client = "test-runner") =>
    js(`fetch(${S(API + "/api" + p)}, { method: ${S(method)}, headers: { "Content-Type": "application/json", "X-QV-Client": ${S(client)} }${body !== undefined ? `, body: ${S(S(body))}` : ""} }).then((r) => r.json())`);
  const T = (p) => js(`fetch(${S(API + p)}).then((r) => r.json())`);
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
  const modalOpen = () => waitFor(`document.getElementById("vda-modal").classList.contains("show")`, 4000);
  const modalClosed = () => waitFor(`!document.getElementById("vda-modal").classList.contains("show")`, 4000);
  const tabActive = () => js(`document.querySelector("#vd-tabs button.active")?.dataset.tab`);
  // Thẻ cảnh
  const card = (sid) => `#vp-slots > .vp-slot[data-sid="${sid}"]`;
  const cardInfo = (sid) =>
    js(`(() => { const c = document.querySelector(${S(card(sid))}); if (!c) return null; const v = c.querySelector("video");
      return { st: c.querySelector(".vp-st")?.textContent.trim(), cls: c.className, info: c.querySelector(".vp-slot-info")?.textContent.replace(/\\s+/g, " ").trim(),
        texts: c.querySelector(".vp-texts")?.textContent.replace(/\\s+/g, " ").trim() || "", note: c.querySelector(".vp-note")?.textContent.trim() || "",
        media: c.querySelector(".vp-media")?.textContent.replace(/\\s+/g, " ").trim(), src: v?.getAttribute("src") || "", rs: v?.readyState ?? -1, vw: v?.videoWidth || 0, vh: v?.videoHeight || 0,
        undo: !c.querySelector('[data-act="undo"]').disabled }; })()`);
  const keyOf = (src) => (String(src).match(/[?&]k=([0-9a-f]{16})/) || [])[1] || "";
  const waitCardVideo = (sid, timeout = 45000, notKey = "") =>
    waitFor(`(() => { const v = document.querySelector(${S(card(sid) + " video")}); return !!v && v.readyState >= 1 && v.videoWidth > 0 && ${notKey ? `!v.getAttribute("src").includes(${S("k=" + notKey)})` : "true"}; })()`, timeout);
  const project = async (pid) => (await api(`/video/projects/${pid}`)).project;

  try {
    await win.loadFile(path.join(SRC, "index.html"));
    await js(`localStorage.clear(); localStorage.setItem('qv_server_url', ${S(API)}); sessionStorage.clear(); sessionStorage.setItem('qv_unlocked', '1'); true`);
    await win.loadFile(path.join(SRC, "index.html"));
    await waitFor(`(() => { const el = document.getElementById("app-lock"); return el && el.classList.contains("al-hidden"); })()`, 8000);
    await waitFor(`!!document.getElementById("vd-tabs") && !!document.getElementById("pos-product-list")?.dataset.bound`, 8000);
    await sleep(800);

    // ================= 1. Trang Video: 3 thẻ =================
    phase = "1-Thẻ";
    await goMenu("page-video");
    const tabs = await js(`[...document.querySelectorAll("#vd-tabs button")].map((b) => b.textContent.trim())`);
    check("Trang Video có 5 thẻ: Dựng tay / Mẫu video / AI làm video / Phụ đề / Làm theo mẫu", S(tabs) === S(["Dựng tay", "Mẫu video", "AI làm video", "Phụ đề", "Làm theo mẫu"]), tabs);
    check("Mặc định thẻ Dựng tay: phần cắt ghép tay hiện, 2 thẻ mới ẩn", (await tabActive()) === "tay" && (await shown(".vd-page")) && !(await shown('.vda[data-pane="mau"]')) && !(await shown('.vda[data-pane="duan"]')));
    await click('#vd-tabs [data-tab="ai"]');
    await waitFor(`!document.getElementById("vst-pane").hidden`);
    check(
      "Thẻ AI làm video: 3 bước (video mẫu / video thô / yêu cầu); chưa chọn video thô + chưa ghi yêu cầu thì chưa bấm 'AI làm video' được",
      (await shown("#vst-pane")) && (await count("#vst-pane .vst-card")) === 3 && (await shown("#vst-ana")) && (await shown("#vrv-upload")) && (await disabled("#vst-make")) && (await disabled("#vrv-start")) && (await waitFor(`/Chọn tối đa 12 video|Chọn tối đa 8 video/.test(document.getElementById("vrv-count").textContent)`)) && (await shown("#vst-prompt")),
    );
    await setVal("#vst-prompt", "làm video du lịch 30 giây");
    check("  ... ghi yêu cầu nhưng chưa chọn video thô -> vẫn chưa bấm được", await disabled("#vst-make"));
    // "Mở trong Dựng tay": bản dựng của AI -> nạp vào màn Dựng tay (đoạn, chữ, khung hình, chuyển cảnh, chuyển động giữ nguyên)
    await js(`window.dispatchEvent(new CustomEvent("qv-video-open-editor", { detail: { spec: { name: "Video AI thử", aspect: "16:9", trans: { type: "fade", dur: 0.5 }, speed: 1, fade: true, clips: [{ file: "khong-co-1.mp4", start: 1, end: 3, motion: "in" }, { file: "khong-co-2.mp4", start: 0, end: 2 }], texts: [{ text: "Sapa mùa mây", from: 0, to: 2, pos: "top", size: "xl", bg: "dark" }], audio: { keep: false, music: "", music_vol: 30 } } } }))`);
    check(
      "Mở trong Dựng tay: chuyển sang thẻ Dựng tay, nạp 2 đoạn + chữ + khung 16:9; giữ chuyển cảnh + chuyển động AI chọn",
      (await tabActive()) === "tay" &&
        (await waitFor(`(() => { const p = JSON.parse(localStorage.getItem("qv_video_project") || "null"); return !!p && p.clips.length === 2 && p.aspect === "16:9" && p.trans.type === "fade" && p.clips[0].motion === "in" && p.texts[0].text === "Sapa mùa mây" && p.name === "Video AI thử" && p.audio.keep === false; })()`)),
    );
    await click("#vd-clear");
    await confirmOpen();
    await confirmClick(true);
    await click('#vd-tabs [data-tab="tay"]');
    check("Máy chủ có FFmpeg: không báo thiếu", await waitFor(`document.getElementById("vd-tabs-hint").textContent.trim() === ""`, 4000));

    // ================= 1b. Phụ đề (dự án có sẵn do video-ui-run tạo) =================
    phase = "1b-Phụ đề";
    await click('#vd-tabs [data-tab="phude"]');
    check("Thẻ Phụ đề: màn bắt đầu 3 cột (cài đặt / danh sách video / xem trước), video có dự án hiện 'Chờ xem lại chữ'", (await waitFor(`document.querySelectorAll(".vsb-chip.review").length === 1`)) && (await shown("#vsb-start")) && !(await shown("#vsb-edit")) && (await shown("#vsb-go")) && (await shown(".vsb-set")) && (await shown("#vsb-prev-empty")), await text("#vsb-count"));
    check("  ... chưa chọn video thì nút 'Bắt đầu xử lý' khóa; chọn tất cả thì mở", (await disabled("#vsb-go")) && (await js(`(() => { document.getElementById("vsb-all").click(); return !document.getElementById("vsb-go").disabled; })()`)));
    await js(`document.getElementById("vsb-all").click()`);
    await shot("phu-de-start");
    await click(".vsb-vrow:has(.vsb-chip.review)");
    check("Bấm 1 video: xem trước + nút 'Chỉnh sửa video' mở được", await waitFor(`!!document.getElementById("vsb-prev").getAttribute("src") && !document.getElementById("vsb-open").disabled`));
    await click("#vsb-open");
    check("Mở dự án: màn sửa hiện, 3 câu phụ đề, tổng kết cắt", (await waitFor(`!document.getElementById("vsb-edit").hidden && document.querySelectorAll("#vsb-list .vsb-row").length === 3`)) && /cắt/.test(await text("#vsb-summary")), await text("#vsb-summary"));
    await js(`(() => { const v = document.getElementById("vsb-video"); v.currentTime = 0.5; return true; })()`);
    check("Xem trước: phụ đề hiện đúng câu tại 0,5 giây, Font 2 cho từ *nhấn*", await waitFor(`document.getElementById("vsb-cap").textContent.includes("Xin chào") && document.querySelectorAll("#vsb-cap span").length === 2`), await js(`document.getElementById("vsb-cap").innerHTML`));
    await js(`(() => { const t = document.querySelector("#vsb-list .vsb-row textarea"); t.value = "Chào cả nhà"; t.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    check("Sửa chữ: tự lưu về máy chủ", await waitFor(`/Đã lưu/.test(document.getElementById("vsb-saved").textContent)`), await text("#vsb-saved"));
    const pj = await T("/api/video/subs/uitest1");
    check("  ... máy chủ có chữ mới", pj.ok && pj.project.sentences[0].text === "Chào cả nhà", pj);
    await js(`document.querySelectorAll("#vsb-list .vsb-row")[1].querySelector('[data-a="pick"]').click()`);
    check("Chọn câu 2: hộp 'Đã chọn 1 câu'", await waitFor(`/Đã chọn 1 câu/.test(document.querySelector("[data-selbox]").textContent)`), await text("[data-selbox]"));
    await js(`document.querySelector('[data-selbox] [data-b="cut"]').click()`);
    check("Cắt bỏ đoạn nói: câu 2 đánh dấu cắt, đoạn giữ lại ngắn đi", (await waitFor(`document.querySelectorAll("#vsb-list .vsb-row.cut").length === 1`)) && (await waitFor(`document.querySelectorAll("#vsb-tl-keep i").length >= 1`)));
    await js(`(() => { const p = document.getElementById("vsb-pos"); p.value = "top"; p.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    await click("#vsb-undo");
    check("Hoàn tác: bỏ lần đổi vị trí gần nhất (về dưới)", await waitFor(`document.getElementById("vsb-pos").value === "bottom"`) || (await js(`document.getElementById("vsb-pos").value`)) !== "top", await js(`document.getElementById("vsb-pos").value`));
    await click("#vsb-redo");
    await waitFor(`document.getElementById("vsb-pos").value === "top"`);
    await sleep(900);
    const pj2 = await T("/api/video/subs/uitest1");
    check("Kiểu chữ + cắt lưu đủ: vị trí trên, câu 2 cắt", pj2.project.style.pos === "top" && pj2.project.sentences[1].cut === true, pj2.project && pj2.project.style);
    await shot("phu-de");
    await click("#vsb-back");
    check("Quay lại danh sách dự án", await waitFor(`!document.getElementById("vsb-start").hidden && document.getElementById("vsb-edit").hidden`));

    // ================= 2. Mẫu video =================
    phase = "2-Mẫu";
    await click('#vd-tabs [data-tab="mau"]');
    check("Thẻ Mẫu video: chưa có mẫu -> hướng dẫn + nút tạo", (await waitFor(`/Chưa có mẫu nào/.test(document.getElementById("vt-items").textContent)`)) && (await shown("#vt-empty")) && !(await shown(".vd-page")));
    await click("#vt-new2");
    await waitFor(`!document.getElementById("vt-editor").hidden`);
    let chips = await js(`[...document.querySelectorAll("#vt-vars .vda-chip")].map((c) => c.textContent)`);
    check(
      "Mẫu mới: 3 cảnh gợi ý, đánh dấu 'Chưa lưu', cần điền Tên sản phẩm + Giá",
      (await count("#vt-slots .vt-slot")) === 3 && (await shown("#vt-dirty")) && S(chips) === S(["Tên sản phẩm", "Giá"]) && (await disabled("#vt-del")),
      chips,
    );
    await fillIn("#vt-name", "Review chuột kiểu kênh X");
    await setVal('.vt-slot[data-i="0"] [data-f="dur"]', "2");
    await setVal('.vt-slot[data-i="1"] [data-f="dur"]', "2");
    await setVal('.vt-slot[data-i="2"] [data-f="dur"]', "1,5");
    check("Đổi độ dài (gõ được dấu phẩy): tổng 5,5 giây", /3 cảnh · tổng 5,5 giây · khung 9:16/.test(await text("#vt-foot")), await text("#vt-foot"));
    await click('.vt-slot[data-i="1"] [data-act="add-text"]');
    await type("Giảm {khuyen_mai}");
    await click('.vt-slot[data-i="1"] .vda-text [data-color="#ffd400"]');
    chips = await js(`[...document.querySelectorAll("#vt-vars .vda-chip")].map((c) => c.textContent)`);
    check("Thêm chữ có {khuyen_mai} -> mẫu cần thêm 'Khuyến mãi'", S(chips) === S(["Tên sản phẩm", "Khuyến mãi", "Giá"]), chips);
    const titles = () => js(`[...document.querySelectorAll('#vt-slots [data-f="title"]')].map((i) => i.value)`);
    const t0 = await titles();
    await click('.vt-slot[data-i="0"] [data-act="down"]');
    const t1 = await titles();
    await click('.vt-slot[data-i="1"] [data-act="up"]');
    check("Đổi thứ tự cảnh (xuống / lên)", S(t1) === S([t0[1], t0[0], t0[2]]) && S(await titles()) === S(t0), { t0, t1 });
    await click('.vt-slot[data-i="2"] [data-act="dup"]');
    const n4 = await count("#vt-slots .vt-slot");
    await click('.vt-slot[data-i="3"] [data-act="del"]');
    check("Nhân đôi rồi xóa cảnh", n4 === 4 && (await count("#vt-slots .vt-slot")) === 3);
    await setVal("#vt-quality", "720");
    const music = await js(`[...document.querySelectorAll("#vt-music option")].map((o) => o.value)`);
    check("Chọn nhạc nền: có nhạc trong thư viện", music.includes("nhac-nen.m4a"), music);
    await setVal("#vt-music", "nhac-nen.m4a");
    await shot("vd-1-mau");
    await click("#vt-save");
    let al = await waitAlert(/Đã lưu mẫu/);
    check("Lưu mẫu -> báo đã lưu, bỏ 'Chưa lưu', mẫu vào danh sách", al.ok && !(await shown("#vt-dirty")) && (await count("#vt-items .vda-item")) === 1 && !(await disabled("#vt-del")), al.t);
    check("Danh sách mẫu: 3 cảnh · 5,5 giây · 9:16", /3 cảnh · 5,5 giây · 9:16/.test(await text("#vt-items .vda-item")), await text("#vt-items .vda-item"));
    const tid = await js(`Number(document.querySelector("#vt-items .vda-item").dataset.id)`);
    let t = (await api(`/video/templates/${tid}`)).template;
    check(
      "Máy chủ lưu đúng: độ dài, chữ + màu, chất lượng 720, nhạc",
      S(t.spec.slots.map((s) => s.dur)) === S([2, 2, 1.5]) && t.spec.slots[1].texts[0]?.text === "Giảm {khuyen_mai}" && t.spec.slots[1].texts[0]?.color === "#ffd400" &&
        t.spec.settings.quality === 720 && t.spec.settings.audio.music === "nhac-nen.m4a",
      t.spec,
    );

    // Kịch bản quay
    await click("#vt-script");
    await modalOpen();
    check("Kịch bản quay: tên mẫu + 3 cảnh, có nút In", (await count("#vt-script-doc li")) === 3 && (await text("#vt-script-doc h2")) === "Review chuột kiểu kênh X" && (await shown("#vt-print")));
    await shot("vd-2-kich-ban");
    await key("Escape");
    check("Esc đóng hộp thoại", await modalClosed());

    // Chưa lưu mà rời thẻ -> hỏi
    await fillIn('.vt-slot[data-i="0"] [data-f="title"]', "Mở đầu: cận chuột");
    check("Sửa tên cảnh -> 'Chưa lưu'", await shown("#vt-dirty"));
    await click('#vd-tabs [data-tab="duan"]');
    const asked = await confirmOpen();
    await confirmClick(false);
    check("Rời thẻ khi mẫu chưa lưu -> hỏi; bấm Ở lại thì vẫn ở thẻ Mẫu", asked && (await tabActive()) === "mau" && (await val('.vt-slot[data-i="0"] [data-f="title"]')) === "Mở đầu: cận chuột");
    await click("#vt-save");
    al = await waitAlert(/Đã lưu mẫu/);
    check("Lưu lại", al.ok, al.t);

    // ================= 3. Làm video theo mẫu =================
    phase = "3-Dự án mới";
    await click("#vt-use");
    await modalOpen();
    check("'Làm video theo mẫu' -> hộp tạo dự án, chọn sẵn mẫu này, con trỏ ở ô tên", Number(await val("#vp-new-tpl")) === tid && (await js(`document.activeElement?.id`)) === "vp-new-name");
    await type("Chuột Logitech G102");
    await click("#vp-new-ok");
    await modalClosed();
    await waitFor(`document.querySelectorAll("#vp-slots > .vp-slot").length === 3`);
    check("Tạo xong -> sang thẻ Làm theo mẫu, mở dự án 3 cảnh", (await tabActive()) === "duan" && (await shown("#vp-view")) && (await val("#vp-name")) === "Chuột Logitech G102");
    check("Dòng phụ: mẫu, khung, số cảnh", /Mẫu "Review chuột kiểu kênh X" · 9:16 · 0 giây · 0\/3 cảnh có clip · 0 đã duyệt/.test(await text("#vp-sub")), await text("#vp-sub"));
    const vars = await js(`[...document.querySelectorAll("#vp-vars input[data-var]")].map((i) => i.dataset.var + (i.classList.contains("missing") ? "!" : ""))`);
    check("Ô chữ riêng: Tên sản phẩm / Khuyến mãi / Giá, đánh dấu chưa điền", S(vars) === S(["ten_sp!", "khuyen_mai!", "gia!"]), vars);
    check("Chưa có clip: không xem nháp / xuất được", (await disabled("#vp-draft")) && (await disabled("#vp-export")));
    const sids = await js(`[...document.querySelectorAll("#vp-slots > .vp-slot")].map((c) => Number(c.dataset.sid))`);
    const pid = await js(`Number(document.querySelector("#vp-items .vda-item.active")?.dataset.id)`);
    let ci = await cardInfo(sids[0]);
    check("Thẻ cảnh trống: 'Chưa có clip', ô kéo thả, độ dài theo mẫu", ci.st === "Chưa có clip" && /Kéo thả clip/.test(ci.media) && /Mẫu: 2 giây/.test(ci.info) && !ci.undo, ci);
    check("Danh sách dự án: 0/3 cảnh có clip", /0\/3 cảnh có clip · 0 đã duyệt/.test(await text("#vp-items .vda-item.active")), await text("#vp-items .vda-item.active"));

    await fillIn('#vp-vars input[data-var="ten_sp"]', "Logitech G102");
    await fillIn('#vp-vars input[data-var="gia"]', "399.000đ");
    await sleep(1200);
    let pr = await project(pid);
    check("Điền chữ riêng -> tự lưu lên máy chủ", pr.settings.vars.ten_sp === "Logitech G102" && pr.settings.vars.gia === "399.000đ" && !pr.settings.vars.khuyen_mai, pr.settings.vars);
    check("Thẻ cảnh hiện chữ đã điền", await waitFor(`/“Logitech G102”/.test(document.querySelector(${S(card(sids[0]) + " .vp-texts")})?.textContent || "")`, 3000));

    // ================= 4. Gắn clip: chọn có sẵn + kéo thả từ máy =================
    phase = "4-Gắn clip";
    await click(`${card(sids[0])} [data-act="pick"]`);
    await modalOpen();
    check("Chọn có sẵn: thấy 2 video trong thư viện", (await count(".vp-pick-item")) === 2);
    await click('.vp-pick-item[data-name="clip-doc.mp4"]');
    await modalClosed();
    const okV1 = await waitCardVideo(sids[0]);
    ci = await cardInfo(sids[0]);
    check("Cảnh 1: máy chủ dựng xem trước 480p dọc (480x854), phát được ngay trên thẻ", okV1 && ci.vw === 480 && ci.vh === 854, ci);
    check("Cảnh 1: 'Chờ duyệt', lấy đúng 2 giây đầu clip", ci.st === "Chờ duyệt" && /0:00\.0 → 0:02\.0 · 2 giây/.test(ci.info), ci);

    const drop = (await T("/t/drop-file")).path;
    const over = await js(`(() => { const fs = require("fs"); const f = new File([fs.readFileSync(${S(drop)})], "quay-may-ban.mp4", { type: "video/mp4" });
      const dt = new DataTransfer(); dt.items.add(f); const c = document.querySelector(${S(card(sids[1]))});
      c.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true })); const over = c.classList.contains("over");
      c.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })); return over; })()`);
    const okV2 = await waitCardVideo(sids[1]);
    ci = await cardInfo(sids[1]);
    const files = await T("/t/files");
    check("Kéo thả file từ máy vào thẻ cảnh 2 -> tải lên + dựng xem trước", over && okV2 && ci.st === "Chờ duyệt" && files.goc.some((f) => /quay-may-ban\.mp4$/.test(f)), { over, ci, files });
    check("Dự án: 2/3 cảnh có clip, xem nháp được", /2\/3 cảnh có clip/.test(await text("#vp-sub")) && !(await disabled("#vp-draft")) && !(await disabled("#vp-export")), await text("#vp-sub"));
    const outside = await js(`(() => { const f = new File([new Uint8Array(16)], "lac.mp4", { type: "video/mp4" }); const dt = new DataTransfer(); dt.items.add(f);
      const el = document.getElementById("vp-sub"); const ov = new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }); el.dispatchEvent(ov);
      const dr = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }); el.dispatchEvent(dr); return { ov: ov.defaultPrevented, dr: dr.defaultPrevented }; })()`);
    await sleep(600);
    check("Thả file ra ngoài thẻ cảnh: bỏ qua, không tải lên, cửa sổ không tự mở file", outside.ov && outside.dr && (await T("/t/files")).goc.length === files.goc.length, outside);
    check(
      "Danh sách bên trái tự cập nhật: 2/3 cảnh có clip + ảnh bìa",
      await waitFor(`(() => { const it = document.querySelector("#vp-items .vda-item.active"); return !!it && /2\\/3 cảnh có clip/.test(it.textContent) && !!it.querySelector(".vda-cover img"); })()`, 4000),
      await text("#vp-items .vda-item.active"),
    );
    await shot("vd-3-du-an");

    // ================= 5. Duyệt / Cần sửa (chỉ vẽ lại thẻ đổi) =================
    phase = "5-Duyệt";
    await js(`window.__v2 = document.querySelector(${S(card(sids[1]) + " video")}); true`);
    await click(`${card(sids[0])} [data-act="ok"]`);
    await waitFor(`document.querySelector(${S(card(sids[0]) + " .vp-st")})?.textContent.trim() === "Đã duyệt"`);
    ci = await cardInfo(sids[0]);
    check("Duyệt cảnh 1 -> 'Đã duyệt', viền xanh", ci.st === "Đã duyệt" && /st-ok/.test(ci.cls), ci);
    check("Duyệt cảnh 1 không vẽ lại thẻ 2 (video đang xem ở thẻ khác không bị tắt)", await js(`document.querySelector(${S(card(sids[1]) + " video")}) === window.__v2`));
    await click(`${card(sids[1])} [data-act="redo"]`);
    await modalOpen();
    await type("Quay lại cho sáng hơn");
    await click("#vp-redo-ok");
    await modalClosed();
    await waitFor(`document.querySelector(${S(card(sids[1]) + " .vp-st")})?.textContent.trim() === "Cần sửa"`);
    ci = await cardInfo(sids[1]);
    check("Cần sửa cảnh 2 (kèm ghi chú) -> 'Cần sửa', hiện ghi chú", ci.st === "Cần sửa" && /st-redo/.test(ci.cls) && ci.note === "Quay lại cho sáng hơn", ci);

    // ================= 6. Sửa riêng cảnh 2: cắt lại + thêm chữ =================
    phase = "6-Sửa cảnh";
    const key2 = keyOf(ci.src);
    await click(`${card(sids[1])} [data-act="edit"]`);
    await modalOpen();
    const edOk = await waitFor(`(() => { const v = document.getElementById("vp-ed-player"); return !!v && v.readyState >= 1; })()`, 20000);
    check(
      "Sửa cảnh: phát clip gốc, điểm cắt 0:00.0 → 0:02.0",
      edOk && /quay-may-ban\.mp4$/.test(await val("#vp-ed-clip")) && (await val("#vp-ed-start")) === "0:00.0" && (await val("#vp-ed-end")) === "0:02.0",
      { edOk, clip: await val("#vp-ed-clip"), s: await val("#vp-ed-start"), e: await val("#vp-ed-end") },
    );
    await setVal("#vp-ed-start", "0,5");
    check("Gõ điểm đầu 0,5 -> giữ lại 1,5 giây (nhắc mẫu 2 giây)", (await val("#vp-ed-start")) === "0:00.5" && /Giữ lại 1,5 giây \(mẫu 2 giây\)/.test(await text("#vp-ed-len")), await text("#vp-ed-len"));
    await setVal("#vp-ed-end", "0:00.6");
    check("Đoạn cắt quá ngắn -> báo, không cho lưu", /quá ngắn/.test(await text("#vp-ed-len")) && (await disabled("#vp-ed-save")));
    await click("#vp-ed-fit");
    check("'Lấy đúng 2 giây từ điểm đầu' -> 0:00.5 → 0:02.5", (await val("#vp-ed-end")) === "0:02.5" && !(await disabled("#vp-ed-save")) && /Giữ lại 2 giây/.test(await text("#vp-ed-len")));
    await click("#vp-ed-addtext");
    await type("Chỉ {gia}");
    await shot("vd-4-sua-canh");
    await click("#vp-ed-save");
    await modalClosed();
    const okV2b = await waitCardVideo(sids[1], 45000, key2);
    ci = await cardInfo(sids[1]);
    const key2b = keyOf(ci.src);
    check(
      "Lưu -> chỉ dựng lại cảnh 2: đoạn 0:00.5 → 0:02.5, có chữ đã điền giá, về 'Chờ duyệt', hoàn tác được",
      okV2b && key2b && key2b !== key2 && /0:00\.5 → 0:02\.5 · 2 giây/.test(ci.info) && /“Chỉ 399\.000đ”/.test(ci.texts) && ci.st === "Chờ duyệt" && ci.undo,
      ci,
    );
    ci = await cardInfo(sids[0]);
    check("Cảnh 1 không bị dựng lại, vẫn 'Đã duyệt'", ci.st === "Đã duyệt" && ci.rs >= 1, ci);

    // ================= 7. Hoàn tác: quay về bản trước, dùng lại bản xem trước cũ (không dựng lại) =================
    phase = "7-Hoàn tác";
    await click(`${card(sids[1])} [data-act="undo"]`);
    const undone = await waitFor(`(() => { const c = document.querySelector(${S(card(sids[1]))}); const v = c?.querySelector("video"); return !!v && v.getAttribute("src").includes("k=${key2}"); })()`, 3000);
    ci = await cardInfo(sids[1]);
    check("Hoàn tác cảnh 2 -> về 0:00.0 → 0:02.0, hiện ngay bản xem trước cũ (không chờ dựng)", undone && /0:00\.0 → 0:02\.0/.test(ci.info) && !/Chỉ/.test(ci.texts), ci);

    // ================= 8. Xem nháp cả video =================
    phase = "8-Nháp";
    await click("#vp-draft");
    const dOpen = await waitFor(`(() => { const v = document.querySelector("#vda-modal.show .vda-player"); return !!v && v.readyState >= 1; })()`, 45000);
    const dDur = await js(`document.querySelector("#vda-modal .vda-player")?.duration || 0`);
    check("Xem nháp: nối 2 cảnh có clip (~4 giây), mở ngay khi xong", dOpen && Math.abs(dDur - 4) < 0.35, { dOpen, dDur });
    await shot("vd-5-nhap");
    await click("#vda-modal-close");
    await modalClosed();

    // ================= 9. Đổi khung hình của dự án: dựng lại; đổi về thì dùng lại bản cũ =================
    phase = "9-Khung hình";
    await click("#vp-settings summary");
    check("Tóm tắt cài đặt: 9:16 · logo · nhạc", /9:16 · logo phải trên · nhạc: nhac-nen/.test(await text("#vp-set-sum")), await text("#vp-set-sum"));
    const k1 = keyOf((await cardInfo(sids[0])).src);
    await click('#vp-aspect [data-v="16:9"]');
    const ok169 = await waitFor(`(() => { const v = document.querySelector(${S(card(sids[0]) + " video")}); return !!v && !v.getAttribute("src").includes("k=${k1}") && v.readyState >= 1 && v.videoWidth === 854 && v.videoHeight === 480; })()`, 45000);
    check("Đổi 16:9 -> dựng lại xem trước ngang 854x480", ok169 && /^· 16:9/.test(await text("#vp-set-sum")), await cardInfo(sids[0]));
    await waitCardVideo(sids[1], 45000);
    await click('#vp-aspect [data-v="9:16"]');
    const back = await waitFor(`(() => { const v = document.querySelector(${S(card(sids[0]) + " video")}); return !!v && v.getAttribute("src").includes("k=${k1}") && v.readyState >= 1; })()`, 4000);
    check("Đổi về 9:16 -> dùng lại bản xem trước cũ ngay", back);
    await waitCardVideo(sids[1], 45000);

    // ================= 10. Xuất bản cuối =================
    phase = "10-Xuất";
    await click("#vp-export");
    let c1 = await confirmOpen();
    let m1 = await confirmMsg();
    await confirmClick(true);
    let c2 = await confirmOpen();
    let m2 = await confirmMsg();
    await confirmClick(true);
    al = await waitAlert(/Chưa điền: Khuyến mãi/);
    const focused = await js(`document.activeElement?.dataset?.var || ""`);
    check("Xuất: hỏi cảnh chưa duyệt -> hỏi bỏ cảnh trống -> báo chưa điền Khuyến mãi, đưa con trỏ tới ô đó", c1 && /Cảnh 2 chưa duyệt/.test(m1) && c2 && /chưa có clip/i.test(m2) && al.ok && focused === "khuyen_mai", { m1, m2, al, focused });
    await type("20%");
    await sleep(1200);
    await click("#vp-export");
    c1 = await confirmOpen();
    await confirmClick(true);
    c2 = await confirmOpen();
    await confirmClick(true);
    const running = await waitFor(`/Đang xuất bản cuối/.test(document.getElementById("vp-bar").textContent)`, 8000);
    al = await waitAlert(/Đã xuất xong video/, 90000);
    check("Xuất: thanh tiến độ, xong thì báo", c1 && c2 && running && al.ok, { running, al });
    check("Thanh trên: 'Đã xuất' + Xem + Tải về", await waitFor(`/Đã xuất: Chuot-Logitech-G102/.test(document.getElementById("vp-bar").textContent) && !!document.querySelector('#vp-bar [data-bar="view"]') && !!document.querySelector('#vp-bar a[download]')`, 4000), await text("#vp-bar"));
    const fx = await T("/t/files");
    check("Máy chủ: có đúng 1 file MP4 trong thư mục xuất", fx.xuat.filter((f) => f.endsWith(".mp4")).length === 1, fx.xuat);
    await click('#vp-bar [data-bar="view"]');
    const outOk = await waitFor(`(() => { const v = document.querySelector("#vda-modal.show .vda-player"); return !!v && v.readyState >= 1; })()`, 15000);
    const outInfo = await js(`(() => { const v = document.querySelector("#vda-modal .vda-player"); return { w: v.videoWidth, h: v.videoHeight, d: v.duration }; })()`);
    check("Xem video đã xuất: 720x1280 (chất lượng 720 của mẫu), ~4 giây", outOk && outInfo.w === 720 && outInfo.h === 1280 && Math.abs(outInfo.d - 4) < 0.35, outInfo);
    await click("#vda-modal-close");
    await modalClosed();
    check("Danh sách dự án: 'đã xuất'", await waitFor(`/đã xuất/.test(document.querySelector("#vp-items .vda-item.active")?.textContent || "")`, 4000));

    // ================= 11. Bố cục màn nhỏ =================
    phase = "11-Bố cục";
    for (const [w, h] of [[1366, 768], [1100, 800]]) {
      win.setSize(w, h);
      await sleep(600);
      const lay = await js(`(() => { const wr = document.querySelector(".content-wrapper"); const v = document.querySelector('.vda[data-pane="duan"]').getBoundingClientRect();
        const cards = [...document.querySelectorAll("#vp-slots > .vp-slot")].map((c) => Math.round(c.getBoundingClientRect().right));
        return { over: wr.scrollWidth > wr.clientWidth + 1, right: Math.round(v.right), wr: Math.round(wr.getBoundingClientRect().right), bottom: Math.round(v.bottom), ih: innerHeight, cards }; })()`);
      check(`Màn ${w}x${h}: không tràn ngang, khung nằm gọn`, !lay.over && lay.right <= lay.wr + 1 && lay.cards.every((r) => r <= lay.right), lay);
      await shot(`vd-6-${w}`);
    }
    win.setSize(W, H);
    await sleep(400);

    // ================= 12. Máy khác sửa -> tự cập nhật =================
    phase = "12-Máy khác";
    await api(`/video/projects/${pid}`, "PUT", { name: "Chuột G102 (máy khác sửa)" }, "may-khac");
    check("Máy khác đổi tên dự án -> trang tự cập nhật", await waitFor(`document.getElementById("vp-name").value === "Chuột G102 (máy khác sửa)"`, 5000), await val("#vp-name"));

    // ================= 13. Xóa cảnh, xóa dự án, xóa mẫu =================
    phase = "13-Xóa";
    await click(`${card(sids[2])} [data-act="del"]`);
    const cDel = await confirmOpen();
    await confirmClick(true);
    check("Xóa cảnh 3 (hỏi trước) -> còn 2 cảnh", cDel && (await waitFor(`document.querySelectorAll("#vp-slots > .vp-slot").length === 2`)));
    pr = await project(pid);
    t = (await api(`/video/templates/${tid}`)).template;
    check("Xóa cảnh trong dự án không đổi mẫu (mẫu vẫn 3 cảnh)", pr.slots.length === 2 && t.spec.slots.length === 3);
    await click("#vp-del");
    await confirmOpen();
    await confirmClick(true);
    al = await waitAlert(/Đã xóa dự án/);
    check("Xóa dự án -> về màn trống, danh sách trống", al.ok && (await shown("#vp-empty")) && /Chưa có dự án nào/.test(await text("#vp-items")));
    await click('#vd-tabs [data-tab="mau"]');
    await waitFor(`!document.getElementById("vt-editor").hidden`);
    await click("#vt-del");
    await confirmOpen();
    await confirmClick(true);
    al = await waitAlert(/Đã xóa mẫu/);
    check("Xóa mẫu -> danh sách trống", al.ok && (await waitFor(`/Chưa có mẫu nào/.test(document.getElementById("vt-items").textContent)`)) && (await shown("#vt-empty")));

    // ================= 13b. AI dựng mẫu từ video mẫu (AI giả trên máy chủ test) =================
    phase = "13b-AI";
    check("Thẻ Mẫu: nút 'AI dựng mẫu từ video mẫu' ở danh sách + màn trống", (await shown("#vt-ai")) && (await shown("#vt-ai2")) && !(await shown("#vt-ai-job")));
    await click("#vt-ai2");
    await modalOpen();
    await waitFor(`!!document.getElementById("vt-ana-drop")`);
    check(
      "Hộp AI: thư viện video, dặn thêm, tên; báo dùng Claude (claude-test), chỉ xem hình; chưa chọn video thì chưa bấm được",
      (await count("#vt-ana-drop .vp-pick-item")) >= 2 &&
        /Claude \(claude-test\)/.test(await text(".vt-ana-ai")) &&
        /xem hình/.test(await text(".vt-ana-note")) &&
        (await disabled("#vt-ana-start")) &&
        (await js(`document.activeElement?.id`)) === "vt-ana-hint",
      await text(".vt-ana-ai"),
    );
    const sampleSrc = (await T("/t/sample-file")).path;
    const ovA = await js(`(() => { const fs = require("fs"); const f = new File([fs.readFileSync(${S(sampleSrc)})], "mau-quang-cao.mp4", { type: "video/mp4" });
      const dt = new DataTransfer(); dt.items.add(f); const z = document.getElementById("vt-ana-drop");
      z.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true })); const over = z.classList.contains("over");
      z.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })); return over; })()`);
    const picked = await waitFor(`/mau-quang-cao\\.mp4$/.test(document.querySelector("#vt-ana-drop .vp-pick-item.on")?.dataset.name || "")`, 15000);
    check("Kéo thả video mẫu từ máy vào hộp -> tải lên + chọn sẵn, bấm bắt đầu được", ovA && picked && !(await disabled("#vt-ana-start")), { ovA, picked });
    await fillIn("#vt-ana-hint", "Video review chuột gaming");
    await shot("vd-ai-0-hop-chon");

    // Lần 1: AI chậm -> chạy nền -> dừng
    await T("/t/ai?m=slow");
    await click("#vt-ana-start");
    const atAi = await waitFor(`/AI xem ảnh/.test(document.querySelector(".vt-ana-steps li.on")?.textContent || "")`, 20000);
    const steps = await js(`[...document.querySelectorAll(".vt-ana-steps li")].map((l) => l.className + ":" + l.textContent.trim())`);
    check("Bắt đầu -> hộp tiến độ: tìm chuyển cảnh (3 cảnh), lấy ảnh (3 ảnh) xong, đang chờ AI", atAi && /^ok:.*3 cảnh/.test(steps[0]) && /^ok:.*3 ảnh/.test(steps[1]) && /^on:/.test(steps[2]), steps);
    check("  ... hiện tên video mẫu + lời dặn", /mau-quang-cao/.test(await text(".vt-ana-file")) && /Video review chuột gaming/.test(await text(".vt-ana-file")));
    await shot("vd-ai-1-tien-do");
    await click("#vt-ana-bg");
    await modalClosed();
    check(
      "Chạy nền: đóng hộp, danh sách mẫu hiện thanh 'AI đang dựng mẫu… %'",
      await waitFor(`(() => { const b = document.getElementById("vt-ai-job"); return !b.hidden && /AI đang dựng mẫu… \\d+%/.test(b.textContent); })()`, 4000),
      await text("#vt-ai-job"),
    );
    await click("#vt-ai");
    await modalOpen();
    check("Đang chạy mà bấm 'AI dựng mẫu' -> mở hộp tiến độ (không cho chạy việc thứ 2)", await waitFor(`!!document.getElementById("vt-ana-prog")`, 3000));
    await click("#vt-ana-stop");
    await confirmOpen();
    await confirmClick(true);
    const stopped = await waitFor(`/Đã dừng/.test(document.getElementById("vt-ana-prog")?.textContent || "")`, 8000);
    check(
      "Dừng -> 'Đã dừng.', có nút Phân tích lại, thanh nền tắt, không tạo mẫu",
      stopped && (await shown("#vt-ana-retry")) && !(await shown("#vt-ana-stop")) && (await js(`document.getElementById("vt-ai-job").hidden`)) && (await api("/video/templates")).templates.length === 0,
    );
    await click("#vt-ana-retry");
    const backA = await waitFor(`document.getElementById("vt-ana-hint")?.value === "Video review chuột gaming"`, 5000);
    check("Phân tích lại -> hộp chọn, giữ video mẫu + lời dặn", backA && /mau-quang-cao/.test(await js(`document.querySelector("#vt-ana-drop .vp-pick-item.on")?.dataset.name || ""`)));

    // Lần 2: AI trả mẫu -> tự mở mẫu mới
    await T("/t/ai?m=ok");
    await click("#vt-ana-start");
    const doneAl = await waitAlert(/AI đã dựng mẫu/, 30000);
    check("AI xong -> báo 'AI đã dựng mẫu … (3 cảnh) · chi phí 0,042 USD', đóng hộp", doneAl.ok && /\(3 cảnh\)/.test(doneAl.t) && /0,042 USD/.test(doneAl.t) && (await modalClosed()), doneAl.t);
    const opened = await waitFor(`document.getElementById("vt-name").value === "Review chuột nhịp nhanh (AI)" && !document.getElementById("vt-editor").hidden`, 5000);
    check(
      "Tự mở mẫu AI: tên, ghi chú, 3 cảnh, cần điền Tên sản phẩm / Giá / Số điện thoại, chưa sửa gì",
      opened &&
        /cắt nhanh/.test(await val("#vt-note")) &&
        (await count("#vt-slots .vt-slot")) === 3 &&
        /Tên sản phẩm Giá Số điện thoại/.test(await text("#vt-vars")) &&
        (await js(`document.getElementById("vt-dirty").hidden`)),
      await text("#vt-vars"),
    );
    check("Danh sách mẫu: nhãn AI", /^AI\s*Review chuột nhịp nhanh/.test(await text("#vt-items .vda-item.active b")), await text("#vt-items .vda-item.active b"));
    check("Thanh video mẫu: tên video + nút xem", (await shown("#vt-sample")) && /mau-quang-cao/.test(await text("#vt-sample")) && (await shown('#vt-sample [data-act="sample"]')));
    const imgsOk = await waitFor(`[...document.querySelectorAll("#vt-slots .vt-ref img")].filter((i) => i.complete && i.naturalWidth > 0).length === 3`, 20000);
    const refT = await js(`[...document.querySelectorAll("#vt-slots .vt-ref span")].map((s) => s.textContent)`);
    check("Ảnh cảnh mẫu ở 3 cảnh (máy chủ cắt thật), mốc 0:00.0–0:02.0 | 0:02.0–0:04.5 | 0:04.5–0:06.0", imgsOk && S(refT) === S(["0:00.0–0:02.0", "0:02.0–0:04.5", "0:04.5–0:06.0"]), refT);
    await shot("vd-ai-2-mau");

    await click('#vt-slots .vt-slot[data-i="1"] .vt-ref');
    await modalOpen();
    const playOk = await waitFor(`(() => { const v = document.getElementById("vt-ref-player"); return !!v && v.readyState >= 2 && v.currentTime >= 1.9 && !v.paused; })()`, 15000);
    await sleep(3200);
    const ct = await js(`document.getElementById("vt-ref-player")?.currentTime ?? -1`);
    check("Bấm ảnh cảnh mẫu 2 -> phát video mẫu từ 0:02, tự lặp trong đoạn 2 → 4,5 giây", playOk && ct >= 1.9 && ct <= 4.8, { playOk, ct });
    check("  ... có ghi đoạn + ô Lặp lại", /0:02\.0 → 0:04\.5/.test(await text(".vt-refplay-bar")) && (await js(`document.getElementById("vt-ref-loop").checked`)));
    await shot("vd-ai-3-xem-canh-mau");
    await click("#vda-modal-close");
    await modalClosed();

    await click("#vt-script");
    await modalOpen();
    check("Kịch bản quay kèm ảnh cảnh mẫu cho 3 cảnh", await waitFor(`document.querySelectorAll("#vt-script-doc .vt-script-img").length === 3`, 3000));
    await click("#vda-modal-close");
    await modalClosed();

    // Sửa + lưu mẫu AI vẫn giữ video mẫu
    await fillIn('#vt-slots .vt-slot[data-i="0"] [data-f="title"]', "Cận hộp chuột");
    await click("#vt-save");
    al = await waitAlert(/Đã lưu mẫu/);
    check("Sửa tên cảnh + lưu: vẫn giữ video mẫu + ảnh cảnh mẫu", al.ok && (await shown("#vt-sample")) && (await waitFor(`document.querySelectorAll("#vt-slots .vt-ref img").length === 3`, 3000)));

    // Dự án từ mẫu AI
    await click("#vt-use");
    await modalOpen();
    await type("Chuột theo mẫu AI");
    await click("#vp-new-ok");
    await modalClosed();
    await waitFor(`document.querySelectorAll("#vp-slots > .vp-slot").length === 3`);
    check(
      "Dự án từ mẫu AI: thẻ cảnh trống hiện mờ cảnh mẫu + nút 'Cảnh mẫu'",
      await waitFor(`[...document.querySelectorAll("#vp-slots .vp-ref-bg")].filter((i) => i.complete && i.naturalWidth > 0).length === 3 && document.querySelectorAll("#vp-slots .vp-ref-link").length === 3`, 20000),
    );
    check("  ... hướng dẫn quay của AI hiện trên thẻ", /Tay cầm chuột xoay chậm/.test(await text("#vp-slots > .vp-slot:nth-child(2) .vp-guide")));
    await shot("vd-ai-4-du-an");
    await click("#vp-slots > .vp-slot:nth-child(3) .vp-ref-link");
    await modalOpen();
    const p3 = await waitFor(`(() => { const v = document.getElementById("vt-ref-player"); return !!v && v.readyState >= 2 && v.currentTime >= 4.4; })()`, 15000);
    check("Bấm 'Cảnh mẫu' ở thẻ 3 -> phát video mẫu từ 0:04.5", p3);
    await click("#vda-modal-close");
    await modalClosed();

    // ================= 13c. Lấy chữ từ sản phẩm + AI xếp clip vào cảnh (AI giả) =================
    phase = "13c-Xếp clip";
    const pidA = await js(`Number(document.querySelector("#vp-items .vda-item.active")?.dataset.id)`);
    const sidsA = await js(`[...document.querySelectorAll("#vp-slots > .vp-slot")].map((c) => Number(c.dataset.sid))`);
    const notes = (sid) => js(`[...document.querySelectorAll(${S(card(sid) + " .vp-ai-note")})].map((n) => (n.classList.contains("miss") ? "!" : "") + n.textContent.replace(/\\s+/g, " ").trim())`);
    const aiBtns = () => js(`[...document.querySelectorAll('#vp-slots [data-act="ai"]')].map((b) => Number(b.closest(".vp-slot").dataset.sid) + (b.disabled ? "x" : ""))`);
    check(
      "Dự án: dòng 'Chưa chọn sản phẩm trong kho' + nút Lấy chữ từ sản phẩm; nút AI xếp clip; thẻ cảnh chưa có nút AI (chưa đưa clip đã quay lên)",
      /Chưa chọn sản phẩm trong kho/.test(await text("#vp-prod")) &&
        /Lấy chữ từ sản phẩm/.test(await text('#vp-prod [data-prod="pick"]')) &&
        /AI xếp clip/.test(await text("#vp-ai")) &&
        (await count('#vp-slots [data-act="ai"]')) === 0,
      await text("#vp-prod"),
    );
    await click('#vp-prod [data-prod="pick"]');
    await modalOpen();
    const listed = await waitFor(`document.querySelectorAll("#vp-prod-list .vp-prod-item").length === 2`, 5000);
    const first = await text("#vp-prod-list .vp-prod-item");
    check(
      "Lấy chữ từ sản phẩm: 2 sản phẩm trong kho (còn hàng trước), có mã, tồn, giá lẻ, bảo hành; con trỏ ở ô tìm",
      listed && /^Chuột Logitech G102 Lightsync\s*G102 · Logitech · Chuột · tồn 5\s*399\.000đ\s*24 Tháng$/.test(first) && (await js(`document.activeElement?.id`)) === "vp-prod-q",
      first,
    );
    await type("g102");
    check("Gõ 'g102' -> còn 1 sản phẩm", await waitFor(`document.querySelectorAll("#vp-prod-list .vp-prod-item").length === 1`, 4000));
    const prodLay = await js(`(() => { const b = document.getElementById("vda-modal-body"); const it = document.querySelector("#vp-prod-list .vp-prod-item").getBoundingClientRect();
      const pr = document.querySelector("#vp-prod-list .vp-prod-price").getBoundingClientRect(); return { sw: b.scrollWidth, cw: b.clientWidth, in: pr.right <= it.right + 0.5 }; })()`);
    check("Hộp chọn sản phẩm không tràn ngang, giá nằm gọn trong dòng", prodLay.sw <= prodLay.cw && prodLay.in, prodLay);
    await shot("vd-ai-5-chon-san-pham");
    await click("#vp-prod-list .vp-prod-item");
    al = await waitAlert(/Đã điền/);
    check(
      "Chọn sản phẩm -> báo 'Đã điền Tên sản phẩm, Giá, Số điện thoại từ …', đóng hộp",
      al.ok && /Đã điền Tên sản phẩm, Giá, Số điện thoại từ "Chuột Logitech G102 Lightsync"/.test(al.t) && (await modalClosed()),
      al.t,
    );
    const varVals = await js(`Object.fromEntries([...document.querySelectorAll("#vp-vars input[data-var]")].map((i) => [i.dataset.var + (i.classList.contains("missing") ? "!" : ""), i.value]))`);
    check(
      "Ô chữ: tên + giá lẻ từ sản phẩm, SĐT từ Cài đặt cửa hàng; dòng sản phẩm đổi thành 'tên · giá · BH' + nút Đổi sản phẩm",
      S(varVals) === S({ ten_sp: "Chuột Logitech G102 Lightsync", gia: "399.000đ", sdt: "0900 111 222" }) &&
        /Chuột Logitech G102 Lightsync · 399\.000đ · BH 24 Tháng/.test(await text("#vp-prod")) &&
        /Đổi sản phẩm/.test(await text('#vp-prod [data-prod="pick"]')),
      { varVals, prod: await text("#vp-prod") },
    );
    check("Thẻ cảnh hiện chữ đã điền", await waitFor(`/“Chuột Logitech G102 Lightsync”/.test(document.querySelector(${S(card(sidsA[0]) + " .vp-texts")})?.textContent || "")`, 3000));

    // AI xếp clip: chọn clip đã quay (kéo thả từ máy), xếp vào cảnh trống
    await click("#vp-ai");
    await modalOpen();
    await waitFor(`!!document.querySelector("#vp-as-grid .vp-pick, #vp-as-grid .vd-lib-empty")`, 5000);
    const gridNames = await js(`[...document.querySelectorAll("#vp-as-grid .vp-pick-item")].map((b) => b.dataset.name)`);
    check(
      "Hộp AI xếp clip: thư viện video (trừ video mẫu), chưa chọn clip -> chưa bấm được; xếp vào 'Cảnh còn trống (3)'; ghi sản phẩm + Claude (claude-test)",
      gridNames.length >= 3 &&
        !gridNames.some((n) => /mau-quang-cao/.test(n)) &&
        /chưa chọn clip nào/.test(await text("#vp-as-count")) &&
        (await disabled("#vp-as-start")) &&
        (await js(`document.querySelector('input[name="vp-as-mode"]:checked')?.value`)) === "empty" &&
        /Cảnh còn trống \(3\)/.test(await text(".vp-as-mode")) &&
        /Sản phẩm: Chuột Logitech G102 Lightsync/.test(await text("#vda-modal-body")) &&
        /Claude \(claude-test\)/.test(await text("#vda-modal-body .vt-ana-ai")),
      { gridNames, n: await text("#vp-as-count") },
    );
    const asFiles = (await T("/t/assist-files")).paths;
    const ovS = await js(`(() => { const fs = require("fs"); const path = require("path"); const dt = new DataTransfer();
      for (const p of ${S(asFiles)}) dt.items.add(new File([fs.readFileSync(p)], path.basename(p), { type: "video/mp4" }));
      const z = document.getElementById("vp-as-drop");
      z.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true })); const over = z.classList.contains("over");
      z.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true })); return over; })()`);
    const upOk = await waitFor(`/đã chọn 2 clip/.test(document.getElementById("vp-as-count")?.textContent || "") && !document.getElementById("vp-as-start").disabled`, 20000);
    const onNames = await js(`[...document.querySelectorAll("#vp-as-grid .vp-pick-item.on")].map((b) => b.dataset.name)`);
    check(
      "Kéo thả 2 clip đã quay vào hộp -> tải lên, tự chọn 2 clip (0:15), bấm bắt đầu được",
      ovS && upOk && onNames.length === 2 && onNames.some((n) => /quay-hop\.mp4$/.test(n)) && onNames.some((n) => /quay-tay\.mp4$/.test(n)) && /0:15/.test(await text("#vp-as-count")),
      { ovS, upOk, onNames, n: await text("#vp-as-count") },
    );
    const ticks = await js(`[...document.querySelectorAll("#vp-as-grid .vp-pick-item")].map((b) => (b.classList.contains("on") ? "on" : "off") + ":" + (getComputedStyle(b.querySelector(".vp-pick-tick")).display !== "none"))`);
    check("Dấu tích chỉ hiện ở clip đã chọn", ticks.every((x) => x === "on:true" || x === "off:false") && ticks.filter((x) => x === "on:true").length === 2, ticks);
    await fillIn("#vp-as-hint", "Ưu tiên cảnh rõ chữ trên hộp");
    await shot("vd-ai-6-hop-xep-clip");
    await click("#vp-as-start");
    check("Bắt đầu -> hộp tiến độ (tên dự án, 3 cảnh · 2 clip, lời dặn)", (await waitFor(`!!document.getElementById("vp-asst-prog")?.textContent.trim()`, 4000)) && /3 cảnh · 2 clip/.test(await text("#vp-asst-prog")) && /Ưu tiên cảnh rõ chữ/.test(await text("#vp-asst-prog")), await text("#vp-asst-prog"));
    await shot("vd-ai-7-tien-do-xep");
    al = await waitAlert(/AI đã xếp clip/, 60000);
    check(
      "AI xong -> đóng hộp, báo '2/3 cảnh; chưa có clip hợp: cảnh 3 … chi phí 0,042 USD'",
      al.ok && /AI đã xếp clip cho 2\/3 cảnh/.test(al.t) && /chưa có clip hợp: cảnh 3/.test(al.t) && /0,042 USD/.test(al.t) && !/đã điền/.test(al.t) && (await modalClosed()),
      al.t,
    );
    const okA1 = await waitCardVideo(sidsA[0]);
    const okA2 = await waitCardVideo(sidsA[1]);
    let a1 = await cardInfo(sidsA[0]);
    let a2 = await cardInfo(sidsA[1]);
    const a3 = await cardInfo(sidsA[2]);
    check(
      "Cảnh 1 <- quay-hop 0:00.5 → 0:02.5, cảnh 2 <- quay-tay 0:01.0 → 0:03.5 (đúng độ dài mẫu), dựng xem trước, 'Chờ duyệt', hoàn tác được",
      okA1 && okA2 && /0:00\.5 → 0:02\.5 · 2 giây/.test(a1.info) && /0:01\.0 → 0:03\.5 · 2,5 giây/.test(a2.info) && a1.st === "Chờ duyệt" && a2.st === "Chờ duyệt" && a1.undo && a2.undo,
      { a1, a2 },
    );
    const nA = [await notes(sidsA[0]), await notes(sidsA[1]), await notes(sidsA[2])];
    check(
      "Ghi chú AI trên thẻ: lý do chọn (cảnh 1, 2); cảnh 3 chưa có clip -> 'nên quay: …' (nổi bật)",
      S(nA) === S([["Cận hộp đỏ giống cảnh mẫu"], ["Tay cầm chuột, khung dọc"], ["!chưa có clip hợp — nên quay: Toàn cảnh sản phẩm trên bàn, logo cửa hàng phía sau"]]) && a3.st === "Chưa có clip",
      nA,
    );
    check("Nút AI ở cả 3 thẻ (đã có clip đã quay), bấm được; nút trên về 'AI xếp clip'", S(await aiBtns()) === S(sidsA.map(String)) && /AI xếp clip/.test(await text("#vp-ai")), await aiBtns());
    pr = await project(pidA);
    check(
      "Máy chủ: kho clip 2 clip; AI không đổi giá / SĐT (chỉ dùng dữ liệu thật)",
      pr.pool.length === 2 && pr.settings.vars.gia === "399.000đ" && pr.settings.vars.sdt === "0900 111 222" && /2\/3 cảnh có clip/.test(await text("#vp-sub")),
      { pool: pr.pool, vars: pr.settings.vars },
    );
    await shot("vd-ai-8-da-xep");

    // AI chọn lại cảnh 2: lần 1 AI chậm -> dừng; lần 2 chọn đoạn khác
    const k2A = keyOf(a2.src);
    await T("/t/ai?m=slow");
    await click(`${card(sidsA[1])} [data-act="ai"]`);
    const busy = await waitFor(`!!document.querySelector(${S(card(sidsA[1]) + " .vp-ai-busy")})`, 4000);
    check(
      "Bấm AI ở thẻ 2 -> thẻ hiện 'AI đang chọn đoạn…', nút AI các thẻ tắt, nút trên 'AI đang xếp…', thanh 'AI đang chọn lại cảnh 2… %'",
      busy &&
        (await aiBtns()).every((x) => x.endsWith("x")) &&
        /AI đang xếp/.test(await text("#vp-ai")) &&
        (await waitFor(`(() => { const b = document.getElementById("vp-ai-job"); return !b.hidden && /AI đang chọn lại cảnh 2… \\d+%/.test(b.textContent); })()`, 4000)) &&
        !(await shown("#vda-modal.show")),
      { btns: await aiBtns(), bar: await text("#vp-ai-job") },
    );
    await shot("vd-ai-9-chon-lai");
    await click("#vp-ai-job");
    await modalOpen();
    const atAiA = await waitFor(`/AI xem ảnh/.test(document.querySelector("#vp-asst-prog .vt-ana-steps li.on")?.textContent || "")`, 20000);
    check("Bấm thanh tiến độ -> hộp tiến độ 'chọn lại cảnh 2', đang chờ AI", atAiA && /chọn lại cảnh 2/.test(await text("#vp-asst-prog")), await text("#vp-asst-prog"));
    await click("#vp-as-stop");
    await confirmOpen();
    await confirmClick(true);
    const stoppedA = await waitFor(`/Đã dừng/.test(document.getElementById("vp-asst-prog")?.textContent || "")`, 8000);
    a2 = await cardInfo(sidsA[1]);
    check(
      "Dừng -> 'Đã dừng.', thanh tắt, thẻ 2 giữ nguyên đoạn cũ, nút AI bật lại",
      stoppedA &&
        !(await shown("#vp-as-stop")) &&
        (await js(`document.getElementById("vp-ai-job").hidden`)) &&
        !(await count(card(sidsA[1]) + " .vp-ai-busy")) &&
        /0:01\.0 → 0:03\.5/.test(a2.info) &&
        keyOf(a2.src) === k2A &&
        (await aiBtns()).every((x) => !x.endsWith("x")),
      a2,
    );
    await click("#vp-as-bg");
    await modalClosed();

    await T("/t/ai?m=ok");
    await click(`${card(sidsA[1])} [data-act="ai"]`);
    al = await waitAlert(/AI đã chọn lại cảnh 2/, 60000);
    const okA2b = await waitCardVideo(sidsA[1], 45000, k2A);
    a2 = await cardInfo(sidsA[1]);
    check(
      "AI chọn lại cảnh 2 -> báo, thẻ 2 đổi sang quay-hop 0:05.0 → 0:07.5 (trong đoạn sau chuyển cảnh), ghi lý do mới; cảnh khác giữ nguyên",
      al.ok && /0,042 USD/.test(al.t) && okA2b && /0:05\.0 → 0:07\.5 · 2,5 giây/.test(a2.info) && S(await notes(sidsA[1])) === S(["Đoạn tay cầm rõ hơn, đủ sáng"]) &&
        /0:00\.5 → 0:02\.5/.test((await cardInfo(sidsA[0])).info),
      { t: al.t, a2 },
    );
    await click(`${card(sidsA[1])} [data-act="undo"]`);
    const undoneA = await waitFor(`(() => { const v = document.querySelector(${S(card(sidsA[1]) + " video")}); return !!v && v.getAttribute("src").includes("k=${k2A}"); })()`, 4000);
    a2 = await cardInfo(sidsA[1]);
    check("Không ưng -> Hoàn tác: về đoạn cũ 0:01.0 → 0:03.5 ngay (bản xem trước cũ), bỏ ghi chú AI", undoneA && /0:01\.0 → 0:03\.5/.test(a2.info) && (await count(card(sidsA[1]) + " .vp-ai-note")) === 0, a2);

    // Duyệt cảnh 1 -> không còn nút AI; mở lại hộp: kho clip đã chọn sẵn
    await click(`${card(sidsA[0])} [data-act="ok"]`);
    await waitFor(`document.querySelector(${S(card(sidsA[0]) + " .vp-st")})?.textContent.trim() === "Đã duyệt"`);
    check("Duyệt cảnh 1 -> thẻ 1 không còn nút AI (cảnh đã duyệt giữ nguyên)", S(await aiBtns()) === S([String(sidsA[1]), String(sidsA[2])]), await aiBtns());
    await click("#vp-ai");
    await modalOpen();
    await waitFor(`!!document.querySelector("#vp-as-grid .vp-pick")`, 5000);
    check(
      "Mở lại AI xếp clip: chọn sẵn 2 clip đã đưa lên; 'Cảnh còn trống (1)', 'Mọi cảnh chưa duyệt (2)'",
      /đã chọn 2 clip/.test(await text("#vp-as-count")) && /Cảnh còn trống \(1\)/.test(await text(".vp-as-mode")) && /Mọi cảnh chưa duyệt \(2\)/.test(await text(".vp-as-mode")),
      await text(".vp-as-mode"),
    );
    await click("#vp-as-cancel");
    await modalClosed();

    // ================= 13d. Làm đẹp: chuyển cảnh, zoom / lia chậm, chữ động, xuất nhiều khung =================
    phase = "13d-Hiệu ứng";
    await js(`document.getElementById("vp-settings").open = true`);
    const transOpts = await js(`[...document.querySelectorAll("#vp-trans option")].map((o) => o.textContent)`);
    const moreOpts = await js(`[...document.querySelectorAll("#vp-more input[data-more]")].map((i) => i.dataset.more + (i.checked ? "+" : ""))`);
    check(
      "Cài đặt dự án: Chuyển cảnh 8 kiểu (mặc định Cắt thẳng, chưa chọn tốc độ được), Xuất thêm khung 16:9 / 1:1 / 4:5 (bỏ khung chính)",
      transOpts.length === 8 && transOpts[0] === "Cắt thẳng" && (await val("#vp-trans")) === "none" && (await disabled("#vp-trans-dur")) && S(moreOpts) === S(["16:9", "1:1", "4:5"]),
      { transOpts, moreOpts },
    );
    await setVal("#vp-quality", "720");
    for (let i = 0; i < 40 && (await project(pidA)).settings.quality !== 720; i++) await sleep(100);
    await setVal("#vp-trans", "fade");
    const fxSaved = await waitFor(`/chuyển cảnh: mờ chồng/.test(document.getElementById("vp-set-sum").textContent)`, 4000);
    await click('#vp-more input[data-more="1:1"]');
    const moreSaved = await waitFor(`/^· 9:16 \\(\\+ 1:1\\)/.test(document.getElementById("vp-set-sum").textContent.trim())`, 4000);
    pr = await project(pidA);
    check(
      "Chọn Mờ chồng + tick 1:1 -> tự lưu; tóm tắt '9:16 (+ 1:1) … chuyển cảnh: mờ chồng'; tốc độ bật (Vừa)",
      fxSaved && moreSaved && S(pr.settings.trans) === S({ type: "fade", dur: 0.4 }) && S(pr.settings.more_aspects) === S(["1:1"]) && !(await disabled("#vp-trans-dur")) && (await val("#vp-trans-dur")) === "0.4",
      { sum: await text("#vp-set-sum"), s: pr.settings },
    );
    check("  ... độ dài video trừ chỗ chồng: 2 + 2,5 - 0,4 = 4,1 giây", await waitFor(`/· 4,1 giây ·/.test(document.getElementById("vp-sub").textContent)`, 3000), await text("#vp-sub"));

    // Sửa cảnh 2: zoom vào chậm
    const k2fx = keyOf((await cardInfo(sidsA[1])).src);
    await click(`${card(sidsA[1])} [data-act="edit"]`);
    await modalOpen();
    await waitFor(`!!document.getElementById("vp-ed-motion")`, 5000);
    const motionOpts = await js(`[...document.querySelectorAll("#vp-ed-motion option")].map((o) => o.textContent)`);
    check("Sửa cảnh: ô 'Chuyển động khi dựng' (Đứng yên / Zoom vào, ra / Lia trái, phải), đang Đứng yên", motionOpts.length === 5 && (await val("#vp-ed-motion")) === "", motionOpts);
    await setVal("#vp-ed-motion", "in");
    await click("#vp-ed-save");
    await modalClosed();
    const okFx = await waitCardVideo(sidsA[1], 45000, k2fx);
    a2 = await cardInfo(sidsA[1]);
    pr = await project(pidA);
    check(
      "Lưu -> cảnh 2 dựng lại (có zoom), thẻ hiện nhãn 'Zoom vào chậm', hoàn tác được; máy chủ lưu motion = in",
      okFx && /Zoom vào chậm/.test(await text(card(sidsA[1]) + " .vp-fx")) && a2.undo && pr.slots[1].motion === "in" && !(await count(card(sidsA[0]) + " .vp-fx")),
      { a2, m: pr.slots.map((s) => s.motion) },
    );
    await shot("vd-fx-1-du-an");

    // Xuất 9:16 + 1:1 cùng lúc
    await click("#vp-export");
    await confirmOpen();
    await confirmClick(true); // cảnh 2 chưa duyệt
    await confirmOpen();
    await confirmClick(true); // bỏ cảnh 3 trống
    const runFx = await waitFor(`/Đang xuất bản cuối file [12]\\/2 \\((9:16|1:1)\\)/.test(document.getElementById("vp-bar").textContent)`, 8000);
    const barRun = await text("#vp-bar");
    al = await waitAlert(/Đã xuất xong 2 video/, 120000);
    check("Xuất: thanh 'Đang xuất bản cuối file 1/2 (9:16)…', xong báo 'Đã xuất xong 2 video (9:16, 1:1)'", runFx && al.ok && /\(9:16, 1:1\)/.test(al.t), { barRun, t: al.t });
    const rows = await js(`[...document.querySelectorAll("#vp-bar .vp-bar-row.ok")].map((r) => r.textContent.replace(/\\s+/g, " ").trim())`);
    check(
      "Thanh trên: 2 dòng 'Đã xuất 9:16: …' / 'Đã xuất 1:1: …', mỗi dòng có Xem + Tải về",
      rows.length === 2 && /^Đã xuất 9:16: .*9x16/.test(rows[0]) && /^Đã xuất 1:1: .*1x1/.test(rows[1]) && (await count('#vp-bar [data-bar="view"]')) === 2 && (await count("#vp-bar a[download]")) === 2,
      rows,
    );
    await shot("vd-fx-2-da-xuat");
    await click('#vp-bar [data-bar="view"][data-file*="1x1"]');
    const outFx = await waitFor(`(() => { const v = document.querySelector("#vda-modal.show .vda-player"); return !!v && v.readyState >= 1; })()`, 15000);
    const fxInfo = await js(`(() => { const v = document.querySelector("#vda-modal .vda-player"); return { w: v.videoWidth, h: v.videoHeight, d: v.duration }; })()`);
    check("Xem bản 1:1: 720x720 (chất lượng 720), dài ~4,1 giây (có chuyển cảnh)", outFx && fxInfo.w === 720 && fxInfo.h === 720 && Math.abs(fxInfo.d - 4.1) < 0.35, fxInfo);
    await click("#vda-modal-close");
    await modalClosed();

    // Dọn: xóa dự án
    await click("#vp-del");
    await confirmOpen();
    await confirmClick(true);
    al = await waitAlert(/Đã xóa dự án/);
    await click('#vd-tabs [data-tab="mau"]');
    await waitFor(`!document.getElementById("vt-editor").hidden`);

    // Mẫu: chuyển cảnh, xuất thêm khung, chuyển động cảnh, hiệu ứng chữ
    check(
      "Mẫu: ô Chuyển cảnh (Cắt thẳng) + Xuất thêm khung; mỗi cảnh có ô chuyển động; mỗi dòng chữ có ô hiệu ứng",
      (await val("#vt-trans")) === "none" && (await count("#vt-more input[data-more]")) === 3 && (await count("#vt-slots .vt-motion")) === 3 && (await count('#vt-slots .vda-text [data-t="anim"]')) >= 3,
      { tr: await val("#vt-trans"), more: await count("#vt-more input[data-more]") },
    );
    await setVal("#vt-trans", "mix");
    await setVal("#vt-trans-dur", "0.7");
    await click('#vt-more input[data-more="1:1"]');
    await setVal('.vt-slot[data-i="0"] .vt-motion', "in");
    await setVal('.vt-slot[data-i="0"] .vda-text [data-t="anim"]', "up");
    check("Đổi hiệu ứng -> 'Chưa lưu', tốc độ Chậm bật", (await shown("#vt-dirty")) && !(await disabled("#vt-trans-dur")) && (await val("#vt-trans-dur")) === "0.7");
    await click('#vt-aspect [data-v="1:1"]');
    const more11 = await js(`[...document.querySelectorAll("#vt-more input[data-more]")].map((i) => i.dataset.more + (i.checked ? "+" : ""))`);
    await click('#vt-aspect [data-v="9:16"]');
    await click('#vt-more input[data-more="1:1"]');
    const more916 = await js(`[...document.querySelectorAll("#vt-more input[data-more]")].map((i) => i.dataset.more + (i.checked ? "+" : ""))`);
    check("Đổi khung chính sang 1:1 -> bỏ 1:1 khỏi 'xuất thêm'; về 9:16 tick lại 1:1", S(more11) === S(["9:16", "16:9", "4:5"]) && S(more916) === S(["16:9", "1:1+", "4:5"]), { more11, more916 });
    await shot("vd-fx-3-mau");
    await click("#vt-save");
    al = await waitAlert(/Đã lưu mẫu/);
    const tidA = await js(`Number(document.querySelector("#vt-items .vda-item.active")?.dataset.id)`);
    t = (await api(`/video/templates/${tidA}`)).template;
    check(
      "Lưu mẫu: chuyển cảnh đổi nhiều kiểu 0,7 giây, xuất thêm 1:1, cảnh 1 zoom vào, chữ cảnh 1 trượt lên",
      al.ok && S(t.spec.settings.trans) === S({ type: "mix", dur: 0.7 }) && S(t.spec.settings.more_aspects) === S(["1:1"]) && t.spec.slots[0].motion === "in" && t.spec.slots[0].texts[0].anim === "up" && t.spec.settings.aspect === "9:16",
      t.spec,
    );
    await click("#vt-script");
    await modalOpen();
    check("Kịch bản quay: cảnh 1 dặn 'Giữ máy đứng yên: khi dựng sẽ tự zoom vào chậm.'", /Giữ máy đứng yên: khi dựng sẽ tự zoom vào chậm\./.test(await text("#vt-script-doc li:first-child")), await text("#vt-script-doc li:first-child"));
    await click("#vda-modal-close");
    await modalClosed();

    // Dọn: xóa mẫu AI
    await click("#vt-del");
    await confirmOpen();
    await confirmClick(true);
    al = await waitAlert(/Đã xóa mẫu/);
    check("Xóa dự án + mẫu AI -> danh sách trống", al.ok && (await waitFor(`/Chưa có mẫu nào/.test(document.getElementById("vt-items").textContent)`)));

    // ================= 14. Về Dựng tay =================
    phase = "14-Dựng tay";
    await click('#vd-tabs [data-tab="tay"]');
    check("Về thẻ Dựng tay: phần cắt ghép tay hiện lại", (await shown(".vd-page")) && !(await shown('.vda[data-pane="mau"]')) && (await js(`sessionStorage.getItem("qv_video_tab")`)) === "tay");

    const boot = consoleErrors.filter((m) => m.startsWith("{0-"));
    check("Không có lỗi console", consoleErrors.length === boot.length, consoleErrors.filter((m) => !boot.includes(m)).slice(0, 6));
    if (boot.length) console.log("  (lúc tải đầu, trước khi trỏ tới máy chủ test:", boot.length, "lỗi - không tính)");
  } catch (e) {
    check("Lỗi chạy test: " + e.message, false, e.stack);
    try {
      await shot("vd-error");
    } catch {}
  }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\nGIAO DIỆN: ${fail ? fail + " FAIL" : "ALL PASS"} (${results.length})`);
  app.exit(fail ? 1 : 0);
});
