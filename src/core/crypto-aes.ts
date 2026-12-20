/**
 * Pure-JS FIPS-197 AES-256-CBC + PKCS#7 + Base64/Base64URL + UTF-8 helpers.
 * Zero Node/WebCrypto/Buffer/atob dependencies; lazy S-box init avoids top-level work.
 */

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const AES_BLOCK_SIZE = 16;
const AES256_KEY_SIZE = 32;
const AES256_ROUNDS = 14;
const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40] as const;

let sboxTable: Uint8Array | null = null;
let invSboxTable: Uint8Array | null = null;

function gfMul(a: number, b: number): number {
  let x = a & 0xff;
  let y = b & 0xff;
  let p = 0;
  for (let i = 0; i < 8; i += 1) {
    if ((y & 1) !== 0) p ^= x;
    const hi = (x & 0x80) !== 0;
    x = (x << 1) & 0xff;
    if (hi) x ^= 0x1b;
    y >>= 1;
  }
  return p & 0xff;
}

function gfInv(a: number): number {
  if ((a & 0xff) === 0) return 0;
  // a^254 mod x^8 + x^4 + x^3 + x + 1
  let result = 1;
  let base = a & 0xff;
  let exp = 254;
  while (exp > 0) {
    if ((exp & 1) !== 0) result = gfMul(result, base);
    base = gfMul(base, base);
    exp >>= 1;
  }
  return result;
}

function rotl8(value: number, shift: number): number {
  return ((value << shift) | (value >>> (8 - shift))) & 0xff;
}

function ensureSboxes(): { sbox: Uint8Array; invSbox: Uint8Array } {
  if (sboxTable && invSboxTable) {
    return { sbox: sboxTable, invSbox: invSboxTable };
  }
  const sbox = new Uint8Array(256);
  const invSbox = new Uint8Array(256);
  for (let x = 0; x < 256; x += 1) {
    const inv = gfInv(x);
    const s =
      (inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^ rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63) & 0xff;
    sbox[x] = s;
    invSbox[s] = x;
  }
  sboxTable = sbox;
  invSboxTable = invSbox;
  return { sbox, invSbox };
}

function expandKey256(key: Uint8Array, sbox: Uint8Array): Uint8Array {
  if (key.length !== AES256_KEY_SIZE) {
    throw new Error(`AES-256 requires a 32-byte key (got ${key.length})`);
  }
  const totalBytes = AES_BLOCK_SIZE * (AES256_ROUNDS + 1);
  const w = new Uint8Array(totalBytes);
  w.set(key, 0);

  let temp0 = 0;
  let temp1 = 0;
  let temp2 = 0;
  let temp3 = 0;

  for (let wordIdx = 8; wordIdx < 60; wordIdx += 1) {
    const prevOff = (wordIdx - 1) * 4;
    temp0 = w[prevOff] ?? 0;
    temp1 = w[prevOff + 1] ?? 0;
    temp2 = w[prevOff + 2] ?? 0;
    temp3 = w[prevOff + 3] ?? 0;

    if (wordIdx % 8 === 0) {
      const rot0 = sbox[temp1] ?? 0;
      const rot1 = sbox[temp2] ?? 0;
      const rot2 = sbox[temp3] ?? 0;
      const rot3 = sbox[temp0] ?? 0;
      const rcon = RCON[wordIdx / 8 - 1] ?? 0;
      temp0 = rot0 ^ rcon;
      temp1 = rot1;
      temp2 = rot2;
      temp3 = rot3;
    } else if (wordIdx % 8 === 4) {
      temp0 = sbox[temp0] ?? 0;
      temp1 = sbox[temp1] ?? 0;
      temp2 = sbox[temp2] ?? 0;
      temp3 = sbox[temp3] ?? 0;
    }

    const srcOff = (wordIdx - 8) * 4;
    const dstOff = wordIdx * 4;
    w[dstOff] = (w[srcOff] ?? 0) ^ temp0;
    w[dstOff + 1] = (w[srcOff + 1] ?? 0) ^ temp1;
    w[dstOff + 2] = (w[srcOff + 2] ?? 0) ^ temp2;
    w[dstOff + 3] = (w[srcOff + 3] ?? 0) ^ temp3;
  }

  return w;
}

function addRoundKey(state: Uint8Array, roundKeys: Uint8Array, round: number): void {
  const offset = round * AES_BLOCK_SIZE;
  for (let i = 0; i < AES_BLOCK_SIZE; i += 1) {
    state[i] = (state[i] ?? 0) ^ (roundKeys[offset + i] ?? 0);
  }
}

function subBytes(state: Uint8Array, table: Uint8Array): void {
  for (let i = 0; i < AES_BLOCK_SIZE; i += 1) {
    state[i] = table[state[i] ?? 0] ?? 0;
  }
}

