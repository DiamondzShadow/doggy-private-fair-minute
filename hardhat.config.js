require("@nomicfoundation/hardhat-toolbox");
const path = require("path");
// Only this project's own .env (the starter also read the parent folder's, which here is the home folder).
require("dotenv").config({ path: path.resolve(__dirname, ".env") });

const BSC_TESTNET_RPC =
  process.env.BSC_TESTNET_RPC_URL || process.env.RPC_URL || "https://bsc-testnet.publicnode.com";
if (/api[_-]?key|apikey|token=|private/i.test(BSC_TESTNET_RPC) || /\/\/[^/]*:[^@/]+@/.test(BSC_TESTNET_RPC)) {
  throw new Error(
    "Do not use a private RPC URL in this toolkit. Use https://bsc-testnet.publicnode.com (or another public RPC).",
  );
}

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    // Plain (non-viaIR) build by default: OpenFour's all-viaIR build takes 20+ minutes and 3+ GB here. Files that hit
    // "stack too deep" without it are listed below with viaIR on; Semaphore's verifier and Poseidon are built the way
    // PSE ships them. (`overrides` only works with the `compilers` form.)
    compilers: [{ version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false } }],
    overrides: {
      "contracts/modules/token/StandardTokenModule.sol": { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true } },
      "@semaphore-protocol/contracts/base/SemaphoreVerifier.sol": { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false } },
      "@semaphore-protocol/contracts/Semaphore.sol": { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false } },
      "@semaphore-protocol/contracts/base/SemaphoreGroups.sol": { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false } },
      "poseidon-solidity/PoseidonT3.sol": { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false } },
      "contracts/semaphore/SemaphoreDeps.sol": { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false } }
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
      initialBaseFeePerGas: 0,
    },
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 31337,
    },
    bsctestnet: {
      url: BSC_TESTNET_RPC,
      chainId: 97,
      accounts: process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [],
    },
  },
  paths: {
    sources: "./contracts",
    cache: "./cache",
    artifacts: "./artifacts",
    tests: "./test",
  },
};
