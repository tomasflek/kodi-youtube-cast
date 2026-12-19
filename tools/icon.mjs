// Draws resources/icon.png (512x512): a screen with the cast symbol.
import fs from 'node:fs';
import zlib from 'node:zlib';
const N = 512, SS = 4;
const bg = [33, 37, 46], fg = [245, 245, 245], accent = [229, 45, 39];
const inRoundRect = (x, y, x0, y0, x1, y1, r) => {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return x >= x0 && x <= x1 && y >= y0 && y <= y1 && (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
function color(x, y) {
  if (!inRoundRect(x, y, 0, 0, N, N, 96)) return null;
  // screen frame
  const outer = inRoundRect(x, y, 96, 120, 416, 352, 28), inner = inRoundRect(x, y, 124, 148, 388, 324, 12);
  // cast symbol in the lower left corner of the screen
  const ox = 124, oy = 324, d = Math.hypot(x - ox, y - oy);
  const quadrant = x >= ox && y <= oy;
  const dot = d <= 26 && quadrant;
  const arc1 = d >= 56 && d <= 80 && quadrant;
  const arc2 = d >= 108 && d <= 132 && quadrant;
  if (dot || arc1 || arc2) return accent;
  // play triangle
  const tx = 270, ty = 236, s = 52;
  if (x >= tx - s * 0.6 && x <= tx + s && Math.abs(y - ty) <= (tx + s - x) * 0.62) return fg;
  if (outer && !inner) return fg;
  if (x >= 196 && x <= 316 && y >= 372 && y <= 396) return fg; // stand
  return bg;
}
const raw = Buffer.alloc(N * (N * 4 + 1));
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0;
  for (let x = 0; x < N; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const c = color(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
      if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
    }
    const o = y * (N * 4 + 1) + 1 + x * 4;
    raw[o] = a ? r / a : 0; raw[o + 1] = a ? g / a : 0; raw[o + 2] = a ? b / a : 0; raw[o + 3] = (a / (SS * SS)) * 255;
  }
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
  return Buffer.concat([len, td, crc]);
};
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
fs.writeFileSync(process.argv[2], Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]));
