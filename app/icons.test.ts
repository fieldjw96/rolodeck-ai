import { readFile } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

import { describe, expect, it } from "vitest";

const APP_DIR = path.join(process.cwd(), "app");

/**
 * Ticket #454's Notes, verbatim. The only two files this repo may not edit, re-trace or
 * "improve" — this is what pins them there, byte for byte.
 */
const ICON_16_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" shape-rendering="crispEdges">
  <rect width="16" height="16" fill="#3046D5"/>
  <rect x="1" y="1" width="1" height="14" fill="#FFD35C"/>
  <rect x="14" y="1" width="1" height="14" fill="#BDD1FF"/>
  <rect x="2" y="1" width="12" height="14" fill="#1B1A33"/>
  <rect x="3" y="2" width="10" height="12" fill="#FFF8EB"/>
  <rect x="5" y="4" width="2" height="8" fill="#1B1A33"/>
  <rect x="7" y="4" width="4" height="1" fill="#1B1A33"/>
  <rect x="9" y="5" width="2" height="2" fill="#1B1A33"/>
  <rect x="7" y="7" width="4" height="1" fill="#1B1A33"/>
  <rect x="7" y="8" width="2" height="1" fill="#1B1A33"/>
  <rect x="8" y="9" width="2" height="1" fill="#1B1A33"/>
  <rect x="9" y="10" width="2" height="2" fill="#1B1A33"/>
</svg>
`;

const ICON_32_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" shape-rendering="crispEdges">
  <rect width="32" height="32" fill="#3046D5"/>
  <rect x="2" y="2" width="2" height="28" fill="#FFD35C"/>
  <rect x="28" y="2" width="2" height="28" fill="#BDD1FF"/>
  <rect x="4" y="2" width="24" height="28" fill="#1B1A33"/>
  <rect x="6" y="4" width="20" height="24" fill="#FFF8EB"/>
  <rect x="10" y="8" width="4" height="16" fill="#1B1A33"/>
  <rect x="14" y="8" width="8" height="2" fill="#1B1A33"/>
  <rect x="18" y="10" width="4" height="4" fill="#1B1A33"/>
  <rect x="14" y="14" width="8" height="2" fill="#1B1A33"/>
  <rect x="14" y="16" width="4" height="2" fill="#1B1A33"/>
  <rect x="16" y="18" width="4" height="2" fill="#1B1A33"/>
  <rect x="18" y="20" width="4" height="4" fill="#1B1A33"/>
</svg>
`;

const COBALT: Rgb = [0x30, 0x46, 0xd5];
const CREAM: Rgb = [0xff, 0xf8, 0xeb];
const BUTTER: Rgb = [0xff, 0xd3, 0x5c];
const SKY: Rgb = [0xbd, 0xd1, 0xff];

type Rgb = [number, number, number];

/** Reads a pixel SVG's `<rect>` elements in document order: no image library, just regex and
 * arithmetic, since both committed sources are only ever integer-aligned rectangles. */
function rasterisePixelSvg(svg: string, size: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (const match of svg.matchAll(/<rect\b([^>]*)\/>/g)) {
    const attrs = Object.fromEntries(
      [...match[1]!.matchAll(/([a-z-]+)="([^"]*)"/g)].map(([, name, value]) => [
        name!,
        value!,
      ]),
    );
    const x = Number(attrs.x ?? 0);
    const y = Number(attrs.y ?? 0);
    const width = Number(attrs.width);
    const height = Number(attrs.height);
    const [r, g, b] = hexToRgb(attrs.fill!);
    for (let row = y; row < y + height; row++) {
      for (let col = x; col < x + width; col++) {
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

function hexToRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

interface DecodedImage {
  width: number;
  height: number;
  /** RGBA, row-major, 4 bytes per pixel. */
  pixels: Uint8ClampedArray;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** A general-enough PNG decoder for what this repo's own icons ever produce: 8-bit, RGB or
 * RGBA, non-interlaced, any of the five standard filter types. Built on `zlib.inflateSync`
 * alone, so decoding never reaches for an image library either. */
function decodePng(buffer: Buffer): DecodedImage {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buffer.subarray(0, 8).equals(signature)) {
    throw new Error("not a PNG");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data.readUInt8(8);
      colorType = data.readUInt8(9);
      interlace = data.readUInt8(12);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    }

    offset += 12 + length;
    if (type === "IEND") break;
  }

  if (
    bitDepth !== 8 ||
    interlace !== 0 ||
    (colorType !== 2 && colorType !== 6)
  ) {
    throw new Error(
      `unsupported PNG: bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`,
    );
  }

  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const pixels = new Uint8ClampedArray(width * height * 4);
  let prevRow = new Uint8ClampedArray(stride);

  for (let row = 0; row < height; row++) {
    const rowStart = row * (1 + stride);
    const filterType = raw[rowStart]!;
    const currentRow = new Uint8ClampedArray(stride);

    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i]!;
      const a = i >= channels ? currentRow[i - channels]! : 0;
      const b = prevRow[i]!;
      const c = i >= channels ? prevRow[i - channels]! : 0;

      let value: number;
      switch (filterType) {
        case 0:
          value = x;
          break;
        case 1:
          value = x + a;
          break;
        case 2:
          value = x + b;
          break;
        case 3:
          value = x + Math.floor((a + b) / 2);
          break;
        case 4:
          value = x + paeth(a, b, c);
          break;
        default:
          throw new Error(`unsupported filter type ${filterType}`);
      }
      currentRow[i] = value & 0xff;
    }

    for (let col = 0; col < width; col++) {
      const srcOffset = col * channels;
      const dstOffset = (row * width + col) * 4;
      pixels[dstOffset] = currentRow[srcOffset]!;
      pixels[dstOffset + 1] = currentRow[srcOffset + 1]!;
      pixels[dstOffset + 2] = currentRow[srcOffset + 2]!;
      pixels[dstOffset + 3] = channels === 4 ? currentRow[srcOffset + 3]! : 255;
    }

    prevRow = currentRow;
  }

  return { width, height, pixels };
}

