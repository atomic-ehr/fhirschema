// What `Attachment.size` and `Attachment.hash` say about `Attachment.data`: the number
// of bytes and their SHA-1. Both are computed here, without a platform API — the
// validator runs wherever JavaScript does. DESIGN.md §5.17.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VALUE_OF = new Uint8Array(128);
for (let i = 0; i < ALPHABET.length; i++) VALUE_OF[ALPHABET.charCodeAt(i)] = i;

const padding = (packed: string): number =>
  packed.endsWith('==') ? 2 : packed.endsWith('=') ? 1 : 0;

/** Base64 without the whitespace a reader passes over. */
export const packBase64 = (value: string): string => value.replace(/\s+/g, '');

/** How many bytes a well-formed base64 value (packed) holds. */
export function base64Size(packed: string): number {
  return (packed.length / 4) * 3 - padding(packed);
}

/** The bytes of a well-formed base64 value (packed). */
export function base64Bytes(packed: string): Uint8Array {
  const out = new Uint8Array(base64Size(packed));
  let at = 0;
  for (let i = 0; i < packed.length; i += 4) {
    // `=` is not in the alphabet: it reads as 0, and the bytes it stands for are not kept.
    const group =
      (VALUE_OF[packed.charCodeAt(i)] << 18) |
      (VALUE_OF[packed.charCodeAt(i + 1)] << 12) |
      (VALUE_OF[packed.charCodeAt(i + 2)] << 6) |
      VALUE_OF[packed.charCodeAt(i + 3)];
    if (at < out.length) out[at++] = (group >> 16) & 255;
    if (at < out.length) out[at++] = (group >> 8) & 255;
    if (at < out.length) out[at++] = group & 255;
  }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const left = bytes.length - i;
    const group = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += ALPHABET[(group >> 18) & 63];
    out += ALPHABET[(group >> 12) & 63];
    out += left > 1 ? ALPHABET[(group >> 6) & 63] : '=';
    out += left > 2 ? ALPHABET[group & 63] : '=';
  }
  return out;
}

const rotate = (value: number, by: number): number => (value << by) | (value >>> (32 - by));

/** SHA-1 (FIPS 180-4): what `Attachment.hash` is defined to be. */
export function sha1(bytes: Uint8Array): Uint8Array {
  // The message, a 1 bit, zeros, and the length in bits as 64 bits — in blocks of 64 bytes.
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(padded.length - 4, (bytes.length << 3) >>> 0);

  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Uint32Array(80);
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rotate(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h as [number, number, number, number, number];
    for (let i = 0; i < 80; i++) {
      const f =
        i < 20 ? (b & c) | (~b & d) : i < 40 || i >= 60 ? b ^ c ^ d : (b & c) | (b & d) | (c & d);
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const next = (rotate(a, 5) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = rotate(b, 30);
      b = a;
      a = next;
    }
    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
  }
  const out = new Uint8Array(20);
  const result = new DataView(out.buffer);
  for (let i = 0; i < 5; i++) result.setUint32(i * 4, h[i] >>> 0);
  return out;
}
