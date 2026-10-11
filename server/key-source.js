// Runtime reference to an EXISTING operator-managed dotenv file holding the
// hosted provider key (GT_VISION_API_KEY_DOTENV + GT_VISION_API_KEY_ENV).
// At startup the file is checked (absolute path, regular file, not a
// symlink, owned by this user, no group/other permissions, private parent
// directory), parsed with Node's built-in dotenv parser (util.parseEnv, the
// parser behind --env-file), and ONLY the named variable is placed in this
// process's environment. Nothing is written or copied, the file is never
// modified, and neither the value nor the file's contents appear in errors
// or logs.
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_BYTES = 64 * 1024;

export class KeySourceError extends Error {}

export function loadKeyFromDotenv({ file, name, env = process.env, uid = process.getuid?.() } = {}) {
  if (!NAME.test(name || '')) throw new KeySourceError('GT_VISION_API_KEY_ENV must be a variable name like OPENAI_API_KEY.');
  // An environment the operator already supplies wins; the file is not read.
  if (env[name]) return { source: 'environment', name };
  if (!file || !path.isAbsolute(file)) throw new KeySourceError('GT_VISION_API_KEY_DOTENV must be an absolute path.');

  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new KeySourceError(`Key source ${file} is not accessible.`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new KeySourceError(`Key source ${file} must be a regular file (not a symlink).`);
  if (uid !== undefined && st.uid !== uid) throw new KeySourceError(`Key source ${file} must be owned by the service user.`);
  if (st.mode & 0o077) throw new KeySourceError(`Key source ${file} must not be readable or writable by group/others (mode 600 or 400).`);
  if (st.size > MAX_BYTES) throw new KeySourceError(`Key source ${file} is unexpectedly large.`);
  const dir = fs.lstatSync(path.dirname(file));
  if ((uid !== undefined && dir.uid !== uid && dir.uid !== 0) || dir.mode & 0o022) {
    throw new KeySourceError(`The directory holding ${file} must be private (owned by the service user, not group/other writable).`);
  }

  let value;
  try {
    value = parseEnv(fs.readFileSync(file, 'utf8'))[name];
  } catch {
    throw new KeySourceError(`Key source ${file} could not be read.`);
  }
  if (typeof value !== 'string' || !value.trim()) throw new KeySourceError(`${name} is not set in ${file}.`);
  env[name] = value.trim();
  return { source: 'dotenv', name, file };
}
