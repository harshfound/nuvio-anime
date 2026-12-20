/**
 * FlixCloud Video Extractor (Pure-QuickJS, Zero `WebAssembly` Global)
 *
 * Powers Re:Anime (`flixcloud.cc/e/<id>?v=N`):
 * 1. Parses SvelteKit inline player config (`obfuscation_seed`, `w_payload`,
 *    dynamic SHA-256-keyed `f1`/`iv`/`token`/`f2`, `audio_type`, `subtitles`,
 *    `extracted_fonts`, `chapters`).
 * 2. Executes the 409-byte WASM payload (`_s`, `_r`, `_c`) inside a tiny,
 *    sandbox-safe pure-JS i32 WASM stack-VM interpreter (zero host WebAssembly).
 * 3. Derives AES-256-CBC key via PBKDF2-SHA256 (1000 iter) -> seed XOR -> SHA-256,
 *    decrypts the `master.m3u8` URL, fetches & XOR-decodes (`pk`) the playlist,
 *    rewrites relative URIs to absolute, and attaches `inlinePlaylist` for Media3.
 */

import type {
  AudioCategory,
  SkipKind,
  SkipMarker,
  StreamPresentation,
  SubtitleTrack,
} from "../../../vesper-sdk/sdk";
import { BROWSER_USER_AGENT, classifyHttpFailure, getHost, httpText, isCancelled, withSwrCache } from "../../../vesper-sdk/src/lib/host";
import {
  createStreamSource,
  isValidHlsPlaylist,
  normalizeSkipMarker,
  normalizeSubtitleTrack,
  parseHlsMaster,
  rewriteHlsPlaylistUrls,
} from "../../../vesper-sdk/src/lib/media";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  bytesToUtf8,
  getOrigin,
  parseUrl,
  resolveUrl,
  utf8ToBytes,
} from "../../../vesper-sdk/src/lib/net";
import { emptyExtractorOutput, type ExtractorInput, type ExtractorOutput, type VideoExtractor } from "./index";

// ── Pure-JS SHA-256, HMAC-SHA256 & PBKDF2-SHA256 (zero async bridge overhead) ──

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHARED_W = new Uint32Array(64);
const SHARED_BLOCK = new Uint8Array(128);

