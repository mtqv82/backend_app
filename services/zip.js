// File ZIP tối giản cho bản sao lưu ảnh: đọc mục lục, thêm file mới vào cuối, giải nén.
// - Không nén (ảnh JPG/PNG/WEBP đã nén sẵn): nhanh, mở được bằng Windows Explorer, 7-Zip, WinRAR.
// - Hỗ trợ ZIP64 (file zip > 4 GB hoặc > 65.535 ảnh). Mỗi ảnh phải < 4 GB.
// - Thêm ảnh: chép file cũ ra file tạm (.part), ghi thêm vào file tạm rồi mới thay file cũ
//   -> mất điện / rút ổ giữa chừng thì file zip cũ vẫn nguyên.
const fs = require("fs");
const zlib = require("zlib");

const SIG_LOCAL = 0x04034b50;
const SIG_CD = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const UTF8 = 0x0800;

const self = {
  LIMIT: 0xffffffff, // vị trí >= LIMIT thì ghi kiểu ZIP64 (test hạ xuống để thử nhánh này)
};

let TABLE = null;
function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  if (!TABLE) {
    TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      TABLE[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function dosTime(d) {
  const y = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

async function readAt(fh, pos, len) {
  const b = Buffer.alloc(len);
  const { bytesRead } = await fh.read(b, 0, len, pos);
  return b.subarray(0, bytesRead);
}

const broken = (why) => new Error(`File zip bị hỏng (${why}).`);

/** Mục lục -> { entries: [{ name, crc, size, csize, offset, method, flags, time, date }], cdOffset } */
async function readIndex(file) {
  const fh = await fs.promises.open(file, "r");
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 0xffff + 22);
    const tailPos = size - tailLen;
    const tail = await readAt(fh, tailPos, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) {
        e = i;
        break;
      }
    }
    if (e < 0) throw broken("không thấy mục lục");
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOffset = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const loc = await readAt(fh, tailPos + e - 20, 20);
      if (loc.length < 20 || loc.readUInt32LE(0) !== SIG_LOC64) throw broken("thiếu ZIP64");
      const z = await readAt(fh, Number(loc.readBigUInt64LE(8)), 56);
      if (z.length < 56 || z.readUInt32LE(0) !== SIG_EOCD64) throw broken("ZIP64 sai");
      count = Number(z.readBigUInt64LE(32));
      cdSize = Number(z.readBigUInt64LE(40));
      cdOffset = Number(z.readBigUInt64LE(48));
    }
    if (cdOffset + cdSize > size) throw broken("mục lục vượt cuối file");
    const cd = await readAt(fh, cdOffset, cdSize);
    const entries = [];
    let p = 0;
    for (let k = 0; k < count; k++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CD) throw broken("mục lục sai");
      const flags = cd.readUInt16LE(p + 8);
      const nl = cd.readUInt16LE(p + 28);
      const xl = cd.readUInt16LE(p + 30);
      const cl = cd.readUInt16LE(p + 32);
      let csize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      let offset = cd.readUInt32LE(p + 42);
      let x = p + 46 + nl;
      const xe = x + xl;
      while (x + 4 <= xe) {
        const id = cd.readUInt16LE(x);
        const len = cd.readUInt16LE(x + 2);
        if (id === 1) {
          let q = x + 4;
          if (usize === 0xffffffff) (usize = Number(cd.readBigUInt64LE(q))), (q += 8);
          if (csize === 0xffffffff) (csize = Number(cd.readBigUInt64LE(q))), (q += 8);
          if (offset === 0xffffffff) offset = Number(cd.readBigUInt64LE(q));
        }
        x += 4 + len;
      }
      entries.push({
        name: cd.toString(flags & UTF8 ? "utf8" : "latin1", p + 46, p + 46 + nl),
        crc: cd.readUInt32LE(p + 16),
        size: usize,
        csize,
        offset,
        method: cd.readUInt16LE(p + 10),
        flags,
        time: cd.readUInt16LE(p + 12),
        date: cd.readUInt16LE(p + 14),
      });
      p = xe + cl;
    }
    return { entries, cdOffset };
  } finally {
    await fh.close();
  }
}

