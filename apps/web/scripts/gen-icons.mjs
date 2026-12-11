// Generates the web app manifest / apple-touch icons in public/icons/ from
// public/favicon.svg. Dependency-free on purpose: the logo is flat polygons
// (M/L/Z paths only), so a tiny scanline rasterizer + Node's zlib PNG writer
// covers it. Re-run after the logo changes:
//
//   node apps/web/scripts/gen-icons.mjs
//
// The output PNGs are committed; nothing runs this at build time.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const publicDir = path.resolve(here, "../public");
const svg = readFileSync(path.join(publicDir, "favicon.svg"), "utf8");

const [vx, vy, vw, vh] = /viewBox="([^"]+)"/.exec(svg)[1].split(/\s+/).map(Number);
const shapes = [...svg.matchAll(/<path fill="(#[0-9a-f]{6})"[^>]*\sd="([^"]+)"/gi)].map(([, fill, d]) => {
  const polys = [];
  let cur = null;
  for (const [, cmd, args] of d.matchAll(/([MLZ])([^MLZ]*)/gi)) {
    const n = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (cmd.toUpperCase() === "M") polys.push((cur = [[n[0], n[1]]]));
    else if (cmd.toUpperCase() === "L") for (let i = 0; i < n.length; i += 2) cur.push([n[i], n[i + 1]]);
  }
  const rgb = [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16));
  return { rgb, polys };
});

// Background: the boot splash's night-sky gradient (index.html #hk-splash).
const TOP = [0x1f, 0x25, 0x33];
const BOTTOM = [0x0b, 0x0c, 0x10];
const GLOW = [143, 224, 245];
const RIM = [223, 247, 255];

function render(size, logoFraction) {
  const px = new Float64Array(size * size * 3);
  for (let y = 0; y < size; y++) {
    const t = y / (size - 1);
    for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) px[(y * size + x) * 3 + c] = TOP[c] + (BOTTOM[c] - TOP[c]) * t;
  }
  const scale = (size * logoFraction) / Math.max(vw, vh);
  const ox = (size - vw * scale) / 2 - vx * scale;
  const oy = (size - vh * scale) / 2 - vy * scale;
  const SS = 4; // supersamples per axis

  const covers = shapes.map(({ polys }) => coverage(polys));
  // The splash's halo (drop-shadow 0 0 22px + a 1.5px light rim), so the navy
  // headband reads against the night sky instead of sinking into it.
  const mask = new Float64Array(size * size);
  for (const c of covers) for (let i = 0; i < mask.length; i++) mask[i] = Math.min(1, mask[i] + c[i]);
  const glow = blur(mask, size, Math.max(2, Math.round(size * 0.035)));
  const rim = blur(mask, size, Math.max(1, Math.round(size * 0.006)));
  for (let i = 0; i < size * size; i++) {
    const g = Math.min(1, glow[i] * 0.9);
    const r = Math.min(1, rim[i] * 2) * 0.85;
    for (let c = 0; c < 3; c++) {
      px[i * 3 + c] = px[i * 3 + c] * (1 - g * 0.45) + GLOW[c] * g * 0.45;
      px[i * 3 + c] = px[i * 3 + c] * (1 - r) + RIM[c] * r;
    }
  }
  shapes.forEach(({ rgb }, s) => {
    const cover = covers[s];
    for (let i = 0; i < size * size; i++) {
      const a = Math.min(1, cover[i]);
      if (a > 0) for (let c = 0; c < 3; c++) px[i * 3 + c] = px[i * 3 + c] * (1 - a) + rgb[c] * a;
    }
  });
  return px;

  function coverage(polys) {
    const cover = new Float64Array(size * size);
    const edges = [];
    for (const poly of polys) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        edges.push([a[0] * scale + ox, a[1] * scale + oy, b[0] * scale + ox, b[1] * scale + oy]);
      }
    }
    for (let sy = 0; sy < size * SS; sy++) {
      const y = (sy + 0.5) / SS;
      const xs = [];
      for (const [x0, y0, x1, y1] of edges) {
        if (y0 <= y !== y1 <= y) xs.push(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
      }
      xs.sort((p, q) => p - q);
      const row = Math.floor(sy / SS) * size;
      for (let i = 0; i + 1 < xs.length; i += 2) {
        // even-odd spans, accumulated at 1/SS horizontal resolution
        const a = Math.max(0, Math.round(xs[i] * SS));
        const b = Math.min(size * SS, Math.round(xs[i + 1] * SS));
        for (let sx = a; sx < b; sx++) cover[row + Math.floor(sx / SS)] += 1 / (SS * SS);
      }
    }
    return cover;
  }
}

/** Three box-blur passes ≈ gaussian. */
function blur(src, size, r) {
  let a = Float64Array.from(src);
  for (let pass = 0; pass < 3; pass++) {
    const h = new Float64Array(a.length);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += a[y * size + Math.min(size - 1, Math.max(0, x + k))];
        h[y * size + x] = sum / (2 * r + 1);
      }
    }
    const v = new Float64Array(a.length);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += h[Math.min(size - 1, Math.max(0, y + k)) * size + x];
        v[y * size + x] = sum / (2 * r + 1);
      }
    }
    a = v;
  }
  return a;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function png(size, px) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // filter: none
    for (let x = 0; x < size * 3; x++) raw[y * (size * 3 + 1) + 1 + x] = Math.round(px[y * size * 3 + x]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB — opaque on purpose: iOS paints transparent touch-icon pixels black
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const outDir = path.join(publicDir, "icons");
mkdirSync(outDir, { recursive: true });
const targets = [
  ["icon-192.png", 192, 0.74],
  ["icon-512.png", 512, 0.74],
  // maskable: launchers crop to a circle/squircle — keep the cat inside the 80% safe zone
  ["icon-maskable-512.png", 512, 0.58],
  ["apple-touch-icon.png", 180, 0.74],
];
for (const [name, size, frac] of targets) {
  writeFileSync(path.join(outDir, name), png(size, render(size, frac)));
  console.log(`wrote public/icons/${name}`);
}