function sha256CompressInto(
  data: Uint8Array,
  dataLen: number,
  outBytes: Uint8Array,
  outOffset = 0
): void {
  const blockCountBytes = (((dataLen + 9 + 63) >> 6) << 6);
  const buf = blockCountBytes <= SHARED_BLOCK.length ? SHARED_BLOCK : new Uint8Array(blockCountBytes);
  buf.fill(0, 0, blockCountBytes);
  buf.set(data.subarray(0, dataLen), 0);
  buf[dataLen] = 0x80;
  const bitLenHi = Math.floor((dataLen * 8) / 0x100000000);
  const bitLenLo = (dataLen * 8) >>> 0;
  buf[blockCountBytes - 8] = (bitLenHi >>> 24) & 0xff;
  buf[blockCountBytes - 7] = (bitLenHi >>> 16) & 0xff;
  buf[blockCountBytes - 6] = (bitLenHi >>> 8) & 0xff;
  buf[blockCountBytes - 5] = bitLenHi & 0xff;
  buf[blockCountBytes - 4] = (bitLenLo >>> 24) & 0xff;
  buf[blockCountBytes - 3] = (bitLenLo >>> 16) & 0xff;
  buf[blockCountBytes - 2] = (bitLenLo >>> 8) & 0xff;
  buf[blockCountBytes - 1] = bitLenLo & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = SHARED_W;

  for (let off = 0; off < blockCountBytes; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      const p = off + i * 4;
      w[i] = ((buf[p]! << 24) | (buf[p + 1]! << 16) | (buf[p + 2]! << 8) | buf[p + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const p = outOffset;
  outBytes[p] = (h0 >>> 24) & 0xff; outBytes[p + 1] = (h0 >>> 16) & 0xff; outBytes[p + 2] = (h0 >>> 8) & 0xff; outBytes[p + 3] = h0 & 0xff;
  outBytes[p + 4] = (h1 >>> 24) & 0xff; outBytes[p + 5] = (h1 >>> 16) & 0xff; outBytes[p + 6] = (h1 >>> 8) & 0xff; outBytes[p + 7] = h1 & 0xff;
  outBytes[p + 8] = (h2 >>> 24) & 0xff; outBytes[p + 9] = (h2 >>> 16) & 0xff; outBytes[p + 10] = (h2 >>> 8) & 0xff; outBytes[p + 11] = h2 & 0xff;
  outBytes[p + 12] = (h3 >>> 24) & 0xff; outBytes[p + 13] = (h3 >>> 16) & 0xff; outBytes[p + 14] = (h3 >>> 8) & 0xff; outBytes[p + 15] = h3 & 0xff;
  outBytes[p + 16] = (h4 >>> 24) & 0xff; outBytes[p + 17] = (h4 >>> 16) & 0xff; outBytes[p + 18] = (h4 >>> 8) & 0xff; outBytes[p + 19] = h4 & 0xff;
  outBytes[p + 20] = (h5 >>> 24) & 0xff; outBytes[p + 21] = (h5 >>> 16) & 0xff; outBytes[p + 22] = (h5 >>> 8) & 0xff; outBytes[p + 23] = h5 & 0xff;
  outBytes[p + 24] = (h6 >>> 24) & 0xff; outBytes[p + 25] = (h6 >>> 16) & 0xff; outBytes[p + 26] = (h6 >>> 8) & 0xff; outBytes[p + 27] = h6 & 0xff;
  outBytes[p + 28] = (h7 >>> 24) & 0xff; outBytes[p + 29] = (h7 >>> 16) & 0xff; outBytes[p + 30] = (h7 >>> 8) & 0xff; outBytes[p + 31] = h7 & 0xff;
}

export function sha256Bytes(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  sha256CompressInto(data, data.length, out, 0);
  return out;
}

function sha256HexStr(text: string): string {
  return bytesToHex(sha256Bytes(utf8ToBytes(text)));
}

export function pbkdf2Sha256(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keyLen: number
): Uint8Array {
  const key = password.length > 64 ? sha256Bytes(password) : password;
  const ipadBase = new Uint8Array(64);
  const opadBase = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const kb = i < key.length ? (key[i] ?? 0) : 0;
    ipadBase[i] = kb ^ 0x36;
    opadBase[i] = kb ^ 0x5c;
  }

  const innerInitial = new Uint8Array(64 + salt.length + 4);
  innerInitial.set(ipadBase, 0);
  innerInitial.set(salt, 64);

  const innerLoop = new Uint8Array(96);
  innerLoop.set(ipadBase, 0);

  const outerLoop = new Uint8Array(96);
  outerLoop.set(opadBase, 0);

  const u = new Uint8Array(32);
  const t = new Uint8Array(32);

  const blocks = Math.ceil(keyLen / 32);
  const out = new Uint8Array(blocks * 32);

  for (let b = 1; b <= blocks; b += 1) {
    innerInitial[64 + salt.length] = (b >>> 24) & 0xff;
    innerInitial[64 + salt.length + 1] = (b >>> 16) & 0xff;
    innerInitial[64 + salt.length + 2] = (b >>> 8) & 0xff;
    innerInitial[64 + salt.length + 3] = b & 0xff;

    sha256CompressInto(innerInitial, innerInitial.length, outerLoop, 64);
    sha256CompressInto(outerLoop, 96, u, 0);
    t.set(u);

    for (let i = 1; i < iterations; i += 1) {
      innerLoop.set(u, 64);
      sha256CompressInto(innerLoop, 96, outerLoop, 64);
      sha256CompressInto(outerLoop, 96, u, 0);
      for (let j = 0; j < 32; j += 1) t[j] = (t[j] ?? 0) ^ (u[j] ?? 0);
    }
    out.set(t, (b - 1) * 32);
  }
  return out.subarray(0, keyLen);
}

// ── Pure-JS Mini WASM i32 Stack-VM Interpreter ───────────────────────────────

interface WasmFuncDef {
  paramCount: number;
  hasReturn: boolean;
  localCount: number;
  code: Uint8Array;
}

interface BlockFrame {
  kind: "block" | "loop" | "if";
  startPc: number;
  endPc: number;
  elsePc: number;
  stackHeight: number;
}

export interface FlixWasmInstance {
  memory: Uint8Array;
  call(exportName: string, ...args: number[]): number;
}

function readUleb(bytes: Uint8Array, ref: { pos: number }): number {
  let result = 0;
  let shift = 0;
  while (ref.pos < bytes.length) {
    const b = bytes[ref.pos++]!;
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result >>> 0;
    shift += 7;
  }
  return result >>> 0;
}

function readSleb(bytes: Uint8Array, ref: { pos: number }): number {
  let result = 0;
  let shift = 0;
  let b = 0;
  while (ref.pos < bytes.length) {
    b = bytes[ref.pos++]!;
    result |= (b & 0x7f) << shift;
    shift += 7;
    if ((b & 0x80) === 0) break;
  }
  if (shift < 32 && (b & 0x40) !== 0) {
    result |= ~0 << shift;
  }
  return result | 0;
}

function precomputeControlFlow(code: Uint8Array): Map<number, { endPc: number; elsePc: number }> {
  const map = new Map<number, { endPc: number; elsePc: number }>();
  const stack: Array<{ startPc: number; elsePc: number }> = [];
  const ref = { pos: 0 };

  while (ref.pos < code.length) {
    const pc = ref.pos;
    const op = code[ref.pos++]!;
    if (op === 0x02 || op === 0x03 || op === 0x04) {
      // blocktype (single byte 0x40/0x7f or sleb)
      readSleb(code, ref);
      stack.push({ startPc: pc, elsePc: -1 });
    } else if (op === 0x05) {
      const top = stack[stack.length - 1];
      if (top) top.elsePc = pc;
    } else if (op === 0x0b) {
      const top = stack.pop();
      if (top) map.set(top.startPc, { endPc: pc, elsePc: top.elsePc });
    } else if (op === 0x0c || op === 0x0d || op === 0x10 || op === 0x20 || op === 0x21 || op === 0x22 || op === 0x23 || op === 0x24) {
      readUleb(code, ref);
    } else if (op === 0x0e) {
      const cnt = readUleb(code, ref);
      for (let i = 0; i <= cnt; i += 1) readUleb(code, ref);
    } else if (op === 0x11) {
      readUleb(code, ref);
      readUleb(code, ref);
    } else if ((op >= 0x28 && op <= 0x3e)) {
      readUleb(code, ref); // align
      readUleb(code, ref); // offset
    } else if (op === 0x3f || op === 0x40) {
      readUleb(code, ref);
    } else if (op === 0x41) {
      readSleb(code, ref);
    } else if (op === 0x42) {
      // i64.const
      while (ref.pos < code.length && (code[ref.pos++]! & 0x80) !== 0) {
        // skip
      }
    } else if (op === 0x43) {
      ref.pos += 4;
    } else if (op === 0x44) {
      ref.pos += 8;
    }
  }
  return map;
}

export function instantiateFlixWasm(wasmBytes: Uint8Array): FlixWasmInstance {
  if (
    wasmBytes.length < 8 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
  ) {
    throw new Error("Invalid WASM magic header");
  }

  const types: Array<{ paramCount: number; hasReturn: boolean }> = [];
  const funcTypeIndices: number[] = [];
  const globals: number[] = [];
  const exportsMap = new Map<string, { kind: number; index: number }>();
  const funcs: WasmFuncDef[] = [];
  const memory = new Uint8Array(65536 * 2); // 2 pages = 128 KB
  const memView = new DataView(memory.buffer);

  const ref = { pos: 8 };
  while (ref.pos < wasmBytes.length) {
    const secId = wasmBytes[ref.pos++]!;
    const secLen = readUleb(wasmBytes, ref);
    const secEnd = ref.pos + secLen;

    if (secId === 1) {
      const count = readUleb(wasmBytes, ref);
      for (let i = 0; i < count; i += 1) {
        ref.pos += 1; // 0x60
        const pCount = readUleb(wasmBytes, ref);
        ref.pos += pCount;
        const rCount = readUleb(wasmBytes, ref);
        ref.pos += rCount;
        types.push({ paramCount: pCount, hasReturn: rCount > 0 });
      }
    } else if (secId === 3) {
      const count = readUleb(wasmBytes, ref);
      for (let i = 0; i < count; i += 1) {
        funcTypeIndices.push(readUleb(wasmBytes, ref));
      }
    } else if (secId === 6) {
      const count = readUleb(wasmBytes, ref);
      for (let i = 0; i < count; i += 1) {
        ref.pos += 2; // valtype + mutability
        let initVal = 0;
        while (ref.pos < secEnd) {
          const op = wasmBytes[ref.pos++]!;
          if (op === 0x0b) break;
          if (op === 0x41) initVal = readSleb(wasmBytes, ref);
        }
        globals.push(initVal | 0);
      }
    } else if (secId === 7) {
      const count = readUleb(wasmBytes, ref);
      for (let i = 0; i < count; i += 1) {
        const nameLen = readUleb(wasmBytes, ref);
        const name = bytesToUtf8(wasmBytes.subarray(ref.pos, ref.pos + nameLen));
        ref.pos += nameLen;
        const kind = wasmBytes[ref.pos++]!;
        const index = readUleb(wasmBytes, ref);
        exportsMap.set(name, { kind, index });
      }
    } else if (secId === 10) {
      const count = readUleb(wasmBytes, ref);
      for (let i = 0; i < count; i += 1) {
        const bodySize = readUleb(wasmBytes, ref);
        const bodyEnd = ref.pos + bodySize;
        const localDeclCount = readUleb(wasmBytes, ref);
        let extraLocals = 0;
        for (let l = 0; l < localDeclCount; l += 1) {
          extraLocals += readUleb(wasmBytes, ref);
          ref.pos += 1; // valtype
        }
        const sig = types[funcTypeIndices[i] ?? 0] ?? { paramCount: 0, hasReturn: false };
        funcs.push({
          paramCount: sig.paramCount,
          hasReturn: sig.hasReturn,
          localCount: sig.paramCount + extraLocals,
          code: wasmBytes.subarray(ref.pos, bodyEnd),
        });
        ref.pos = bodyEnd;
      }
    } else if (secId === 11) {
      const count = readUleb(wasmBytes, ref);
      for (let i = 0; i < count; i += 1) {
        const mode = readUleb(wasmBytes, ref);
        if (mode === 0) {
          let offset = 0;
          while (ref.pos < secEnd) {
            const op = wasmBytes[ref.pos++]!;
            if (op === 0x0b) break;
            if (op === 0x41) offset = readSleb(wasmBytes, ref);
          }
          const dataLen = readUleb(wasmBytes, ref);
          memory.set(wasmBytes.subarray(ref.pos, ref.pos + dataLen), offset);
          ref.pos += dataLen;
        }
      }
    }
    ref.pos = secEnd;
  }

  const cfMaps = funcs.map((f) => precomputeControlFlow(f.code));

  function invokeFunc(funcIdx: number, args: number[]): number {
    const fn = funcs[funcIdx];
    const cf = cfMaps[funcIdx];
    if (!fn || !cf) throw new Error(`Missing WASM function #${funcIdx}`);

    const locals = new Int32Array(fn.localCount);
    for (let i = 0; i < fn.paramCount && i < args.length; i += 1) {
      locals[i] = (args[i] ?? 0) | 0;
    }

    const code = fn.code;
    const stack: number[] = [];
    const blocks: BlockFrame[] = [];
    const pcRef = { pos: 0 };
    let steps = 0;
    const MAX_STEPS = 250_000;

    const branchTo = (depth: number): boolean => {
      if (depth >= blocks.length) {
        return true; // branch out of function
      }
      const targetIdx = blocks.length - 1 - depth;
      const target = blocks[targetIdx]!;
      blocks.length = targetIdx + (target.kind === "loop" ? 1 : 0);
      if (target.kind === "loop") {
        pcRef.pos = target.startPc;
      } else {
        pcRef.pos = target.endPc + 1;
      }
      return false;
    };

    while (pcRef.pos < code.length) {
      if (++steps > MAX_STEPS) throw new Error("WASM VM step limit exceeded");
      const pc = pcRef.pos;
      const op = code[pcRef.pos++]!;

      switch (op) {
        case 0x00:
          throw new Error("WASM unreachable trap");
        case 0x01:
          break; // nop
        case 0x02: {
          readSleb(code, pcRef);
          const info = cf.get(pc)!;
          blocks.push({ kind: "block", startPc: pcRef.pos, endPc: info.endPc, elsePc: -1, stackHeight: stack.length });
          break;
        }
        case 0x03: {
          readSleb(code, pcRef);
          const info = cf.get(pc)!;
          blocks.push({ kind: "loop", startPc: pcRef.pos, endPc: info.endPc, elsePc: -1, stackHeight: stack.length });
          break;
        }
        case 0x04: {
          readSleb(code, pcRef);
          const info = cf.get(pc)!;
          const cond = stack.pop() ?? 0;
          if (cond !== 0) {
            blocks.push({ kind: "if", startPc: pcRef.pos, endPc: info.endPc, elsePc: info.elsePc, stackHeight: stack.length });
          } else if (info.elsePc >= 0) {
            blocks.push({ kind: "if", startPc: info.elsePc + 1, endPc: info.endPc, elsePc: -1, stackHeight: stack.length });
            pcRef.pos = info.elsePc + 1;
          } else {
            pcRef.pos = info.endPc + 1;
          }
          break;
        }
        case 0x05: {
          const top = blocks.pop();
          if (top) pcRef.pos = top.endPc + 1;
          break;
        }
        case 0x0b: {
          if (blocks.length > 0) {
            blocks.pop();
          } else {
            return fn.hasReturn ? (stack.pop() ?? 0) | 0 : 0;
          }
          break;
        }
        case 0x0c: {
          const depth = readUleb(code, pcRef);
          if (branchTo(depth)) return fn.hasReturn ? (stack.pop() ?? 0) | 0 : 0;
          break;
        }
        case 0x0d: {
          const depth = readUleb(code, pcRef);
          const cond = stack.pop() ?? 0;
          if (cond !== 0) {
            if (branchTo(depth)) return fn.hasReturn ? (stack.pop() ?? 0) | 0 : 0;
          }
          break;
        }
        case 0x0f:
          return fn.hasReturn ? (stack.pop() ?? 0) | 0 : 0;
        case 0x10: {
          const calleeIdx = readUleb(code, pcRef);
          const callee = funcs[calleeIdx];
          if (!callee) throw new Error(`Missing callee #${calleeIdx}`);
          const callArgs = new Array<number>(callee.paramCount);
          for (let i = callee.paramCount - 1; i >= 0; i -= 1) {
            callArgs[i] = stack.pop() ?? 0;
          }
          const rv = invokeFunc(calleeIdx, callArgs);
          if (callee.hasReturn) stack.push(rv);
          break;
        }
        case 0x1a:
          stack.pop();
          break;
        case 0x1b: {
          const c = stack.pop() ?? 0;
          const v2 = stack.pop() ?? 0;
          const v1 = stack.pop() ?? 0;
          stack.push(c !== 0 ? v1 : v2);
          break;
        }
        case 0x20:
          stack.push(locals[readUleb(code, pcRef)] ?? 0);
          break;
        case 0x21:
          locals[readUleb(code, pcRef)] = (stack.pop() ?? 0) | 0;
          break;
        case 0x22: {
          const idx = readUleb(code, pcRef);
          const val = (stack[stack.length - 1] ?? 0) | 0;
          locals[idx] = val;
          break;
        }
        case 0x23:
          stack.push(globals[readUleb(code, pcRef)] ?? 0);
          break;
        case 0x24:
          globals[readUleb(code, pcRef)] = (stack.pop() ?? 0) | 0;
          break;
        case 0x28: {
          readUleb(code, pcRef);
          const offset = readUleb(code, pcRef);
          const addr = ((stack.pop() ?? 0) >>> 0) + offset;
          stack.push(memView.getInt32(addr, true));
          break;
        }
        case 0x2c: {
          readUleb(code, pcRef);
          const offset = readUleb(code, pcRef);
          const addr = ((stack.pop() ?? 0) >>> 0) + offset;
          const b = memory[addr] ?? 0;
          stack.push(b >= 128 ? b - 256 : b);
          break;
        }
        case 0x2d: {
          readUleb(code, pcRef);
          const offset = readUleb(code, pcRef);
          const addr = ((stack.pop() ?? 0) >>> 0) + offset;
          stack.push(memory[addr] ?? 0);
          break;
        }
        case 0x36: {
          readUleb(code, pcRef);
          const offset = readUleb(code, pcRef);
          const val = (stack.pop() ?? 0) | 0;
          const addr = ((stack.pop() ?? 0) >>> 0) + offset;
          memView.setInt32(addr, val, true);
          break;
        }
        case 0x3a: {
          readUleb(code, pcRef);
          const offset = readUleb(code, pcRef);
          const val = (stack.pop() ?? 0) & 0xff;
          const addr = ((stack.pop() ?? 0) >>> 0) + offset;
          memory[addr] = val;
          break;
        }
        case 0x41:
          stack.push(readSleb(code, pcRef));
          break;
        case 0x45:
          stack.push((stack.pop() ?? 0) === 0 ? 1 : 0);
          break;
        case 0x46: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a === b ? 1 : 0);
          break;
        }
        case 0x47: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a !== b ? 1 : 0);
          break;
        }
        case 0x48: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a < b ? 1 : 0);
          break;
        }
        case 0x49: {
          const b = (stack.pop() ?? 0) >>> 0;
          const a = (stack.pop() ?? 0) >>> 0;
          stack.push(a < b ? 1 : 0);
          break;
        }
        case 0x4a: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a > b ? 1 : 0);
          break;
        }
        case 0x4b: {
          const b = (stack.pop() ?? 0) >>> 0;
          const a = (stack.pop() ?? 0) >>> 0;
          stack.push(a > b ? 1 : 0);
          break;
        }
        case 0x4c: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a <= b ? 1 : 0);
          break;
        }
        case 0x4d: {
          const b = (stack.pop() ?? 0) >>> 0;
          const a = (stack.pop() ?? 0) >>> 0;
          stack.push(a <= b ? 1 : 0);
          break;
        }
        case 0x4e: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a >= b ? 1 : 0);
          break;
        }
        case 0x4f: {
          const b = (stack.pop() ?? 0) >>> 0;
          const a = (stack.pop() ?? 0) >>> 0;
          stack.push(a >= b ? 1 : 0);
          break;
        }
        case 0x6a: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push((a + b) | 0);
          break;
        }
        case 0x6b: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push((a - b) | 0);
          break;
        }
        case 0x6c: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(Math.imul(a, b) | 0);
          break;
        }
        case 0x71: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a & b);
          break;
        }
        case 0x72: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a | b);
          break;
        }
        case 0x73: {
          const b = (stack.pop() ?? 0) | 0;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a ^ b);
          break;
        }
        case 0x74: {
          const b = (stack.pop() ?? 0) & 31;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a << b);
          break;
        }
        case 0x75: {
          const b = (stack.pop() ?? 0) & 31;
          const a = (stack.pop() ?? 0) | 0;
          stack.push(a >> b);
          break;
        }
        case 0x76: {
          const b = (stack.pop() ?? 0) & 31;
          const a = (stack.pop() ?? 0) >>> 0;
          stack.push((a >>> b) | 0);
          break;
        }
        case 0x77: {
          const b = (stack.pop() ?? 0) & 31;
          const a = (stack.pop() ?? 0) >>> 0;
          stack.push(((a << b) | (a >>> (32 - b))) | 0);
          break;
        }
        case 0x78: {
          const b = (stack.pop() ?? 0) & 31;
          const a = (stack.pop() ?? 0) >>> 0;
          stack.push(((a >>> b) | (a << (32 - b))) | 0);
          break;
        }
        default:
          throw new Error(`Unsupported WASM opcode 0x${op.toString(16)} at pc=${pc}`);
      }
    }

    return fn.hasReturn ? (stack.pop() ?? 0) | 0 : 0;
  }

  return {
    memory,
    call(exportName: string, ...args: number[]): number {
      const exp = exportsMap.get(exportName);
      if (!exp || exp.kind !== 0) {
        throw new Error(`Missing WASM function export "${exportName}"`);
      }
      return invokeFunc(exp.index, args);
    },
  };
}

