import { deflateSync, inflateSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const SOURCE = join(REPO, 'public/assets/guanlan-logo-source.png');
const APP_ICON = join(HERE, 'app-icon.png');
const WEB_LOGO = join(REPO, 'public/guanlan-logo.png');

const INSET_RATIO = 0.035;
const CORNER_RADIUS_RATIO = 0.2;
const SHIFT_Y_RATIO = 0.012;
const APP_ICON_SIZE = 1024;
const WEB_LOGO_SIZE = 512;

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

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 文件');
  let pos = 8;
  let ihdr = null;
  let palette = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') ihdr = data;
    else if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr) throw new Error('PNG 缺少 IHDR');
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const depth = ihdr[8];
  const colorType = ihdr[9];
  const interlace = ihdr[12];
  if (depth !== 8) throw new Error(`暂只支持 8 位深度的 PNG，收到 ${depth}`);
  if (interlace !== 0) throw new Error('暂不支持隔行 PNG');
  const channels = CHANNELS[colorType];
  if (!channels) throw new Error(`未知的 PNG 颜色类型 ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v;
      switch (filter) {
        case 0:
          v = line[i];
          break;
        case 1:
          v = line[i] + a;
          break;
        case 2:
          v = line[i] + b;
          break;
        case 3:
          v = line[i] + ((a + b) >> 1);
          break;
        case 4:
          v = line[i] + paeth(a, b, c);
          break;
        default:
          throw new Error(`未知的 PNG 行过滤器 ${filter}`);
      }
      cur[i] = v & 0xff;
    }
    cur.copy(pixels, y * stride);
    prev = cur;
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++) {
    if (colorType === 0) {
      rgba[j++] = pixels[i];
      rgba[j++] = pixels[i];
      rgba[j++] = pixels[i];
      rgba[j++] = 255;
    } else if (colorType === 2) {
      rgba[j++] = pixels[i * 3];
      rgba[j++] = pixels[i * 3 + 1];
      rgba[j++] = pixels[i * 3 + 2];
      rgba[j++] = 255;
    } else if (colorType === 3) {
      const idx = pixels[i] * 3;
      rgba[j++] = palette[idx];
      rgba[j++] = palette[idx + 1];
      rgba[j++] = palette[idx + 2];
      rgba[j++] = 255;
    } else if (colorType === 4) {
      rgba[j++] = pixels[i * 2];
      rgba[j++] = pixels[i * 2];
      rgba[j++] = pixels[i * 2];
      rgba[j++] = pixels[i * 2 + 1];
    } else {
      rgba[j++] = pixels[i * 4];
      rgba[j++] = pixels[i * 4 + 1];
      rgba[j++] = pixels[i * 4 + 2];
      rgba[j++] = pixels[i * 4 + 3];
    }
  }
  return { width, height, rgba };
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(
      raw,
      y * (width * 4 + 1) + 1
    );
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function crop(img, x0, y0, w, h) {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const src = ((y0 + y) * img.width + x0) * 4;
    out.set(img.rgba.subarray(src, src + w * 4), y * w * 4);
  }
  return { width: w, height: h, rgba: out };
}

function resizeArea(img, dw, dh) {
  const out = new Uint8Array(dw * dh * 4);
  const scaleX = img.width / dw;
  const scaleY = img.height / dh;
  for (let dy = 0; dy < dh; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const y0 = Math.floor(sy0);
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.ceil(sy1)));
    for (let dx = 0; dx < dw; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const x0 = Math.floor(sx0);
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.ceil(sx1)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++) {
        const wy = Math.min(sy1, sy + 1) - Math.max(sy0, sy);
        if (wy <= 0) continue;
        for (let sx = x0; sx < x1; sx++) {
          const wx = Math.min(sx1, sx + 1) - Math.max(sx0, sx);
          if (wx <= 0) continue;
          const w = wx * wy;
          const i = (sy * img.width + sx) * 4;
          const alpha = img.rgba[i + 3] / 255;
          r += img.rgba[i] * alpha * w;
          g += img.rgba[i + 1] * alpha * w;
          b += img.rgba[i + 2] * alpha * w;
          a += alpha * w;
          n += w;
        }
      }
      const o = (dy * dw + dx) * 4;
      if (n <= 0 || a <= 0) continue;
      out[o] = Math.round(r / a);
      out[o + 1] = Math.round(g / a);
      out[o + 2] = Math.round(b / a);
      out[o + 3] = Math.round((a / n) * 255);
    }
  }
  return { width: dw, height: dh, rgba: out };
}

function applyRoundedMask(img, radius) {
  const w = img.width;
  const h = img.height;
  const r = Math.min(radius, w / 2, h / 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = Math.max(r - x, 0, x - (w - 1 - r));
      const dy = Math.max(r - y, 0, y - (h - 1 - r));
      const d = Math.hypot(dx, dy) - r;
      const i = (y * w + x) * 4;
      if (d > 0) {
        img.rgba[i + 3] = 0;
      } else if (d > -1) {
        img.rgba[i + 3] = Math.round(img.rgba[i + 3] * (d + 1));
      }
    }
  }
  return img;
}

function main() {
  const source = decodePng(readFileSync(SOURCE));
  const side = Math.min(source.width, source.height);
  const inset = Math.round(side * INSET_RATIO);
  const cropSide = side - inset * 2;
  const offsetY = Math.round(cropSide * SHIFT_Y_RATIO);
  const cropped = crop(
    source,
    inset,
    Math.max(0, Math.min(source.height - cropSide, inset + offsetY)),
    cropSide,
    cropSide
  );
  const masked = applyRoundedMask(cropped, Math.round(cropSide * CORNER_RADIUS_RATIO));

  const appIcon = resizeArea(masked, APP_ICON_SIZE, APP_ICON_SIZE);
  writeFileSync(APP_ICON, encodePng(appIcon.width, appIcon.height, appIcon.rgba));

  const webLogo = resizeArea(masked, WEB_LOGO_SIZE, WEB_LOGO_SIZE);
  writeFileSync(WEB_LOGO, encodePng(webLogo.width, webLogo.height, webLogo.rgba));

  console.log(
    `written: ${APP_ICON} (${APP_ICON_SIZE}px) 与 ${WEB_LOGO} (${WEB_LOGO_SIZE}px)，源稿 ${source.width}px`
  );
}

main();
