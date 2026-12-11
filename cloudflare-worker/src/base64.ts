// Base64url helpers that work identically in Workers, browsers and Node 20+.

/** Bytes backed by a plain ArrayBuffer, which is what Web Crypto and Blob want. */
export type Bytes = Uint8Array<ArrayBuffer>;

const te = new TextEncoder();

export function bytesToBase64Url(bytes: Bytes): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value: string): Bytes {
  const normal = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Standard base64 (the PNG field), tolerating a data: URL prefix. */
export function base64ToBytes(value: string): Bytes {
  const comma = value.indexOf(',');
  const body = value.startsWith('data:') && comma >= 0 ? value.slice(comma + 1) : value;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(body)) throw new Error('invalid base64');
  const binary = atob(body.replace(/\s+/g, ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function utf8(value: string): Bytes {
  return te.encode(value);
}

export function concatBytes(...parts: Bytes[]): Bytes {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
