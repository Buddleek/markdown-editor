// 生成 Tauri 打包所需的最小图标：icons/icon.png（512×512）与 icons/icon.ico（256 PNG 容器）。
// 正式发布前请用 `pnpm --filter @md/native exec tauri icon <源图>` 生成完整平台图标集（RELEASE-01）。
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------- PNG 编码 ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- 绘制：圆角方块 + "M" 标记 ----------
function drawIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const r = size * 0.19; // 圆角半径
  const bg = [0x4f, 0x6e, 0xf7];
  const fg = [0xff, 0xff, 0xff];
  const inRoundedRect = (x, y) => {
    const cx = Math.min(Math.max(x, r), size - r);
    const cy = Math.min(Math.max(y, r), size - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r || (x >= r && x <= size - r) || (y >= r && y <= size - r);
  };
  const s = size / 512;
  const barTop = 160 * s;
  const barBot = 352 * s;
  const barW = 40 * s;
  const leftBar = [96 * s, 136 * s];
  const rightBar = [376 * s, 416 * s];
  const mid = 256 * s;
  const slope = (barBot - barTop) / (mid - leftBar[1]); // M 中部 V 形
  const insideM = (x, y) => {
    const inBars = (x >= leftBar[0] && x <= leftBar[1]) || (x >= rightBar[0] && x <= rightBar[1]);
    if (inBars && y >= barTop && y <= barBot) return true;
    if (x > leftBar[1] && x < rightBar[0] && y >= barTop && y <= barBot) {
      const depth = (y - barTop) / slope; // V 的深度随 |x-mid| 递减
      return Math.abs(x - mid) >= Math.abs(depth - (mid - leftBar[1])) - barW / 2;
    }
    return false;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const color = inRoundedRect(x + 0.5, y + 0.5) ? (insideM(x + 0.5, y + 0.5) ? fg : bg) : [0, 0, 0, 0x00];
      rgba[i] = color[0];
      rgba[i + 1] = color[1];
      rgba[i + 2] = color[2];
      rgba[i + 3] = color.length > 3 ? color[3] : 0xff;
    }
  }
  return rgba;
}

const iconsDir = join(root, 'apps', 'native', 'src-tauri', 'icons');
mkdirSync(iconsDir, { recursive: true });

const png512 = encodePng(512, 512, drawIcon(512));
writeFileSync(join(iconsDir, 'icon.png'), png512);

// ICO：单条目 256×256 PNG（Vista+ 支持的 PNG 压缩格式）
const png256 = encodePng(256, 256, drawIcon(256));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(1, 4); // count
const entry = Buffer.alloc(16);
entry[0] = 0; // 256 → 0
entry[1] = 0;
entry.writeUInt16LE(1, 4); // planes
entry.writeUInt16LE(32, 6); // bpp
entry.writeUInt32LE(png256.length, 8);
entry.writeUInt32LE(22, 12); // offset
writeFileSync(join(iconsDir, 'icon.ico'), Buffer.concat([header, entry, png256]));

console.log(`已生成 ${join(iconsDir, 'icon.png')} 与 icon.ico`);