// ── FlixCloud Embed Parser & Playlist Decryptor ──────────────────────────────

function extractStringField(html: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = html.match(new RegExp(`(?:"${escaped}"|${escaped})\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
  if (!m?.[1]) return null;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1].replace(/\\\//g, "/");
  }
}

function extractBalancedArray(html: string, key: string): string | null {
  const idxRe = new RegExp(`(?:"${key}"|\\b${key})\\s*:\\s*\\[`);
  const m = idxRe.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let inStr: string | null = null;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  return null;
}

function parseLooseJsArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    return JSON.parse(raw) as T[];
  } catch {
    // Convert JS object-literal unquoted keys (e.g. `{url:"...",language:"..."}`) to strict JSON.
    const jsonified = raw.replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)(\s*:)/g, '$1"$2"$3');
    try {
      return JSON.parse(jsonified) as T[];
    } catch {
      return [];
    }
  }
}

export function xorDecodeFlixPlaylist(rawBody: string, pk: Uint8Array): string {
  if (isValidHlsPlaylist(rawBody)) return rawBody;
  if (pk.length === 0) return rawBody;
  const decoded = base64ToBytes(rawBody);
  const out = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) {
    out[i] = (decoded[i] ?? 0) ^ (pk[i % pk.length] ?? 0);
  }
  return bytesToUtf8(out);
}

function mapChapterKind(title: string): SkipKind | null {
  const lower = title.toLowerCase();
  if (lower.includes("opening") || lower === "op" || lower.includes("intro")) return "intro";
  if (lower.includes("ending") || lower === "ed" || lower.includes("outro")) return "outro";
  if (lower.includes("recap")) return "recap";
  return null;
}

export interface FlixCloudExtractOptions extends ExtractorInput {
  isHardsub?: boolean;
  hasDualAudioHint?: boolean;
  allowStale?: boolean;
}

export const flixCloudExtractor: VideoExtractor = {
  id: "flixcloud",
  name: "FlixCloud WASM Player",

  canHandle(embedUrl: string): boolean {
    const host = parseUrl(embedUrl)?.host.toLowerCase() ?? "";
    return host.includes("flixcloud.") || embedUrl.includes("/e/");
  },

  async extract(input: FlixCloudExtractOptions): Promise<ExtractorOutput> {
    const startedAt = Date.now();
    const swr = await withSwrCache<ExtractorOutput>(
      {
        key: `flixcloud:extract:v1:${input.embedUrl}:${input.category}:${input.isHardsub ? "h" : "s"}`,
        ttlMs: 20 * 60_000,
        staleWhileRevalidateMs: 60 * 60_000,
        allowStale: input.allowStale,
        shouldCache: (v) => v.sources.length > 0,
      },
      () => extractFlixCloudUncached(input, startedAt)
    );
    return swr.value;
  },
};

async function extractFlixCloudUncached(
  input: FlixCloudExtractOptions,
  startedAt: number
): Promise<ExtractorOutput> {
    const out = emptyExtractorOutput();
    const totalBudgetMs = input.timeoutMs ?? 15_000;
    const stepTimeout = (capMs: number, minMs = 1_200): number => {
      const rem = totalBudgetMs - (Date.now() - startedAt);
      return Math.max(minMs, Math.min(capMs, rem));
    };
    const embedOrigin = getOrigin(input.embedUrl) || "https://flixcloud.cc";

    const embedHeaders = {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      Referer: input.referer,
    };
    let embedRes = await httpText(input.embedUrl, {
      headers: embedHeaders,
      timeoutMs: stepTimeout(8_500),
      cancelToken: input.cancelToken,
    });
    if (
      !embedRes.ok &&
      (embedRes.status === 0 || embedRes.status >= 500) &&
      totalBudgetMs - (Date.now() - startedAt) >= 4_500
    ) {
      embedRes = await httpText(input.embedUrl, {
        headers: embedHeaders,
        timeoutMs: stepTimeout(6_000),
        cancelToken: input.cancelToken,
      });
    }

    if (!embedRes.ok || !embedRes.body) {
      const classified = classifyHttpFailure(embedRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: input.embedUrl,
        httpStatus: embedRes.status,
        elapsedMs: embedRes.elapsedMs,
        message: `FlixCloud embed returned HTTP ${embedRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    const html = embedRes.body;
    const seed = extractStringField(html, "obfuscation_seed");
    const wPayloadB64 = extractStringField(html, "w_payload");
    const audioType = (extractStringField(html, "audio_type") || "").toLowerCase();

    if (!seed || !wPayloadB64) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: input.embedUrl,
        message: "FlixCloud embed missing obfuscation_seed or w_payload",
        retryable: false,
      });
      return out;
    }

    const e1 = sha256HexStr(sha256HexStr(sha256HexStr(`${seed}0`) + "1") + "2");
    const r1 = sha256HexStr(sha256HexStr(sha256HexStr(`${e1}0`) + "1") + "2");

    const f1B64 = extractStringField(html, `kf_${e1.slice(8, 16)}`);
    const ivB64 = extractStringField(html, `ivf_${e1.slice(16, 24)}`);
    const token = extractStringField(html, `${e1.slice(48, 64)}_${e1.slice(56, 64)}`);
    const f2B64 = extractStringField(html, `${r1.slice(0, 16)}_${r1.slice(16, 24)}`);

    if (!f1B64 || !ivB64 || !token || !f2B64) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: input.embedUrl,
        message: "FlixCloud dynamic seed fields (kf/ivf/token/f2) could not be extracted",
        retryable: false,
      });
      return out;
    }

    const tokenUrl = `${embedOrigin}/api/m3u8/${encodeURIComponent(token)}`;
    const tokRes = await httpText(tokenUrl, {
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "application/json",
        Referer: input.embedUrl,
        Origin: embedOrigin,
      },
      timeoutMs: stepTimeout(6_000),
      cancelToken: input.cancelToken,
    });

    if (!tokRes.ok || !tokRes.body) {
      const classified = classifyHttpFailure(tokRes);
      out.diagnostics.push({
        code: classified.code,
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: tokenUrl,
        httpStatus: tokRes.status,
        elapsedMs: tokRes.elapsedMs,
        message: `FlixCloud /api/m3u8 returned HTTP ${tokRes.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    let tokJson: Record<string, string>;
    try {
      tokJson = JSON.parse(tokRes.body) as Record<string, string>;
    } catch {
      out.diagnostics.push({
        code: "MALFORMED_RESPONSE",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: tokenUrl,
        message: "FlixCloud /api/m3u8 returned non-JSON payload",
        retryable: false,
      });
      return out;
    }

    const encVidB64 = tokJson[sha256HexStr(`${token}vid`).slice(0, 10)];
    const f3B64 = tokJson[sha256HexStr(`${token}key`).slice(0, 10)];
    if (!encVidB64 || !f3B64) {
      out.diagnostics.push({
        code: "EXTRACTOR_BROKEN",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: tokenUrl,
        message: "FlixCloud /api/m3u8 missing dynamic vid/key fields",
        retryable: false,
      });
      return out;
    }

    let masterUrl = "";
    let pk = new Uint8Array(0);
    try {
      const wasm = instantiateFlixWasm(base64ToBytes(wPayloadB64));
      const f1 = base64ToBytes(f1B64);
      const f2 = base64ToBytes(f2B64);
      const f3 = base64ToBytes(f3B64);
      const iv = base64ToBytes(ivB64);
      const encVid = base64ToBytes(encVidB64);

      const f1Ptr = 256;
      const f2Ptr = 512;
      const f3Ptr = 768;
      const outPtr = 1024;
      wasm.memory.set(f1, f1Ptr);
      wasm.memory.set(f2, f2Ptr);
      wasm.memory.set(f3, f3Ptr);

      // CRITICAL: seed global MUST be initialized via _s() prior to _r()
      wasm.call("_s", Number.parseInt(seed.slice(0, 8), 16) >>> 0);
      wasm.call("_r", f1Ptr, f2Ptr, f3Ptr, outPtr, f1.length);
      const combined = wasm.memory.slice(outPtr, outPtr + f1.length);

      const pkPtr = wasm.call("_c") >>> 0;
      pk = wasm.memory.slice(pkPtr, pkPtr + 32);

      const hostCrypto = getHost().crypto;
      const pbk =
        typeof hostCrypto?.pbkdf2Sha256Base64 === "function"
          ? base64ToBytes(
              await hostCrypto.pbkdf2Sha256Base64(
                bytesToBase64(combined),
                bytesToBase64(utf8ToBytes(seed)),
                1000,
                32
              )
            )
          : pbkdf2Sha256(combined, utf8ToBytes(seed), 1000, 32);
      for (let i = 0; i < pbk.length; i += 1) {
        pbk[i] = (pbk[i] ?? 0) ^ (seed.charCodeAt(i % seed.length) & 0xff);
      }
      const aesKey =
        typeof hostCrypto?.hashBase64 === "function"
          ? base64ToBytes(await hostCrypto.hashBase64("SHA-256", bytesToBase64(pbk), "base64"))
          : sha256Bytes(pbk);

      masterUrl = (
        await getHost().crypto.aesDecryptUtf8(
          bytesToBase64(encVid),
          bytesToBase64(aesKey),
          bytesToBase64(iv),
          "AES-CBC"
        )
      ).trim();
    } catch (err) {
      out.diagnostics.push({
        code: "KEY_EXPIRED",
        severity: "error",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: input.embedUrl,
        message: `FlixCloud WASM/AES decryption failed: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      });
      return out;
    }

    if (!masterUrl || !/^https?:\/\//i.test(masterUrl)) {
      out.diagnostics.push({
        code: "NO_SERVERS",
        severity: "warn",
        stage: "extract",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: input.embedUrl,
        message: "FlixCloud decrypted URL is empty or invalid",
        retryable: false,
      });
      return out;
    }

    const streamHeaders: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Referer: `${embedOrigin}/`,
      Origin: embedOrigin,
    };

    let quality = "auto";
    let bitrate: number | undefined;
    let codec: string | undefined;
    let audioTracks: ReturnType<typeof parseHlsMaster>["audioTracks"] | undefined;
    let inlinePlaylist: string | undefined;

    const m3u8Res = await httpText(masterUrl, {
      headers: streamHeaders,
      timeoutMs: stepTimeout(7_000),
      cancelToken: input.cancelToken,
    });

    if (m3u8Res.ok && m3u8Res.body) {
      const decodedM3u8 = xorDecodeFlixPlaylist(m3u8Res.body, pk);
      if (isValidHlsPlaylist(decodedM3u8)) {
        const effectiveBase = m3u8Res.url || masterUrl;
        const parsed = parseHlsMaster(decodedM3u8, effectiveBase);
        quality = parsed.bestQuality;
        bitrate = parsed.bestBitrate;
        codec = parsed.bestCodec;
        if (parsed.audioTracks.length > 0) audioTracks = parsed.audioTracks;

        let rewrittenMaster = rewriteHlsPlaylistUrls(decodedM3u8, effectiveBase);

        // FlixCloud child playlists (variants + audio tracks) are all XOR-obfuscated with `pk`.
        // Decrypt ALL variants and audio tracks concurrently in a single RTT to preserve full ABR
        // quality selection (1080p/720p/480p) without stalling playback on sequential fetches.
        if (parsed.variants.length > 0 && !isCancelled(input.cancelToken)) {
          const masterLines = rewrittenMaster.split("\n");
          const audioUris: string[] = [];
          for (const rawLine of masterLines) {
            if (!rawLine.startsWith("#EXT-X-MEDIA:") || !rawLine.includes("TYPE=AUDIO")) continue;
            const uriMatch = rawLine.match(/URI="([^"]+)"/i);
            if (!uriMatch?.[1]) continue;
            // Skip fetching unneeded audio language tracks when caller only asked for sub or dub
            if (input.category === "sub" && /\bLANGUAGE="(en|eng)"/i.test(rawLine) && audioUris.length > 0) continue;
            if (input.category === "dub" && /\bLANGUAGE="(ja|jpn|und)"/i.test(rawLine) && !/NAME="[^"]*eng/i.test(rawLine)) continue;
            audioUris.push(uriMatch[1]);
          }

          // Keep top 2 video variants (e.g. 1080p + 720p) to minimize RTTs while preserving ABR fallback
          const variantUrls = parsed.variants.slice(0, 2).map((v) => v.url);
          const allChildUrls = [...new Set([...variantUrls, ...audioUris.slice(0, 4)])];
          const replacements = new Map<string, string>();
          const decodedVariants = new Map<string, string>();

          await Promise.all(
            allChildUrls.map(async (childUrl) => {
              if (isCancelled(input.cancelToken)) return;
              const childRes = await httpText(childUrl, {
                headers: streamHeaders,
                timeoutMs: stepTimeout(5_500),
                cancelToken: input.cancelToken,
              });
              if (!childRes.ok || !childRes.body) return;
              const decodedChild = xorDecodeFlixPlaylist(childRes.body, pk);
              if (!isValidHlsPlaylist(decodedChild)) return;
              const childRewritten = rewriteHlsPlaylistUrls(decodedChild, childRes.url || childUrl);
              decodedVariants.set(childUrl, childRewritten);
              replacements.set(
                childUrl,
                `data:application/vnd.apple.mpegurl;base64,${bytesToBase64(utf8ToBytes(childRewritten))}`
              );
            })
          );

          if ((!audioTracks || audioTracks.length === 0) && parsed.variants.length === 1) {
            const singleMedia = decodedVariants.get(parsed.variants[0]!.url);
            if (singleMedia) inlinePlaylist = singleMedia;
          } else if (replacements.size > 0) {
            const outLines: string[] = [];
            for (let i = 0; i < masterLines.length; i += 1) {
              let line = masterLines[i]!;
              if (line.startsWith("#EXT-X-MEDIA:")) {
                for (const [origUri, dataUri] of replacements.entries()) {
                  if (line.includes(origUri)) {
                    line = line.split(origUri).join(dataUri);
                  }
                }
                outLines.push(line);
              } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
                const nextLine = (masterLines[i + 1] || "").trim();
                const replaced = replacements.get(nextLine);
                if (replaced) {
                  outLines.push(line);
                  outLines.push(replaced);
                }
                i += 1;
              } else {
                outLines.push(line);
              }
            }
            inlinePlaylist = outLines.join("\n");
          }
        }

        if (!inlinePlaylist) {
          inlinePlaylist = rewrittenMaster;
        }
      }
    } else if (!m3u8Res.ok) {
      const classified = classifyHttpFailure(m3u8Res);
      out.diagnostics.push({
        code: m3u8Res.status === 403 || m3u8Res.status === 404 ? "SEGMENT_BLOCKED" : classified.code,
        severity: "warn",
        stage: "playlist",
        extensionId: input.extensionId,
        resource: "streams",
        extractor: "flixcloud",
        server: input.server,
        url: masterUrl,
        httpStatus: m3u8Res.status,
        elapsedMs: m3u8Res.elapsedMs,
        message: `FlixCloud master playlist returned HTTP ${m3u8Res.status}`,
        retryable: classified.retryable,
        hint: classified.hint,
      });
      return out;
    }

    // Parse embedded fonts, subtitles, and chapters from embed page
    const rawFonts = parseLooseJsArray<string>(extractBalancedArray(html, "extracted_fonts"))
      .filter((u) => typeof u === "string" && u.length > 0)
      .map((u) => resolveUrl(input.embedUrl, u));

    const rawSubs = parseLooseJsArray<{
      url?: string;
      file?: string;
      language?: string;
      label?: string;
      lang?: string;
      default?: boolean;
    }>(extractBalancedArray(html, "subtitles"));

    const hasAss = rawSubs.some((s) => (s.url || s.file || "").toLowerCase().includes(".ass"));
    const isHardsub = Boolean(input.isHardsub || input.subType === "hard");
    const isDual =
      !isHardsub &&
      (audioType === "dual" ||
        Boolean(input.hasDualAudioHint) ||
        (audioTracks !== undefined && audioTracks.length >= 2));

    let presentation: StreamPresentation;
    let category: AudioCategory = input.category;
    let audioLangs: string[];
    if (isHardsub) {
      presentation = "hardsub";
      category = "sub";
      audioLangs = ["ja"];
    } else if (isDual) {
      presentation = audioTracks && audioTracks.length >= 3 ? "multi-audio" : "dual-audio";
      audioLangs =
        audioTracks && audioTracks.length > 0
          ? [...new Set(audioTracks.map((a) => a.language))]
          : ["ja", "en"];
    } else if (input.category === "dub" || audioType === "dub") {
      presentation = "dub";
      category = "dub";
      audioLangs = ["en"];
    } else {
      presentation = "softsub";
      audioLangs = ["ja"];
    }

    const source = createStreamSource({
      url: masterUrl,
      format: "hls",
      quality,
      codec,
      bitrate,
      extensionId: input.extensionId,
      providerAlias: input.providerAlias || "FlixCloud",
      server: input.server,
      category,
      subType: isHardsub ? "hard" : presentation === "dub" ? "dub" : "soft",
      presentation,
      audioLangs,
      burnedInSubLang: isHardsub ? "en" : undefined,
      hasStyledAssSubtitles: hasAss,
      headers: streamHeaders,
      audioTracks,
      inlinePlaylist,
      latencyMs: Date.now() - startedAt,
      serverBonus: input.serverBonus,
    });
    out.sources.push(source);

    for (const sub of rawSubs) {
      const subUrl = sub.url || sub.file;
      if (!subUrl) continue;
      const absUrl = resolveUrl(input.embedUrl, subUrl);
      const isAss = absUrl.toLowerCase().includes(".ass") || absUrl.toLowerCase().includes(".ssa");
      const track: SubtitleTrack | null = normalizeSubtitleTrack({
        url: absUrl,
        label: sub.language || sub.label || sub.lang,
        language: sub.lang || sub.language || sub.label,
        isDefault: Boolean(sub.default),
        extensionId: input.extensionId,
        sourceExtensionId: input.extensionId,
        boundStreamId: source.streamId,
        isExternal: false,
        headers: streamHeaders,
        fontUrls: isAss && rawFonts.length > 0 ? rawFonts : undefined,
      });
      if (track) out.subtitles.push(track);
    }

    const rawChapters = parseLooseJsArray<{ start?: number; end?: number; title?: string }>(
      extractBalancedArray(html, "chapters")
    );
    for (const ch of rawChapters) {
      if (typeof ch.start !== "number" || typeof ch.end !== "number" || !ch.title) continue;
      const kind = mapChapterKind(ch.title);
      if (!kind) continue;
      const marker: SkipMarker | null = normalizeSkipMarker({
        kind,
        startSeconds: ch.start,
        endSeconds: ch.end,
        source: input.extensionId,
      });
      if (marker) out.skipMarkers.push(marker);
    }

    return out;
}
