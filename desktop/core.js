// Vaultice desktop core: everything that is not UI. No owner key ever lives here: owner transactions are
// encoded here and signed in the user's own browser wallet through the local bridge (see main.js).
"use strict";
const { ethers } = require("ethers");
const V = require("vaultice");

const SITE = "https://vaultice.cloud";
const SCAN = "https://robinhoodchain.blockscout.com";
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"];
const FACTORY = new ethers.Interface(V.abi.factory);
const WALLET = new ethers.Interface(V.abi.wallet);
const T_CREATED = FACTORY.getEvent("WalletCreated").topicHash;
const T_PAID = WALLET.getEvent("Paid").topicHash;
const T_STOPPED = WALLET.getEvent("Stopped").topicHash;
const T_RESUMED = WALLET.getEvent("Resumed").topicHash;
const T_RULE = WALLET.getEvent("RuleSet").topicHash;
const T_ALLOW = WALLET.getEvent("AllowSet").topicHash;

const USDG_DEC = 6;
const fmtUsdg = (x) => Number(ethers.formatUnits(x, USDG_DEC)).toLocaleString("en-US", { maximumFractionDigits: 4 });

/** Network config: SDK mainnet defaults plus the live factory address published by vaultice.cloud. */
async function netConfig(rpc) {
  const cfg = { ...V.ROBINHOOD, rpc: rpc || V.ROBINHOOD.rpc, factory: null, token: null, site: SITE, explorer: SCAN };
  try {
    const r = await fetch(SITE + "/api/stats", { signal: AbortSignal.timeout(12_000) });
    const s = await r.json();
    if (s.deployed && ethers.isAddress(s.deployed.factory)) cfg.factory = ethers.getAddress(s.deployed.factory);
    if (s.token && s.token.live && s.token.ca) cfg.token = s.token.ca;
  } catch (e) { cfg.configError = "vaultice.cloud unreachable: " + e.message; }
  // development only: point the app at a local chain
  if (process.env.VAULTICE_DEV_RPC) Object.assign(cfg, { rpc: process.env.VAULTICE_DEV_RPC, chainId: Number(process.env.VAULTICE_DEV_CHAIN || 31337), factory: process.env.VAULTICE_DEV_FACTORY || cfg.factory });
  return cfg;
}

function provider(cfg) { return new ethers.JsonRpcProvider(cfg.rpc, cfg.chainId, { staticNetwork: true }); }

// ------------------------------------------------------------------ keys

/** New agent key pair (ML-DSA-65, hot) and owner recovery key pair (SLH-DSA, cold). */
function newKeys() {
  const agent = V.generateAgentKey(), recovery = V.generateRecoveryKey();
  return { agent, recovery, pkHash: V.keyData(agent.publicKey).pkHash, created: new Date().toISOString() };
}

// ------------------------------------------------------------------ reads

async function walletStatus(cfg, address) {
  const p = provider(cfg);
  const c = new ethers.Contract(address, V.abi.wallet, p);
  const usdg = new ethers.Contract(cfg.usdg, ERC20, p);
  const [owner, stopped, nonce, policyVersion, rule, spent, allowAny, bal, eth] = await Promise.all([
    c.owner(), c.stopped(), c.nonce(), c.policyVersion(), c.rules(cfg.usdg), c.spentToday(cfg.usdg), c.allowAny(),
    usdg.balanceOf(address), p.getBalance(address),
  ]);
  return {
    address, owner, stopped, nonce: Number(nonce), policyVersion: Number(policyVersion), allowAny,
    dailyLimit: fmtUsdg(rule[0]), perPaymentCap: fmtUsdg(rule[1]), spentToday: fmtUsdg(spent),
    dailyLimitRaw: rule[0].toString(), spentRaw: spent.toString(),
    usdgBalance: fmtUsdg(bal), ethBalance: Number(ethers.formatEther(eth)).toFixed(6),
  };
}

