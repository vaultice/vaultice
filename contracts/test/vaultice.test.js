const { expect } = require("chai");
const { ethers } = require("hardhat");
const time = {
  latest: async () => (await ethers.provider.getBlock("latest")).timestamp,
  increase: async (s) => { await ethers.provider.send("evm_increaseTime", [s]); await ethers.provider.send("evm_mine", []); },
};
const { ml_dsa65 } = require("@noble/post-quantum/ml-dsa.js");
const { slh_dsa_sha2_128s } = require("@noble/post-quantum/slh-dsa.js");
const { expandKey } = require("../sdk/mldsa65");

const enc = (s) => new TextEncoder().encode(s);
const usd = (n) => ethers.parseUnits(String(n), 6);
const G = { gasLimit: 30_000_000 };

/** Sign one payment with the agent's ML-DSA-65 key, exactly as the SDK does. */
async function signPay(wallet, sk, p) {
  const digest = await wallet.payDigest(p);
  return ml_dsa65.sign(ethers.getBytes(digest), sk, { context: enc("VAULTICE_V1_PAY") });
}

describe("Vaultice", function () {
  this.timeout(600_000);
  let admin, owner, api, other, g1, g2, g3, keeper, ops, holderA, holderB;
  let mldsa, slhdsa, usdg, vtoken, curve, burner, fees, rewards, receipts, factory, wallet, weth, v3;
  let keys, keys2, rkeys, exp, exp2;

  const deadline = async () => BigInt((await time.latest()) + 3600);
  const payment = async (over = {}) => ({ token: await usdg.getAddress(), to: api.address, amount: usd(1), ref: ethers.id("x402-challenge-1"), deadline: await deadline(), ...over });

  before(async () => {
    [admin, owner, api, other, g1, g2, g3, keeper, ops, holderA, holderB] = await ethers.getSigners();
    mldsa = await (await ethers.getContractFactory("MLDSA65Verifier")).deploy();
    slhdsa = await (await ethers.getContractFactory("SLHDSA128sVerifier")).deploy();
    const T = await ethers.getContractFactory("MockERC20");
    usdg = await T.deploy("USD Global", "USDG", 6);
    vtoken = await T.deploy("Vaultice", "VLT", 18);
    curve = await (await ethers.getContractFactory("MockPonsCurve")).deploy(await vtoken.getAddress(), 1000n);
    weth = await (await ethers.getContractFactory("MockWETH")).deploy();
    v3 = await (await ethers.getContractFactory("MockV3Pool")).deploy(await usdg.getAddress(), await weth.getAddress(), 10n ** 9n); // 1 USDG unit -> 1e9 wei (1 USDG = 0.001 ETH)
    await admin.sendTransaction({ to: await weth.getAddress(), value: ethers.parseEther("5") });
    burner = await (await ethers.getContractFactory("VaulticeBurner")).deploy(admin.address, await vtoken.getAddress(), await curve.getAddress(), keeper.address,
      { router: ethers.ZeroAddress, ethCap: 0, quote: await usdg.getAddress(), quotePool: await v3.getAddress(), weth: await weth.getAddress(), quoteCap: usd(1000) });
    rewards = await (await ethers.getContractFactory("VaulticeRewards")).deploy(admin.address, keeper.address);
    receipts = await (await ethers.getContractFactory("VaulticeReceipts")).deploy(admin.address, keeper.address);
    fees = await (await ethers.getContractFactory("VaulticeFees")).deploy(admin.address, await usdg.getAddress(), await burner.getAddress(), await rewards.getAddress(), ops.address);
    factory = await (await ethers.getContractFactory("VaulticeFactory")).deploy(admin.address, await mldsa.getAddress(), await slhdsa.getAddress(), await fees.getAddress(), await usdg.getAddress());
    keys = ml_dsa65.keygen(); keys2 = ml_dsa65.keygen(); rkeys = slh_dsa_sha2_128s.keygen();
    exp = expandKey(keys.publicKey); exp2 = expandKey(keys2.publicKey);
  });

  describe("agent wallet", () => {
    it("factory creates the wallet at its predicted address with the ML-DSA-65 agent key", async () => {
      const rk = ethers.hexlify(rkeys.publicKey), salt = ethers.ZeroHash;
      const predicted = await factory.predict(owner.address, exp.pkHash, rk, salt);
      await (await factory.createWithKey(owner.address, exp.A, exp.B, exp.pkHash, rk, salt, G)).wait();
      wallet = await ethers.getContractAt("VaulticeWallet", predicted);
      expect(await wallet.owner()).to.equal(owner.address);
      expect(await factory.isWallet(predicted)).to.equal(true);
      expect(await factory.walletCount()).to.equal(1n);
      await usdg.mint(predicted, usd(1000));
      // the key data the wallet relies on matches the public key (on-chain recomputation)
      const k = await wallet.agentKey();
      expect(await mldsa.checkExpansion(keys.publicKey, k.dataA, k.dataB, { gasLimit: 90_000_000 })).to.equal(true);
    });

    it("pays nothing until the owner sets rules (cap 0)", async () => {
      const p = await payment();
      await expect(wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).to.be.revertedWithCustomError(wallet, "NotAllowed");
      await (await wallet.connect(owner).setAllowed(api.address, true)).wait();
      await expect(wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).to.be.revertedWithCustomError(wallet, "OverCap");
      await (await wallet.connect(owner).setRule(await usdg.getAddress(), usd(50), usd(5))).wait();
      await expect(wallet.connect(other).setRule(await usdg.getAddress(), usd(500), usd(500))).to.be.revertedWithCustomError(wallet, "NotOwner");
    });

    it("a real ML-DSA-65 signature pays the API plus a 0.5% fee; a flipped byte is refused; a signature works once", async () => {
      const p = await payment({ amount: usd(4) });
      const sig = await signPay(wallet, keys.secretKey, p);
      expect(sig.length).to.equal(3309);
      const bad = Uint8Array.from(sig); bad[77] ^= 1;
      await expect(wallet.pay(p, bad, G)).to.be.revertedWithCustomError(wallet, "BadSignature");
      const rc = await (await wallet.connect(other).pay(p, sig, G)).wait(); // a relayer submits it
      console.log("      ML-DSA-65 pay gas:", rc.gasUsed.toString());
      expect(await usdg.balanceOf(api.address)).to.equal(usd(4));
      expect(await usdg.balanceOf(await fees.getAddress())).to.equal(usd("0.02")); // 0.5% of 4
      expect(await wallet.spentToday(await usdg.getAddress())).to.equal(usd("4.02"));
      await expect(wallet.pay(p, sig, G)).to.be.revertedWithCustomError(wallet, "BadSignature"); // nonce moved on
      const ev = rc.logs.map((l) => { try { return wallet.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Paid");
      expect(ev.args.ref).to.equal(p.ref);
    });

    it("per-payment cap, allowlist and daily limit hold whatever the agent signs", async () => {
      let p = await payment({ amount: usd(6) });
      await expect(wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).to.be.revertedWithCustomError(wallet, "OverCap");
      p = await payment({ to: other.address });
      await expect(wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).to.be.revertedWithCustomError(wallet, "NotAllowed");
      for (let i = 0; i < 9; i++) { p = await payment({ amount: usd(5) }); await (await wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).wait(); }
      p = await payment({ amount: usd(1) }); // 4.02 + 9*5.025 = 49.245; +1.005 > 50
      await expect(wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).to.be.revertedWithCustomError(wallet, "OverDailyLimit");
      await time.increase(86_400);
      p = await payment({ amount: usd(1) });
      await (await wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).wait(); // new day
    });

    it("STOP: a guardian freezes, the agent is refused, a guardian cannot lift it, the owner can", async () => {
      await (await wallet.connect(owner).setGuardians([g1.address, g2.address, g3.address], 2, 86_400)).wait();
      await expect(wallet.connect(other).stop()).to.be.revertedWithCustomError(wallet, "NotGuardian");
      await (await wallet.connect(g2).stop()).wait();
      const p = await payment();
      await expect(wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).to.be.revertedWithCustomError(wallet, "IsStopped");
      await expect(wallet.connect(g2).resume()).to.be.revertedWithCustomError(wallet, "NotOwner");
      await (await wallet.connect(owner).resume()).wait();
      await (await wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).wait();
    });

    it("rotateAgentKey: the old key stops working at once, the new one works, same address", async () => {
      const a = await factory.dataAddress(exp2.A), b = await factory.dataAddress(exp2.B);
      await (await factory.storeData(exp2.A, G)).wait(); await (await factory.storeData(exp2.B, G)).wait();
      await (await wallet.connect(owner).rotateAgentKey({ dataA: a, dataB: b, pkHash: exp2.pkHash })).wait();
      const p = await payment();
      await expect(wallet.pay(p, await signPay(wallet, keys.secretKey, p), G)).to.be.revertedWithCustomError(wallet, "BadSignature");
      await (await wallet.pay(p, await signPay(wallet, keys2.secretKey, p), G)).wait();
    });

    it("guardian recovery: 2 of 3 approve, waits the delay, the owner can cancel, then it executes", async () => {
      const key = await wallet.agentKey();
      const k = { dataA: key.dataA, dataB: key.dataB, pkHash: key.pkHash };
      await (await wallet.connect(g1).approveRecovery(other.address, k)).wait();
      await (await wallet.connect(g3).approveRecovery(other.address, k)).wait();
      await expect(wallet.executeRecovery(other.address, k)).to.be.revertedWithCustomError(wallet, "NotReady");
      await (await wallet.connect(owner).cancelRecovery()).wait(); // owner vetoes
      await time.increase(86_401);
      await expect(wallet.executeRecovery(other.address, k)).to.be.revertedWithCustomError(wallet, "NotReady");
      await (await wallet.connect(g1).approveRecovery(other.address, k)).wait();
      await (await wallet.connect(g2).approveRecovery(other.address, k)).wait();
      await time.increase(86_401);
      await (await wallet.executeRecovery(other.address, k)).wait();
      expect(await wallet.owner()).to.equal(other.address);
      await (await wallet.connect(other).setOwner(owner.address)).wait();
    });

    it("cold SLH-DSA recovery key proposes a new owner; a wrong signature is refused", async () => {
      const key = await wallet.agentKey();
      const k = { dataA: key.dataA, dataB: key.dataB, pkHash: key.pkHash };
      const dl = await deadline();
      const digest = await wallet.recoveryDigest(g3.address, k, dl);
      const sig = slh_dsa_sha2_128s.sign(ethers.getBytes(digest), rkeys.secretKey, { context: enc("VAULTICE_V1_RECOVERY") });
      const bad = Uint8Array.from(sig); bad[5] ^= 1;
      await expect(wallet.startColdRecovery(g3.address, k, dl, bad, G)).to.be.revertedWithCustomError(wallet, "BadSignature");
      await (await wallet.startColdRecovery(g3.address, k, dl, sig, G)).wait();
      await time.increase(2 * 86_400 + 1);
      await (await wallet.executeRecovery(g3.address, k)).wait();
      expect(await wallet.owner()).to.equal(g3.address);
      await (await wallet.connect(g3).setOwner(owner.address)).wait();
    });

    it("non-custodial: only the owner withdraws", async () => {
      await expect(wallet.connect(admin).withdraw(await usdg.getAddress(), admin.address, 1n)).to.be.revertedWithCustomError(wallet, "NotOwner");
      await (await wallet.connect(owner).withdraw(await usdg.getAddress(), owner.address, usd(10))).wait();
      expect(await usdg.balanceOf(owner.address)).to.equal(usd(10));
    });

    it("only factory wallets can ask for a fee", async () => {
      await expect(factory.chargeFee(owner.address, await usdg.getAddress(), 1n)).to.be.revertedWithCustomError(factory, "NotWallet");
    });
  });

  describe("fees, holder quota, timelock", () => {
    it("holders above minHold get free payments per day, then pay the fee", async () => {
      await (await factory.setTokenOnce(await vtoken.getAddress(), ethers.parseEther("1000"), 2)).wait();
      await expect(factory.setTokenOnce(await vtoken.getAddress(), 0, 0)).to.be.revertedWithCustomError(factory, "BadParam");
      await vtoken.mint(owner.address, ethers.parseEther("1000"));
      await time.increase(86_400);
      expect(await factory.freeLeftToday(owner.address)).to.equal(2n);
      const before = await usdg.balanceOf(await fees.getAddress());
      for (let i = 0; i < 2; i++) { const p = await payment(); await (await wallet.pay(p, await signPay(wallet, keys2.secretKey, p), G)).wait(); }
      expect(await usdg.balanceOf(await fees.getAddress())).to.equal(before); // free
      const p = await payment(); await (await wallet.pay(p, await signPay(wallet, keys2.secretKey, p), G)).wait();
      expect(await usdg.balanceOf(await fees.getAddress())).to.equal(before + usd("0.005"));
    });

    it("fee can never exceed 1%; a rise waits 2 days; a cut applies at once", async () => {
      const [fe, tk, mh, fpd] = [await factory.feeEngine(), await factory.token(), await factory.minHold(), await factory.freePerDay()];
      await expect(factory.queueConfig(101, fe, tk, mh, fpd)).to.be.revertedWithCustomError(factory, "BadParam");
      await (await factory.queueConfig(100, fe, tk, mh, fpd)).wait();
      await expect(factory.executeConfig()).to.be.revertedWithCustomError(factory, "TooEarly");
      await (await factory.queueConfig(25, fe, tk, mh, fpd)).wait();
      expect(await factory.feeBps()).to.equal(25n);
      await expect(factory.connect(other).queueConfig(0, fe, tk, mh, fpd)).to.be.revertedWithCustomError(factory, "NotAdmin");
    });

    it("the fee engine splits 50 / 30 / 20 and release() sends each bucket only to its destination", async () => {
      const s = await fees.stats(await usdg.getAddress());
      const total = s[1][0] + s[1][1] + s[1][2];
      expect(total).to.be.greaterThan(0n);
      expect(s[1][1]).to.equal((total * 3000n) / 10000n);
      expect(s[1][2]).to.equal((total * 2000n) / 10000n);
      expect(await fees.totalBySource(await usdg.getAddress(), 2)).to.equal(total); // every fee tagged X402
      await (await fees.connect(other).release()).wait();
      expect(await usdg.balanceOf(await burner.getAddress())).to.equal(s[1][0]);
      expect(await usdg.balanceOf(await rewards.getAddress())).to.equal(s[1][1]);
      expect(await usdg.balanceOf(ops.address)).to.equal(s[1][2]);
    });

    it("fees in ETH go through the engine too (payETH, source X402)", async () => {
      await owner.sendTransaction({ to: await wallet.getAddress(), value: ethers.parseEther("1") });
      await (await wallet.connect(owner).setRule(ethers.ZeroAddress, ethers.parseEther("0.5"), ethers.parseEther("0.1"))).wait();
      await vtoken.connect(owner).transfer(other.address, ethers.parseEther("1000")); // no longer a holder
      const p = await payment({ token: ethers.ZeroAddress, amount: ethers.parseEther("0.1") });
      await (await wallet.pay(p, await signPay(wallet, keys2.secretKey, p), G)).wait();
      expect(await fees.totalBySource(ethers.ZeroAddress, 2)).to.equal(ethers.parseEther("0.00025")); // 0.25% now
    });
  });

  describe("launch order", () => {
    it("a factory deployed before launch charges no fee, then takes its engine once", async () => {
      const f2 = await (await ethers.getContractFactory("VaulticeFactory")).deploy(admin.address, await mldsa.getAddress(), await slhdsa.getAddress(), ethers.ZeroAddress, await usdg.getAddress());
      expect(await f2.quoteFee(owner.address, await usdg.getAddress(), usd(100))).to.equal(0n);
      await expect(f2.connect(other).setFeeEngineOnce(await fees.getAddress())).to.be.revertedWithCustomError(f2, "NotAdmin");
      await (await f2.setFeeEngineOnce(await fees.getAddress())).wait();
      expect(await f2.quoteFee(owner.address, await usdg.getAddress(), usd(100))).to.equal(usd("0.5"));
      await expect(f2.setFeeEngineOnce(await fees.getAddress())).to.be.revertedWithCustomError(f2, "BadParam");
    });
  });

  describe("burner, rewards, receipts", () => {
    it("burner buys the token and can only send it to DEAD (curve path)", async () => {
      await admin.sendTransaction({ to: await burner.getAddress(), value: ethers.parseEther("0.01") });
      await expect(burner.connect(other).burnViaCurve(ethers.parseEther("0.01"), 1n)).to.be.revertedWithCustomError(burner, "NotKeeper");
      await (await burner.connect(keeper).burnViaCurve(ethers.parseEther("0.01"), 1n)).wait();
      expect(await vtoken.balanceOf("0x000000000000000000000000000000000000dEaD")).to.be.greaterThan(0n);
      expect(await burner.burnCount()).to.equal(1n);
    });

    it("burner turns its USDG into ETH through the fixed v3 pool, only for the keeper, never paying the pool more", async () => {
      const bal = await usdg.balanceOf(await burner.getAddress());
      expect(bal).to.be.greaterThan(0n);
      await expect(burner.connect(other).sellQuote(bal, 1n)).to.be.revertedWithCustomError(burner, "NotKeeper");
      await expect(burner.uniswapV3SwapCallback(1, 0, "0x")).to.be.revertedWithCustomError(burner, "NotPool");
      await (await v3.setCheat(true)).wait();
      await expect(burner.connect(keeper).sellQuote(bal, 1n)).to.be.revertedWithCustomError(burner, "OverspentToken");
      await (await v3.setCheat(false)).wait();
      await expect(burner.connect(keeper).sellQuote(bal, bal * 10n ** 9n + 1n)).to.be.revertedWithCustomError(burner, "NotEnoughBurned");
      const ethBefore = await ethers.provider.getBalance(await burner.getAddress());
      await (await burner.connect(keeper).sellQuote(bal, bal * 10n ** 9n)).wait();
      expect((await ethers.provider.getBalance(await burner.getAddress())) - ethBefore).to.equal(bal * 10n ** 9n);
      expect(await usdg.balanceOf(await burner.getAddress())).to.equal(0n);
      // and that ETH can be burned
      const dead = await vtoken.balanceOf("0x000000000000000000000000000000000000dEaD");
      await (await burner.connect(keeper).burnViaCurve(bal * 10n ** 9n, 1n)).wait();
      expect(await vtoken.balanceOf("0x000000000000000000000000000000000000dEaD")).to.be.greaterThan(dead);
    });

    it("rewards: a holder that refuses ETH is skipped, the others are paid", async () => {
      const rej = await (await ethers.getContractFactory("Rejecter")).deploy();
      await admin.sendTransaction({ to: await rewards.getAddress(), value: 3000n });
      const leaf = (acc, amt) => ethers.keccak256(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [acc, amt])));
      const la = leaf(await rej.getAddress(), 1000n), lb = leaf(holderB.address, 2000n);
      const root = la < lb ? ethers.keccak256(ethers.concat([la, lb])) : ethers.keccak256(ethers.concat([lb, la]));
      const now = BigInt(await time.latest());
      await (await rewards.connect(keeper).postRound(ethers.ZeroAddress, root, 3000n, 2, now - 60n, now)).wait();
      const id = (await rewards.roundCount()) - 1n;
      const before = await ethers.provider.getBalance(holderB.address);
      await (await rewards.connect(other).payoutMany(id, [await rej.getAddress(), holderB.address], [1000n, 2000n], [[lb], [la]])).wait();
      expect((await ethers.provider.getBalance(holderB.address)) - before).to.equal(2000n);
      expect(await rewards.claimed(id, await rej.getAddress())).to.equal(false);
    });

    it("rewards: a round can only promise what the pool holds; payouts go only to the account in the leaf", async () => {
      const pool = await usdg.balanceOf(await rewards.getAddress());
      const a = (pool * 6n) / 10n, b = pool - a;
      const leaf = (acc, amt) => ethers.keccak256(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [acc, amt])));
      const la = leaf(holderA.address, a), lb = leaf(holderB.address, b);
      const root = la < lb ? ethers.keccak256(ethers.concat([la, lb])) : ethers.keccak256(ethers.concat([lb, la]));
      const now = BigInt(await time.latest());
      await expect(rewards.connect(keeper).postRound(await usdg.getAddress(), root, pool + 1n, 2, now - 3600n, now)).to.be.revertedWithCustomError(rewards, "OverBudget");
      await expect(rewards.connect(other).postRound(await usdg.getAddress(), root, pool, 2, now - 3600n, now)).to.be.revertedWithCustomError(rewards, "NotKeeper");
      await (await rewards.connect(keeper).postRound(await usdg.getAddress(), root, pool, 2, now - 3600n, now)).wait();
      const rid = (await rewards.roundCount()) - 1n;
      await expect(rewards.payout(rid, holderA.address, a + 1n, [lb])).to.be.revertedWithCustomError(rewards, "BadProof");
      await (await rewards.connect(other).payoutMany(rid, [holderA.address, holderB.address], [a, b], [[lb], [la]])).wait();
      expect(await usdg.balanceOf(holderA.address)).to.equal(a);
      expect(await usdg.balanceOf(holderB.address)).to.equal(b);
      await expect(rewards.payout(rid, holderA.address, a, [lb])).to.be.revertedWithCustomError(rewards, "AlreadyClaimed");
      expect(await rewards.available(await usdg.getAddress())).to.equal(0n);
    });

    it("receipts: one root per finished hour, never overwritten, and a payment proves against it", async () => {
      const hour = BigInt(Math.floor((await time.latest()) / 3600) - 1);
      const l1 = ethers.id("payment-1"), l2 = ethers.id("payment-2");
      const root = l1 < l2 ? ethers.keccak256(ethers.concat([l1, l2])) : ethers.keccak256(ethers.concat([l2, l1]));
      await expect(receipts.connect(keeper).commit(hour + 1n, root, 2, 5n)).to.be.revertedWithCustomError(receipts, "HourNotOver");
      await (await receipts.connect(keeper).commit(hour, root, 2, 5n)).wait();
      await expect(receipts.connect(keeper).commit(hour, root, 2, 5n)).to.be.revertedWithCustomError(receipts, "AlreadyCommitted");
      expect(await receipts.verify(hour, l1, [l2])).to.equal(true);
      expect(await receipts.verify(hour, l1, [l1])).to.equal(false);
    });
  });
  describe("batch payments", () => {
    it("one ML-DSA-65 signature pays 20 payments; the rules still apply to each one", async () => {
      await (await wallet.connect(owner).setRule(await usdg.getAddress(), usd(500), usd(5))).wait();
      await time.increase(86_400);
      const ps = []; for (let i = 0; i < 20; i++) ps.push(await payment({ amount: usd("0.004"), ref: ethers.id("batch-" + i) }));
      const sign = async (list) => ml_dsa65.sign(ethers.getBytes(await wallet.batchDigest(list)), keys2.secretKey, { context: enc("VAULTICE_V1_PAY") });
      const tooBig = [...ps.slice(0, 19), await payment({ amount: usd(6) })];
      await expect(wallet.payBatch(tooBig, await sign(tooBig), G)).to.be.revertedWithCustomError(wallet, "OverCap");
      const before = await usdg.balanceOf(api.address);
      const sig = await sign(ps);
      const single = await payment({ amount: usd("0.004") });
      await expect(wallet.payBatch(ps, await signPay(wallet, keys2.secretKey, single), G)).to.be.revertedWithCustomError(wallet, "BadSignature");
      const rc = await (await wallet.payBatch(ps, sig, G)).wait();
      expect((await usdg.balanceOf(api.address)) - before).to.equal(usd("0.08"));
      console.log("      payBatch(20) gas:", rc.gasUsed.toString(), "per payment:", (rc.gasUsed / 20n).toString());
      await expect(wallet.payBatch(ps, sig, G)).to.be.revertedWithCustomError(wallet, "BadSignature"); // nonce moved on
    });
  });
});
