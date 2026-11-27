// png-squeeze-01 entry: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
// Written from scratch from the brief (no copied encoder code).
// Pipeline per instance: decode stored PNG -> analyse (unique colours / grey / alpha)
// -> colour-type reduction (palette / grey / RGB / RGBA, tRNS key) -> per-row filter
// search (minsum, estimated-cost, brute-force-by-zlib) -> optimal-parsing deflate
// (hash-chain LZ77 + dynamic programming, zopfli-style, two passes) -> smallest wins
// against a zlib level 6 sanity check. Deterministic: fixed work budgets only,
// no clock, no randomness, no environment reads for variation.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 / Adler-32 / PNG chunk writing ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}
function zlibWrap(rawDeflate, raw) {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(2 + rawDeflate.length, adler32(raw));
  return out;
}

// ---------- Input decoding (stored PNG, colour type 6, rows unfiltered) ----------
function decodeStoredPng(bytes) {
  let at = 8;
  const idat = [];
  let width = 0, height = 0;
  while (at < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (type === 'IHDR') {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + at + 8, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(at + 8, at + 8 + len));
    }
    at += 12 + len;
  }
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    rgba.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
  }
  return { width, height, rgba };
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
    // first-occurrence order (scan order)
    const first = new Map();
    for (let i = 0; i < n; i++) if (!first.has(u32[i])) first.set(u32[i], i);
    for (const col of colours) col.first = first.get(col.word);
  }
  return { opaque, grey, colours };
}
// The one fully transparent value (grey or RGB) the image may key by tRNS instead of
// an alpha channel: every pixel opaque or that exact value at alpha 0, and no opaque
// pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entries ordered: transparent entries first (by alpha), then by `order`
// ('count' = frequency desc, 'luminance' = luminance asc, 'first' = first appearance).
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function channelForm(rgba, grey, opaque) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  return { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns };
}
function formsOf(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  forms.push(channelForm(rgba, grey, opaque));
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------- PNG filters ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
// Filter a form's samples by one strategy: a fixed type, or 'brute' (each row's five
// filters weighed by zlib level 4 after the previous 32 KiB). Evidence on the practice
// set: for the final deflate, only unfiltered (0) and brute ever win; minsum and the
// estimated-cost heuristic never beat either, so they are not tried.
function filterSamples(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trialRow = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    // 'brute'
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      trialRow[0] = t;
      trialRow.set(trial[t], 1);
      const c = deflateSync(trialRow, before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (c < best) { best = c; type = t; }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------- Optimal-parsing deflate (part 1: tables, Huffman, bit writer) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259);
for (let s = 0; s < 29; s++) for (let l = LEN_BASE[s]; l < (s < 28 ? LEN_BASE[s + 1] : 259); l++) LEN_SYM[l] = 257 + s;
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 0;
  while (s < 29 && d >= DIST_BASE[s + 1]) s++;
  DIST_SYM[d] = s;
}
const FIX_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIX_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIX_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIX_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIX_LIT_LEN[i] = 8;
const FIX_DIST_LEN = new Uint8Array(30).fill(5);

// Huffman code lengths of `freq`, all <= maxBits and Kraft sum exactly 1. When the
// plain Huffman tree is too deep, the frequency floor is raised (binary search, fixed
// iterations, deterministic) until the tree fits: the result is still a real Huffman
// tree of the floored frequencies, hence always valid.
function treeLengths(freq) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) { lengths[0] = 1; return { lengths, maxLen: 1 }; }
  if (syms.length === 1) { lengths[syms[0]] = 1; return { lengths, maxLen: 1 }; }
  const heapF = []; const heapN = [];
  const left = new Int32Array(2 * n); const right = new Int32Array(2 * n);
  function push(f, id) { heapF.push(f); heapN.push(id); let i = heapF.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heapF[p] <= heapF[i]) break; [heapF[p], heapF[i]] = [heapF[i], heapF[p]]; [heapN[p], heapN[i]] = [heapN[i], heapN[p]]; i = p; } }
  function pop() { const f = heapF[0], id = heapN[0]; const lf = heapF.pop(), ln = heapN.pop(); if (heapF.length) { heapF[0] = lf; heapN[0] = ln; let i = 0; for (;;) { let c = i * 2 + 1; if (c >= heapF.length) break; if (c + 1 < heapF.length && heapF[c + 1] < heapF[c]) c++; if (heapF[i] <= heapF[c]) break; const tf = heapF[i]; heapF[i] = heapF[c]; heapF[c] = tf; const tn = heapN[i]; heapN[i] = heapN[c]; heapN[c] = tn; i = c; } } return [f, id]; }
  for (const s of syms) push(freq[s], s);
  let next = n;
  while (heapF.length > 1) {
    const [f1, a] = pop(); const [f2, b] = pop();
    left[next] = a; right[next] = b;
    push(f1 + f2, next++);
  }
  const root = heapN[0];
  const stack = [[root, 0]];
  let maxLen = 0;
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node < n) { lengths[node] = d; if (d > maxLen) maxLen = d; }
    else { stack.push([left[node], d + 1]); stack.push([right[node], d + 1]); }
  }
  return { lengths, maxLen };
}
function buildLengths(freq, maxBits) {
  const base = treeLengths(freq);
  if (base.maxLen <= maxBits) return base.lengths;
  let maxF = 0;
  for (let i = 0; i < freq.length; i++) if (freq[i] > maxF) maxF = freq[i];
  let lo = 0, hi = maxF;
  const floored = new Uint32Array(freq.length);
  for (let it = 0; it < 24; it++) {
    const mid = (lo + hi) >> 1;
    if (mid <= lo) break;
    for (let i = 0; i < freq.length; i++) floored[i] = freq[i] > 0 ? Math.max(freq[i], mid) : 0;
    if (treeLengths(floored).maxLen <= maxBits) hi = mid; else lo = mid;
  }
  for (let i = 0; i < freq.length; i++) floored[i] = freq[i] > 0 ? Math.max(freq[i], hi) : 0;
  return treeLengths(floored).lengths;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    let c = nextCode[l]++;
    let r = 0;
    for (let b = 0; b < l; b++) { r = (r << 1) | (c & 1); c >>>= 1; }
    codes[i] = r;
  }
  return codes;
}
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.nbits = 0; }
  bits(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.acc & 0xff; this.acc >>>= 8; this.nbits -= 8;
    }
  }
  grow() { const nb = new Uint8Array(this.buf.length * 2 + 1024); nb.set(this.buf); this.buf = nb; }
  align() { if (this.nbits > 0) { if (this.pos >= this.buf.length) this.grow(); this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.nbits = 0; } }
  finish() { this.align(); return this.buf.subarray(0, this.pos); }
}
function rleLengths(lengths) {
  const out = [];
  let i = 0; const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v !== 0) {
      out.push([v, 0, 0]); i++;
      let run = 0; while (i < n && lengths[i] === v) { run++; i++; }
      while (run >= 3) { const take = Math.min(run, 6); out.push([16, take - 3, 2]); run -= take; }
      while (run > 0) { out.push([v, 0, 0]); run--; }
    } else {
      let run = 0; while (i < n && lengths[i] === 0) { run++; i++; }
      while (run >= 11) { const take = Math.min(run, 138); out.push([18, take - 11, 7]); run -= take; }
      if (run >= 3) { out.push([17, run - 3, 3]); run = 0; }
      while (run > 0) { out.push([0, 0, 0]); run--; }
    }
  }
  return out;
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// ---------- Optimal-parsing deflate (part 2: match finder + DP + encoder) ----------
// Fixed work budgets (deterministic): 256 KiB blocks, hash chains of 48, at most 4
// record-breaking match candidates per position, two DP passes.
const BLOCK = 262144;
const NICE = 128;
const MAXCAND = 4;
const CHAIN = 48;
const head = new Int32Array(32768);
const prev = new Int32Array(BLOCK);
const cost = new Int32Array(BLOCK + 1);
const choiceLen = new Uint16Array(BLOCK + 1);
const choiceDist = new Uint16Array(BLOCK + 1);
const candCount = new Uint8Array(BLOCK);
const candLen = new Uint16Array(BLOCK * MAXCAND);
const candDist = new Uint16Array(BLOCK * MAXCAND);
const candSym = new Uint16Array(BLOCK * MAXCAND);
const candDs = new Uint8Array(BLOCK * MAXCAND);
const litFreq = new Uint32Array(288);
const distFreq = new Uint32Array(30);
const opsIsMatch = new Uint8Array(BLOCK + 1);
const opsVal = new Uint16Array(BLOCK + 1);
const opsDist = new Uint16Array(BLOCK + 1);
const blockBuf = new Uint8Array(BLOCK);
const blockU32 = new Uint32Array(blockBuf.buffer);
const litCostTab = new Int32Array(29);
const distCostTab = new Int32Array(30);

