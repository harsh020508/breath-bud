// Pairing secrets. The pair code is the only thing a caregiver needs, and it is
// the capability token itself (PRD 11.4), so it is generated with the platform
// CSPRNG at 132 bits of entropy. The share token is separate and stronger: it
// grants read access to a night of scalar summary, nothing live.

export const PAIR_CODE_LENGTH = 22;
export const SHARE_TOKEN_LENGTH = 32;
export const PAIR_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const PAIR_CODE_RE = /^[A-Za-z0-9_-]{22,64}$/;

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new Error('This browser cannot generate secure pairing codes (no crypto.getRandomValues).');
  }
  // 32 is the Web Crypto limit per call; loop so longer tokens stay unbiased.
  for (let at = 0; at < length; at += 32) c.getRandomValues(out.subarray(at, Math.min(length, at + 32)));
  return out;
}

/** URL-safe random string with rejection sampling, so every character is uniform. */
export function randomUrlSafe(length: number, random: (n: number) => Uint8Array = randomBytes): string {
  if (length < 1) throw new Error('length must be positive');
  const alphabet = PAIR_CODE_ALPHABET;
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  let out = '';
  while (out.length < length) {
    const bytes = random(Math.max(32, length - out.length));
    for (let i = 0; i < bytes.length && out.length < length; i++) {
      if (bytes[i] < limit) out += alphabet[bytes[i] % alphabet.length];
    }
  }
  return out;
}

export function generatePairCode(random?: (n: number) => Uint8Array): string {
  return randomUrlSafe(PAIR_CODE_LENGTH, random);
}

export function generateShareToken(random?: (n: number) => Uint8Array): string {
  return randomUrlSafe(SHARE_TOKEN_LENGTH, random);
}

export function isPairCode(value: string): boolean {
  return PAIR_CODE_RE.test(value);
}

/** ntfy topics allow a smaller alphabet than pair codes; keep it deterministic. */
export function ntfyTopicFor(pairCode: string): string {
  const cleaned = pairCode.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  return `breathbud-${cleaned || 'unpaired'}`;
}

export function watchUrl(origin: string, pairCode: string): string {
  return `${origin.replace(/\/+$/, '')}/watch/${pairCode}`;
}

export function reportUrl(origin: string, shareToken: string): string {
  return `${origin.replace(/\/+$/, '')}/report/${shareToken}`;
}