/** Blockscout's Etherscan-compatible logs API (no block-range limits like the public RPC). */
async function scanLogs(q) {
  const u = new URL(SCAN + "/api");
  Object.entries({ module: "logs", action: "getLogs", fromBlock: 0, toBlock: "latest", ...q }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (j.status !== "1") { if (/no records/i.test(j.message || "")) return []; if (Array.isArray(j.result)) return j.result; throw new Error("explorer: " + (j.message || "error")); }
  return j.result;
}
const topicAddr = (a) => ethers.zeroPadValue(ethers.getAddress(a), 32).toLowerCase();

/** Wallets created by the factory for this owner. */
async function walletsOf(cfg, owner) {
  if (!cfg.factory) return [];
  const logs = await scanLogs({ address: cfg.factory, topic0: T_CREATED, topic2: topicAddr(owner), topic0_2_opr: "and" });
  return [...new Set(logs.map((l) => ethers.getAddress("0x" + l.topics[1].slice(26))))];
}

/** Recent activity of one wallet: payments, STOP/resume, rule and whitelist changes. Newest first. */
async function activity(cfg, address) {
  const logs = await scanLogs({ address });
  const out = [];
  for (const l of logs) {
    const t0 = l.topics[0];
    const base = { tx: l.transactionHash, block: parseInt(l.blockNumber, 16), time: parseInt(l.timeStamp, 16) * 1000 };
    try {
      if (t0 === T_PAID) {
        const e = WALLET.parseLog(l);
        const isUsdg = e.args.token.toLowerCase() === cfg.usdg.toLowerCase();
        out.push({ ...base, kind: "paid", to: e.args.to, amount: isUsdg ? fmtUsdg(e.args.amount) + " USDG" : ethers.formatEther(e.args.amount) + (e.args.token === ethers.ZeroAddress ? " ETH" : " tokens"), fee: isUsdg ? fmtUsdg(e.args.fee) : null, nonce: Number(e.args.nonce) });
      } else if (t0 === T_STOPPED) out.push({ ...base, kind: "stopped", by: WALLET.parseLog(l).args.by });
      else if (t0 === T_RESUMED) out.push({ ...base, kind: "resumed" });
      else if (t0 === T_RULE) { const e = WALLET.parseLog(l); out.push({ ...base, kind: "rule", dailyLimit: fmtUsdg(e.args.dailyLimit), perPaymentCap: fmtUsdg(e.args.perPaymentCap) }); }
      else if (t0 === T_ALLOW) { const e = WALLET.parseLog(l); out.push({ ...base, kind: "allow", payee: e.args.payee, allowed: e.args.allowed }); }
    } catch { /* unknown event */ }
  }
  return out.sort((a, b) => b.block - a.block).slice(0, 200);
}

// ------------------------------------------------------------------ owner transactions (signed in the browser wallet)

function usdgUnits(x) {
  const s = String(x).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error("amount must be a number with at most 6 decimals: " + x);
  return ethers.parseUnits(s, USDG_DEC);
}

/** Every owner action the app offers, as { to, data, label }. */
const tx = {
  create(cfg, owner, agentPublicKey, recoveryPublicKey) {
    if (!cfg.factory) throw new Error("The Vaultice factory is not deployed yet. Check vaultice.cloud/proof.");
    const kd = V.keyData(agentPublicKey);
    return { to: cfg.factory, data: FACTORY.encodeFunctionData("createWithKey", [owner, kd.A, kd.B, kd.pkHash, recoveryPublicKey, ethers.ZeroHash]), label: "Create the agent wallet (stores the ML-DSA-65 key on chain)" };
  },
  setRule(cfg, wallet, dailyLimit, perPaymentCap) {
    const d = usdgUnits(dailyLimit), p = usdgUnits(perPaymentCap);
    if (p > d) throw new Error("the per-payment cap cannot be above the daily limit");
    return { to: wallet, data: WALLET.encodeFunctionData("setRule", [cfg.usdg, d, p]), label: `Set limits: ${dailyLimit} USDG a day, ${perPaymentCap} USDG per payment` };
  },
  allow(cfg, wallet, payee, ok) {
    if (!ethers.isAddress(payee)) throw new Error("not an address: " + payee);
    return { to: wallet, data: WALLET.encodeFunctionData("setAllowed", [ethers.getAddress(payee), !!ok]), label: (ok ? "Allow payments to " : "Remove from whitelist: ") + ethers.getAddress(payee) };
  },
  stop(cfg, wallet) { return { to: wallet, data: WALLET.encodeFunctionData("stop", []), label: "STOP: freeze every payment from this wallet" }; },
  resume(cfg, wallet) { return { to: wallet, data: WALLET.encodeFunctionData("resume", []), label: "Resume payments" }; },
  fund(cfg, wallet, amount) {
    const erc = new ethers.Interface(["function transfer(address,uint256) returns (bool)"]);
    return { to: cfg.usdg, data: erc.encodeFunctionData("transfer", [wallet, usdgUnits(amount)]), label: `Send ${amount} USDG to the agent wallet` };
  },
};

/** Address the new wallet will get (factory.predict), so the app can track it before it is mined. */
async function predict(cfg, owner, agentPublicKey, recoveryPublicKey) {
  const f = new ethers.Contract(cfg.factory, V.abi.factory, provider(cfg));
  return f.predict(owner, V.keyData(agentPublicKey).pkHash, recoveryPublicKey, ethers.ZeroHash);
}

/** Gas for a tx from the owner, with 25% headroom; null if the node cannot estimate (the wallet will). */
async function gasFor(cfg, from, t) {
  try { const g = await provider(cfg).estimateGas({ from, to: t.to, data: t.data }); return "0x" + ((g * 125n) / 100n).toString(16); }
  catch (e) { const ex = V.explain(e); if (ex && ex.code) throw ex; return null; }
}

async function waitTx(cfg, hash) {
  const rc = await provider(cfg).waitForTransaction(hash, 1, 180_000);
  if (!rc || rc.status !== 1) throw new Error("transaction failed on chain: " + hash);
  return { hash, block: rc.blockNumber };
}

module.exports = { netConfig, newKeys, walletStatus, walletsOf, activity, tx, predict, gasFor, waitTx, usdgUnits, SITE, SCAN };
