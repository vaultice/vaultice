// Crusader Vault SDK: ML-DSA-65 key data for the on-chain verifier.
// The vault's verifier needs two precomputed blobs per primary key (see contracts/pq/MLDSA65Verifier.sol):
//   A = Â = ExpandA(rho) in the NTT domain, k*l = 30 polynomials, 256 coefficients, 3 bytes each (big-endian)
//   B = tr (64 bytes) || NTT(t1 * 2^13), k = 6 polynomials, same encoding
// The contract's checkExpansion(pk, A, B) recomputes both, so anyone can audit what a vault relies on.
"use strict";
const { shake128, shake256 } = require("@noble/hashes/sha3.js");
const { keccak_256 } = require("@noble/hashes/sha3.js");

const Q = 8380417n, N = 256, K = 6, L = 5, D = 13;
const q = 8380417;

// zetas[i] = 1753^brv8(i) mod q (FIPS 204 Appendix B)
const ZETAS = (() => {
  const brv = (x) => { let r = 0; for (let i = 0; i < 8; i++) r |= ((x >> i) & 1) << (7 - i); return r; };
  const pow = (b, e) => { let r = 1n, x = BigInt(b); let y = BigInt(e); while (y > 0n) { if (y & 1n) r = (r * x) % Q; x = (x * x) % Q; y >>= 1n; } return Number(r); };
  return Array.from({ length: 256 }, (_, i) => pow(1753, brv(i)));
})();

const mul = (a, b) => Number((BigInt(a) * BigInt(b)) % Q);

/** FIPS 204 Algorithm 41 (NTT). */
function ntt(w) {
  const a = w.slice();
  let m = 0;
  for (let len = 128; len >= 1; len >>= 1) {
    for (let start = 0; start < 256; start += 2 * len) {
      const z = ZETAS[++m];
      for (let j = start; j < start + len; j++) {
        const t = mul(z, a[j + len]);
        a[j + len] = (a[j] - t + q) % q;
        a[j] = (a[j] + t) % q;
      }
    }
  }
  return a;
}

/** FIPS 204 Algorithm 30 (RejNTTPoly): coefficients sampled straight into the NTT domain. */
function rejNttPoly(seed) {
  const out = [];
  const xof = shake128.create({ dkLen: 0 });
  xof.update(seed);
  let buf = new Uint8Array(0), off = 0;
  while (out.length < N) {
    if (off + 3 > buf.length) { buf = xof.xof(168); off = 0; }
    const v = buf[off] | (buf[off + 1] << 8) | ((buf[off + 2] & 0x7f) << 16);
    off += 3;
    if (v < q) out.push(v);
  }
  return out;
}

const put3 = (dst, at, v) => { dst[at] = (v >> 16) & 0xff; dst[at + 1] = (v >> 8) & 0xff; dst[at + 2] = v & 0xff; };

/** Precomputed A and B blobs for a 1,952-byte ML-DSA-65 public key. */
function expandKey(pk) {
  if (pk.length !== 1952) throw new Error("ML-DSA-65 public key must be 1952 bytes");
  const rho = pk.slice(0, 32);
  const A = new Uint8Array(K * L * 768);
  for (let r = 0; r < K; r++) for (let s = 0; s < L; s++) {
    const seed = new Uint8Array(34); seed.set(rho); seed[32] = s; seed[33] = r;
    const p = rejNttPoly(seed);
    const base = (r * L + s) * 768;
    for (let i = 0; i < N; i++) put3(A, base + i * 3, p[i]);
  }
  const B = new Uint8Array(64 + K * 768);
  B.set(shake256(pk, { dkLen: 64 }), 0);
  for (let r = 0; r < K; r++) {
    // t1: 10 bits per coefficient, little-endian bit packing (SimpleBitUnpack)
    const t1 = new Array(N);
    const bytes = pk.slice(32 + r * 320, 32 + (r + 1) * 320);
    for (let i = 0; i < N; i += 4) {
      const o = (i / 4) * 5;
      const x = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24) >>> 0;
      t1[i] = (bytes[o] | (bytes[o + 1] << 8)) & 0x3ff;
      t1[i + 1] = ((bytes[o + 1] >> 2) | (bytes[o + 2] << 6)) & 0x3ff;
      t1[i + 2] = ((bytes[o + 2] >> 4) | (bytes[o + 3] << 4)) & 0x3ff;
      t1[i + 3] = ((bytes[o + 3] >> 6) | (bytes[o + 4] << 2)) & 0x3ff;
      void x;
    }
    const t = ntt(t1.map((c) => (c << D) % q));
    for (let i = 0; i < N; i++) put3(B, 64 + r * 768 + i * 3, t[i]);
  }
  const hex = (u) => "0x" + Buffer.from(u).toString("hex");
  return { A: hex(A), B: hex(B), pkHash: hex(keccak_256(pk)) };
}

module.exports = { expandKey, ntt, rejNttPoly, ZETAS };
