#!/usr/bin/env node
// Rasterises the two tiny, hand-drawn SVGs plus the full mark into `favicon.ico`, `icon.png`
// and `apple-icon.png`. The 16px and 32px ICO frames come from `app/icon-16.svg` and
// `app/icon-32.svg` directly: those two SVGs are only integer-aligned rectangles, so they are
// rasterised here by painting rects onto a pixel grid, with no image library involved. The
// 48px frame, `icon.png` (512px) and `apple-icon.png` (180px) are real vector renders of
// `app/icon.svg`, which has curves and rotations a rect-painter cannot handle, so those three
// go through `sharp`.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import sharp from "sharp";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const APP_DIR = path.join(ROOT, "app");

/** Parses the `<rect .../>` elements of one of the hand-drawn pixel SVGs, in document order. */
function parseRects(svg) {
  const rects = [];
  for (const match of svg.matchAll(/<rect\b([^>]*)\/>/g)) {
    const attrs = Object.fromEntries(
      [...match[1].matchAll(/([a-z-]+)="([^"]*)"/g)].map(([, name, value]) => [
        name,
        value,
      ]),
    );
    rects.push({
      x: Number(attrs.x ?? 0),
      y: Number(attrs.y ?? 0),
      width: Number(attrs.width),
      height: Number(attrs.height),
      fill: attrs.fill,
    });
  }
  return rects;
}

function hexToRgb(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** Paints a pixel SVG's rects, in order, onto an RGBA buffer. Later rects paint over earlier
 * ones, exactly as an SVG renderer would composite them. */
function rasterisePixelSvg(svg, size) {
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (const rect of parseRects(svg)) {
    const [r, g, b] = hexToRgb(rect.fill);
    for (let row = rect.y; row < rect.y + rect.height; row++) {
      for (let col = rect.x; col < rect.x + rect.width; col++) {
        const offset = (row * size + col) * 4;
        pixels[offset] = r;
        pixels[offset + 1] = g;
        pixels[offset + 2] = b;
        pixels[offset + 3] = 255;
      }
    }
  }
  return pixels;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([length, typed, crc]);
}

/** A minimal, filter-free, non-interlaced 8-bit RGBA PNG encoder. Good enough for the flat,
 * exactly-known pixels the pixel SVGs produce; `sharp` handles everything else. */
function encodePng(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let row = 0; row < size; row++) {
    const rowStart = row * (1 + size * 4);
    raw[rowStart] = 0; // filter: none
    Buffer.from(pixels.buffer, row * size * 4, size * 4).copy(
      raw,
      rowStart + 1,
    );
  }
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Assembles a `.ico` whose frames are themselves PNGs, in the order given — the format every
 * modern browser and Windows version reads for icons this small. */
function assembleIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);

  const entries = [];
  const images = [];
  let offset = 6 + frames.length * 16;
  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = frame.size; // width (frames here are all < 256px)
    entry[1] = frame.size; // height
    entry[2] = 0; // color palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(frame.png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += frame.png.length;
    entries.push(entry);
    images.push(frame.png);
  }

  return Buffer.concat([header, ...entries, ...images]);
}

async function main() {
  const [icon16Svg, icon32Svg, iconSvg] = await Promise.all([
    readFile(path.join(APP_DIR, "icon-16.svg"), "utf8"),
    readFile(path.join(APP_DIR, "icon-32.svg"), "utf8"),
    readFile(path.join(APP_DIR, "icon.svg")),
  ]);

  const png16 = encodePng(16, rasterisePixelSvg(icon16Svg, 16));
  const png32 = encodePng(32, rasterisePixelSvg(icon32Svg, 32));
  const png48 = await sharp(iconSvg, { density: 96 })
    .resize(48, 48)
    .png()
    .toBuffer();

  const favicon = assembleIco([
    { size: 16, png: png16 },
    { size: 32, png: png32 },
    { size: 48, png: png48 },
  ]);
  await writeFile(path.join(APP_DIR, "favicon.ico"), favicon);
  console.log("wrote app/favicon.ico");

  const icon512 = await sharp(iconSvg, { density: 96 })
    .resize(512, 512)
    .png()
    .toBuffer();
  await writeFile(path.join(APP_DIR, "icon.png"), icon512);
  console.log("wrote app/icon.png");

  const appleIcon180 = await sharp(iconSvg, { density: 96 })
    .resize(180, 180)
    .png()
    .toBuffer();
  await writeFile(path.join(APP_DIR, "apple-icon.png"), appleIcon180);
  console.log("wrote app/apple-icon.png");
}

main();
