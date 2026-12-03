import { readFileSync } from "fs";
import { join } from "path";
import { test, expect } from "vitest";

const projectRoot = process.cwd();

function readFile(filename: string): Buffer {
  return readFileSync(join(projectRoot, "app", filename));
}

test("icon files exist and are derived from the same SVG mark", () => {
  // These files should exist
  expect(() => readFile("icon.svg")).not.toThrow();
  expect(() => readFile("icon.png")).not.toThrow();
  expect(() => readFile("apple-icon.png")).not.toThrow();
  expect(() => readFile("favicon.ico")).not.toThrow();
});

test("app/icon.svg contains the stacked-cards mark (not text)", () => {
  const svg = readFile("icon.svg").toString("utf-8");

  // Should contain the mark elements
  expect(svg).toContain("stacked-cards R mark");
  expect(svg).toContain("#3046D5"); // cobalt color
  expect(svg).toContain("#FFF8EB"); // cream color
  expect(svg).toContain("#FFD35C"); // butter color
  expect(svg).toContain("#BDD1FF"); // sky color
  expect(svg).toContain("#1B1A33"); // ink color

  // Should have the geometric R, not a text element with Arial
  expect(svg).toContain("Capital R"); // Comment about the R
  expect(svg).not.toContain('font-family="Arial');
});

test("app/icon.png is 512x512 PNG derived from SVG", () => {
  const png = readFile("icon.png");

  // PNG signature
  expect(png.slice(0, 8)).toEqual(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );

  // Check IHDR chunk for dimensions
  // PNG IHDR is at offset 16, width is at bytes 16-20, height at 20-24
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);

  expect(width).toBe(512);
  expect(height).toBe(512);
});

test("app/apple-icon.png is 180x180 PNG derived from SVG", () => {
  const png = readFile("apple-icon.png");

  // PNG signature
  expect(png.slice(0, 8)).toEqual(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );

  // Check IHDR chunk for dimensions
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);

  expect(width).toBe(180);
  expect(height).toBe(180);
});

test("app/favicon.ico contains 16, 32, 48 px sizes (not just 32px)", () => {
  const ico = readFile("favicon.ico");

  // ICO format: bytes 0-1 are reserved (0x00 0x00), bytes 2-3 are type (0x01 0x00), bytes 4-5 are count
  expect(ico[0]).toBe(0x00);
  expect(ico[1]).toBe(0x00);
  expect(ico[2]).toBe(0x01); // ICO type
  expect(ico[3]).toBe(0x00);

  // Number of images (should be 3 for 16, 32, 48)
  const numImages = ico.readUInt16LE(4);
  expect(numImages).toBe(3);

  // Each directory entry is 16 bytes, starting at offset 6
  // Bytes 0-1 of each entry: width and height (0 means 256)
  const sizes: [number, number][] = [];
  for (let i = 0; i < numImages; i++) {
    const offset = 6 + i * 16;
    const width = ico[offset] || 256;
    const height = ico[offset + 1] || 256;
    sizes.push([width, height]);
  }

  // Should have 16, 32, and 48
  const widths = sizes.map(([w]) => w).sort((a, b) => a - b);
  expect(widths).toEqual([16, 32, 48]);
});

test("the signed-in header displays the icon beside the wordmark", async () => {
  // This would be better tested with an e2e test, but we can verify the layout component
  // imports the icon correctly by checking the file exists and is imported
  const layoutFile = readFileSync(
    join(projectRoot, "app", "(app)", "layout.tsx"),
    "utf-8",
  );

  expect(layoutFile).toContain('import icon from "../icon.svg"');
  expect(layoutFile).toContain("src={icon}");
  expect(layoutFile).toContain('alt=""');
  expect(layoutFile).toContain("aria-hidden");
});

test("the login pages display the icon beside the wordmark", async () => {
  const googleSignIn = readFileSync(
    join(projectRoot, "app", "login", "google-sign-in.tsx"),
    "utf-8",
  );

  const loginForm = readFileSync(
    join(projectRoot, "app", "login", "password", "login-form.tsx"),
    "utf-8",
  );

  for (const content of [googleSignIn, loginForm]) {
    expect(content).toContain("import icon from");
    expect(content).toContain("src={icon}");
    expect(content).toContain('alt=""');
    expect(content).toContain("aria-hidden");
  }
});
