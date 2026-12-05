# vaultice

Post-quantum (ML-DSA-65) contract wallets for AI agents that pay over x402 on Robinhood Chain.

```
npm i vaultice
npx vaultice help
```

```js
const { Vaultice, generateAgentKey } = require("vaultice");

const vault = await Vaultice.connect({ signer, factory });   // ethers Signer of the owner; factory from vaultice.cloud/proof
const agent = await vault.createAgentWallet({
  agentKey: generateAgentKey(),                               // ML-DSA-65 hot key, keep agentKey.secretKey safe
  token: "USDG", dailyLimit: "50", perPaymentCap: "5",
  allow: [apiPayTo],
  guardians: { threshold: 2, of: [g1, g2, g3] },
});

const res = await agent.fetch("https://vaultice.cloud/v1/demo/forecast"); // pays a 402, retries, returns the data
await agent.payBatch([{ to: a, amount: "0.01" }, { to: b, amount: "0.02" }]); // one signature, many payments
await agent.stop();       // freeze all spending (owner or guardian)
await agent.rotateKey();  // new ML-DSA key, same address
```

Sellers:

```js
const { paymentRequired, verifyPayment } = require("vaultice");
// no X-PAYMENT header -> res.status(402).json(paymentRequired({ resource, payTo, amount: 1000n }))
// with header -> await verifyPayment({ header, provider, payTo, amount: 1000n, ref, factory }) // checks the Paid event on chain
```

Store each `ref` you issue and accept it once. Contracts are tested, not audited: keep amounts small.
Source, contracts and tests: https://github.com/vaultice/vaultice · MIT.
