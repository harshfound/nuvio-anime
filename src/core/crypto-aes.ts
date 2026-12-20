/**
 * Pure-JS FIPS-197 AES-256-CBC + PKCS#7 + Base64/Base64URL + UTF-8 helpers.
 * Zero Node/WebCrypto/Buffer/atob dependencies; lazy S-box init avoids top-level work.
 */

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BLK = 16;
const KEY_SZ = 32;
const ROUNDS = 14;
const RCON = [1, 2, 4, 8, 16, 32, 64] as const;

let sb: Uint8Array | null = null;
let isb: Uint8Array | null = null;

function gmul(a: number, b: number): number {
  let x = a & 255;
  let y = b & 255;
  let p = 0;
  for (let i = 0; i < 8; i += 1) {
    if (y & 1) p ^= x;
    const hi = x & 128;
    x = (x << 1) & 255;
    if (hi) x ^= 27;
    y >>= 1;
  }
  return p & 255;
}

function ginv(a: number): number {
  if (!(a & 255)) return 0;
  let r = 1;
  let b = a & 255;
  for (let e = 254; e > 0; e >>= 1) {
    if (e & 1) r = gmul(r, b);
    b = gmul(b, b);
  }
  return r;
}

const rotl = (v: number, s: number): number => ((v << s) | (v >>> (8 - s))) & 255;

function sboxes(): { s: Uint8Array; i: Uint8Array } {
  if (sb && isb) return { s: sb, i: isb };
  const s = new Uint8Array(256);
  const inv = new Uint8Array(256);
  for (let x = 0; x < 256; x += 1) {
    const q = ginv(x);
    const v = (q ^ rotl(q, 1) ^ rotl(q, 2) ^ rotl(q, 3) ^ rotl(q, 4) ^ 99) & 255;
    s[x] = v;
    inv[v] = x;
  }
  sb = s;
  isb = inv;
  return { s, i: inv };
}

function expKey(k: Uint8Array, s: Uint8Array): Uint8Array {
  if (k.length !== KEY_SZ) throw new Error(`Bad key:${k.length}`);
  const w = new Uint8Array(BLK * (ROUNDS + 1));
  w.set(k, 0);
  for (let i = 8; i < 60; i += 1) {
    const p = (i - 1) * 4;
    let a = w[p] ?? 0;
    let b = w[p + 1] ?? 0;
    let c = w[p + 2] ?? 0;
    let d = w[p + 3] ?? 0;
    if (!(i % 8)) {
      const r = s[b] ?? 0;
      b = s[c] ?? 0; c = s[d] ?? 0; d = s[a] ?? 0; a = r ^ (RCON[i / 8 - 1] ?? 0);
    } else if (i % 8 === 4) {
      a = s[a] ?? 0; b = s[b] ?? 0; c = s[c] ?? 0; d = s[d] ?? 0;
    }
    const q = (i - 8) * 4;
    const o = i * 4;
    w[o] = (w[q] ?? 0) ^ a;
    w[o + 1] = (w[q + 1] ?? 0) ^ b;
    w[o + 2] = (w[q + 2] ?? 0) ^ c;
    w[o + 3] = (w[q + 3] ?? 0) ^ d;
  }
  return w;
}

function ark(st: Uint8Array, rk: Uint8Array, r: number): void {
  const o = r * BLK;
  for (let i = 0; i < BLK; i += 1) st[i] = (st[i] ?? 0) ^ (rk[o + i] ?? 0);
}

function sub(st: Uint8Array, t: Uint8Array): void {
  for (let i = 0; i < BLK; i += 1) st[i] = t[st[i] ?? 0] ?? 0;
}

function sh(s: Uint8Array, inv: boolean): void {
  if (!inv) {
    let t = s[1] ?? 0; s[1] = s[5] ?? 0; s[5] = s[9] ?? 0; s[9] = s[13] ?? 0; s[13] = t;
    t = s[15] ?? 0; s[15] = s[11] ?? 0; s[11] = s[7] ?? 0; s[7] = s[3] ?? 0; s[3] = t;
  } else {
    let t = s[13] ?? 0; s[13] = s[9] ?? 0; s[9] = s[5] ?? 0; s[5] = s[1] ?? 0; s[1] = t;
    t = s[3] ?? 0; s[3] = s[7] ?? 0; s[7] = s[11] ?? 0; s[11] = s[15] ?? 0; s[15] = t;
  }
  const a = s[2] ?? 0; const b = s[6] ?? 0;
  s[2] = s[10] ?? 0; s[6] = s[14] ?? 0; s[10] = a; s[14] = b;
}

function mix(s: Uint8Array, m0: number, m1: number, m2: number, m3: number): void {
  for (let c = 0; c < 4; c += 1) {
    const o = c * 4;
    const a = s[o] ?? 0; const b = s[o + 1] ?? 0; const x = s[o + 2] ?? 0; const d = s[o + 3] ?? 0;
    s[o] = gmul(a, m0) ^ gmul(b, m1) ^ gmul(x, m2) ^ gmul(d, m3);
    s[o + 1] = gmul(a, m3) ^ gmul(b, m0) ^ gmul(x, m1) ^ gmul(d, m2);
    s[o + 2] = gmul(a, m2) ^ gmul(b, m3) ^ gmul(x, m0) ^ gmul(d, m1);
    s[o + 3] = gmul(a, m1) ^ gmul(b, m2) ^ gmul(x, m3) ^ gmul(d, m0);
  }
}

