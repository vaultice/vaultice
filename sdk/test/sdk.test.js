// Offline SDK checks (no chain): keys, verifier data, 402 bodies, payment header parsing.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { ml_dsa65 } = require("@noble/post-quantum/ml-dsa.js");
const V = require("../src/index.js");

test("agent key is ML-DSA-65 and its verifier data has the sizes the contract checks", () => {
  const k = V.generateAgentKey();
  assert.equal((k.publicKey.length - 2) / 2, 1952);
  const kd = V.keyData(k.publicKey);
  assert.equal((kd.A.length - 2) / 2, 23040); // 30 polynomials x 256 x 3 bytes
  assert.equal((kd.B.length - 2) / 2, 4672);  // tr (64) + 6 polynomials
  assert.match(kd.pkHash, /^0x[0-9a-f]{64}$/);
});

test("same seed, same key; signatures verify with the published context", () => {
  const seed = "0x" + "11".repeat(32);
  const a = V.generateAgentKey(seed), b = V.generateAgentKey(seed);
  assert.equal(a.publicKey, b.publicKey);
  const msg = new Uint8Array(32).fill(7);
  const sig = ml_dsa65.sign(msg, Buffer.from(a.secretKey.slice(2), "hex"), { context: V.PAY_CONTEXT });
  assert.equal(sig.length, 3309);
  assert.ok(ml_dsa65.verify(sig, msg, Buffer.from(a.publicKey.slice(2), "hex"), { context: V.PAY_CONTEXT }));
});

test("recovery key is SLH-DSA-SHA2-128s (32-byte public key)", () => {
  const r = V.generateRecoveryKey();
  assert.equal((r.publicKey.length - 2) / 2, 32);
});

test("paymentRequired builds an x402 body with a vaultice-exact requirement", () => {
  const b = V.paymentRequired({ resource: "/x", payTo: "0x0000000000000000000000000000000000000001", amount: 1000n });
  assert.equal(b.x402Version, 1);
  assert.equal(b.accepts[0].scheme, "vaultice-exact");
  assert.equal(b.accepts[0].network, "robinhood");
  assert.equal(b.accepts[0].maxAmountRequired, "1000");
  assert.match(b.accepts[0].extra.ref, /^0x[0-9a-f]{64}$/);
});

test("verifyPayment refuses a header for another scheme", async () => {
  const h = Buffer.from(JSON.stringify({ scheme: "exact", payload: {} })).toString("base64");
  await assert.rejects(V.verifyPayment({ header: h, provider: null, payTo: "0x0000000000000000000000000000000000000001", amount: 1 }), /wrong scheme/);
});
