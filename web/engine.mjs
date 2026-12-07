// Vaultice on-chain side for the site: deploy steps (signed in the owner's wallet), live stats, the hourly keeper
// and the x402 demo seller. The server holds exactly one key: the KEEPER, generated here and stored 0600 in DATA.
// The keeper can only: release the fee buckets (anyone can), buy-and-burn from the Burner (tokens can only go to
// 0x…dEaD), post holder-reward rounds (bounded by the pool) and commit hourly receipts. It can never move wallet funds.
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const lc = (a) => String(a || "").toLowerCase();
export const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const VERIFIERS = { mldsa: "0xA6a6811188769EA93cB97629EDBC2588F417DbE2", slhdsa: "0x4b2089E758B83b6fcd7F07C7F0D3195BBf25E716" };
const DEAD = "0x000000000000000000000000000000000000dEaD";
// Uniswap on Robinhood Chain: the v3 USDG/WETH 0.01% pool (fee token -> ETH) and the Universal Router (token after it leaves the curve)
export const USDG_WETH_POOL = process.env.USDG_WETH_POOL || "0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca";
export const UNIVERSAL_ROUTER = process.env.V4_ROUTER || "0x8876789976dEcBfCbBbe364623C63652db8C0904";
const V3 = ["function token0() view returns (address)", "function token1() view returns (address)", "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)"];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)"];

