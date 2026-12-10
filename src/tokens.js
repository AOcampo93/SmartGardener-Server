// Device tokens, pairing codes and constant-time comparisons.

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

// No 0/O, 1/I/L: the code is read off a screen and typed into the node's portal by hand.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** A new device token. Only its hash is stored; the node keeps the token itself in flash. */
export function newDeviceToken() {
  return `dt_${randomBytes(24).toString('base64url')}`;
}

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** "GRD-XXXX", the format the node's setup portal expects. */
export function newPairingCode() {
  let tail = '';
  for (let i = 0; i < 4; i += 1) tail += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `GRD-${tail}`;
}

/** Accepts "grd-ab12", " GRD-AB12 " or "GRDAB12" and returns "GRD-AB12" (or null if it cannot be a code). */
export function normalizePairingCode(raw) {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().toUpperCase().replace(/[\s-]/g, '');
  return /^GRD[A-Z0-9]{4,8}$/.test(compact) ? `GRD-${compact.slice(3)}` : null;
}

/** Compares two secrets without leaking, through timing, how many characters matched. */
export function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