function shiftRows(s: Uint8Array): void {
  let t = s[1] ?? 0;
  s[1] = s[5] ?? 0; s[5] = s[9] ?? 0; s[9] = s[13] ?? 0; s[13] = t;
  t = s[2] ?? 0; const t2 = s[6] ?? 0;
  s[2] = s[10] ?? 0; s[6] = s[14] ?? 0; s[10] = t; s[14] = t2;
  t = s[15] ?? 0;
  s[15] = s[11] ?? 0; s[11] = s[7] ?? 0; s[7] = s[3] ?? 0; s[3] = t;
}

function invShiftRows(s: Uint8Array): void {
  let t = s[13] ?? 0;
  s[13] = s[9] ?? 0; s[9] = s[5] ?? 0; s[5] = s[1] ?? 0; s[1] = t;
  t = s[2] ?? 0; const t2 = s[6] ?? 0;
  s[2] = s[10] ?? 0; s[6] = s[14] ?? 0; s[10] = t; s[14] = t2;
  t = s[3] ?? 0;
  s[3] = s[7] ?? 0; s[7] = s[11] ?? 0; s[11] = s[15] ?? 0; s[15] = t;
}

function mixColumns(s: Uint8Array): void {
  for (let c = 0; c < 4; c += 1) {
    const o = c * 4;
    const a0 = s[o] ?? 0; const a1 = s[o + 1] ?? 0;
    const a2 = s[o + 2] ?? 0; const a3 = s[o + 3] ?? 0;
    s[o] = gfMul(a0, 2) ^ gfMul(a1, 3) ^ a2 ^ a3;
    s[o + 1] = a0 ^ gfMul(a1, 2) ^ gfMul(a2, 3) ^ a3;
    s[o + 2] = a0 ^ a1 ^ gfMul(a2, 2) ^ gfMul(a3, 3);
    s[o + 3] = gfMul(a0, 3) ^ a1 ^ a2 ^ gfMul(a3, 2);
  }
}

function invMixColumns(s: Uint8Array): void {
  for (let c = 0; c < 4; c += 1) {
    const o = c * 4;
    const a0 = s[o] ?? 0; const a1 = s[o + 1] ?? 0;
    const a2 = s[o + 2] ?? 0; const a3 = s[o + 3] ?? 0;
    s[o] = gfMul(a0, 0x0e) ^ gfMul(a1, 0x0b) ^ gfMul(a2, 0x0d) ^ gfMul(a3, 0x09);
    s[o + 1] = gfMul(a0, 0x09) ^ gfMul(a1, 0x0e) ^ gfMul(a2, 0x0b) ^ gfMul(a3, 0x0d);
    s[o + 2] = gfMul(a0, 0x0d) ^ gfMul(a1, 0x09) ^ gfMul(a2, 0x0e) ^ gfMul(a3, 0x0b);
    s[o + 3] = gfMul(a0, 0x0b) ^ gfMul(a1, 0x0d) ^ gfMul(a2, 0x09) ^ gfMul(a3, 0x0e);
  }
}

function encryptBlock(block: Uint8Array, roundKeys: Uint8Array, sbox: Uint8Array): void {
  addRoundKey(block, roundKeys, 0);
  for (let r = 1; r < AES256_ROUNDS; r += 1) {
    subBytes(block, sbox);
    shiftRows(block);
    mixColumns(block);
    addRoundKey(block, roundKeys, r);
  }
  subBytes(block, sbox);
  shiftRows(block);
  addRoundKey(block, roundKeys, AES256_ROUNDS);
}

function decryptBlock(block: Uint8Array, roundKeys: Uint8Array, invSbox: Uint8Array): void {
  addRoundKey(block, roundKeys, AES256_ROUNDS);
  for (let r = AES256_ROUNDS - 1; r >= 1; r -= 1) {
    invShiftRows(block);
    subBytes(block, invSbox);
    addRoundKey(block, roundKeys, r);
    invMixColumns(block);
  }
  invShiftRows(block);
  subBytes(block, invSbox);
  addRoundKey(block, roundKeys, 0);
}

export function utf8ToBytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return Uint8Array.from(bytes);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++] ?? 0;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++] ?? 0;
      const b2 = bytes[i++] ?? 0;
      const b3 = bytes[i++] ?? 0;
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xd800 | (adj >> 10), 0xdc00 | (adj & 0x3ff));
    } else {
      out += "\ufffd";
    }
  }
  return out;
}

export function padUtf8ToBytes(value: string, targetLength: number): Uint8Array {
  const src = utf8ToBytes(value);
  const out = new Uint8Array(targetLength);
  out.set(src.subarray(0, targetLength), 0);
  return out;
}