interface IcoFrame {
  width: number;
  height: number;
  image: DecodedImage;
}

function decodeIco(buffer: Buffer): IcoFrame[] {
  expect(buffer.readUInt16LE(0)).toBe(0); // reserved
  expect(buffer.readUInt16LE(2)).toBe(1); // type: icon
  const count = buffer.readUInt16LE(4);

  const frames: IcoFrame[] = [];
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    const rawWidth = buffer.readUInt8(entryOffset);
    const rawHeight = buffer.readUInt8(entryOffset + 1);
    const size = buffer.readUInt32LE(entryOffset + 8);
    const imageOffset = buffer.readUInt32LE(entryOffset + 12);
    const image = decodePng(buffer.subarray(imageOffset, imageOffset + size));
    frames.push({
      width: rawWidth === 0 ? 256 : rawWidth,
      height: rawHeight === 0 ? 256 : rawHeight,
      image,
    });
  }
  return frames;
}

function pixelAt(image: DecodedImage, x: number, y: number): Rgb {
  const offset = (y * image.width + x) * 4;
  return [
    image.pixels[offset]!,
    image.pixels[offset + 1]!,
    image.pixels[offset + 2]!,
  ];
}

function containsColor(image: DecodedImage, color: Rgb): boolean {
  for (let i = 0; i < image.pixels.length; i += 4) {
    if (
      image.pixels[i] === color[0] &&
      image.pixels[i + 1] === color[1] &&
      image.pixels[i + 2] === color[2]
    ) {
      return true;
    }
  }
  return false;
}

function imagesEqual(a: DecodedImage, b: DecodedImage): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    Buffer.from(a.pixels).equals(Buffer.from(b.pixels))
  );
}

describe("the committed 16px and 32px sources", () => {
  it("are exactly what Ticket #454's Notes gave, untraced and unimproved", async () => {
    const [icon16, icon32] = await Promise.all([
      readFile(path.join(APP_DIR, "icon-16.svg"), "utf8"),
      readFile(path.join(APP_DIR, "icon-32.svg"), "utf8"),
    ]);

    expect(icon16).toBe(ICON_16_SVG);
    expect(icon32).toBe(ICON_32_SVG);
  });
});

describe("app/favicon.ico", () => {
  it("holds exactly three frames, at 16, 32 and 48px", async () => {
    const ico = await readFile(path.join(APP_DIR, "favicon.ico"));
    const frames = decodeIco(ico);

    expect(frames.map((frame) => frame.width)).toEqual([16, 32, 48]);
    expect(frames.map((frame) => frame.height)).toEqual([16, 32, 48]);
  });

  it("takes its 16px frame from icon-16.svg, pixel for pixel — not a downsample", async () => {
    const ico = await readFile(path.join(APP_DIR, "favicon.ico"));
    const frames = decodeIco(ico);
    const frame16 = frames.find((frame) => frame.width === 16)!;

    const expected: DecodedImage = {
      width: 16,
      height: 16,
      pixels: rasterisePixelSvg(ICON_16_SVG, 16),
    };

    expect(imagesEqual(frame16.image, expected)).toBe(true);
  });

  it("takes its 32px frame from icon-32.svg, pixel for pixel — not a downsample", async () => {
    const ico = await readFile(path.join(APP_DIR, "favicon.ico"));
    const frames = decodeIco(ico);
    const frame32 = frames.find((frame) => frame.width === 32)!;

    const expected: DecodedImage = {
      width: 32,
      height: 32,
      pixels: rasterisePixelSvg(ICON_32_SVG, 32),
    };

    expect(imagesEqual(frame32.image, expected)).toBe(true);
  });

  it("draws the stacked-cards mark at 48px, not the old Vercel triangle", async () => {
    const ico = await readFile(path.join(APP_DIR, "favicon.ico"));
    const frames = decodeIco(ico);
    const frame48 = frames.find((frame) => frame.width === 48)!;

    expect(pixelAt(frame48.image, 0, 0)).toEqual(COBALT);
    expect(containsColor(frame48.image, CREAM)).toBe(true);
  });
});

describe("app/icon.png and app/apple-icon.png", () => {
  it("is 512x512 and carries all four mark colours", async () => {
    const buffer = await readFile(path.join(APP_DIR, "icon.png"));
    const image = decodePng(buffer);

    expect(image.width).toBe(512);
    expect(image.height).toBe(512);
    expect(containsColor(image, COBALT)).toBe(true);
    expect(containsColor(image, CREAM)).toBe(true);
    expect(containsColor(image, BUTTER)).toBe(true);
    expect(containsColor(image, SKY)).toBe(true);
  });

  it("is 180x180 and carries all four mark colours", async () => {
    const buffer = await readFile(path.join(APP_DIR, "apple-icon.png"));
    const image = decodePng(buffer);

    expect(image.width).toBe(180);
    expect(image.height).toBe(180);
    expect(containsColor(image, COBALT)).toBe(true);
    expect(containsColor(image, CREAM)).toBe(true);
    expect(containsColor(image, BUTTER)).toBe(true);
    expect(containsColor(image, SKY)).toBe(true);
  });
});

describe("the icon pipeline", () => {
  it("has exactly one generator, and the smudge-prone second one from #450 is gone", async () => {
    await expect(
      readFile(path.join(process.cwd(), "scripts", "create-icons.mjs")),
    ).rejects.toThrow();
  });
});
