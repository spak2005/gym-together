// Fetches the public Wikimedia Commons food photos used by
// test/live/vision-eval.js into runtime/test/vision-eval/ (git-ignored; the
// photos are not redistributed). Records licence and attribution in
// photos.json. Backs off politely when Commons rate-limits.
//   node scripts/fetch-eval-photos.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../runtime/test/vision-eval');
fs.mkdirSync(DIR, { recursive: true });
process.chdir(DIR);
const UA = { 'user-agent': 'gym-together-eval/0.1 (local build evaluation; contact: none; no redistribution)' };
const items = {
  banana: 'File:Banana-Single.jpg',
  apple: 'File:Honeycrisp-Apple.jpg',
  fried_egg: 'File:Fried Egg1.jpg',
  rice: 'File:Bowl of white rice 01.jpg',
  pizza: "File:Giorgio's Pizzeria Cheese Pizza Slice (36869909556).jpg",
  egg_fries: 'File:Fried egg surrounded by French fries on a white plate.jpg',
  spaghetti: 'File:Spaghetti bolognese at restaurant Persilja.jpg',
  chicken_zucchini: 'File:Chicken and Zucchini dinner.jpg',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function patient(url, kind) {
  for (let i = 0; i < 12; i++) {
    const res = await fetch(url, { headers: UA });
    if (res.ok) return kind === 'json' ? res.json() : Buffer.from(await res.arrayBuffer());
    const wait = Math.min(120, 15 * (i + 1));
    console.log(`  ${res.status}, waiting ${wait}s`);
    await sleep(wait * 1000);
  }
  throw new Error('gave up');
}
const u = new URL('https://commons.wikimedia.org/w/api.php');
Object.entries({ action: 'query', format: 'json', titles: Object.values(items).join('|'), prop: 'imageinfo', iiprop: 'url|extmetadata', iiurlwidth: '1024' }).forEach(([k, v]) => u.searchParams.set(k, v));
const j = await patient(u, 'json');
const byTitle = new Map(Object.values(j.query.pages).map((p) => [p.title, p.imageinfo?.[0]]));
const norm = new Map((j.query.normalized || []).map((n) => [n.from, n.to]));
const meta = fs.existsSync('photos.json') ? JSON.parse(fs.readFileSync('photos.json', 'utf8')) : {};
for (const [key, title] of Object.entries(items)) {
  if (meta[key] && fs.existsSync(`${key}.jpg`)) continue;
  const ii = byTitle.get(norm.get(title) || title);
  if (!ii) { console.log(key, 'not found'); continue; }
  const img = await patient(ii.thumburl, 'bin');
  fs.writeFileSync(`${key}.jpg`, img);
  const m = ii.extmetadata;
  meta[key] = { title, page: ii.descriptionurl, license: m.LicenseShortName?.value, artist: (m.Artist?.value || '').replace(/<[^>]+>/g, '').trim(), bytes: img.length };
  fs.writeFileSync('photos.json', JSON.stringify(meta, null, 2));
  console.log(key, img.length, meta[key].license, '|', meta[key].artist.slice(0, 60));
  await sleep(4000);
}
