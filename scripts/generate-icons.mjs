import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(__dirname, '..');

const svgPath = path.join(projectRoot, 'app', 'icon.svg');
const iconPngPath = path.join(projectRoot, 'app', 'icon.png');
const applePngPath = path.join(projectRoot, 'app', 'apple-icon.png');
const faviconPath = path.join(projectRoot, 'app', 'favicon.ico');

// Function to create a simple ICO file from PNG buffers
function createIcoFile(pngBuffers) {
  // ICO file format:
  // 0-1: Reserved (0x00 0x00)
  // 2-3: Type (1 for ICO)
  // 4-5: Number of images
  // Then for each image (16 bytes each):
  //   0: Width (0 = 256)
  //   1: Height (0 = 256)
  //   2: Color count (0 for no palette)
  //   3: Reserved
  //   4-5: Color planes (1)
  //   6-7: Bits per pixel
  //   8-11: Size of image data
  //   12-15: Offset to image data

  const numImages = pngBuffers.length;

  // Calculate header size (6 bytes) + directory entries (16 bytes per image)
  const headerSize = 6 + (numImages * 16);

  // Create header
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);        // Reserved
  header.writeUInt16LE(1, 2);        // ICO type
  header.writeUInt16LE(numImages, 4); // Number of images

  // Create directory entries and calculate offsets
  const directoryEntries = [];
  let currentOffset = headerSize;

  for (let i = 0; i < numImages; i++) {
    const pngData = pngBuffers[i];
    const entry = Buffer.alloc(16);

    // Get image dimensions from PNG
    // PNG format: bytes 16-24 contain IHDR chunk with width and height
    const width = pngData.readUInt32BE(16);
    const height = pngData.readUInt32BE(20);

    entry.writeUInt8(width === 256 ? 0 : width, 0);     // Width
    entry.writeUInt8(height === 256 ? 0 : height, 1);   // Height
    entry.writeUInt8(0, 2);                              // Color count
    entry.writeUInt8(0, 3);                              // Reserved
    entry.writeUInt16LE(1, 4);                           // Color planes
    entry.writeUInt16LE(32, 6);                          // Bits per pixel
    entry.writeUInt32LE(pngData.length, 8);             // Size
    entry.writeUInt32LE(currentOffset, 12);             // Offset

    directoryEntries.push(entry);
    currentOffset += pngData.length;
  }

  // Combine header, directory, and image data
  const buffers = [header, ...directoryEntries, ...pngBuffers];
  return Buffer.concat(buffers);
}

async function generateIcons() {
  try {
    // Read the SVG file
    const svgData = fs.readFileSync(svgPath);

    console.log('Generating app/icon.png (512x512)...');
    await sharp(svgData)
      .png()
      .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .toFile(iconPngPath);
    console.log('✓ app/icon.png generated');

    console.log('Generating app/apple-icon.png (180x180)...');
    await sharp(svgData)
      .png()
      .resize(180, 180, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .toFile(applePngPath);
    console.log('✓ app/apple-icon.png generated');

    // Generate favicon.ico with multiple sizes (16, 32, 48)
    console.log('Generating app/favicon.ico (16, 32, 48)...');

    const sizes = [16, 32, 48];
    const buffers = [];

    for (const size of sizes) {
      const buffer = await sharp(svgData)
        .png()
        .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .toBuffer();
      buffers.push(buffer);
    }

    // Create a proper ICO file from the PNG buffers
    const icoData = createIcoFile(buffers);
    fs.writeFileSync(faviconPath, icoData);

    console.log('✓ app/favicon.ico generated');
    console.log('\nAll icons generated successfully!');
  } catch (error) {
    console.error('Error generating icons:', error);
    process.exit(1);
  }
}

generateIcons();
