// HTTPS TRONG MẠNG NỘI BỘ — máy chủ tự làm chứng chỉ riêng của cửa hàng (không mua, không cần Internet).
// - "Gốc" (CA) của cửa hàng: tạo 1 lần, dùng 10 năm. Máy trạm (.exe) ghi nhớ dấu vân tay của gốc ở lần kết nối đầu;
//   về sau gốc khác (máy lạ giả làm máy chủ) -> app chặn. Điện thoại: cài file gốc 1 lần (/ca.crt) để hết cảnh báo.
// - Chứng chỉ máy chủ: do gốc ký, ghi đủ IP LAN hiện tại; đổi IP / sắp hết hạn thì tự làm lại (gốc giữ nguyên).
// - Khóa ECDSA P-256, ký sha256. Viết bằng crypto có sẵn của Node (không cần thư viện ngoài).
// - Lưu ở thư mục certs/ cạnh lan-config.json. Không tạo được (thư mục chỉ đọc...) -> chạy HTTP như cũ.
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DAY = 86400000;
const CA_DAYS = 3650;
const LEAF_DAYS = 820; // iPhone không nhận chứng chỉ nội bộ quá 825 ngày
const RENEW_DAYS = 30;

// ---------------- Mã hóa DER (ASN.1) tối giản ----------------
function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  while (n > 0) b.unshift(n & 0xff), (n >>= 8);
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...xs) => tlv(0x30, Buffer.concat(xs));
const set = (...xs) => tlv(0x31, Buffer.concat(xs));
const ctx = (n, body, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const octets = (b) => tlv(0x04, b);
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), "utf8"));
const bits = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
function int(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
function oid(s) {
  const p = s.split(".").map(Number);
  const out = [40 * p[0] + p[1]];
  for (const n of p.slice(2)) {
    const enc = [n & 0x7f];
    for (let v = n >>> 7; v > 0; v >>>= 7) enc.unshift((v & 0x7f) | 0x80);
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}
function time(d) {
  const p = (n) => String(n).padStart(2, "0");
  const y = d.getUTCFullYear();
  const s = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return y < 2050 ? tlv(0x17, Buffer.from(String(y).slice(2) + s)) : tlv(0x18, Buffer.from(y + s));
}
const name = (cn, org) => seq(set(seq(oid("2.5.4.10"), utf8(org))), set(seq(oid("2.5.4.3"), utf8(cn))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));

function ipBytes(ip) {
  if (net4(ip)) return Buffer.from(ip.split(".").map(Number));
  return null;
}
const net4 = (ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
const keyId = (spkiDer) => crypto.createHash("sha1").update(spkiDer).digest();

/**
 * Tạo 1 chứng chỉ X.509 v3.
 * @param {{ subjectKey, issuerKey, subjectCN, issuerCN, days, ca, ips?, dns?, issuerSpki? }} o
 */
function makeCert(o) {
  const spki = crypto.createPublicKey(o.subjectKey).export({ type: "spki", format: "der" });
  const issuerSpki = o.issuerSpki || spki;
  const now = Date.now();
  const exts = [];
  if (o.ca) {
    exts.push(ext("2.5.29.19", true, seq(bool(true), int(Buffer.from([0])))));
    exts.push(ext("2.5.29.15", true, bits(Buffer.from([0x06])))); // keyCertSign + cRLSign
  } else {
    exts.push(ext("2.5.29.19", true, seq()));
    exts.push(ext("2.5.29.15", true, bits(Buffer.from([0x80])))); // digitalSignature
    exts.push(ext("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1")))); // serverAuth
    const alt = [
      ...(o.dns || []).map((d) => tlv(0x82, Buffer.from(d))),
      ...(o.ips || []).map(ipBytes).filter(Boolean).map((b) => tlv(0x87, b)),
    ];
    exts.push(ext("2.5.29.17", false, seq(...alt)));
  }
  exts.push(ext("2.5.29.14", false, octets(keyId(spki))));
  exts.push(ext("2.5.29.35", false, seq(ctx(0, keyId(issuerSpki), false))));
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const tbs = seq(
    ctx(0, int(Buffer.from([2]))),
    int(serial),
    ECDSA_SHA256,
    name(o.issuerCN, "Quoc Vuong PC"),
    seq(time(new Date(now - DAY)), time(new Date(now + o.days * DAY))),
    name(o.subjectCN, "Quoc Vuong PC"),
    spki,
    ctx(3, seq(...exts)),
  );
  const sig = crypto.sign("sha256", tbs, o.issuerKey);
  const der = seq(tbs, ECDSA_SHA256, bits(sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
}

const newKey = () => crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
const keyPem = (k) => k.export({ type: "pkcs8", format: "pem" });

/** IP v4 của máy này (mạng LAN) + 127.0.0.1 */
function localIps() {
  const ips = new Set(["127.0.0.1"]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === "IPv4" || a.family === 4) ips.add(a.address);
  }
  return [...ips];
}

/** Dấu vân tay sha256 dạng AB:CD:... (giống Chrome / Electron hiển thị) */
const fingerprint = (pem) => new crypto.X509Certificate(pem).fingerprint256;

/**
 * Đọc / tạo chứng chỉ. Trả { key, cert (máy chủ + gốc), caPem, caFingerprint, ips, notAfter, created } hoặc ném lỗi.
 * @param {string} dir thư mục certs
 * @param {{ ips?: string[], now?: number }} opt
 */
function ensure(dir, opt = {}) {
  const ips = opt.ips || localIps();
  const now = opt.now || Date.now();
  fs.mkdirSync(dir, { recursive: true });
  const f = (n) => path.join(dir, n);
  const created = [];

  // Gốc của cửa hàng
  let caKey;
  let caPem;
  if (fs.existsSync(f("ca.key")) && fs.existsSync(f("ca.crt"))) {
    caKey = crypto.createPrivateKey(fs.readFileSync(f("ca.key")));
    caPem = fs.readFileSync(f("ca.crt"), "utf8");
  } else {
    caKey = newKey();
    caPem = makeCert({ subjectKey: caKey, issuerKey: caKey, subjectCN: "Quoc Vuong PC - Goc noi bo", issuerCN: "Quoc Vuong PC - Goc noi bo", days: CA_DAYS, ca: true });
    fs.writeFileSync(f("ca.key"), keyPem(caKey), { mode: 0o600 });
    fs.writeFileSync(f("ca.crt"), caPem);
    created.push("ca");
  }
  const ca = new crypto.X509Certificate(caPem);

  // Chứng chỉ máy chủ: còn hạn, đúng gốc, đủ IP -> dùng lại
  let leafPem = fs.existsSync(f("server.crt")) ? fs.readFileSync(f("server.crt"), "utf8") : null;
  let leafKey = fs.existsSync(f("server.key")) ? fs.readFileSync(f("server.key"), "utf8") : null;
  let ok = false;
  if (leafPem && leafKey) {
    try {
      const x = new crypto.X509Certificate(leafPem);
      const left = new Date(x.validTo).getTime() - now;
      ok = x.verify(ca.publicKey) && left > RENEW_DAYS * DAY && ips.every((ip) => x.checkIP(ip) === ip);
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    const k = newKey();
    leafPem = makeCert({
      subjectKey: k,
      issuerKey: caKey,
      issuerSpki: ca.publicKey.export({ type: "spki", format: "der" }),
      subjectCN: os.hostname() || "may-chu",
      issuerCN: "Quoc Vuong PC - Goc noi bo",
      days: LEAF_DAYS,
      ca: false,
      ips,
      dns: ["localhost", os.hostname()].filter(Boolean),
    });
    leafKey = keyPem(k);
    fs.writeFileSync(f("server.key"), leafKey, { mode: 0o600 });
    fs.writeFileSync(f("server.crt"), leafPem);
    created.push("server");
  }
  const leaf = new crypto.X509Certificate(leafPem);
  return {
    key: leafKey,
    cert: leafPem + caPem,
    caPem,
    caFingerprint: ca.fingerprint256,
    ips,
    notAfter: leaf.validTo,
    created,
  };
}

module.exports = { ensure, makeCert, localIps, fingerprint, newKey, CA_DAYS, LEAF_DAYS };
