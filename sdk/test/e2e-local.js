// End-to-end on a local Hardhat node: deploy everything, create a wallet with the SDK, pay an x402 API.
"use strict";
const http = require("http");
const { ethers } = require("ethers");
const V = require("../src/index.js");
const ART = (p, n) => require(`../../contracts/artifacts/contracts/${p}/${n}.sol/${n}.json`);
const RPC = process.env.RPC || "http://127.0.0.1:8645";

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const [admin, owner, seller] = await Promise.all([0, 1, 2].map((i) => provider.getSigner(i)));
  const dep = async (p, n, ...a) => { const f = new ethers.ContractFactory(ART(p, n).abi, ART(p, n).bytecode, admin); const c = await f.deploy(...a); await c.waitForDeployment(); return c; };
  const mldsa = await dep("pq", "MLDSA65Verifier"), slh = await dep("pq", "SLHDSA128sVerifier");
  const usdg = await dep("mocks", "MockERC20", "USD Global", "USDG", 6);
  const fees = await dep("engine", "VaulticeFees", await admin.getAddress(), await usdg.getAddress(), await admin.getAddress(), await admin.getAddress(), await admin.getAddress());
  const factory = await dep("wallet", "VaulticeFactory", await admin.getAddress(), await mldsa.getAddress(), await slh.getAddress(), await fees.getAddress(), await usdg.getAddress());
  console.log("deployed factory", await factory.getAddress());

  // ---- seller: an API that charges 0.004 USDG per call over x402
  const payTo = await seller.getAddress(), price = 4000n; const issued = new Map(), used = new Set();
  const srv = http.createServer(async (req, res) => {
    const h = req.headers["x-payment"];
    if (!h) {
      const body = V.paymentRequired({ resource: "/forecast", payTo, amount: price, asset: await usdg.getAddress() });
      issued.set(body.accepts[0].extra.ref, Date.now());
      res.writeHead(402, { "content-type": "application/json" }); return res.end(JSON.stringify(body));
    }
    try {
      const ref = JSON.parse(Buffer.from(h, "base64").toString()).payload.ref;
      if (!issued.has(ref) || used.has(ref)) throw new Error("unknown or reused ref");
      const ok = await V.verifyPayment({ header: h, provider, payTo, amount: price, asset: await usdg.getAddress(), ref, factory: await factory.getAddress() });
      used.add(ref);
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ forecast: "sunny", paidBy: ok.wallet, tx: ok.txHash }));
    } catch (e) { res.writeHead(402, { "content-type": "application/json" }); res.end(JSON.stringify({ error: e.message })); }
  }).listen(0);
  const api = `http://127.0.0.1:${srv.address().port}/forecast`;

  // ---- owner: create the agent wallet with the SDK
  const vault = await V.Vaultice.connect({ signer: owner, factory: await factory.getAddress(), usdg: await usdg.getAddress(), chainId: 31337, rpc: RPC });
  const agentKey = V.generateAgentKey(), rec = V.generateRecoveryKey();
  const agent = await vault.createAgentWallet({ agentKey, recoveryPublicKey: rec.publicKey, token: "USDG", dailyLimit: "1", perPaymentCap: "0.01", allow: [payTo] });
  await (await usdg.mint(agent.address, 5_000_000n)).wait();
  console.log("wallet", agent.address, await agent.status().then((s) => `limit ${s.usdg.dailyLimit} cap ${s.usdg.perPaymentCap}`));

  // ---- agent: plain fetch, the SDK pays the 402 and retries
  const r = await agent.fetch(api, {}, { maxAmount: "0.01" });
  const data = await r.json();
  console.log("x402 fetch ->", r.status, JSON.stringify(data));
  if (r.status !== 200) throw new Error("x402 flow failed");
  console.log("seller got", (await usdg.balanceOf(payTo)).toString(), "fee engine got", (await usdg.balanceOf(await fees.getAddress())).toString());

  // replaying the same X-PAYMENT is refused
  const replay = await fetch(api, { headers: { "X-PAYMENT": Buffer.from(JSON.stringify({ scheme: "vaultice-exact", payload: { wallet: agent.address, txHash: data.tx, ref: "0x" + "00".repeat(32) } })).toString("base64") } });
  console.log("replay with a made-up ref ->", replay.status);

  // STOP from the SDK, then the agent is refused
  await agent.stop();
  try { await agent.fetch(api); console.log("ERROR: paid while stopped"); process.exitCode = 1; } catch (e) { console.log("after STOP ->", (e.shortMessage || e.message).slice(0, 80)); }
  await agent.resume();
  const old = agentKey.secretKey; await agent.rotateKey();
  const r2 = await agent.fetch(api); console.log("after rotateKey (new key) ->", r2.status);
  const stale = vault.wallet(agent.address, old);
  try { await stale.pay({ to: payTo, amount: 1000n }); console.log("ERROR: old key paid"); process.exitCode = 1; } catch (e) { console.log("old key ->", (e.shortMessage || e.message).slice(0, 80)); }
  srv.close();
  console.log(process.exitCode ? "E2E FAILED" : "E2E OK");
})().catch((e) => { console.error(e); process.exit(1); });