export function utf8ToBytes(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const n = str.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) { c = ((c - 0xd800) << 10) + (n - 0xdc00) + 0x10000; i += 1; }
    }
    if (c <= 127) out.push(c);
    else if (c <= 0x7ff) out.push(192 | (c >> 6), 128 | (c & 63));
    else if (c <= 0xffff) out.push(224 | (c >> 12), 128 | ((c >> 6) & 63), 128 | (c & 63));
    else out.push(240 | (c >> 18), 128 | ((c >> 12) & 63), 128 | ((c >> 6) & 63), 128 | (c & 63));
  }
  return Uint8Array.from(out);
}

export function bytesToUtf8(b: Uint8Array): string {
  let out = "";
  for (let i = 0; i < b.length;) {
    const a = b[i++] ?? 0;
    if (a < 128) out += String.fromCharCode(a);
    else if ((a & 224) === 192 && i < b.length) out += String.fromCharCode(((a & 31) << 6) | ((b[i++] ?? 0) & 63));
    else if ((a & 240) === 224 && i + 1 < b.length) out += String.fromCharCode(((a & 15) << 12) | (((b[i++] ?? 0) & 63) << 6) | ((b[i++] ?? 0) & 63));
    else if ((a & 248) === 240 && i + 2 < b.length) {
      const cp = (((a & 7) << 18) | (((b[i++] ?? 0) & 63) << 12) | (((b[i++] ?? 0) & 63) << 6) | ((b[i++] ?? 0) & 63)) - 0x10000;
      out += String.fromCharCode(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
    } else out += "\ufffd";
  }
  return out;
}

export function padUtf8ToBytes(v: string, len: number): Uint8Array {
  const out = new Uint8Array(len);
  out.set(utf8ToBytes(v).subarray(0, len), 0);
  return out;
}

export function base64UrlToBytes(input: string): Uint8Array {
  const cl = input.trim().replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!cl) return new Uint8Array(0);
  const p = cl + "=".repeat((4 - (cl.length % 4)) % 4);
  const out: number[] = [];
  for (let i = 0; i < p.length; i += 4) {
    const c2 = p[i + 2] ?? "=";
    const c3 = p[i + 3] ?? "=";
    const v0 = B64.indexOf(p[i] ?? "=");
    const v1 = B64.indexOf(p[i + 1] ?? "=");
    const v2 = c2 === "=" ? -1 : B64.indexOf(c2);
    const v3 = c3 === "=" ? -1 : B64.indexOf(c3);
    if (v0 < 0 || v1 < 0 || (c2 !== "=" && v2 < 0) || (c3 !== "=" && v3 < 0)) throw new Error("Bad B64");
    const n = (v0 << 18) | (v1 << 12) | ((v2 < 0 ? 0 : v2) << 6) | (v3 < 0 ? 0 : v3);
    out.push((n >> 16) & 255);
    if (v2 >= 0) out.push((n >> 8) & 255);
    if (v3 >= 0) out.push(n & 255);
  }
  return Uint8Array.from(out);
}

export function pkcs7Pad(d: Uint8Array, bs = BLK): Uint8Array {
  const pl = bs - (d.length % bs);
  const out = new Uint8Array(d.length + pl);
  out.set(d, 0);
  out.fill(pl, d.length);
  return out;
}

export function pkcs7Unpad(d: Uint8Array): Uint8Array {
  if (!d.length || d.length % BLK) throw new Error("Bad pad");
  const pl = d[d.length - 1] ?? 0;
  if (pl < 1 || pl > BLK || pl > d.length) throw new Error("Bad PKCS7");
  for (let i = d.length - pl; i < d.length; i += 1) if (d[i] !== pl) throw new Error("Bad PKCS7");
  return d.subarray(0, d.length - pl);
}

export function aes256CbcEncrypt(pt: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
  if (iv.length !== BLK) throw new Error(`Bad IV:${iv.length}`);
  const { s } = sboxes();
  const rk = expKey(key, s);
  const pd = pkcs7Pad(pt, BLK);
  const out = new Uint8Array(pd.length);
  const pv = new Uint8Array(iv);
  const bl = new Uint8Array(BLK);
  for (let o = 0; o < pd.length; o += BLK) {
    for (let i = 0; i < BLK; i += 1) bl[i] = (pd[o + i] ?? 0) ^ (pv[i] ?? 0);
    ark(bl, rk, 0);
    for (let r = 1; r < ROUNDS; r += 1) { sub(bl, s); sh(bl, false); mix(bl, 2, 3, 1, 1); ark(bl, rk, r); }
    sub(bl, s); sh(bl, false); ark(bl, rk, ROUNDS);
    out.set(bl, o);
    pv.set(bl, 0);
  }
  return out;
}

export function aes256CbcDecrypt(ct: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
  if (iv.length !== BLK || !ct.length || ct.length % BLK) throw new Error("Bad CT/IV");
  const { s, i: inv } = sboxes();
  const rk = expKey(key, s);
  const out = new Uint8Array(ct.length);
  const pv = new Uint8Array(iv);
  const bl = new Uint8Array(BLK);
  for (let o = 0; o < ct.length; o += BLK) {
    const sl = ct.subarray(o, o + BLK);
    bl.set(sl, 0);
    ark(bl, rk, ROUNDS);
    for (let r = ROUNDS - 1; r >= 1; r -= 1) { sh(bl, true); sub(bl, inv); ark(bl, rk, r); mix(bl, 14, 11, 13, 9); }
    sh(bl, true); sub(bl, inv); ark(bl, rk, 0);
    for (let i = 0; i < BLK; i += 1) out[o + i] = (bl[i] ?? 0) ^ (pv[i] ?? 0);
    pv.set(sl, 0);
  }
  return pkcs7Unpad(out);
}

export function decryptAes256CbcUtf8(b64: string, k: string, iv: string): string {
  return bytesToUtf8(aes256CbcDecrypt(base64UrlToBytes(b64), padUtf8ToBytes(k, KEY_SZ), padUtf8ToBytes(iv, BLK)));
}
