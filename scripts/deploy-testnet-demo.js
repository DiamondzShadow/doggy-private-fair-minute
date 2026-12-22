// Deploys the Private Fair Minute demo on BNB Smart Chain testnet (chain 97), from our own build:
// Semaphore v4 (PoseidonT3, verifier, groups), a demo group, and one demo launch (token + PrivateFair modules) whose
// "Core" is the demo service wallet DEMO_CORE (it records buys the way OpenFour Core's afterHook does).
// The real launch runs on Four.meme's OpenFour Core: this demo exists until that fork is registered.
// Demo only, not a launch to copy: the vault is MockRaiseVault, clones are made and initialized in separate
// transactions, and the private window (30 days, so visitors can try it) is longer than the validator would allow.
// env: DEPLOYER_PRIVATE_KEY (deploys, pays gas), DEMO_CORE (address: group admin + demo core). Writes out/testnet-demo.json.
const { ethers, network } = require("hardhat");
const fs = require("fs");
const path = require("path");

const UNIT = 10n ** 18n;
const coder = ethers.AbiCoder.defaultAbiCoder();
const PRICE = 10n ** 14n;
const MAX_SUPPLY = 1_000_000n * UNIT, SALE = 800_000n * UNIT, RAISE = (SALE * PRICE) / UNIT;
const WINDOW = BigInt(process.env.WINDOW_SECONDS ?? 30 * 24 * 3600); // demo: a long private window, so visitors can try it
const PERSON_CAP = 2_500n * UNIT, MIN_BUY = 1n * UNIT, MAX_BUY = 10_000n * UNIT;

async function main() {
  if (network.config.chainId !== 97) throw new Error("BNB Smart Chain testnet only");
  const core = ethers.getAddress(process.env.DEMO_CORE);
  const [deployer] = await ethers.getSigners();
  const out = { chainId: 97, deployer: deployer.address, demoCore: core };
  const dep = async (name, args = [], opts = {}) => { const c = await ethers.deployContract(name, args, opts); await c.waitForDeployment(); const a = await c.getAddress(); console.log(name, a); return c; };

  const poseidon = await dep("poseidon-solidity/PoseidonT3.sol:PoseidonT3");
  const verifier = await dep("SemaphoreVerifier");
  const semaphore = await dep("Semaphore", [await verifier.getAddress()], { libraries: { "poseidon-solidity/PoseidonT3.sol:PoseidonT3": await poseidon.getAddress() } });
  const groupId = await semaphore["createGroup(address)"].staticCall(core);
  await (await semaphore["createGroup(address)"](core)).wait();
  Object.assign(out, { poseidonT3: await poseidon.getAddress(), semaphoreVerifier: await verifier.getAddress(), semaphore: await semaphore.getAddress(), groupId: groupId.toString() });

  const factory = await dep("CloneFactory");
  const clone = async (name) => {
    const impl = await dep(name);
    const a = await factory.clone.staticCall(await impl.getAddress());
    await (await factory.clone(await impl.getAddress())).wait();
    out[`${name}Impl`] = await impl.getAddress();
    return ethers.getContractAt(name, a);
  };
  const token = await clone("OpenFourToken");
  const tokenModule = await dep("StandardTokenModule");
  const vault = await dep("MockRaiseVault");
  const curve = await clone("PrivateFairCurveModule");
  const trade = await clone("PrivateFairTradeModule");
  const data = await clone("PrivateFairCustomDataModule");
  const migrate = await clone("PrivateFairMigrateModule");
  const quote = await dep("MockERC20");
  const t = await token.getAddress();
  const createParams = { requestId: 1, name: "Doggy Diamondz Fair Pup (demo)", symbol: "FPUP", maxSupply: MAX_SUPPLY, saleAmount: SALE, raiseAmount: RAISE, quoteAsset: await quote.getAddress(), tokenUri: "", tokenParams: "0x", tokenSalt: ethers.ZeroHash };
  await (await tokenModule.createToken(deployer.address, t, await vault.getAddress(), await curve.getAddress(), await trade.getAddress(), await migrate.getAddress(), await data.getAddress(), createParams, "1.0.0", "1.0.0")).wait();
  await (await curve.init(t, core, createParams, coder.encode(["tuple(uint256 fixedPrice,uint16 sellPenaltyBps,bool enableSell,uint256 minPurchase,uint256 maxPurchase)"], [[PRICE, 500, true, MIN_BUY, MAX_BUY]]), "1.0.0")).wait();
  await (await trade.init(t, core, coder.encode(["tuple(address semaphore,uint256 groupId,uint64 privateWindow,uint256 perPersonCap,uint256 maxBuyAmount,uint256 maxSellAmount)"], [[await semaphore.getAddress(), groupId, WINDOW, PERSON_CAP, MAX_BUY, 0n]]), "1.0.0")).wait();
  await (await data.init(t, core, "0x", "1.0.0")).wait();
  await (await migrate.init(t, core, ethers.ZeroAddress, coder.encode(["tuple(uint256 softCap,uint256 duration,uint256 tokenLiquidityAmount,uint256 maxQuoteToUse)"], [[40n * UNIT, 7n * 24n * 3600n, 0n, 0n]]), "1.0.0")).wait();
  Object.assign(out, { token: t, tokenModule: await tokenModule.getAddress(), vault: await vault.getAddress(), curve: await curve.getAddress(), trade: await trade.getAddress(), customData: await data.getAddress(), migrate: await migrate.getAddress(), quote: await quote.getAddress(),
    windowEnd: (await trade.windowEnd()).toString(), perPersonCap: PERSON_CAP.toString(), price: PRICE.toString(), minBuy: MIN_BUY.toString(), maxBuy: MAX_BUY.toString() });
  fs.mkdirSync(path.join(__dirname, "..", "out"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "..", "out", "testnet-demo.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
