// AGENT-REACH: đọc / tìm nội dung trên mạng (web, YouTube, Reddit...) bằng công cụ dòng lệnh `agent-reach`
// (https://github.com/Panniantong/Agent-Reach), cài trên MÁY CHỦ:
//   uv tool install https://github.com/Panniantong/Agent-Reach/releases/latest/download/agent-reach.zip
// Mọi lệnh in ra JSON: { ok, channel, action, backend, items: [{ title, url, author, published_at, text, raw }],
//                       error: { code, message, hint } }
// Chỉ ĐỌC (không đăng, không bình luận). Nội dung được làm gọn (bỏ ảnh, menu, link) và cắt ngắn trước khi đưa cho AI.
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXE = process.platform === "win32" ? "agent-reach.exe" : "agent-reach";
const MAX_PARALLEL = 3;
const CACHE_MS = 15 * 60 * 1000;
const CACHE_MAX = 120;

class ReachError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Tìm agent-reach: PATH của máy chủ, rồi ~/.local/bin (chỗ uv cài; server bật trước khi cài thì PATH chưa có)
let exePath = null;
function findExe() {
  if (exePath && fs.existsSync(exePath)) return exePath;
  const dirs = [...String(process.env.PATH || "").split(path.delimiter), path.join(os.homedir(), ".local", "bin")];
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d.replace(/^"|"$/g, ""), EXE);
    try {
      if (fs.statSync(p).isFile()) return (exePath = p);
    } catch {}
  }
  return null;
}

// ---------- Chạy lệnh (tối đa 3 lệnh cùng lúc) ----------
let running = 0;
const queue = [];
function slot() {
  if (running < MAX_PARALLEL) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queue.push(resolve));
}
function release() {
  const next = queue.shift();
  if (next) next();
  else running--;
}

const cache = new Map();

/** Chạy `agent-reach ...args` -> JSON. Lỗi của nền tảng (ok:false) vẫn trả về JSON để nơi gọi tự xử lý. */
async function run(args, { timeout = 60, signal, useCache = true } = {}) {
  const exe = findExe();
  if (!exe) throw new ReachError("NOT_INSTALLED", "Máy chủ chưa cài Agent-Reach.");
  const key = args.join("\u0001");
  const hit = useCache && cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  await slot();
  try {
    if (signal?.aborted) throw new ReachError("ABORTED", "Đã dừng.");
    const data = await new Promise((resolve, reject) => {
      execFile(
        exe,
        args,
        {
          timeout: (timeout + 20) * 1000,
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
          encoding: "utf8",
          signal,
          env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", NO_COLOR: "1" },
        },
        (err, stdout, stderr) => {
          let json = null;
          try {
            json = JSON.parse(String(stdout || "").trim());
          } catch {}
          if (json) return resolve(json); // ok:false thì agent-reach thoát mã 1 nhưng vẫn in JSON
          if (err?.name === "AbortError") return reject(new ReachError("ABORTED", "Đã dừng."));
          if (err?.killed) return reject(new ReachError("TIMEOUT", "Đọc quá lâu, đã dừng."));
          const msg = String(stderr || err?.message || "không rõ").trim().split("\n").slice(-3).join(" ");
          reject(new ReachError("BROKEN", `Agent-Reach lỗi: ${msg.slice(0, 300)}`));
        },
      );
    });
    if (data.ok && useCache) {
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(key, { at: Date.now(), data });
    }
    return data;
  } finally {
    release();
  }
}

// Lỗi nền tảng -> câu tiếng Việt cho AI / người dùng
const ERR_VI = {
  RATE_LIMITED: "nền tảng đang chặn vì gọi quá nhiều, thử lại sau",
  NOT_FOUND: "không tìm thấy nội dung",
  PLATFORM_BLOCKED: "nền tảng yêu cầu xác minh / chặn truy cập tự động",
  UPSTREAM_BROKEN: "không đọc được trang này",
  NEEDS_LOGIN: "cần đăng nhập mới xem được",
  BAD_INPUT: "link / từ khóa không hợp lệ",
  TIMEOUT: "quá thời gian chờ",
};
function failText(data) {
  const e = data?.error || {};
  let s = ERR_VI[e.code] || "lỗi khi đọc";
  const wait = /Wait (\d+) seconds/.exec(e.hint || "");
  if (wait) s += ` (khoảng ${Math.ceil(Number(wait[1]) / 60)} phút)`;
  return `${s}${e.message ? ` — ${String(e.message).slice(0, 160)}` : ""}`;
}

/** items của lệnh, hoặc ném ReachError với câu tiếng Việt */
async function items(args, opts) {
  const data = await run(args, opts);
  if (!data.ok) throw new ReachError(data.error?.code || "FAILED", failText(data));
  return data.items || [];
}

// ---------- Làm gọn chữ ----------
function clean(text, max = 12000) {
  let s = String(text || "")
    .replace(/\r/g, "")
    .replace(/!\[[^\]]*\]\((?:[^()\s]|\([^)]*\))*\)/g, "") // ảnh markdown
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "") // ảnh có link
    .replace(/\[([^\]]*)\]\((?:[^()\s]|\([^)]*\))*(?:\s+"[^"]*")?\)/g, "$1") // [chữ](link) -> chữ
    .replace(/<[^>]{1,200}>/g, " ")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Bỏ các dòng chỉ có 1-2 ký tự (thường là nút / biểu tượng menu)
  s = s
    .split("\n")
    .filter((l) => l.length === 0 || l.replace(/[^\p{L}\p{N}]/gu, "").length > 1)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  if (s.length > max) s = s.slice(0, max) + "\n…(đã cắt bớt phần sau)";
  return s;
}

const isYoutube = (url) => /^(https?:\/\/)?([\w-]+\.)?(youtube\.com|youtu\.be)\//i.test(String(url || "").trim());

// ---------- Trạng thái (không cần mạng) ----------
async function status() {
  const exe = findExe();
  if (!exe) return { installed: false };
  try {
    const d = await run(["doctor"], { timeout: 30, useCache: false });
    const r = d.result || {};
    const channels = {};
    for (const c of r.channels || []) channels[c.channel] = { status: c.status, problems: c.problems || [] };
    return { installed: true, version: r.version || "", path: exe, channels };
  } catch (err) {
    return { installed: true, path: exe, error: err.message };
  }
}

module.exports = { run, items, clean, isYoutube, status, findExe, ReachError, failText };