export function base64UrlToBytes(input: string): Uint8Array {
  const cleaned = input.trim().replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!cleaned) return new Uint8Array(0);
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const padded = cleaned + "=".repeat(padLen);
  if (padded.length % 4 !== 0) {
    throw new Error("Invalid Base64 length");
  }

  const out: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    const c0 = padded[i] ?? "=";
    const c1 = padded[i + 1] ?? "=";
    const c2 = padded[i + 2] ?? "=";
    const c3 = padded[i + 3] ?? "=";
    const v0 = B64_ALPHABET.indexOf(c0);
    const v1 = B64_ALPHABET.indexOf(c1);
    const v2 = c2 === "=" ? -1 : B64_ALPHABET.indexOf(c2);
    const v3 = c3 === "=" ? -1 : B64_ALPHABET.indexOf(c3);
    if (v0 < 0 || v1 < 0 || (c2 !== "=" && v2 < 0) || (c3 !== "=" && v3 < 0)) {
      throw new Error("Invalid Base64 character");
    }
    const n = (v0 << 18) | (v1 << 12) | ((v2 < 0 ? 0 : v2) << 6) | (v3 < 0 ? 0 : v3);
    out.push((n >> 16) & 0xff);
    if (v2 >= 0) out.push((n >> 8) & 0xff);
    if (v3 >= 0) out.push(n & 0xff);
  }
  return Uint8Array.from(out);
}

export function pkcs7Pad(data: Uint8Array, blockSize = AES_BLOCK_SIZE): Uint8Array {
  const padLen = blockSize - (data.length % blockSize);
  const out = new Uint8Array(data.length + padLen);
  out.set(data, 0);
  out.fill(padLen, data.length);
  return out;
}

export function pkcs7Unpad(data: Uint8Array): Uint8Array {
  if (data.length === 0 || data.length % AES_BLOCK_SIZE !== 0) {
    throw new Error("Invalid padded plaintext length");
  }
  const padLen = data[data.length - 1] ?? 0;
  if (padLen < 1 || padLen > AES_BLOCK_SIZE || padLen > data.length) {
    throw new Error("Invalid PKCS#7 padding byte");
  }
  for (let i = data.length - padLen; i < data.length; i += 1) {
    if (data[i] !== padLen) {
      throw new Error("Corrupted PKCS#7 padding");
    }
  }
  return data.subarray(0, data.length - padLen);
}

export function aes256CbcEncrypt(
  plaintext: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array
): Uint8Array {
  if (iv.length !== AES_BLOCK_SIZE) {
    throw new Error(`AES-256-CBC requires a 16-byte IV (got ${iv.length})`);
  }
  const { sbox } = ensureSboxes();
  const roundKeys = expandKey256(key, sbox);
  const padded = pkcs7Pad(plaintext, AES_BLOCK_SIZE);
  const out = new Uint8Array(padded.length);
  const prev = new Uint8Array(iv);
  const block = new Uint8Array(AES_BLOCK_SIZE);

  for (let offset = 0; offset < padded.length; offset += AES_BLOCK_SIZE) {
    for (let i = 0; i < AES_BLOCK_SIZE; i += 1) {
      block[i] = (padded[offset + i] ?? 0) ^ (prev[i] ?? 0);
    }
    encryptBlock(block, roundKeys, sbox);
    out.set(block, offset);
    prev.set(block, 0);
  }
  return out;
}

export function aes256CbcDecrypt(
  ciphertext: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array
): Uint8Array {
  if (iv.length !== AES_BLOCK_SIZE) {
    throw new Error(`AES-256-CBC requires a 16-byte IV (got ${iv.length})`);
  }
  if (ciphertext.length === 0 || ciphertext.length % AES_BLOCK_SIZE !== 0) {
    throw new Error(`Invalid AES-256-CBC ciphertext length (${ciphertext.length})`);
  }
  const { sbox, invSbox } = ensureSboxes();
  const roundKeys = expandKey256(key, sbox);
  const out = new Uint8Array(ciphertext.length);
  const prev = new Uint8Array(iv);
  const block = new Uint8Array(AES_BLOCK_SIZE);

  for (let offset = 0; offset < ciphertext.length; offset += AES_BLOCK_SIZE) {
    block.set(ciphertext.subarray(offset, offset + AES_BLOCK_SIZE), 0);
    decryptBlock(block, roundKeys, invSbox);
    for (let i = 0; i < AES_BLOCK_SIZE; i += 1) {
      out[offset + i] = (block[i] ?? 0) ^ (prev[i] ?? 0);
    }
    prev.set(ciphertext.subarray(offset, offset + AES_BLOCK_SIZE), 0);
  }
  return pkcs7Unpad(out);
}

export function decryptAes256CbcUtf8(
  base64UrlCiphertext: string,
  keyString: string,
  ivString: string
): string {
  const cipher = base64UrlToBytes(base64UrlCiphertext);
  const key = padUtf8ToBytes(keyString, AES256_KEY_SIZE);
  const iv = padUtf8ToBytes(ivString, AES_BLOCK_SIZE);
  return bytesToUtf8(aes256CbcDecrypt(cipher, key, iv));
}
