import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeFileSync } from './migration-writes.mjs';

// Compare only generated text this way. Latin-1 maps each byte to one
// character, so even invalid UTF-8 bytes survive the line-ending conversion.
function normalized(bytes) {
  return bytes.toString('latin1').replace(/\r\n/g, '\n');
}

function digest(text) {
  return createHash('sha256').update(text, 'latin1').digest('hex');
}

// Keep the recorded hash across Git checkouts in either direction. A real
// edit still uses the exact on-disk hash for recovery receipts and backups.
export function generatedFileHash(path, recorded, actual) {
  if (!recorded || actual === recorded) return actual;
  const text = normalized(readFileSync(path));
  if (digest(text) === recorded || digest(text.replace(/\n/g, '\r\n')) === recorded) return recorded;
  return actual;
}

export function writeGeneratedText(path, content, options) {
  if (options?.flag !== 'wx' && existsSync(path)) {
    const current = readFileSync(path);
    if (normalized(current) === normalized(Buffer.from(content))) return;
  }
  writeFileSync(path, content, options);
}
