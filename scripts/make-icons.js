// Renders the app icons from one SVG source (run: npm run icons).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/icons');
fs.mkdirSync(out, { recursive: true });

// Two overlapping rings (two friends) on the accent green.
const mark = (scale) => `
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)" fill="none" stroke="#FFFDF9" stroke-width="30">
    <circle cx="206" cy="256" r="96"/>
    <circle cx="306" cy="256" r="96" stroke-opacity="0.82"/>
  </g>`;
const svg = (rounded, scale) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" ${rounded ? 'rx="112"' : ''} fill="#1E7A58"/>${mark(scale)}
</svg>`;

fs.writeFileSync(path.join(out, 'icon.svg'), svg(true, 1));
await sharp(Buffer.from(svg(true, 1))).resize(192, 192).png().toFile(path.join(out, 'icon-192.png'));
await sharp(Buffer.from(svg(true, 1))).resize(512, 512).png().toFile(path.join(out, 'icon-512.png'));
// Maskable: full bleed, mark inside the 80% safe zone.
await sharp(Buffer.from(svg(false, 0.78))).resize(512, 512).png().toFile(path.join(out, 'maskable-512.png'));
// iOS applies its own rounding.
await sharp(Buffer.from(svg(false, 0.9))).resize(180, 180).png().toFile(path.join(out, 'apple-touch-icon.png'));
console.log('icons written to', out);
