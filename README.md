# Vaultice

[![ci](https://github.com/vaultice/vaultice/actions/workflows/ci.yml/badge.svg)](https://github.com/vaultice/vaultice/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/vaultice)](https://www.npmjs.com/package/vaultice) [![proof](https://img.shields.io/badge/proof-live%20checks-black)](https://vaultice.cloud/proof)

Post-quantum contract wallets for AI agents that pay over x402 on Robinhood Chain.

Every agent gets its own wallet contract. The agent signs payments with an **ML-DSA-65** key (NIST FIPS 204), checked
on chain. The contract enforces the owner's rules on every payment, whatever the agent signs: a **daily limit**, a
**per-payment cap**, an **allowlist**, and a one-call **STOP**. The agent key can be **rotated** without changing the
address, and the owner can recover with **2-of-3 guardians** or a cold **SLH-DSA** key (FIPS 205), with a veto delay.

Site: [vaultice.cloud](https://vaultice.cloud) · Proof with live checks: [vaultice.cloud/proof](https://vaultice.cloud/proof) · npm: [`vaultice`](https://www.npmjs.com/package/vaultice) · Desktop app: [vaultice.cloud/download](https://vaultice.cloud/download/)

| Part | Folder | What it is | State |
|---|---|---|---|
| Wallet + factory | [`contracts/contracts/wallet`](contracts/contracts/wallet) | `VaulticeWallet` (ML-DSA-65 `pay` / `payBatch`, rules, STOP, rotation, recovery), `VaulticeFactory` (clones, fee hook, holder quota) | 21 tests; deploys from the owner panel |
| PQ verifiers | [`contracts/contracts/pq`](contracts/contracts/pq) | On-chain ML-DSA-65 and SLH-DSA-SHA2-128s verification, already live on Robinhood Chain | live (unchanged MIT code, see [NOTICE.md](contracts/NOTICE.md)) |
| Fee engine | [`contracts/contracts/engine`](contracts/contracts/engine) | `VaulticeFees` (0.5% fee split 50% buyback & burn / 30% holders / 20% ops, 2-day timelock), `VaulticeBurner` (USDG -> ETH through the fixed Uniswap v3 USDG/WETH pool, then buy and burn via the Pons curve or the Uniswap pool), `VaulticeRewards` (hourly Merkle rounds, paid out to holders), `VaulticeReceipts` (hourly root of every payment) | tested; deploys after the token |
| SDK + CLI | [`sdk`](sdk) | `npm i vaultice`: create wallets, set rules, `agent.fetch` (x402), `stop`, `rotateKey`, and `paymentRequired` / `verifyPayment` for sellers | 5 offline tests + local end-to-end x402 test |
| Site | [`web`](web) | vaultice.cloud: live stats from the contracts, `/proof`, owner panel (signed in the owner's wallet), x402 demo API, hourly keeper, a live demo agent that pays the x402 API on mainnet, automatic source verification on Sourcify | live |
| Desktop app | [`desktop`](desktop) | Windows / macOS / Linux: create agent wallets (keys made and encrypted locally), limits, whitelist, fund, STOP; owner actions signed in the user's browser wallet through a 127.0.0.1 bridge | release [`desktop-v0.1.0`](https://github.com/vaultice/vaultice/releases/tag/desktop-v0.1.0), built by CI; not code-signed yet |

Contracts are tested, not audited. Keep amounts small.

## How a payment works

1. The agent calls a paid API. The server answers `402` with a `vaultice-exact` requirement: `payTo`, amount, asset, `ref`.
2. The SDK builds the payment and signs its digest with the agent's ML-DSA-65 key (3,309-byte signature).
3. Anyone submits it; `VaulticeWallet.pay` checks STOP, allowlist, cap and daily limit, verifies the signature on chain,
   pays `payTo`, and sends the 0.5% fee to the fee engine (holders above the threshold get free payments each day).
4. The SDK retries with `X-PAYMENT`; the seller checks the `Paid` event on chain (`verifyPayment`) and answers `200`.

One ML-DSA-65 check costs about 5.8M gas, so `payBatch` signs up to 64 payments at once (about 323K gas each for 20).

```js
const { Vaultice, generateAgentKey } = require("vaultice");
const vault = await Vaultice.connect({ signer, factory });          // owner wallet pays gas
const agent = await vault.createAgentWallet({ agentKey: generateAgentKey(), token: "USDG",
  dailyLimit: "50", perPaymentCap: "5", allow: [apiPayTo], guardians: { threshold: 2, of: [g1, g2, g3] } });
const res = await agent.fetch("https://vaultice.cloud/v1/demo/forecast");   // 402 -> pay -> 200
await agent.stop();                                                // freeze all spending
```

## Token engine

- 0.5% of each agent payment in USDG or ETH goes to `VaulticeFees` (fee capped at 1% in code; any rise waits 2 days).
- Split on arrival: **50%** to the Burner (it can only buy the token and send it to `0x…dEaD`), **30%** to holder
  Rewards, **20%** to operations. Changing the split or destinations waits 2 days, inside hard bounds.
- Every hour the keeper releases the buckets, burns, pays a holder round (by balance, contracts and pools excluded,
  bounded by what the pool holds) and commits a receipt root over that hour's payments.
- The keeper is a gas-only key. It cannot move wallet funds; the admin can switch it off at once.

## Run the tests

```
cd contracts && npm ci && npx hardhat test   # wallet, factory, fee engine, burner, rewards, receipts
cd sdk && npm install && npm test            # SDK, offline
cd desktop && npm install && npm test        # desktop core, against npx hardhat node --port 8645
```

## Third-party code

The ML-DSA-65 / SLH-DSA verifier contracts are the MIT-licensed Hashfort v3.1 verifiers, unchanged; see
[contracts/NOTICE.md](contracts/NOTICE.md). MIT license.
