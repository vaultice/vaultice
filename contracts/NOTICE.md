# Third-party code

The vault and verifier contracts in `contracts/vault` and `contracts/pq` start from the Hashfort v3.1 contracts
(QuantumVaultV31, QuantumVaultFactoryV31, MLDSA65Verifier, Shake, SLHDSA128sVerifier), published under the MIT
license and verified on Sourcify for Robinhood Chain (chain 4663):
- factory 0x03F1E18df7Bee2742CaC555B455f43623aE5C3C1
- MLDSA65Verifier 0xA6a6811188769EA93cB97629EDBC2588F417DbE2
- SLHDSA128sVerifier 0x4b2089E758B83b6fcd7F07C7F0D3195BBf25E716

Changes made for Crusader Vault:
- `QuantumVaultV3` -> `CrusaderVaultCore` (`contracts/vault/CrusaderVaultCore.sol`)
- `QuantumVaultV31` -> `CrusaderVault` (`contracts/vault/CrusaderVault.sol`)
- `QuantumVaultFactoryV31` -> `CrusaderVaultFactory` (`contracts/vault/CrusaderVaultFactory.sol`)
- Signing domains `HASHFORT_V3_OP` / `HASHFORT_V3_RECOVERY` -> `CRUSADER_V1_OP` / `CRUSADER_V1_RECOVERY` (both the
  ML-DSA / SLH-DSA context strings and the digest type hashes), so a signature made for one product can never be
  replayed on the other. Vault logic is otherwise unchanged. The verifiers in `contracts/pq` are unchanged.

`upstream/` holds the unmodified sources as downloaded. The JavaScript SDK (`sdk/`) is written for Crusader Vault and
checked against the contract's own `checkExpansion`.

The engine contracts in `contracts/engine` (see `ENGINE.md`) are original to Crusader Vault.
