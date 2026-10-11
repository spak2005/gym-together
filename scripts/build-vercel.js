// Builds a self-contained Vercel deployment bundle in dist/vercel/:
//   - public/       the static PWA shell (copied from ./public)
//   - vercel.json   static security headers + /api/* rewrite to the durable
//                   backend on the VPS (SQLite, photos, outbox, vision stay there)
// Nothing secret goes into the bundle. Vercel functions are NOT used, so no
// data is stored on Vercel.
//
//   GT_BACKEND_ORIGIN=https://<backend-host> node scripts/build-vercel.js
//   (GT_VERCEL_OUT=<dir> writes elsewhere instead of dist/vercel)
//
// Always inspect dist/vercel/vercel.json after building: its rewrite
// destination must be the real backend origin before anything is deployed.
//
// After deploying, set the backend's GT_PUBLIC_ORIGIN to the deployment's URL
// (e.g. https://<preview>.vercel.app) and restart the backend, otherwise
// writes are refused by the same-origin check.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSP } from '../server/http.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(ROOT, 'dist', 'vercel');

// Output directory: the real deploy bundle by default, or an explicit
// override (tests build into a temp dir so they can never touch dist/vercel).
// The directory is deleted before writing, so only dist/ or the OS temp dir are allowed.
export function outputDir(env = process.env) {
  if (!env.GT_VERCEL_OUT) return DEFAULT_OUT;
  const out = path.resolve(env.GT_VERCEL_OUT);
  const inside = (base) => out.startsWith(path.resolve(base) + path.sep);
  if (!inside(path.join(ROOT, 'dist')) && !inside(os.tmpdir())) {
    throw new Error('GT_VERCEL_OUT must be inside dist/ or the OS temp directory');
  }
  return out;
}

export function backendOrigin(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    throw new Error('GT_BACKEND_ORIGIN must be an absolute https:// URL');
  }
  if (u.protocol !== 'https:') throw new Error('GT_BACKEND_ORIGIN must use https://');
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) {
    throw new Error('GT_BACKEND_ORIGIN must be a bare origin (no path, query, credentials)');
  }
  return u.origin;
}

const SECURITY_HEADERS = [
  { key: 'Content-Security-Policy', value: CSP },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  { key: 'Permissions-Policy', value: 'geolocation=(), microphone=(), camera=(self)' },
  { key: 'Strict-Transport-Security', value: 'max-age=15552000' },
];

export function vercelConfig(origin) {
  return {
    $schema: 'https://openapi.vercel.sh/vercel.json',
    // Plain static files: no framework detection, install or build step.
    framework: null,
    installCommand: '',
    buildCommand: '',
    outputDirectory: 'public',
    cleanUrls: false,
    trailingSlash: false,
    rewrites: [{ source: '/api/:path*', destination: `${origin}/api/:path*` }],
    headers: [
      {
        // Private data: never cached by Vercel's CDN or the browser. The
        // backend also sends no-store / private, no-store itself.
        source: '/api/(.*)',
        headers: [
          { key: 'x-vercel-enable-rewrite-caching', value: '0' },
          { key: 'Cache-Control', value: 'no-store' },
          { key: 'CDN-Cache-Control', value: 'no-store' },
          { key: 'Vercel-CDN-Cache-Control', value: 'no-store' },
        ],
      },
      {
        // App shell: always revalidated so updates arrive; same headers as the Node server.
        source: '/((?!api/).*)',
        headers: [...SECURITY_HEADERS, { key: 'Cache-Control', value: 'no-cache' }],
      },
      { source: '/sw.js', headers: [{ key: 'Service-Worker-Allowed', value: '/' }] },
      { source: '/manifest.webmanifest', headers: [{ key: 'Content-Type', value: 'application/manifest+json; charset=utf-8' }] },
    ],
  };
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const origin = backendOrigin(process.env.GT_BACKEND_ORIGIN);
  const OUT = outputDir();
  fs.rmSync(OUT, { recursive: true, force: true });
  copyDir(path.join(ROOT, 'public'), path.join(OUT, 'public'));
  fs.writeFileSync(path.join(OUT, 'vercel.json'), JSON.stringify(vercelConfig(origin), null, 2) + '\n');
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.relative(OUT, path.join(d, e.name)))));
  walk(OUT);
  console.log(`Vercel bundle: ${OUT} (${files.length} files)`);
  console.log(`  /api/* → ${origin}/api/*  (no caching)`);
  console.log('Next: deploy dist/vercel as a static project, then set the backend GT_PUBLIC_ORIGIN to the deployment URL and restart the backend.');
}