/** Ghi mục lục + phần kết thúc tại pos */
async function writeIndex(fh, entries, pos) {
  const parts = [];
  for (const e of entries) {
    const name = Buffer.from(e.name, e.flags & UTF8 ? "utf8" : "latin1");
    const z64 = e.offset >= self.LIMIT;
    const extra = Buffer.alloc(z64 ? 12 : 0);
    if (z64) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(e.offset), 4);
    }
    const c = Buffer.alloc(46);
    c.writeUInt32LE(SIG_CD, 0);
    c.writeUInt16LE(z64 ? 45 : 20, 4); // tạo bởi (MS-DOS / Windows)
    c.writeUInt16LE(z64 ? 45 : 20, 6); // cần phiên bản
    c.writeUInt16LE(e.flags, 8);
    c.writeUInt16LE(e.method, 10);
    c.writeUInt16LE(e.time, 12);
    c.writeUInt16LE(e.date, 14);
    c.writeUInt32LE(e.crc, 16);
    c.writeUInt32LE(e.csize, 20);
    c.writeUInt32LE(e.size, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt16LE(extra.length, 30);
    c.writeUInt32LE(z64 ? 0xffffffff : e.offset, 42);
    parts.push(c, name, extra);
  }
  const cd = Buffer.concat(parts);
  const cdStart = pos;
  await fh.write(cd, 0, cd.length, pos);
  pos += cd.length;
  const n = entries.length;
  const big = n >= 0xffff || cdStart >= self.LIMIT || cd.length >= self.LIMIT;
  if (big) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(SIG_EOCD64, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(n), 24);
    z.writeBigUInt64LE(BigInt(n), 32);
    z.writeBigUInt64LE(BigInt(cd.length), 40);
    z.writeBigUInt64LE(BigInt(cdStart), 48);
    const l = Buffer.alloc(20);
    l.writeUInt32LE(SIG_LOC64, 0);
    l.writeBigUInt64LE(BigInt(pos), 8);
    l.writeUInt32LE(1, 16);
    await fh.write(Buffer.concat([z, l]), 0, 76, pos);
    pos += 76;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(SIG_EOCD, 0);
  end.writeUInt16LE(n >= 0xffff ? 0xffff : n, 8);
  end.writeUInt16LE(n >= 0xffff ? 0xffff : n, 10);
  end.writeUInt32LE(cd.length >= self.LIMIT ? 0xffffffff : cd.length, 12);
  end.writeUInt32LE(cdStart >= self.LIMIT ? 0xffffffff : cdStart, 16);
  await fh.write(end, 0, 22, pos);
  return pos + 22;
}

/**
 * Thêm file vào zip (chưa có thì tạo). files: [{ name ("thu-muc/ten.jpg"), path, mtime }]
 * Trả về số mục trong zip sau khi thêm.
 */
async function append(zipFile, files) {
  const exists = fs.existsSync(zipFile);
  const { entries, cdOffset } = exists ? await readIndex(zipFile) : { entries: [], cdOffset: 0 };
  const tmp = zipFile + ".part";
  await fs.promises.rm(tmp, { force: true });
  let fh;
  try {
    if (exists) await fs.promises.copyFile(zipFile, tmp);
    fh = await fs.promises.open(tmp, exists ? "r+" : "w");
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  try {
    if (exists) await fh.truncate(cdOffset);
    let pos = cdOffset;
    for (const f of files) {
      const data = await fs.promises.readFile(f.path);
      if (data.length >= 0xffffffff) continue; // ảnh >= 4 GB: không có thật, bỏ qua
      const name = Buffer.from(f.name, "utf8");
      const { time, date } = dosTime(f.mtime ? new Date(f.mtime) : new Date());
      const crc = crc32(data);
      const h = Buffer.alloc(30);
      h.writeUInt32LE(SIG_LOCAL, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(UTF8, 6);
      h.writeUInt16LE(0, 8); // không nén
      h.writeUInt16LE(time, 10);
      h.writeUInt16LE(date, 12);
      h.writeUInt32LE(crc, 14);
      h.writeUInt32LE(data.length, 18);
      h.writeUInt32LE(data.length, 22);
      h.writeUInt16LE(name.length, 26);
      const head = Buffer.concat([h, name]);
      await fh.write(head, 0, head.length, pos);
      await fh.write(data, 0, data.length, pos + head.length);
      entries.push({ name: f.name, crc, size: data.length, csize: data.length, offset: pos, method: 0, flags: UTF8, time, date });
      pos += head.length + data.length;
    }
    const end = await writeIndex(fh, entries, pos);
    await fh.truncate(end);
    await fh.sync();
    await fh.close();
    fh = null;
    await fs.promises.rename(tmp, zipFile);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await fs.promises.rm(tmp, { force: true }).catch(() => {}); // ổ đầy / rút ổ giữa chừng: file zip cũ vẫn nguyên
    throw e;
  }
  return entries.length;
}

/** Giải nén các mục: list = [{ entry, dest }]. Kiểm tra CRC; ghi ra file tạm rồi đổi tên. */
async function extract(zipFile, list) {
  const fh = await fs.promises.open(zipFile, "r");
  try {
    for (const { entry: e, dest } of list) {
      const h = await readAt(fh, e.offset, 30);
      if (h.length < 30 || h.readUInt32LE(0) !== SIG_LOCAL) throw broken(`ảnh ${e.name}`);
      const raw = await readAt(fh, e.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28), e.csize);
      const data = e.method === 0 ? raw : e.method === 8 ? zlib.inflateRawSync(raw) : null;
      if (!data) throw new Error(`Ảnh ${e.name} nén kiểu lạ, không giải nén được.`);
      if (crc32(data) !== e.crc) throw broken(`ảnh ${e.name} sai dữ liệu`);
      const tmp = dest + ".part";
      await fs.promises.writeFile(tmp, data);
      await fs.promises.rename(tmp, dest);
    }
  } finally {
    await fh.close();
  }
}

module.exports = Object.assign(self, { readIndex, append, extract, crc32 });
