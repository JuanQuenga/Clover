import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(path.join(root, "packages/extension/package.json"));
const sharp = require("sharp");
const check = process.argv.includes("--check");
const source = path.join(root, "assets/brand");

if (process.argv.includes("--render-native")) {
  if (check) throw new Error("Use --render-native separately from --check.");
  execFileSync(
    "/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool",
    [path.join(source, "donut.icon"), "--export-image", "--output-file", path.join(source, "donut-app-icon.png"),
      "--platform", "iOS", "--rendition", "Default", "--width", "1024", "--height", "1024", "--scale", "1", "--design-generation", "27"],
    { stdio: "inherit" },
  );
}

const mark = await fs.readFile(path.join(source, "donut.svg"), "utf8");
const content = mark.match(/<svg\b[^>]*>([\s\S]*)<\/svg>\s*$/)?.[1];
if (!content) throw new Error("Expected a standalone Clover SVG.");
const whiteContent = content.replaceAll("#34C759", "#FFFFFF");
const appSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 128 128" fill="none" role="img" aria-label="Clover">\n  <rect width="128" height="128" rx="28" fill="#34C759"/>\n  <g transform="translate(8.32 8.32) scale(0.87)">${whiteContent}</g>\n</svg>\n`;
const outputs = new Map();
const add = (name, value) => outputs.set(name, Buffer.isBuffer(value) ? value : Buffer.from(value));
const nativePng = await fs.readFile(path.join(source, "donut-app-icon.png"));
const markBuffer = Buffer.from(mark);

add("apps/web/public/favicon.svg", mark);
add("apps/web/public/app-icon.svg", appSvg);
for (const name of [
  "apps/web/public/brand/clover.svg",
  "packages/extension/public/assets/icons/logo-hd.svg",
  "apps/mobile/ios/Volt/Images.xcassets/VoltLogo.imageset/logo-hd.svg",
]) add(name, mark);

for (const size of [16, 32, 48, 128, 1024]) {
  add(`packages/extension/public/assets/icons/logo-${size}.png`, await sharp(markBuffer).resize(size, size).png().toBuffer());
}
add("packages/extension/public/assets/icons/logo.png", await sharp(markBuffer).resize(100, 100).png().toBuffer());
const webpMark = await sharp(markBuffer).resize(100, 100).webp({ lossless: true }).toBuffer();
add("packages/extension/public/assets/icons/volt.webp", webpMark);
add("apps/web/public/assets/volt.webp", webpMark);
for (const size of [192, 512]) {
  add(`apps/web/public/app-icon-${size}.png`, await sharp(nativePng).resize(size, size).png().toBuffer());
}
const opaque = await sharp(nativePng).flatten({ background: "#34C759" }).png().toBuffer();
for (const name of [
  "apps/mobile/ios/Volt/Images.xcassets/AppIcon.appiconset/App-Icon-1024x1024@1x.png",
  "apps/mobile/ios/VoltClip/ClipAssets.xcassets/AppIcon.appiconset/App-Icon-1024x1024@1x.png",
  "assets/shopify-app-store/volt-resale-icon.png",
]) add(name, opaque);

const nativeSource = "assets/brand/donut.icon";
const nativeDestination = "apps/mobile/ios/Volt/volt.icon";
const walk = async (dir) => {
  const files = [];
  for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
    const name = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await walk(name));
    else files.push(name);
  }
  return files;
};
const nativeFiles = await walk(nativeSource);
const expectedNativeDestinations = new Set();
for (const name of nativeFiles) {
  const dest = name.replace(nativeSource, nativeDestination);
  expectedNativeDestinations.add(dest);
  add(dest, await fs.readFile(path.join(root, name)));
}

let stale = 0;
for (const [name, expected] of outputs) {
  const target = path.join(root, name);
  if (check) {
    const actual = await fs.readFile(target).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!actual?.equals(expected)) {
      console.error(`Out of date: ${name}`);
      stale += 1;
    }
  } else {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, expected);
  }
}

for (const existing of await walk(nativeDestination)) {
  if (!expectedNativeDestinations.has(existing)) {
    if (check) {
      console.error(`Legacy native icon file still exists: ${existing}`);
      stale += 1;
    } else {
      await fs.rm(path.join(root, existing), { force: true });
    }
  }
}
if (stale) process.exitCode = 1;
else console.log(`${check ? "Verified" : "Generated"} ${outputs.size} Clover brand assets.`);
