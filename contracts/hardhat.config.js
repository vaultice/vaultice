require("@nomicfoundation/hardhat-chai-matchers");
require("@nomicfoundation/hardhat-ethers");
module.exports = {
  solidity: { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false } },
  networks: { hardhat: { allowUnlimitedContractSize: true, blockGasLimit: 100_000_000, gas: 60_000_000 } },
  mocha: { timeout: 600000 },
};
