// Vaultice SDK: post-quantum (ML-DSA-65) contract wallets for AI agents that pay over x402 on Robinhood Chain.
"use strict";
const { ethers } = require("ethers");
const { ml_dsa65 } = require("@noble/post-quantum/ml-dsa.js");
const { slh_dsa_sha2_128s } = require("@noble/post-quantum/slh-dsa.js");
const { expandKey } = require("./mldsa65");

const WALLET_ABI = require("../abi/VaulticeWallet.json");
const FACTORY_ABI = require("../abi/VaulticeFactory.json");
const ERC20_ABI = ["function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"];

const PAY_CONTEXT = new TextEncoder().encode("VAULTICE_V1_PAY");
const RECOVERY_CONTEXT = new TextEncoder().encode("VAULTICE_V1_RECOVERY");
const SCHEME = "vaultice-exact";
const NETWORK = "robinhood";

/** Mainnet defaults. `factory` is filled in once the factory is deployed (see https://vaultice.cloud/proof). */
const ROBINHOOD = {
  chainId: 4663,
  rpc: "https://rpc.mainnet.chain.robinhood.com",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  factory: null,
  explorer: "https://robinhoodchain.blockscout.com",
};


const WALLET_IFACE = new ethers.Interface(require("../abi/VaulticeWallet.json"));
/** Turn a contract revert into "Vaultice: IsStopped" style errors. */
function explain(e) {
  const seen = new Set();
  const find = (o, d = 0) => {
    if (!o || typeof o !== "object" || d > 6 || seen.has(o)) return null; seen.add(o);
    for (const k of ["data", "error", "info", "payload", "value"]) {
      const v = o[k];
      if (typeof v === "string" && /^0x[0-9a-f]{8}/i.test(v)) { try { return WALLET_IFACE.parseError(v); } catch {} }
      const r = find(v, d + 1); if (r) return r;
    }
    return null;
  };
  const p = find(e) || (() => { const m = String(e && e.message).match(/custom error '(\w+)\(/); return m ? { name: m[1] } : null; })();
  if (!p) return e;
  const err = new Error("Vaultice: " + p.name); err.code = p.name; err.cause = e; return err;
}
async function send(fn) { try { return await (await fn()).wait(); } catch (e) { throw explain(e); } }

const hex = (u8) => ethers.hexlify(u8);
const bytes = (h) => ethers.getBytes(h);

// ------------------------------------------------------------------ keys

/** New ML-DSA-65 agent key (the hot key the agent signs payments with). Keep `secretKey` secret. */
function generateAgentKey(seed) {
  const k = seed ? ml_dsa65.keygen(bytes(seed)) : ml_dsa65.keygen();
  return { publicKey: hex(k.publicKey), secretKey: hex(k.secretKey) };
}

/** New SLH-DSA-SHA2-128s recovery key (the owner's cold key). Keep `secretKey` offline. */
function generateRecoveryKey(seed) {
  const k = seed ? slh_dsa_sha2_128s.keygen(bytes(seed)) : slh_dsa_sha2_128s.keygen();
  return { publicKey: hex(k.publicKey), secretKey: hex(k.secretKey) };
}

/** The two data blobs (A, B) and pkHash the on-chain verifier needs for an ML-DSA-65 public key. */
function keyData(publicKey) {
  const e = expandKey(bytes(publicKey));
  return { A: hex(e.A), B: hex(e.B), pkHash: e.pkHash };
}

// ------------------------------------------------------------------ amounts

async function units(provider, token, amount) {
  if (typeof amount === "bigint") return amount;
  const m = String(amount).trim().match(/^([0-9.]+)\s*([A-Za-z]*)$/);
  if (!m) throw new Error("bad amount: " + amount);
  const dec = token === ethers.ZeroAddress ? 18 : Number(await new ethers.Contract(token, ERC20_ABI, provider).decimals());
  return ethers.parseUnits(m[1], dec);
}

// ------------------------------------------------------------------ client

class Vaultice {
  /**
   * @param {object} o
   * @param {ethers.Signer} [o.signer]   pays gas and, for owner actions, must be the wallet owner
   * @param {string} [o.rpc]             RPC URL (default Robinhood Chain mainnet)
   * @param {string} [o.factory]         VaulticeFactory address
   * @param {string} [o.usdg]            USDG address
   */
  static async connect(o = {}) {
    const cfg = { ...ROBINHOOD, ...o };
    const provider = o.provider || (o.signer && o.signer.provider) || new ethers.JsonRpcProvider(cfg.rpc, cfg.chainId);
    return new Vaultice(cfg, provider, o.signer || null);
  }

  constructor(cfg, provider, signer) {
    this.cfg = cfg;
    this.provider = provider;
    this.signer = signer;
  }

  factory() {
    if (!this.cfg.factory) throw new Error("factory address not set: pass { factory } to Vaultice.connect (see vaultice.cloud/proof)");
    return new ethers.Contract(this.cfg.factory, FACTORY_ABI, this.signer || this.provider);
  }

  /** Address the wallet will have, before it exists. */
  async predictWallet({ owner, agentPublicKey, recoveryPublicKey = ethers.ZeroHash, salt = ethers.ZeroHash }) {
    return this.factory().predict(owner, keyData(agentPublicKey).pkHash, recoveryPublicKey, salt);
  }

  /**
   * Create an agent wallet and set its rules in the same session.
   * @returns {Promise<AgentWallet>}
   */
  async createAgentWallet({ owner, agentKey, recoveryPublicKey = ethers.ZeroHash, salt = ethers.ZeroHash, token, dailyLimit, perPaymentCap, allow = [], guardians }) {
    if (!this.signer) throw new Error("a signer is needed to create a wallet");
    owner = owner || (await this.signer.getAddress());
    const kd = keyData(agentKey.publicKey);
    const f = this.factory();
    const addr = await f.predict(owner, kd.pkHash, recoveryPublicKey, salt);
    if ((await this.provider.getCode(addr)) === "0x") {
      await (await f.createWithKey(owner, kd.A, kd.B, kd.pkHash, recoveryPublicKey, salt, { gasLimit: 30_000_000 })).wait();
    }
    const w = this.wallet(addr, agentKey.secretKey);
    if (dailyLimit !== undefined) await w.setRule({ token, dailyLimit, perPaymentCap: perPaymentCap ?? dailyLimit });
    for (const a of allow) await w.allow(a);
    if (guardians && guardians.of && guardians.of.length) await w.setGuardians(guardians.of, guardians.threshold, guardians.delaySeconds || 2 * 86400);
    return w;
  }

  /** Open an existing wallet. Pass the agent's secret key to make payments. */
  wallet(address, agentSecretKey) {
    return new AgentWallet(this, address, agentSecretKey);
  }
}

class AgentWallet {
  constructor(vaultice, address, agentSecretKey) {
    this.v = vaultice;
    this.address = address;
    this.sk = agentSecretKey ? bytes(agentSecretKey) : null;
    this.contract = new ethers.Contract(address, WALLET_ABI, vaultice.signer || vaultice.provider);
  }

  get provider() { return this.v.provider; }
  token(t) { return t === undefined || t === null || t === "USDG" ? this.v.cfg.usdg : t === "ETH" ? ethers.ZeroAddress : t; }

  // ---- reads
  async status() {
    const c = this.contract;
    const usdg = this.v.cfg.usdg;
    const [owner, stopped, nonce, policyVersion, rule, spent, allowAny] = await Promise.all([
      c.owner(), c.stopped(), c.nonce(), c.policyVersion(), c.rules(usdg), c.spentToday(usdg), c.allowAny(),
    ]);
    return { address: this.address, owner, stopped, nonce, policyVersion, allowAny, usdg: { dailyLimit: rule[0], perPaymentCap: rule[1], spentToday: spent } };
  }

  // ---- owner actions (the connected signer must be the owner)
  async setRule({ token, dailyLimit, perPaymentCap }) {
    const t = this.token(token);
    const d = await units(this.provider, t, dailyLimit), p = await units(this.provider, t, perPaymentCap);
    return (await this.contract.setRule(t, d, p)).wait();
  }
  async allow(payee, ok = true) { return (await this.contract.setAllowed(payee, ok)).wait(); }
  /** STOP: freezes every payment in one transaction (owner or guardian). */
  async stop() { return (await this.contract.stop()).wait(); }
  async resume() { return (await this.contract.resume()).wait(); }
  /** New ML-DSA-65 agent key, same wallet address. Returns the new key; the old one stops working at once. */
  async rotateKey(newKey = generateAgentKey()) {
    const kd = keyData(newKey.publicKey);
    const f = this.v.factory();
    await (await f.storeData(kd.A, { gasLimit: 30_000_000 })).wait();
    await (await f.storeData(kd.B, { gasLimit: 30_000_000 })).wait();
    const [a, b] = await Promise.all([f.dataAddress(kd.A), f.dataAddress(kd.B)]);
    await (await this.contract.rotateAgentKey({ dataA: a, dataB: b, pkHash: kd.pkHash })).wait();
    this.sk = bytes(newKey.secretKey);
    return newKey;
  }
  async setGuardians(guardians, threshold, delaySeconds = 2 * 86400) {
    return (await this.contract.setGuardians(guardians, threshold, delaySeconds)).wait();
  }

  // ---- payments (agent key)
  async _payment({ token, to, amount, ref, deadline }) {
    const t = this.token(token);
    return {
      token: t,
      to: ethers.getAddress(to),
      amount: await units(this.provider, t, amount),
      ref: ref || ethers.hexlify(ethers.randomBytes(32)),
      deadline: BigInt(deadline || Math.floor(Date.now() / 1000) + 600),
    };
  }

  /** Sign one payment with the agent key. Returns { payment, signature } for any relayer to submit. */
  async signPayment(args) {
    if (!this.sk) throw new Error("agent secret key not loaded");
    const payment = await this._payment(args);
    const digest = await this.contract.payDigest(payment);
    return { payment, signature: hex(ml_dsa65.sign(bytes(digest), this.sk, { context: PAY_CONTEXT })) };
  }

  /** Sign a batch (one signature, up to 64 payments). */
  async signBatch(list) {
    if (!this.sk) throw new Error("agent secret key not loaded");
    const payments = [];
    for (const a of list) payments.push(await this._payment(a));
    const digest = await this.contract.batchDigest(payments);
    return { payments, signature: hex(ml_dsa65.sign(bytes(digest), this.sk, { context: PAY_CONTEXT })) };
  }

  /** Sign and submit one payment (the connected signer pays gas). Returns the receipt. */
  async pay(args) {
    const { payment, signature } = await this.signPayment(args);
    return send(() => this.contract.pay(payment, signature, { gasLimit: 12_000_000 }));
  }

  async payBatch(list) {
    const { payments, signature } = await this.signBatch(list);
    return send(() => this.contract.payBatch(payments, signature, { gasLimit: 30_000_000 }));
  }

  /**
   * x402-aware fetch. On HTTP 402 with a `vaultice-exact` requirement, checks the price against `maxAmount`,
   * pays from this wallet (rules enforced by the contract) and retries with the X-PAYMENT header.
   */
  async fetch(url, init = {}, { maxAmount } = {}) {
    const first = await fetch(url, init);
    if (first.status !== 402) return first;
    const body = await first.json().catch(() => ({}));
    const req = (body.accepts || []).find((a) => a.scheme === SCHEME && a.network === NETWORK);
    if (!req) throw new Error("402 without a vaultice-exact requirement: " + JSON.stringify(body).slice(0, 300));
    const amount = BigInt(req.maxAmountRequired);
    if (maxAmount !== undefined && amount > (await units(this.provider, req.asset, maxAmount))) throw new Error("price above maxAmount");
    const rc = await this.pay({ token: req.asset, to: req.payTo, amount, ref: req.extra && req.extra.ref });
    const header = Buffer.from(JSON.stringify({ x402Version: 1, scheme: SCHEME, network: NETWORK, payload: { wallet: this.address, txHash: rc.hash, ref: req.extra && req.extra.ref } })).toString("base64");
    const headers = new Headers(init.headers || {});
    headers.set("X-PAYMENT", header);
    return fetch(url, { ...init, headers });
  }
}

// ------------------------------------------------------------------ server side (sellers)

/**
 * Build a 402 body for a resource priced in USDG (or any token) payable by Vaultice wallets.
 * `ref` binds the payment to this challenge; store it and check it in verifyPayment.
 */
function paymentRequired({ resource, payTo, amount, asset = ROBINHOOD.usdg, description = "", ref = ethers.hexlify(ethers.randomBytes(32)), ttl = 600 }) {
  return {
    x402Version: 1,
    error: "X-PAYMENT header is required",
    accepts: [{ scheme: SCHEME, network: NETWORK, maxAmountRequired: String(amount), resource, description, mimeType: "application/json", payTo, asset, maxTimeoutSeconds: ttl, extra: { ref, chainId: ROBINHOOD.chainId } }],
  };
}

/** Check an X-PAYMENT header against the chain: a Vaultice wallet paid `payTo` at least `amount` with `ref`. */
async function verifyPayment({ header, provider, payTo, amount, asset = ROBINHOOD.usdg, ref, factory }) {
  const p = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  if (p.scheme !== SCHEME) throw new Error("wrong scheme");
  const rc = await provider.getTransactionReceipt(p.payload.txHash);
  if (!rc || rc.status !== 1) throw new Error("payment tx not found or failed");
  const iface = new ethers.Interface(WALLET_ABI);
  const wallet = ethers.getAddress(p.payload.wallet);
  if (factory) {
    const f = new ethers.Contract(factory, FACTORY_ABI, provider);
    if (!(await f.isWallet(wallet))) throw new Error("not a Vaultice wallet");
  }
  for (const log of rc.logs) {
    if (ethers.getAddress(log.address) !== wallet) continue;
    let ev; try { ev = iface.parseLog(log); } catch { continue; }
    if (!ev || ev.name !== "Paid") continue;
    if (ethers.getAddress(ev.args.to) === ethers.getAddress(payTo) && ethers.getAddress(ev.args.token) === ethers.getAddress(asset) &&
        ev.args.amount >= BigInt(amount) && (!ref || ev.args.ref === ref)) {
      return { ok: true, wallet, txHash: rc.hash, amount: ev.args.amount, fee: ev.args.fee, ref: ev.args.ref, block: rc.blockNumber };
    }
  }
  throw new Error("no matching Paid event");
}

module.exports = {
  Vaultice, AgentWallet, ROBINHOOD, SCHEME, NETWORK,
  generateAgentKey, generateRecoveryKey, keyData,
  paymentRequired, verifyPayment,
  abi: { wallet: WALLET_ABI, factory: FACTORY_ABI },
  PAY_CONTEXT, RECOVERY_CONTEXT, explain,
};