export function createEngine({ dataDir, provider, token, art, minHold = BigInt(process.env.MIN_HOLD || "1000000") * 10n ** 18n, freePerDay = Number(process.env.FREE_PER_DAY || 100) }) {
  const F = (n) => path.join(dataDir, n);
  const read = (n, d) => { try { return JSON.parse(fs.readFileSync(F(n), "utf8")); } catch { return d; } };
  const write = (n, v) => { const t = F(n) + ".tmp"; fs.writeFileSync(t, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(t, F(n)); };
  const C = (k, a, runner = provider) => new ethers.Contract(a, art[k].abi, runner);
  const C2 = (a) => new ethers.Contract(a, ERC20, provider);
  const deployed = () => read("deploy.json", {});

  // ---------- keeper key (gas only; see header)
  let keeper = read("keeper.json", null);
  if (!keeper?.key) { const w = ethers.Wallet.createRandom(); keeper = { address: w.address, key: w.privateKey, created: new Date().toISOString() }; write("keeper.json", keeper); }
  // one nonce counter for every keeper transaction: a load-balanced public RPC can return a stale nonce between
  // back-to-back sends; after any failure the counter is re-read from the chain
  const keeperWallet = new ethers.NonceManager(new ethers.Wallet(keeper.key, provider));

  // ---------- deploy steps (built here, signed by the owner)
  const deployData = (k, args) => art[k].bytecode + new ethers.Interface(art[k].abi).encodeDeploy(args).slice(2);
  async function withGas(from, tx) {
    try { tx.gas = "0x" + (((await provider.estimateGas({ from, ...tx })) * 13n) / 10n + 50_000n).toString(16); } catch (e) { tx.gasError = (e.shortMessage || e.message).slice(0, 200); }
    return tx;
  }
  /** The next step the owner signs, or null when everything is deployed. */
  async function nextStep(owner) {
    const d = deployed(), c = token.config();
    if (!d.factory) return { id: "factory", label: "Deploy the agent-wallet factory (uses the PQ verifiers already on Robinhood Chain)", tx: await withGas(owner, { to: null, value: "0x0", data: deployData("factory", [owner, VERIFIERS.mldsa, VERIFIERS.slhdsa, ethers.ZeroAddress, USDG]) }) };
    if (!c.ca) return { id: "wait-ca", label: "Post the CA (step 1) to deploy the fee engine: it needs the token address" };
    const route = await token.routeOf(c.ca).catch(() => null);
    const curve = route?.kind === "pons" ? route.curve : ethers.ZeroAddress;
    if (!d.burner) {
      const pool = new ethers.Contract(USDG_WETH_POOL, V3, provider);
      const [t0, t1] = await Promise.all([pool.token0(), pool.token1()]);
      const weth = lc(t0) === lc(USDG) ? t1 : t0;
      const launch = { router: UNIVERSAL_ROUTER, ethCap: ethers.parseEther(process.env.BURN_ETH_CAP || "0.5"), quote: USDG, quotePool: USDG_WETH_POOL, weth, quoteCap: ethers.parseUnits(process.env.BURN_USDG_CAP || "5000", 6) };
      return { id: "burner", label: "Deploy the Burner (it can only buy the token and send it to 0x…dEaD; USDG fees go through the Uniswap v3 USDG/WETH pool first)", tx: await withGas(owner, { to: null, value: "0x0", data: deployData("burner", [owner, c.ca, curve, keeper.address, launch]) }) };
    }
    if (!d.rewards) return { id: "rewards", label: "Deploy holder Rewards (hourly rounds)", tx: await withGas(owner, { to: null, value: "0x0", data: deployData("rewards", [owner, keeper.address]) }) };
    if (!d.receipts) return { id: "receipts", label: "Deploy hourly Receipts", tx: await withGas(owner, { to: null, value: "0x0", data: deployData("receipts", [owner, keeper.address]) }) };
    if (!d.fees) return { id: "fees", label: "Deploy the fee engine (50% burn / 30% holders / 20% ops, 2-day timelock)", tx: await withGas(owner, { to: null, value: "0x0", data: deployData("fees", [owner, USDG, d.burner, d.rewards, owner]) }) };
    const f = C("factory", d.factory);
    if (lc(await f.feeEngine()) !== lc(d.fees)) return { id: "link-fees", label: "Connect the fee engine to the factory (one time)", tx: await withGas(owner, { to: d.factory, value: "0x0", data: f.interface.encodeFunctionData("setFeeEngineOnce", [d.fees]) }) };
    if (lc(await f.token()) !== lc(c.ca)) return { id: "link-token", label: `Turn on the holder quota: ${freePerDay} free payments a day for wallets holding ${ethers.formatUnits(minHold, 18)} tokens`, tx: await withGas(owner, { to: d.factory, value: "0x0", data: f.interface.encodeFunctionData("setTokenOnce", [c.ca, minHold, freePerDay]) }) };
    const b = C("burner", d.burner);
    if (lc(await b.fees()) !== lc(d.fees)) return { id: "label-burns", label: "Label burns as fee buybacks on chain (one time)", tx: await withGas(owner, { to: d.burner, value: "0x0", data: b.interface.encodeFunctionData("setFees", [d.fees]) }) };
    return null;
  }
  // ---------- source verification on Sourcify (supports Robinhood Chain 4663)
  const SRCS = { factory: "contracts/wallet/VaulticeFactory.sol:VaulticeFactory", implementation: "contracts/wallet/VaulticeWallet.sol:VaulticeWallet",
    burner: "contracts/engine/VaulticeBurner.sol:VaulticeBurner", rewards: "contracts/engine/VaulticeRewards.sol:VaulticeRewards",
    receipts: "contracts/engine/VaulticeReceipts.sol:VaulticeReceipts", fees: "contracts/engine/VaulticeFees.sol:VaulticeFees" };
  let stdInput = null; try { stdInput = JSON.parse(fs.readFileSync(new URL("./owner/std-input.json", import.meta.url), "utf8")); } catch {}
  async function verifySource(id, address, txHash) {
    if (!stdInput || !SRCS[id]) return null;
    try {
      const r = await fetch(`https://sourcify.dev/server/v2/verify/4663/${address}`, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ stdJsonInput: stdInput.input, compilerVersion: stdInput.solcLongVersion, contractIdentifier: SRCS[id], ...(txHash ? { creationTransactionHash: txHash } : {}) }) });
      const j = await r.json().catch(() => ({}));
      const d = deployed(); d.verify = { ...(d.verify || {}), [id]: { address, job: j.verificationId || null, status: r.status, msg: j.message || null, at: new Date().toISOString() } }; write("deploy.json", d);
      console.log(new Date().toISOString(), "[verify]", id, address, r.status, j.verificationId || j.message || "");
      return j;
    } catch (e) { console.log("[verify] failed", id, e.message); return null; }
  }
  async function verifyAll() {
    if ((await provider.getNetwork()).chainId !== 4663n) return; // only real Robinhood Chain deployments go to Sourcify
    const d = deployed();
    for (const id of Object.keys(SRCS)) if (d[id] && !(d.verify?.[id]?.status < 300)) await verifySource(id, d[id], d[id + "Tx"] || (id === "implementation" ? d.factoryTx : null));
  }

  async function linkCalls() {
    const d = deployed(), c = token.config(), out = [];
    if (d.factory && d.fees) out.push({ id: "link-fees", to: d.factory, data: new ethers.Interface(art.factory.abi).encodeFunctionData("setFeeEngineOnce", [d.fees]) });
    if (d.factory && c.ca) out.push({ id: "link-token", to: d.factory, data: new ethers.Interface(art.factory.abi).encodeFunctionData("setTokenOnce", [c.ca, minHold, freePerDay]) });
    if (d.burner && d.fees) out.push({ id: "label-burns", to: d.burner, data: new ethers.Interface(art.burner.abi).encodeFunctionData("setFees", [d.fees]) });
    return out;
  }
  async function recordStep(hash, owner) {
    hash = lc(String(hash || "").trim()); if (!/^0x[0-9a-f]{64}$/.test(hash)) throw bad("That is not a transaction hash.");
    let rc = null; for (let i = 0; i < 15 && !rc; i++) { rc = await provider.getTransactionReceipt(hash).catch(() => null); if (!rc) await new Promise((r) => setTimeout(r, 2500)); }
    if (!rc) throw bad("Transaction not found yet. Try again in a few seconds.", 404);
    if (rc.status !== 1) throw bad("That transaction failed on chain.");
    const tx = await provider.getTransaction(hash);
    if (lc(tx.from) !== lc(owner)) throw bad("That transaction was not sent by this wallet.");
    // a one-time link call: once mined, nextStep has moved on, so match it against the known link calls
    const links = await linkCalls();
    const link = links.find((l) => lc(l.to) === lc(tx.to) && lc(l.data) === lc(tx.data));
    if (link) { statsCache = null; return { done: link.id, next: await nextStep(owner) }; }
    const step = await nextStep(owner); if (!step?.tx) throw bad("There is no step waiting for a transaction.");
    if (step.tx.to === null) {
      if (!rc.contractAddress || lc(tx.data) !== lc(step.tx.data)) throw bad("That transaction did not deploy this step's contract.");
      const d = deployed(); d[step.id] = rc.contractAddress; d[step.id + "Tx"] = hash; d.updatedAt = new Date().toISOString(); d.admin = lc(owner);
      if (step.id === "factory") d.implementation = await C("factory", rc.contractAddress).implementation();
      write("deploy.json", d);
      verifyAll().catch(() => {});
    } else if (lc(tx.to) !== lc(step.tx.to) || lc(tx.data) !== lc(step.tx.data)) throw bad("That transaction is not this step.");
    statsCache = null;
    return { done: step.id, next: await nextStep(owner) };
  }

  // ---------- live stats
  let statsCache = null, lastGood = null;
  // if the RPC hiccups, keep showing the last numbers read from the chain instead of blanking the site
  async function stats() { try { const v = await statsFresh(); lastGood = v; return v; } catch (e) { if (lastGood) return { ...lastGood, stale: true }; throw e; } }
  async function statsFresh() {
    if (statsCache && Date.now() - statsCache.at < 30_000) return statsCache.v;
    const d = deployed(), v = { deployed: d.factory ? { factory: d.factory, implementation: d.implementation, fees: d.fees || null, burner: d.burner || null, rewards: d.rewards || null, receipts: d.receipts || null, ...VERIFIERS } : null };
    if (d.factory) {
      const f = C("factory", d.factory);
      const [n, feeBps] = await Promise.all([f.walletCount(), f.feeBps()]);
      v.wallets = Number(n); v.feeBps = Number(feeBps);
      let payments = 0n, volume = 0n, fees = 0n;
      const list = n ? await f.wallets(0, n > 500n ? 500n : n) : [];
      for (const a of list) { const w = C("wallet", a); const [p, vol, fe] = await Promise.all([w.totalPayments(), w.totalPaid(USDG), w.totalFees(USDG)]); payments += p; volume += vol; fees += fe; }
      v.payments = Number(payments); v.volumeUsdg = Number(ethers.formatUnits(volume, 6)); v.feesUsdg = Number(ethers.formatUnits(fees, 6));
    }
    if (d.burner) { const b = C("burner", d.burner); v.burnedTokens = Number(ethers.formatUnits(await b.totalBurned(), 18)); v.burns = Number(await b.burnCount()); }
    if (d.rewards) { const r = C("rewards", d.rewards); v.rewardsPaidUsdg = Number(ethers.formatUnits(await r.totalPaid(USDG), 6)); v.rewardsPaidEth = Number(ethers.formatEther(await r.totalPaid(ethers.ZeroAddress))); v.rewardRounds = Number(await r.roundCount()); }
    if (d.receipts) v.receiptHours = Number(await C("receipts", d.receipts).hourCount());
    v.keeper = { address: keeper.address, eth: Number(ethers.formatEther(await provider.getBalance(keeper.address).catch(() => 0n))), state: health.state || null, lastTickAt: health.lastTickAt || null, lastReward: health.lastReward || null, recentErrors: health.errors.slice(0, 3), pendingPayouts: read("rewards-pending.json", []).length };
    statsCache = { at: Date.now(), v }; return v;
  }

  // ---------- x402 demo seller: 0.001 USDG per call, paid by any Vaultice wallet
  const DEMO_PRICE = 1000n; // 0.001 USDG (6 decimals)
  const issued = new Map(Object.entries(read("demo-issued.json", {})).map(([k, v]) => [k, Number(v)])), used = new Set(read("demo-used.json", []));
  const saveIssued = () => write("demo-issued.json", Object.fromEntries(issued));
  const demoPayTo = () => process.env.DEMO_PAYTO || deployed().admin || null;
  function demoChallenge(resource) {
    const d = deployed(), payTo = demoPayTo();
    if (!d.factory || !payTo) throw bad("The demo opens once the wallet factory is deployed.", 503);
    const ref = ethers.hexlify(ethers.randomBytes(32));
    for (const [k, t] of issued) if (Date.now() - t > 600_000) issued.delete(k);
    issued.set(ref, Date.now()); saveIssued();
    return { x402Version: 1, error: "X-PAYMENT header is required", accepts: [{ scheme: "vaultice-exact", network: "robinhood", maxAmountRequired: String(DEMO_PRICE), resource, description: "Vaultice demo: one forecast for 0.001 USDG", mimeType: "application/json", payTo, asset: USDG, maxTimeoutSeconds: 600, extra: { ref, chainId: 4663, factory: d.factory } }] };
  }
  async function demoVerify(header) {
    let p; try { p = JSON.parse(Buffer.from(String(header), "base64").toString("utf8")); } catch { throw bad("X-PAYMENT is not base64 JSON.", 402); }
    const ref = p?.payload?.ref, hash = p?.payload?.txHash, wallet = p?.payload?.wallet;
    if (!issued.has(ref)) throw bad("Unknown or expired payment reference. Ask for a new 402.", 402);
    if (used.has(ref) || used.has(lc(hash))) throw bad("This payment was already used.", 402);
    const d = deployed(); const f = C("factory", d.factory);
    if (!ethers.isAddress(wallet) || !(await f.isWallet(wallet))) throw bad("Not a Vaultice wallet.", 402);
    const rc = await provider.getTransactionReceipt(hash).catch(() => null);
    if (!rc || rc.status !== 1) throw bad("Payment transaction not found or failed.", 402);
    const iface = new ethers.Interface(art.wallet.abi);
    const ok = rc.logs.some((g) => { if (lc(g.address) !== lc(wallet)) return false; let e; try { e = iface.parseLog(g); } catch { return false; }
      return e?.name === "Paid" && e.args.ref === ref && lc(e.args.to) === lc(demoPayTo()) && lc(e.args.token) === lc(USDG) && e.args.amount >= DEMO_PRICE; });
    if (!ok) throw bad("No matching Paid event in that transaction.", 402);
    issued.delete(ref); saveIssued(); used.add(ref); used.add(lc(hash)); write("demo-used.json", [...used].slice(-5000));
    return { wallet, tx: hash, block: rc.blockNumber };
  }

  // ---------- hourly keeper
  const health = read("keeper-health.json", { ticks: 0, errors: [] });
  const noteError = (step, e) => { const m = String(e?.shortMessage || e?.message || e).slice(0, 200); health.errors.unshift({ step, msg: m, at: new Date().toISOString() }); health.errors = health.errors.slice(0, 20); keeperWallet.reset(); log(step, "failed:", m); };
  const log = (...a) => console.log(new Date().toISOString(), "[keeper]", ...a);
  let ticking = false;
  async function keeperTick() {
    if (ticking) return; ticking = true; // a slow tick never overlaps the next one
    try { await tickInner(); } finally { health.lastTickAt = new Date().toISOString(); health.ticks++; write("keeper-health.json", health); ticking = false; }
  }
  async function tickInner() {
    const d = deployed(); if (!d.fees) { health.state = "waiting-deploy"; return; }
    const bal = await provider.getBalance(keeper.address).catch(() => 0n);
    if (bal < 20_000_000_000_000n) { health.state = "no-gas"; return log("keeper has no gas: fund", keeper.address); } // < 0.00002 ETH
    health.state = "running";
    const st = read("keeper-state.json", {});
    // 0) finish reward payouts an earlier tick could not complete (crash, RPC error, gas)
    try { const r = await resumePayouts(); if (r) log("resumed payouts", r); } catch (e) { noteError("resume", e); }
    // 1) push fee buckets to burner / rewards / ops (anyone may call). ETH or USDG sent straight to the fee
    //    contract (outside pay()) is first credited with sync(), so nothing sits outside the 50/30/20 split.
    try {
      const fe = C("fees", d.fees, keeperWallet);
      let untracked = false;
      for (const t of [USDG, ethers.ZeroAddress]) {
        const [u] = await fe.stats(t); const tracked = u[0] + u[1] + u[2];
        const held = t === USDG ? await C2(USDG).balanceOf(d.fees) : await provider.getBalance(d.fees);
        if (held > tracked) untracked = true;
      }
      if (untracked) { const r = await (await fe.sync()).wait(); log("sync", r.hash); }
      const [s0, s1] = await Promise.all([fe.stats(USDG), fe.stats(ethers.ZeroAddress)]);
      if ([...s0[0], ...s1[0]].some((x) => x > 0n)) { const r = await (await fe.release()).wait(); log("release", r.hash); }
    } catch (e) { noteError("release", e); }
    // 2a) USDG fees -> ETH through the fixed v3 pool (min out from the pool price, 2% slippage)
    try {
      const b = C("burner", d.burner, keeperWallet), usdgBal = await C2(USDG).balanceOf(d.burner);
      if (usdgBal >= BigInt(process.env.BURN_MIN_USDG || 200_000)) { // 0.20 USDG
        const pool = new ethers.Contract(await b.quotePool(), V3, provider);
        const [[sp], t0] = await Promise.all([pool.slot0(), pool.token0()]);
        const p = (Number(sp) / 2 ** 96) ** 2; // token1 per token0, raw units
        const wethOut = lc(t0) === lc(USDG) ? Number(usdgBal) * p : Number(usdgBal) / p;
        const min = BigInt(Math.floor(wethOut * 0.98));
        const r = await (await b.sellQuote(usdgBal, min)).wait(); log("sellQuote", ethers.formatUnits(usdgBal, 6), "USDG", r.hash);
      }
    } catch (e) { noteError("sellQuote", e); }
    // 2b) burn the ETH the burner holds: Pons curve before graduation, the Uniswap pool after (tokens go straight to DEAD).
    //     Never without a fresh on-chain quote: no quote, no burn this round.
    try {
      const b = C("burner", d.burner, keeperWallet), eth = await provider.getBalance(d.burner), c = token.config();
      const route = c.ca ? await token.routeOf(c.ca).catch(() => null) : null;
      if (eth > 10n ** 12n && route) {
        const usd = Number(ethers.formatEther(eth)) * (await token.ethUsd());
        const q = await token.quote(Math.max(usd, 0.000001), d.burner).catch((e) => { log("no quote, burn skipped:", e.message); return null; });
        if (q) {
          const min = ethers.parseUnits(q.minTokens.toFixed(6), 18) > 0n ? ethers.parseUnits(q.minTokens.toFixed(6), 18) : 1n;
          if (route.phase === 2) { // pool created: Universal Router swap, recipient 0x…dEaD
            const tx = token.buildTx(c.ca, route, eth, min);
            const r = await (await b.burnViaRouter(ethers.ZeroAddress, eth, tx.data, min)).wait(); log("burnViaRouter", r.hash);
          } else if ((await b.curve()) !== ethers.ZeroAddress) {
            const r = await (await b.burnViaCurve(eth, min)).wait(); log("burnViaCurve", r.hash);
          }
        }
      }
    } catch (e) { noteError("burn", e); }
    // 3) commit receipts for every finished hour not committed yet (backfills up to 24 hours after downtime)
    try {
      const last = Math.floor(Date.now() / 3_600_000) - 1;
      for (let hour = Math.max((st.lastReceiptHour ?? last - 1) + 1, last - 23); hour <= last; hour++) {
        const r = await commitReceipt(hour); st.lastReceiptHour = hour; write("keeper-state.json", st); if (r) log("receipt", hour, r);
      }
    } catch (e) { noteError("receipt", e); }
    // 4) holder rewards: one round per hour over what the pool holds (USDG and ETH), weighted by how long each
    //    wallet held during the hour, paid straight to holders. The hour is only marked done when the round worked.
    try {
      const hour = Math.floor(Date.now() / 3_600_000);
      if (st.lastRewardHour !== hour) { const r = await rewardRound(); st.lastRewardHour = hour; if (r) { log("rewards", r); health.lastReward = { at: new Date().toISOString(), msg: r }; } }
    } catch (e) { noteError("rewards", e); }
    write("keeper-state.json", st);
  }

  /** Token balances from Transfer logs, kept incrementally in DATA/holders.json, plus the transfers of the last
   *  few hours with their block times (for time-weighted rewards). */
  const WINDOW = 3600, KEEP_RECENT = 3 * 3600;
  async function holderBalances(ca) {
    const TRANSFER = ethers.id("Transfer(address,address,uint256)");
    let h = read("holders.json", null);
    if (!h || lc(h.ca) !== lc(ca)) h = { ca, from: Number(process.env.TOKEN_FROM_BLOCK || 0), bal: {}, recent: [] };
    h.recent ||= [];
    const head = await provider.getBlockNumber(), headTs = Number((await provider.getBlock(head)).timestamp);
    if (!h.from) { // the token's first mint: walk back in 500k-block windows over Transfer(from 0x0) logs
      const ZERO_T = ethers.zeroPadValue(ethers.ZeroAddress, 32); let first = null;
      for (let to = head; to > 0 && first === null; to -= 500_000) {
        const logs = await provider.getLogs({ address: ca, topics: [TRANSFER, ZERO_T], fromBlock: Math.max(0, to - 499_999), toBlock: to });
        if (logs.length) first = logs[0].blockNumber; else if (h.seenAny) break;
        if (logs.length) h.seenAny = true;
      }
      h.from = first ?? Math.max(0, head - 500_000);
    }
    // block times only for transfers inside the recent window: find its first block once per call
    const recentFrom = h.from <= head ? await blockAt(headTs - KEEP_RECENT) : head + 1;
    const ts = new Map();
    const timeOf = async (b) => { if (!ts.has(b)) ts.set(b, Number((await provider.getBlock(b)).timestamp)); return ts.get(b); };
    for (let b = h.from; b <= head; b += 10_000) {
      const to = Math.min(head, b + 9_999);
      const logs = await provider.getLogs({ address: ca, topics: [TRANSFER], fromBlock: b, toBlock: to });
      for (const g of logs) {
        const a = lc("0x" + g.topics[1].slice(26)), z = lc("0x" + g.topics[2].slice(26)), v = BigInt(g.data);
        h.bal[a] = (BigInt(h.bal[a] || 0) - v).toString(); h.bal[z] = (BigInt(h.bal[z] || 0) + v).toString();
        if (g.blockNumber >= recentFrom) h.recent.push({ t: await timeOf(g.blockNumber), a, z, v: v.toString() });
      }
      h.from = to + 1;
    }
    h.recent = h.recent.filter((e) => e.t >= headTs - KEEP_RECENT);
    h.headTs = headTs;
    write("holders.json", h);
    return h;
  }
  /** Time-weighted balance of every account over [start, end]: a wallet that bought one minute before the round
   *  gets one minute's worth, not the whole hour. */
  function timeWeighted(h, start, end) {
    const deltas = new Map(); // account -> [{t, d}] for transfers after `start`
    for (const e of h.recent) {
      if (e.t <= start) continue;
      for (const [acct, d] of [[e.a, -BigInt(e.v)], [e.z, BigInt(e.v)]]) { if (!deltas.has(acct)) deltas.set(acct, []); deltas.get(acct).push({ t: e.t, d }); }
    }
    const out = new Map(), span = BigInt(end - start);
    for (const [acct, v] of Object.entries(h.bal)) {
      const cur = BigInt(v), ds = (deltas.get(acct) || []).sort((x, y) => x.t - y.t);
      let b = cur - ds.reduce((s, x) => s + x.d, 0n); // balance at `start`
      let t = start, w = 0n;
      for (const x of ds) { const at = Math.min(x.t, end); if (at > t) { w += (b > 0n ? b : 0n) * BigInt(at - t); t = at; } if (x.t <= end) b += x.d; }
      if (end > t) w += (b > 0n ? b : 0n) * BigInt(end - t);
      if (w > 0n) out.set(acct, w / span);
    }
    return out;
  }
  const codeCache = read("code-cache.json", {});
  async function isEoa(a) {
    if (codeCache[a] === undefined) { const c = await provider.getCode(a); codeCache[a] = c === "0x" ? "eoa" : c.startsWith("0xef0100") ? "eoa" : "contract"; }
    return codeCache[a] === "eoa"; // EIP-7702 delegated EOAs are still people
  }
  async function rewardRound() {
    const d = deployed(), c = token.config(); if (!d.rewards || !c.ca) return null;
    if (read("rewards-pending.json", []).length) return null; // finish the last round's payouts first
    const rw = C("rewards", d.rewards, keeperWallet);
    const route = await token.routeOf(c.ca).catch(() => null);
    const h = await holderBalances(c.ca), end = h.headTs - 1, start = end - WINDOW; // chain time, not the server clock
    const skip = new Set([ethers.ZeroAddress, DEAD, d.burner, d.rewards, d.fees, d.factory, route?.curve].filter(Boolean).map(lc));
    const minHold = BigInt(process.env.REWARD_MIN_TOKENS || 0) * 10n ** 18n, maxHolders = Number(process.env.REWARD_MAX_HOLDERS || 1000);
    let weights = [];
    for (const [a, w] of timeWeighted(h, start, end)) if (w > minHold && w > 0n && !skip.has(a)) weights.push([a, w]);
    weights.sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : 0));
    const eoa = [];
    for (const [a, w] of weights) { if (eoa.length >= maxHolders) break; if (await isEoa(a)) eoa.push([ethers.getAddress(a), w]); } // pools and contracts excluded
    write("code-cache.json", codeCache);
    if (!eoa.length) return null;
    const out = [];
    for (const asset of [USDG, ethers.ZeroAddress]) {
      const avail = await rw.available(asset);
      const minPool = asset === USDG ? BigInt(process.env.REWARD_MIN_USDG || 100_000) : BigInt(process.env.REWARD_MIN_WEI || 10_000_000_000_000); // 0.10 USDG / 0.00001 ETH
      const dust = asset === USDG ? BigInt(process.env.REWARD_DUST_USDG || 1_000) : BigInt(process.env.REWARD_DUST_WEI || 1_000_000_000_000); // 0.001 USDG / 0.000001 ETH
      if (avail < minPool) continue;
      // shares below the dust line cost more gas than they pay: drop those holders and share among the rest
      let pool = eoa, shares = [];
      for (let pass = 0; pass < 3; pass++) {
        const total = pool.reduce((s, x) => s + x[1], 0n);
        shares = pool.map(([a, w]) => [a, (avail * w) / total]);
        const keep = shares.filter((x) => x[1] >= dust);
        if (keep.length === shares.length || !keep.length) { shares = keep; break; }
        const ok = new Set(keep.map((x) => x[0])); pool = pool.filter((x) => ok.has(x[0]));
      }
      if (!shares.length) continue;
      const sum = shares.reduce((s, x) => s + x[1], 0n);
      const leaves = shares.map(([a, v]) => ethers.keccak256(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [a, v]))));
      const root = merkleRoot(leaves);
      const rc = await (await rw.postRound(asset, root, sum, shares.length, start, end)).wait();
      const id = Number(rw.interface.parseLog(rc.logs.find((g) => lc(g.address) === lc(d.rewards))).args.round);
      const proofs = shares.map((_, i) => proofFor(leaves, i));
      // persist before paying: if anything breaks mid-way, the next tick resumes from here
      const pending = read("rewards-pending.json", []);
      pending.push({ id, asset, shares: shares.map(([a, v]) => [a, v.toString()]), proofs, tries: 0 }); write("rewards-pending.json", pending);
      const all = read("rewards.json", []); all.unshift({ id, asset, total: sum.toString(), holders: shares.length, root, tx: rc.hash, window: [start, end], weighted: "time", at: new Date().toISOString() }); write("rewards.json", all.slice(0, 500));
      out.push(`round ${id}: ${asset === USDG ? ethers.formatUnits(sum, 6) + " USDG" : ethers.formatEther(sum) + " ETH"} to ${shares.length} holders`);
    }
    await resumePayouts();
    statsCache = null;
    return out.join("; ") || null;
  }
  /** Pay every pending round in chunks of 40, skipping what is already claimed on chain. A round that still has
   *  unpaid holders after 12 tries (a wallet refusing the transfer) is dropped; its rest returns to the pool after
   *  30 days through closeRound. */
  async function resumePayouts() {
    const d = deployed(); if (!d.rewards) return null;
    const rw = C("rewards", d.rewards, keeperWallet);
    let pending = read("rewards-pending.json", []), paid = 0;
    for (const p of pending) {
      p.tries = (p.tries || 0) + 1;
      const todo = [];
      for (let i = 0; i < p.shares.length; i++) if (!(await rw.claimed(p.id, p.shares[i][0]))) todo.push(i);
      for (let k = 0; k < todo.length; k += 40) {
        const idx = todo.slice(k, k + 40);
        await (await rw.payoutMany(p.id, idx.map((i) => p.shares[i][0]), idx.map((i) => BigInt(p.shares[i][1])), idx.map((i) => p.proofs[i]))).wait();
        paid += idx.length;
      }
      p.done = true;
      for (const i of todo) if (!(await rw.claimed(p.id, p.shares[i][0]))) { p.done = false; break; }
      write("rewards-pending.json", pending);
    }
    pending = pending.filter((p) => !p.done && p.tries < 12);
    write("rewards-pending.json", pending);
    return paid ? `${paid} payouts` : null;
  }
  function proofFor(leaves, index) {
    const proof = []; let lvl = leaves.slice(), i = index;
    while (lvl.length > 1) {
      const sib = i ^ 1; proof.push(lvl[sib] ?? lvl[i]);
      const nx = []; for (let k = 0; k < lvl.length; k += 2) { const a = lvl[k], b = lvl[k + 1] ?? lvl[k]; nx.push(a < b ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a]))); }
      lvl = nx; i >>= 1;
    }
    return proof;
  }
  /** Merkle root over every Paid event of every Vaultice wallet in one hour. */
  async function commitReceipt(hour) {
    const d = deployed(); const rcpt = C("receipts", d.receipts, keeperWallet);
    if ((await rcpt.receipts(hour)).committedAt !== 0n) return null;
    const f = C("factory", d.factory); const n = await f.walletCount(); if (!n) return null;
    const wallets = await f.wallets(0, n > 500n ? 500n : n);
    const topic = new ethers.Interface(art.wallet.abi).getEvent("Paid").topicHash;
    const [fromB, toB] = await Promise.all([blockAt(hour * 3600), blockAt((hour + 1) * 3600)]);
    const leaves = []; let volume = 0n; const iface = new ethers.Interface(art.wallet.abi);
    for (let i = 0; i < wallets.length; i += 50) {
      const logs = await provider.getLogs({ address: wallets.slice(i, i + 50), topics: [topic], fromBlock: fromB, toBlock: toB - 1 });
      for (const g of logs) { const e = iface.parseLog(g); if (lc(e.args.token) === lc(USDG)) volume += e.args.amount;
        leaves.push(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint64", "address", "address", "uint256", "uint256", "bytes32", "bytes32"], [g.address, e.args.nonce, e.args.token, e.args.to, e.args.amount, e.args.fee, e.args.ref, g.transactionHash]))); }
    }
    const root = merkleRoot(leaves);
    const r = await (await rcpt.commit(hour, root, leaves.length, volume)).wait();
    const all = read("receipts.json", {}); all[hour] = { root, count: leaves.length, leaves, tx: r.hash }; write("receipts.json", all);
    return `${leaves.length} payments, tx ${r.hash}`;
  }
  async function blockAt(ts) {
    let lo = 0, hi = await provider.getBlockNumber();
    const t = async (b) => Number((await provider.getBlock(b)).timestamp);
    if (ts >= await t(hi)) return hi + 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if ((await t(mid)) < ts) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function merkleRoot(leaves) {
    if (!leaves.length) return ethers.ZeroHash;
    let lvl = leaves.slice();
    while (lvl.length > 1) { const nx = []; for (let i = 0; i < lvl.length; i += 2) { const a = lvl[i], b = lvl[i + 1] ?? lvl[i]; nx.push(a < b ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a]))); } lvl = nx; }
    return lvl[0];
  }
  function startKeeper() {
    const run = () => keeperTick().catch((e) => log("tick failed:", e.message));
    setTimeout(run, 30_000).unref?.();
    setInterval(run, 15 * 60_000).unref?.(); // every 15 min; receipts once per hour
  }

  const rewardLog = () => read("rewards.json", []);
  return { timeWeighted, resumePayouts, verifyAll, keeperKey: () => keeper.key, deployed, nextStep, recordStep, stats, demoChallenge, demoVerify, demoPrice: DEMO_PRICE, keeperAddress: keeper.address, startKeeper, keeperTick, merkleRoot, proofFor, rewardLog };
}
