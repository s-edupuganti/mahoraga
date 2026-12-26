// Makes every icon file from resources/icon.svg. Run it on a Mac after changing
// that file, then commit the results: node apps/desktop/scripts/build-icons.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const resources = fileURLToPath(new URL("../resources/", import.meta.url));
const website = fileURLToPath(new URL("../../website/public/", import.meta.url));
const source = path.join(resources, "icon.svg");
const svg = readFileSync(source);

const render = (size) => sharp(svg, { density: 288 }).resize(size, size).png();

copyFileSync(source, path.join(website, "icon.svg"));
await render(512).toFile(path.join(resources, "icon.png"));

// iOS rounds the corners itself and shows transparent ones as black.
await render(180)
  .flatten({ background: "#09090b" })
  .toFile(path.join(website, "apple-touch-icon.png"));

// macOS icons keep a clear margin: the artwork fills 824 of 1024 pixels.
const temporary = mkdtempSync(path.join(tmpdir(), "mahoraga-icon-"));
try {
  const iconset = path.join(temporary, "icon.iconset");
  mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = size * scale;
      const artwork = Math.round((pixels * 824) / 1024 / 2) * 2;
      const margin = (pixels - artwork) / 2;
      await render(artwork)
        .extend({
          top: margin,
          bottom: margin,
          left: margin,
          right: margin,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .toFile(path.join(iconset, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`));
    }
  }
  execFileSync("iconutil", ["-c", "icns", "-o", path.join(resources, "icon.icns"), iconset]);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
