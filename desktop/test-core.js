// Desktop core against a local Hardhat node (npx hardhat node --port 8645 in contracts/).
// The owner signs here with a Hardhat account, standing in for the browser wallet the app uses.
"use strict";
const { ethers } = require("ethers");
const path = require("path");
const core = require("./core");
const V = require("vaultice");
const A = (p) => require(path.join(__dirname, "..", "contracts", "artifacts", "contracts", p));
const RPC = "http://127.0.0.1:8645";
const ok = (c, m) => { if (!c) { console.error("FAIL", m); process.exit(1); } console.log("ok  ", m); };

(async () => {
  const p = new ethers.JsonRpcProvider(RPC);
  const owner = await p.getSigner(1), payee = ethers.Wallet.createRandom().address;
  const ownerAddr = await owner.getAddress();
  const USDG = V.ROBINHOOD.usdg;
  const mock = A("mocks/MockERC20.sol/MockERC20.json");
  const tmp = await new ethers.ContractFactory(mock.abi, mock.bytecode, owner).deploy("USD Global", "USDG", 6); await tmp.waitForDeployment();
  await p.send("hardhat_setCode", [USDG, await p.getCode(await tmp.getAddress())]);
  const usdg = new ethers.Contract(USDG, mock.abi, owner);
  await (await usdg.mint(ownerAddr, 1_000_000_000n)).wait();
  const ver = {};
  for (const [addr, name] of [["0xA6a6811188769EA93cB97629EDBC2588F417DbE2", "MLDSA65Verifier"], ["0x4b2089E758B83b6fcd7F07C7F0D3195BBf25E716", "SLHDSA128sVerifier"]]) {
    const a = A(`pq/${name}.sol/${name}.json`);
    const c = await new ethers.ContractFactory(a.abi, a.bytecode, owner).deploy(); await c.waitForDeployment();
    await p.send("hardhat_setCode", [addr, await p.getCode(await c.getAddress())]); ver[name] = addr;
  }
  const F = A("wallet/VaulticeFactory.sol/VaulticeFactory.json");
  const f = await new ethers.ContractFactory(F.abi, F.bytecode, owner).deploy(ownerAddr, ver.MLDSA65Verifier, ver.SLHDSA128sVerifier, ethers.ZeroAddress, USDG, { gasLimit: 30_000_000 });
  await f.waitForDeployment();
  const cfg = { ...V.ROBINHOOD, rpc: RPC, chainId: 31337, factory: await f.getAddress() };

  const sign = async (t) => {
    const gas = await core.gasFor(cfg, ownerAddr, t);
    const tx = await owner.sendTransaction({ to: t.to, data: t.data, ...(gas ? { gasLimit: BigInt(gas) } : { gasLimit: 30_000_000 }) });
    return core.waitTx(cfg, tx.hash);
  };

  const keys = core.newKeys();
  ok(keys.agent.publicKey.length > 3000 && keys.recovery.publicKey.length === 66, "keys: ML-DSA-65 agent + 32-byte SLH-DSA recovery");
  const predicted = await core.predict(cfg, ownerAddr, keys.agent.publicKey, keys.recovery.publicKey);
  await sign(core.tx.create(cfg, ownerAddr, keys.agent.publicKey, keys.recovery.publicKey));
  ok((await p.getCode(predicted)) !== "0x", "wallet created at the predicted address " + predicted);
  await sign(core.tx.setRule(cfg, predicted, "50", "5"));
  let s = await core.walletStatus(cfg, predicted);
  ok(s.owner === ownerAddr && s.dailyLimit === "50" && s.perPaymentCap === "5" && !s.stopped, "limits 50/day, 5/payment");
  let threw = false; try { core.tx.setRule(cfg, predicted, "5", "50"); } catch { threw = true; } ok(threw, "cap above daily limit is refused before signing");
  await sign(core.tx.fund(cfg, predicted, "20"));
  await sign(core.tx.allow(cfg, predicted, payee, true));
  s = await core.walletStatus(cfg, predicted); ok(s.usdgBalance === "20", "funded 20 USDG");

  // the agent pays with the key the app generated (a relayer submits; here the owner account does)
  const v = await V.Vaultice.connect({ signer: owner, factory: cfg.factory });
  const w = v.wallet(predicted, keys.agent.secretKey);
  await w.pay({ to: payee, amount: "3" });
  s = await core.walletStatus(cfg, predicted); ok(s.spentToday === "3" && s.nonce === 1, "agent payment of 3 USDG within limits");
  let blocked = null; try { await w.pay({ to: payee, amount: "6" }); } catch (e) { blocked = e.message; } ok(blocked, "6 USDG over the cap is refused: " + blocked);

  await sign(core.tx.stop(cfg, predicted));
  s = await core.walletStatus(cfg, predicted); ok(s.stopped, "STOP on");
  let refused = null; try { await w.pay({ to: payee, amount: "1" }); } catch (e) { refused = e.message; } ok(refused, "payment while stopped refused: " + refused);
  const g = await core.gasFor(cfg, ownerAddr, core.tx.stop(cfg, predicted)).catch((e) => e.message); console.log("     second STOP estimate ->", g);
  await sign(core.tx.resume(cfg, predicted));
  s = await core.walletStatus(cfg, predicted); ok(!s.stopped, "resumed");
  console.log("PASS desktop core");
})().catch((e) => { console.error(e); process.exit(1); });
