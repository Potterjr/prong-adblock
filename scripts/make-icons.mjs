#!/usr/bin/env node
// Renders the toolbar icons (an octagonal "stop" sign) as PNGs with no dependencies.
// Usage: node scripts/make-icons.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');
const VARIANTS = {
  icon: { color: [217, 45, 32], sizes: [16, 32, 48, 128] }, // active
  paused: { color: [152, 162, 179], sizes: [16, 32] }, // site allowlisted
};
const SUPERSAMPLE = 6;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Shape in normalized coordinates (-1..1): regular octagon with a white bar.
const APOTHEM = 0.94;
const inOctagon = (x, y) =>
  Math.abs(x) <= APOTHEM && Math.abs(y) <= APOTHEM && Math.abs(x) + Math.abs(y) <= APOTHEM * Math.SQRT2;
const inBar = (x, y) => Math.abs(x) <= 0.56 && Math.abs(y) <= 0.17;

function render(size, [r, g, b]) {
  const pixels = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let covered = 0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const x = ((px + (sx + 0.5) / SUPERSAMPLE) / size) * 2 - 1;
          const y = ((py + (sy + 0.5) / SUPERSAMPLE) / size) * 2 - 1;
          if (!inOctagon(x, y)) continue;
          covered++;
          const [cr, cg, cb] = inBar(x, y) ? [255, 255, 255] : [r, g, b];
          sr += cr;
          sg += cg;
          sb += cb;
        }
      }
      const i = (py * size + px) * 4;
      if (covered) {
        pixels[i] = Math.round(sr / covered);
        pixels[i + 1] = Math.round(sg / covered);
        pixels[i + 2] = Math.round(sb / covered);
        pixels[i + 3] = Math.round((covered / samples) * 255);
      }
    }
  }
  return encodePng(size, pixels);
}

mkdirSync(OUT, { recursive: true });
for (const [name, { color, sizes }] of Object.entries(VARIANTS)) {
  for (const size of sizes) {
    writeFileSync(join(OUT, `${name}-${size}.png`), render(size, color));
    console.log(`icons/${name}-${size}.png`);
  }
}
