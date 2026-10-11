// Meal photo intake: sniff real type, reject malformed/oversized input, apply
// EXIF orientation, then re-encode a bounded JPEG with all metadata stripped.
// Originals are never written to disk.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { HttpError } from './http.js';
import { randomToken } from './auth.js';

sharp.cache(false);

const MAX_EDGE = 1280;
const MAX_INPUT_PIXELS = 40_000_000;

export function sniffImageType(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'heic';
    if (brand === 'avif' || brand === 'avis') return 'avif';
  }
  return null;
}

export async function processPhoto(buf) {
  const type = sniffImageType(buf);
  if (type === 'heic') {
    throw new HttpError(415, 'heic_unsupported',
      'This photo is in HEIC format, which the server can’t read. Pick it again from Photos (iPhone normally converts it), set Camera → Formats → Most Compatible, or log the meal without a photo.');
  }
  if (!type) throw new HttpError(415, 'unsupported_image', 'Use a JPEG, PNG or WebP photo.');
  let out;
  try {
    out = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', sequentialRead: true })
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new HttpError(422, 'bad_image', 'That image couldn’t be read. Try another photo or log the meal without one.');
  }
  return { data: out.data, width: out.info.width, height: out.info.height };
}

export async function storePhoto(db, config, userId, buf, now = Date.now()) {
  const processed = await processPhoto(buf);
  const id = randomToken(18);
  const dir = path.join(config.photoDir, String(userId));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fileName = `${id}.jpg`;
  fs.writeFileSync(path.join(dir, fileName), processed.data, { mode: 0o600 });
  db.prepare('INSERT INTO photos (id, user_id, file_name, bytes, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, fileName, processed.data.length, processed.width, processed.height, now);
  return { id, width: processed.width, height: processed.height, bytes: processed.data.length };
}

export function photoPath(config, row) {
  return path.join(config.photoDir, String(row.user_id), path.basename(row.file_name));
}

export function deletePhotoFile(config, row) {
  try {
    fs.unlinkSync(photoPath(config, row));
  } catch {
    // Already gone; the DB row is the source of truth.
  }
}

// Minimal multipart/form-data parser for one bounded request body.
export function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) throw new HttpError(400, 'bad_form', 'Malformed upload.');
  const boundary = Buffer.from('--' + (m[1] || m[2]).trim());
  const fields = {};
  const files = {};
  let pos = buf.indexOf(boundary);
  if (pos < 0) throw new HttpError(400, 'bad_form', 'Malformed upload.');
  while (true) {
    pos += boundary.length;
    if (buf.subarray(pos, pos + 2).toString() === '--') break;
    pos += 2; // CRLF
    const headerEnd = buf.indexOf('\r\n\r\n', pos);
    if (headerEnd < 0) throw new HttpError(400, 'bad_form', 'Malformed upload.');
    const headers = buf.subarray(pos, headerEnd).toString('utf8');
    const next = buf.indexOf(boundary, headerEnd + 4);
    if (next < 0) throw new HttpError(400, 'bad_form', 'Malformed upload.');
    const body = buf.subarray(headerEnd + 4, next - 2);
    const name = /name="([^"]*)"/i.exec(headers)?.[1];
    const isFile = /filename="/i.test(headers);
    if (name) {
      if (isFile) files[name] = body;
      else fields[name] = body.toString('utf8');
    }
    pos = next;
  }
  return { fields, files };
}
