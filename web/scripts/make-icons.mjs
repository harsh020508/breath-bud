// Deterministic PWA icon generator: no image libraries, just zlib + a PNG header.
// Run from scripts/prepare.mjs, or alone: node scripts/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** RGBA pixel buffer -> PNG file bytes. */
export function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy
      ? rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
      : Buffer.from(rgba.buffer, y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * BreathBud mark: a breathing ring around a night-time dot, on pure black.
 * Everything stays inside 80 % of the canvas, which is the maskable safe zone.
 */
function drawIcon(size) {
  const ss = 2; // 2x2 supersampling
  const w = size * ss;
  const buf = Buffer.alloc(w * w * 4);
  const c = (w - 1) / 2;
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x - c) / w;
      const dy = (y - c) / w;
      const r = Math.hypot(dx, dy);
      let rgb = [0, 0, 0];
      let a = 255;
      // ring 0.30 - 0.36
      if (r > 0.3 && r < 0.36) rgb = [34, 211, 238];
      // dot 0.0 - 0.09
      else if (r < 0.09) rgb = [248, 113, 113];
      // soft wedge at the top right: the "breath" tick
      else if (r > 0.15 && r < 0.19 && dx > 0 && Math.abs(dy) < 0.02) rgb = [74, 222, 128];
      const i = (y * w + x) * 4;
      buf[i] = rgb[0];
      buf[i + 1] = rgb[1];
      buf[i + 2] = rgb[2];
      buf[i + 3] = a;
    }
  }
  // downsample
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const i = ((y * ss + sy) * w + (x * ss + sx)) * 4;
          r += buf[i];
          g += buf[i + 1];
          b += buf[i + 2];
        }
      }
      const n = ss * ss;
      const o = (y * size + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return out;
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect width="512" height="512" fill="#000000"/>
  <circle cx="256" cy="256" r="169" fill="none" stroke="#22d3ee" stroke-width="17"/>
  <circle cx="256" cy="256" r="46" fill="#f87171"/>
  <path d="M330 256 h46" stroke="#4ade80" stroke-width="17" stroke-linecap="round"/>
</svg>
`;

/** Write icon-192.png, icon-512.png and icon.svg into `dir`. */
export function makeIcons(dir) {
  mkdirSync(dir, { recursive: true });
  for (const size of [192, 512]) {
    writeFileSync(join(dir, `icon-${size}.png`), encodePng(size, size, drawIcon(size)));
  }
  writeFileSync(join(dir, 'icon.svg'), ICON_SVG);
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && process.argv[1].endsWith('make-icons.mjs')) {
  const dir = join(here, '..', 'public', 'icons');
  makeIcons(dir);
  console.log(`icons written to ${dir}`);
}
