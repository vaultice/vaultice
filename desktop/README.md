# Vaultice desktop

Desktop app for Vaultice agent wallets on Robinhood Chain (Windows, macOS, Linux).

- Creates agent wallets: the ML-DSA-65 agent key and SLH-DSA recovery key are generated on your computer.
  The recovery key is written once to a file you choose; the agent key is encrypted with the OS keychain (Electron `safeStorage`).
- Daily limit, per-payment cap, whitelist, STOP and resume, funding in USDG.
- Owner actions are signed in your own browser wallet (MetaMask, Rabby, …) through a page served on `127.0.0.1`
  with a random per-run token. The app never holds the owner key.
- Balances and status are read from Robinhood Chain; activity comes from the Blockscout API.
- The factory address is read from `https://vaultice.cloud/api/stats`.

```
npm install
npm start          # run from source
npm test           # core test against a local Hardhat node on :8645 (npx hardhat node --port 8645 in ../contracts)
npm run dist       # build installers into dist/
```

Releases: push a tag `desktop-vX.Y.Z` matching `version` in package.json. GitHub Actions builds every platform and
attaches the files to the release; https://vaultice.cloud/download/ lists them with their SHA-256.