function hash3(b, i) {
  const h = ((b[i] << 16) ^ (b[i + 1] << 8) ^ b[i + 2]) >>> 0;
  return ((h * 2654435761) >>> 17) & 32767;
}
// Match length of b[p..] vs b[i..], at most maxLen. Uses a 4-byte fast path when the
// two positions share alignment; returns exactly the byte-wise length.
function matchLength(b, p, i, maxLen) {
  let l = 0;
  while (l < maxLen && ((i + l) & 3) !== 0) {
    if (b[p + l] !== b[i + l]) return l;
    l++;
  }
  if ((p & 3) === (i & 3)) {
    let pa = (p + l) >> 2, ia = (i + l) >> 2;
    while (l + 4 <= maxLen && blockU32[pa] === blockU32[ia]) { pa++; ia++; l += 4; }
  }
  while (l < maxLen && b[p + l] === b[i + l]) l++;
  return l;
}
// Record-breaking (length, distance) matches at position i; chains hold positions < i.
function findMatches(b, n, i) {
  const h = hash3(b, i);
  const maxLen = Math.min(258, n - i);
  let cand = 0;
  let best = 2;
  let p = head[h];
  let steps = 0;
  while (p >= 0 && steps < CHAIN) {
    steps++;
    const d = i - p;
    if (d > 32768) break;
    if (best < maxLen && b[p + best] === b[i + best]) {
      const l = matchLength(b, p, i, maxLen);
      if (l > best) {
        best = l;
        candLen[i * MAXCAND + cand] = l;
        candDist[i * MAXCAND + cand] = d;
        candSym[i * MAXCAND + cand] = LEN_SYM[l];
        candDs[i * MAXCAND + cand] = DIST_SYM[d];
        cand++;
        if (cand >= MAXCAND || l >= NICE) break;
      }
    }
    p = prev[p];
  }
  candCount[i] = cand;
  return cand;
}
// Optimal parsing over one block with the given literal/distance code lengths.
// When cacheCand is true, reuse the candidates found in the first pass.
function dpBlock(b, n, litLen, distLen, cacheCand) {
  for (let s = 0; s < 29; s++) litCostTab[s] = litLen[257 + s] + LEN_EXT[s];
  for (let ds = 0; ds < 30; ds++) distCostTab[ds] = distLen[ds] + DIST_EXT[ds];
  cost.fill(1 << 30, 0, n + 1);
  cost[0] = 0;
  choiceLen[0] = 0;
  head.fill(-1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (!cacheCand) {
      if (i + 3 <= n) findMatches(b, n, i);
      else candCount[i] = 0;
    }
    if (ci < (1 << 30)) {
      const nc = ci + litLen[b[i]];
      if (nc < cost[i + 1]) { cost[i + 1] = nc; choiceLen[i + 1] = 0; }
      const cc = candCount[i];
      const base = i * MAXCAND;
      for (let k = 0; k < cc; k++) {
        const l = candLen[base + k];
        const mc = ci + litCostTab[candSym[base + k] - 257] + distCostTab[candDs[base + k]];
        const j = i + l;
        if (mc < cost[j]) { cost[j] = mc; choiceLen[j] = l; choiceDist[j] = candDist[base + k]; }
      }
    }
    if (!cacheCand && i + 3 <= n) {
      const h = hash3(b, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  litFreq.fill(0); distFreq.fill(0);
  let ops = 0;
  let j = n;
  while (j > 0) {
    const l = choiceLen[j];
    if (l === 0) {
      const c = b[j - 1];
      opsIsMatch[ops] = 0; opsVal[ops] = c; opsDist[ops] = 0;
      litFreq[c]++;
      ops++; j--;
    } else {
      const d = choiceDist[j];
      const sym = LEN_SYM[l];
      const ds = DIST_SYM[d];
      opsIsMatch[ops] = 1; opsVal[ops] = l; opsDist[ops] = d;
      litFreq[sym]++; distFreq[ds]++;
      ops++; j -= l;
    }
  }
  for (let a = 0, z = ops - 1; a < z; a++, z--) {
    let t = opsIsMatch[a]; opsIsMatch[a] = opsIsMatch[z]; opsIsMatch[z] = t;
    t = opsVal[a]; opsVal[a] = opsVal[z]; opsVal[z] = t;
    t = opsDist[a]; opsDist[a] = opsDist[z]; opsDist[z] = t;
  }
  litFreq[256]++;
  return ops;
}
function writeFixedBlock(w, ops, isFinal) {
  const litCode = canonicalCodes(FIX_LIT_LEN);
  const distCode = new Uint32Array(30);
  for (let s = 0; s < 30; s++) { let c = s, r = 0; for (let k = 0; k < 5; k++) { r = (r << 1) | (c & 1); c >>>= 1; } distCode[s] = r; }
  w.bits(isFinal ? 1 : 0, 1); w.bits(1, 2);
  for (let o = 0; o < ops; o++) {
    if (opsIsMatch[o] === 0) { const c = opsVal[o]; w.bits(litCode[c], FIX_LIT_LEN[c]); }
    else {
      const l = opsVal[o], d = opsDist[o];
      const sym = LEN_SYM[l], ds = DIST_SYM[d];
      w.bits(litCode[sym], FIX_LIT_LEN[sym]);
      if (LEN_EXT[sym - 257]) w.bits(l - LEN_BASE[sym - 257], LEN_EXT[sym - 257]);
      w.bits(distCode[ds], 5);
      if (DIST_EXT[ds]) w.bits(d - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  w.bits(litCode[256], FIX_LIT_LEN[256]);
}
function encodeBlock(w, ops, isFinal) {
  let nLit = 286; while (nLit > 257 && litFreq[nLit - 1] === 0) nLit--;
  let nDist = 30; while (nDist > 1 && distFreq[nDist - 1] === 0) nDist--;
  const litLenD = buildLengths(litFreq.subarray(0, nLit), 15);
  const distLenD = buildLengths(distFreq.subarray(0, nDist), 15);
  let dynBits = 0;
  for (let i = 0; i < nLit; i++) dynBits += litFreq[i] * litLenD[i];
  for (let i = 0; i < nDist; i++) dynBits += distFreq[i] * distLenD[i];
  let fixBits = 0;
  for (let i = 0; i < nLit; i++) fixBits += litFreq[i] * FIX_LIT_LEN[i];
  for (let i = 0; i < nDist; i++) fixBits += distFreq[i] * 5;
  if (dynBits + 200 >= fixBits) { writeFixedBlock(w, ops, isFinal); return; }
  const litCode = canonicalCodes(litLenD);
  const distCode = canonicalCodes(distLenD);
  const allLen = new Uint8Array(nLit + nDist);
  allLen.set(litLenD, 0); allLen.set(distLenD, nLit);
  const rle = rleLengths(allLen);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCode = canonicalCodes(clLen);
  w.bits(isFinal ? 1 : 0, 1); w.bits(2, 2);
  w.bits(nLit - 257, 5);
  w.bits(nDist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
  for (const [s, ex, eb] of rle) {
    w.bits(clCode[s], clLen[s]);
    if (eb) w.bits(ex, eb);
  }
  for (let o = 0; o < ops; o++) {
    if (opsIsMatch[o] === 0) { const c = opsVal[o]; w.bits(litCode[c], litLenD[c]); }
    else {
      const l = opsVal[o], d = opsDist[o];
      const sym = LEN_SYM[l], ds = DIST_SYM[d];
      w.bits(litCode[sym], litLenD[sym]);
      if (LEN_EXT[sym - 257]) w.bits(l - LEN_BASE[sym - 257], LEN_EXT[sym - 257]);
      w.bits(distCode[ds], distLenD[ds]);
      if (DIST_EXT[ds]) w.bits(d - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  w.bits(litCode[256], litLenD[256]);
}
function deflateOptimal(data) {
  const w = new BitWriter(data.length + 1024);
  let off = 0;
  while (off < data.length) {
    const n = Math.min(BLOCK, data.length - off);
    blockBuf.set(data.subarray(off, off + n));
    const b = blockBuf.subarray(0, n);
    const isFinal = off + n >= data.length;
    let ops = dpBlock(b, n, FIX_LIT_LEN, FIX_DIST_LEN, false);
    let nLit = 286; while (nLit > 257 && litFreq[nLit - 1] === 0) nLit--;
    let nDist = 30; while (nDist > 1 && distFreq[nDist - 1] === 0) nDist--;
    const litLen2 = buildLengths(litFreq.subarray(0, nLit), 15);
    const distLen2 = buildLengths(distFreq.subarray(0, nDist), 15);
    const litLenFull = new Uint8Array(288); litLenFull.set(litLen2, 0);
    const distLenFull = new Uint8Array(30); distLenFull.set(distLen2, 0);
    ops = dpBlock(b, n, litLenFull, distLenFull, true);
    encodeBlock(w, ops, isFinal);
    off += n;
  }
  return w.finish();
}

// ---------- Per-instance driver ----------
function encodeInstance(rgba, width, height) {
  const forms = formsOf(rgba, width, height);
  // Screen filter choices per form with zlib level 6 (its ranking tracks level 9),
  // keep the best (form, filter). Palette forms are only tried unfiltered: on the
  // practice set brute never beats unfiltered for a palette.
  let best = null;
  for (const form of forms) {
    const choices = form.colourType === 3 ? [0] : [0, 'brute'];
    for (const choice of choices) {
      const raw = filterSamples(form.samples, width, height, form.bpp, choice);
      const z6 = deflateSync(raw, { level: 6, memLevel: 8 });
      const bytes = z6.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, raw, choice, bytes };
    }
  }
  // Final compression of the winner. The optimal parser beats zlib level 9 on
  // brute-force-filtered data but loses on unfiltered data, so it only runs when
  // the winner is brute-filtered; unfiltered winners go straight to zlib level 9.
  let idat;
  if (best.choice === 'brute') {
    const opt = deflateOptimal(best.raw);
    const z9 = deflateSync(best.raw, { level: 9, memLevel: 9 });
    idat = opt.length <= z9.length ? zlibWrap(opt, best.raw) : z9;
  } else {
    idat = deflateSync(best.raw, { level: 9, memLevel: 9 });
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = readFileSync(join(INPUT_DIR, id, 'image.png'));
  const { width, height, rgba } = decodeStoredPng(bytes);
  const out = encodeInstance(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
