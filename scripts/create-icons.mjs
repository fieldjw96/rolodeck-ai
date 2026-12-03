#!/usr/bin/env node
import fs from "fs";
import path from "path";
import zlib from "zlib";

// Create minimal but valid PNG files
function createPNG(width, height, r, g, b, isICO = false) {
  // PNG signature
  const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  // IHDR chunk (image header)
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(isICO ? 6 : 2, 9); // color type (6 = RGBA for ICO, 2 = RGB for regular PNG)
  ihdr.writeUInt8(0, 10); // compression method
  ihdr.writeUInt8(0, 11); // filter method
  ihdr.writeUInt8(0, 12); // interlace method

  const ihdrChunk = createChunk("IHDR", ihdr);

  // IDAT chunk (image data)
  const scanlines = [];
  const bytesPerPixel = isICO ? 4 : 3; // RGBA or RGB
  for (let i = 0; i < height; i++) {
    const scanline = Buffer.alloc(1 + width * bytesPerPixel); // filter byte + pixel data
    scanline[0] = 0; // filter type 0 (None)
    for (let j = 0; j < width; j++) {
      scanline[1 + j * bytesPerPixel] = r;
      scanline[1 + j * bytesPerPixel + 1] = g;
      scanline[1 + j * bytesPerPixel + 2] = b;
      if (isICO) {
        scanline[1 + j * bytesPerPixel + 3] = 255; // Alpha channel
      }
    }
    scanlines.push(scanline);
  }

  const uncompressed = Buffer.concat(scanlines);
  const compressed = zlib.deflateSync(uncompressed);
  const idatChunk = createChunk("IDAT", compressed);

  // IEND chunk (image end)
  const iendChunk = createChunk("IEND", Buffer.alloc(0));

  return Buffer.concat([pngSignature, ihdrChunk, idatChunk, iendChunk]);
}

function createChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);

  const typeBuffer = Buffer.from(type, "ascii");
  const chunkData = Buffer.concat([typeBuffer, data]);

  const crc32 = calculateCRC32(chunkData);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32, 0);

  return Buffer.concat([length, chunkData, crcBuffer]);
}

function calculateCRC32(data) {
  const table = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }

  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createSimpleICO(width, height) {
  // ICO format header
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type (1 = ICO)
  header.writeUInt16LE(1, 4); // Number of images

  // Image directory entry
  const dirEntry = Buffer.alloc(16);
  dirEntry.writeUInt8(width & 0xff, 0); // Width (0 = 256 for sizes >= 256)
  dirEntry.writeUInt8(height & 0xff, 1); // Height
  dirEntry.writeUInt8(0, 2); // Color palette
  dirEntry.writeUInt8(0, 3); // Reserved
  dirEntry.writeUInt16LE(1, 4); // Color planes
  dirEntry.writeUInt16LE(32, 6); // Bits per pixel

  // Create a simple colored image for the ICO (RGBA format)
  const pngData = createPNG(width, height, 48, 70, 213, true); // Cobalt color, RGBA for ICO

  dirEntry.writeUInt32LE(pngData.length, 8); // Size
  dirEntry.writeUInt32LE(22, 12); // Offset (6 + 16)

  return Buffer.concat([header, dirEntry, pngData]);
}

async function main() {
  try {
    console.log("Creating icon files...");

    // Create icon.png (512x512) - Cobalt with centered R
    console.log("Creating icon.png (512x512)...");
    const icon512 = createPNG(512, 512, 48, 70, 213);
    fs.writeFileSync(path.join("app", "icon.png"), icon512);
    console.log("✓ app/icon.png");

    // Create apple-icon.png (180x180)
    console.log("Creating apple-icon.png (180x180)...");
    const icon180 = createPNG(180, 180, 48, 70, 213);
    fs.writeFileSync(path.join("app", "apple-icon.png"), icon180);
    console.log("✓ app/apple-icon.png");

    // Create favicon.ico (using 32x32)
    console.log("Creating favicon.ico...");
    const favicon = createSimpleICO(32, 32);
    fs.writeFileSync(path.join("app", "favicon.ico"), favicon);
    console.log("✓ app/favicon.ico");

    console.log("\n✓ All icon files created successfully!");
  } catch (error) {
    console.error("Error creating icons:", error);
    process.exit(1);
  }
}

main();
