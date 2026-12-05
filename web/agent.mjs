// The live demo agent: a real Vaultice wallet on Robinhood Chain that pays the site's own x402 API on a schedule,
// so anyone can see an ML-DSA-65-signed agent payment happen on chain (tx, Paid event, hourly receipt).
//   - Its owner is the keeper key (gas only). Its agent key is ML-DSA-65, generated here and stored 0600 in DATA.
//   - Rules on chain: 0.01 USDG a day, 0.001 USDG per payment, one allowed payee (the demo payTo). Even a leaked
//     agent key cannot move more than that.
//   - It runs only when the factory exists, the keeper has gas and the wallet holds USDG for at least one call.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { ethers } from "ethers";

const require = createRequire(import.meta.url);
const { ml_dsa65 } = require("@noble/post-quantum/ml-dsa.js");
const { expandKey } = require("./lib/mldsa65.cjs");
const CONTEXT = new TextEncoder().encode("VAULTICE_V1_PAY");
const ERC20 = ["function balanceOf(address) view returns (uint256)"];

export function createAgent({ dataDir, provider, engine, art, usdg, keeperKey, site = "http://127.0.0.1:" + (process.env.PORT || 5640) }) {
  const F = (n) => path.join(dataDir, n);
  const read = (n, d) => { try { return JSON.parse(fs.readFileSync(F(n), "utf8")); } catch { return d; } };
  const write = (n, v) => { const t = F(n) + ".tmp"; fs.writeFileSync(t, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(t, F(n)); };
  const log = (...a) => console.log(new Date().toISOString(), "[demo-agent]", ...a);
  const signer = new ethers.Wallet(keeperKey, provider);
  const every = Number(process.env.DEMO_AGENT_HOURS || 6) * 3_600_000;

  let me = read("demo-agent.json", null);
  if (!me?.secretKey) {
    const k = ml_dsa65.keygen();
    me = { publicKey: ethers.hexlify(k.publicKey), secretKey: ethers.hexlify(k.secretKey), created: new Date().toISOString() };
    write("demo-agent.json", me);
  }
  const runs = () => read("demo-runs.json", []);

  async function ensureWallet() {
    const d = engine.deployed(); if (!d.factory) return null;
    if (me.wallet) return me.wallet;
    const f = new ethers.Contract(d.factory, art.factory.abi, signer);
    const e = expandKey(ethers.getBytes(me.publicKey));
    const pkHash = e.pkHash, A = ethers.hexlify(e.A), B = ethers.hexlify(e.B);
    const addr = await f.predict(signer.address, pkHash, ethers.ZeroHash, ethers.ZeroHash);
    if ((await provider.getCode(addr)) === "0x") { const r = await (await f.createWithKey(signer.address, A, B, pkHash, ethers.ZeroHash, ethers.ZeroHash, { gasLimit: 12_000_000 })).wait(); log("wallet created", addr, r.hash); }
    const w = new ethers.Contract(addr, art.wallet.abi, signer);
    const payTo = process.env.DEMO_PAYTO || d.admin;
    const rule = await w.rules(usdg);
    if (rule.perPaymentCap === 0n) await (await w.setRule(usdg, 10_000n, 1_000n)).wait(); // 0.01 USDG/day, 0.001 per payment
    if (!(await w.allowed(payTo))) await (await w.setAllowed(payTo, true)).wait();
    me.wallet = addr; me.owner = signer.address; write("demo-agent.json", me);
    return addr;
  }

  /** One full x402 round trip against the site's own demo API, paid on chain. */
  async function runOnce() {
    if (!engine.deployed().factory) return { skipped: "factory not deployed" };
    const gas = await provider.getBalance(signer.address);
    if (gas < 300_000_000_000_000n) return { skipped: `keeper ${signer.address} needs gas (0.0003 ETH)` };
    const wallet = await ensureWallet();
    const bal = await new ethers.Contract(usdg, ERC20, provider).balanceOf(wallet);
    if (bal < 1_000n) return { skipped: `demo wallet ${wallet} needs USDG (0.001 per call)` };
    const t0 = Date.now();
    const r402 = await fetch(site + "/v1/demo/forecast"); const ch = await r402.json();
    const req = ch.accepts?.[0]; if (r402.status !== 402 || !req) throw new Error("demo did not answer 402: " + r402.status);
    const w = new ethers.Contract(wallet, art.wallet.abi, signer);
    const p = { token: req.asset, to: req.payTo, amount: BigInt(req.maxAmountRequired), ref: req.extra.ref, deadline: BigInt(Math.floor(Date.now() / 1000) + 600) };
    const digest = await w.payDigest(p);
    const sig = ml_dsa65.sign(ethers.getBytes(digest), ethers.getBytes(me.secretKey), { context: CONTEXT });
    const rc = await (await w.pay(p, sig, { gasLimit: 9_000_000 })).wait();
    const header = Buffer.from(JSON.stringify({ x402Version: 1, scheme: "vaultice-exact", network: "robinhood", payload: { wallet, txHash: rc.hash, ref: req.extra.ref } })).toString("base64");
    const r200 = await fetch(site + "/v1/demo/forecast", { headers: { "X-PAYMENT": header } });
    const ok = r200.status === 200;
    const rec = { at: new Date().toISOString(), wallet, tx: rc.hash, block: rc.blockNumber, gas: rc.gasUsed.toString(), amount: req.maxAmountRequired, status402: 402, status: r200.status, ok, ms: Date.now() - t0, sigBytes: sig.length };
    const all = runs(); all.unshift(rec); write("demo-runs.json", all.slice(0, 200));
    log(ok ? "paid and served" : "paid, server said " + r200.status, rc.hash);
    return rec;
  }

  function start() {
    const tick = async () => {
      const last = runs()[0];
      if (last && Date.now() - Date.parse(last.at) < every) return;
      try { const r = await runOnce(); if (r?.skipped) { const s = read("demo-agent-state.json", {}); if (s.note !== r.skipped) { log(r.skipped); write("demo-agent-state.json", { note: r.skipped, at: new Date().toISOString() }); } } }
      catch (e) { log("run failed:", e.shortMessage || e.message); }
    };
    setTimeout(tick, 60_000).unref?.();
    setInterval(tick, 10 * 60_000).unref?.();
  }

  const status = () => ({ wallet: me.wallet || null, owner: signer.address, runs: runs().slice(0, 10), every: every / 3_600_000, note: read("demo-agent-state.json", {}).note || null });
  return { start, runOnce, status };
}
