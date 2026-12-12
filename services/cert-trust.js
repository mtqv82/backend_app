/**
 * Máy trạm (Electron) tin chứng chỉ HTTPS nội bộ của máy chủ.
 *
 * Chứng chỉ do máy chủ tự ký (services/tls.js) nên Chromium báo "không tin".
 * Cách xử lý giống SSH: lần đầu gặp máy chủ trong mạng LAN → ghi nhớ dấu vân tay
 * chứng chỉ gốc (TOFU). Lần sau chứng chỉ gốc khác → hỏi người dùng (có thể bị giả mạo).
 *
 * Chỉ áp dụng cho địa chỉ nội bộ (192.168.x, 10.x, 172.16-31.x, 127.x, localhost,
 * tên máy không có dấu chấm). Trang web ngoài Internet vẫn do Chromium kiểm tra như thường.
 */
const fs = require("fs");
const crypto = require("crypto");

function isPrivateHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "::1") return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = +m[1], b = +m[2];
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return !h.includes(".") && !h.includes(":"); // tên máy trong LAN (VD: MAYCHU)
}

/** Danh sách PEM từ lá đến gốc (đối tượng certificate của Electron: {data, issuerCert}). */
function chainOf(cert) {
  const out = [];
  let c = cert;
  while (c && c.data && out.length < 6) {
    out.push(c.data);
    if (!c.issuerCert || c.issuerCert.data === c.data) break;
    c = c.issuerCert;
  }
  return out;
}

/**
 * Kiểm tra chuỗi: gốc là CA tự ký, mỗi chứng chỉ được chứng chỉ phía trên ký, còn hạn.
 * @returns {{ ok: boolean, reason?: string, fingerprint?: string }}
 */
function checkChain(pems, now = Date.now()) {
  let xs;
  try { xs = pems.map((p) => new crypto.X509Certificate(p)); } catch { return { ok: false, reason: "bad_cert" }; }
  if (xs.length < 1) return { ok: false, reason: "empty" };
  const root = xs[xs.length - 1];
  if (xs.length < 2) return { ok: false, reason: "no_ca" };
  if (!root.ca) return { ok: false, reason: "root_not_ca" };
  if (!root.verify(root.publicKey)) return { ok: false, reason: "root_not_self_signed" };
  for (let i = 0; i < xs.length - 1; i++) {
    if (!xs[i].verify(xs[i + 1].publicKey)) return { ok: false, reason: "bad_signature" };
  }
  for (const x of xs) {
    if (now < Date.parse(x.validFrom) || now > Date.parse(x.validTo)) return { ok: false, reason: "expired" };
  }
  return { ok: true, fingerprint: root.fingerprint256 };
}

function loadPins(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { return {}; }
}
function savePins(file, pins) {
  try { fs.writeFileSync(file, JSON.stringify(pins, null, 2)); } catch { /* không ghi được thì lần sau hỏi lại */ }
}

/**
 * Quyết định cho 1 kết nối.
 * @returns {"chromium"|"trust"|"reject"|"ask"} + fingerprint/old
 *  - chromium: không phải việc của mình (Chromium đã tin, hoặc địa chỉ ngoài LAN)
 *  - trust: tin (đã ghim đúng, hoặc lần đầu → đã ghim)
 *  - ask: chứng chỉ gốc khác lần trước → hỏi người dùng rồi gọi pin()
 *  - reject: chuỗi không hợp lệ
 */
function decide({ hostname, certificate, errorCode, pinsFile, now }) {
  if (errorCode === 0) return { action: "chromium" };
  if (!isPrivateHost(hostname)) return { action: "chromium" };
  const chk = checkChain(chainOf(certificate), now);
  if (!chk.ok) return { action: "reject", reason: chk.reason };
  const pins = loadPins(pinsFile);
  const key = String(hostname).toLowerCase();
  const old = pins[key];
  if (!old) {
    pins[key] = chk.fingerprint;
    savePins(pinsFile, pins);
    return { action: "trust", fingerprint: chk.fingerprint, first: true };
  }
  if (old === chk.fingerprint) return { action: "trust", fingerprint: chk.fingerprint };
  return { action: "ask", fingerprint: chk.fingerprint, old };
}

function pin(pinsFile, hostname, fingerprint) {
  const pins = loadPins(pinsFile);
  pins[String(hostname).toLowerCase()] = fingerprint;
  savePins(pinsFile, pins);
}

/**
 * Gắn vào Electron: session.setCertificateVerifyProc.
 * askUser(hostname, oldFp, newFp) → Promise<boolean>. Mỗi máy chủ chỉ hỏi 1 lần mỗi phiên.
 */
function install(session, { pinsFile, askUser, log = () => {} }) {
  const sessionAnswers = new Map(); // `${host}|${fp}` → true/false
  const pending = new Map();
  session.setCertificateVerifyProc((request, callback) => {
    let d;
    try { d = decide({ hostname: request.hostname, certificate: request.certificate, errorCode: request.errorCode, pinsFile }); }
    catch (e) { log("cert-trust lỗi: " + e.message); return callback(-3); }
    if (d.action === "chromium") return callback(-3);
    if (d.action === "trust") return callback(0);
    if (d.action === "reject") { log(`Chứng chỉ ${request.hostname} không hợp lệ: ${d.reason}`); return callback(-2); }
    const k = `${request.hostname}|${d.fingerprint}`;
    if (sessionAnswers.has(k)) return callback(sessionAnswers.get(k) ? 0 : -2);
    if (!pending.has(k)) {
      pending.set(k, Promise.resolve(askUser(request.hostname, d.old, d.fingerprint)).catch(() => false).then((yes) => {
        sessionAnswers.set(k, !!yes);
        if (yes) pin(pinsFile, request.hostname, d.fingerprint);
        pending.delete(k);
        return !!yes;
      }));
    }
    pending.get(k).then((yes) => callback(yes ? 0 : -2));
  });
}

module.exports = { isPrivateHost, chainOf, checkChain, decide, pin, install };
