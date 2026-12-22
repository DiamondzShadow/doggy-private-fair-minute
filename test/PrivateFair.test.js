// Private Fair Minute: unit tests against a real Semaphore v4 deployment and real Groth16 proofs.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { Identity, Group, generateProof } = require("@semaphore-protocol/core");

const UNIT = 10n ** 18n;
const MAX_SUPPLY = 1_000_000n * UNIT;
const SALE = 800_000n * UNIT;
const PRICE = 10n ** 14n; // 0.0001 quote per token
const RAISE = (SALE * PRICE) / UNIT; // 80 quote
const SOFT_CAP = 40n * UNIT;
const MIN_BUY = 1n * UNIT;
const MAX_BUY = 10_000n * UNIT;
const PERSON_CAP = 2_500n * UNIT; // stands in for the $250 first-minute cap
const WINDOW = 60n;
const DURATION = 7n * 24n * 3600n;
const coder = ethers.AbiCoder.defaultAbiCoder();
const PROOF_T = "tuple(uint256 merkleTreeDepth,uint256 merkleTreeRoot,uint256 nullifier,uint256 message,uint256 scope,uint256[8] points)";

const encProof = (p) => coder.encode([PROOF_T], [[p.merkleTreeDepth, p.merkleTreeRoot, p.nullifier, p.message, p.scope, p.points]]);
const encCurve = (enableSell = true) => coder.encode(
  ["tuple(uint256 fixedPrice,uint16 sellPenaltyBps,bool enableSell,uint256 minPurchase,uint256 maxPurchase)"],
  [[PRICE, 500, enableSell, MIN_BUY, MAX_BUY]]);
const encTrade = (semaphore, groupId, o = {}) => coder.encode(
  ["tuple(address semaphore,uint256 groupId,uint64 privateWindow,uint256 perPersonCap,uint256 maxBuyAmount,uint256 maxSellAmount)"],
  [[semaphore, groupId, o.window ?? WINDOW, o.cap ?? PERSON_CAP, o.maxBuy ?? MAX_BUY, 0n]]);
const encMigrate = (o = {}) => coder.encode(
  ["tuple(uint256 softCap,uint256 duration,uint256 tokenLiquidityAmount,uint256 maxQuoteToUse)"],
  [[o.softCap ?? SOFT_CAP, o.duration ?? DURATION, 0n, 0n]]);

async function now() { return BigInt((await ethers.provider.getBlock("latest")).timestamp); }
async function warp(seconds) { await network.provider.send("evm_increaseTime", [Number(seconds)]); await network.provider.send("evm_mine"); }

describe("Private Fair Minute", function () {
  this.timeout(180_000);

  async function suite() {
    const [deployer, core, creator, w1, w2, w3, outsider] = await ethers.getSigners();
    // Semaphore v4: PoseidonT3 library, verifier, group manager.
    const poseidon = await ethers.deployContract("poseidon-solidity/PoseidonT3.sol:PoseidonT3");
    const verifier = await ethers.deployContract("SemaphoreVerifier");
    const SemaphoreF = await ethers.getContractFactory("Semaphore", { libraries: { "poseidon-solidity/PoseidonT3.sol:PoseidonT3": await poseidon.getAddress() } });
    const semaphore = await SemaphoreF.deploy(await verifier.getAddress());
    const semAddr = await semaphore.getAddress();

    // The eligible set: Alice and Bob (mocked "verified people"). Carol is not in it.
    const alice = new Identity("alice-secret"), bob = new Identity("bob-secret"), carol = new Identity("carol-secret");
    const group = new Group([alice.commitment, bob.commitment]);
    const groupId = await semaphore["createGroup()"].staticCall();
    await semaphore["createGroup()"]();
    await semaphore.addMembers(groupId, [alice.commitment, bob.commitment]);
    // A second group Carol belongs to, for "proof from the wrong group".
    const otherId = await semaphore["createGroup()"].staticCall();
    await semaphore["createGroup()"]();
    await semaphore.addMember(otherId, carol.commitment);
    const otherGroup = new Group([carol.commitment]);

    const factory = await ethers.deployContract("CloneFactory");
    const clone = async (name) => { const impl = await ethers.deployContract(name); const a = await factory.clone.staticCall(await impl.getAddress()); await factory.clone(await impl.getAddress()); return ethers.getContractAt(name, a); };
    const token = await clone("OpenFourToken");
    const tokenModule = await ethers.deployContract("StandardTokenModule");
    const vault = await ethers.deployContract("MockRaiseVault");
    const curve = await clone("PrivateFairCurveModule");
    const trade = await clone("PrivateFairTradeModule");
    const data = await clone("PrivateFairCustomDataModule");
    const migrate = await clone("PrivateFairMigrateModule");
    const quote = await ethers.deployContract("MockERC20");
    const tokenAddr = await token.getAddress();
    const createParams = { requestId: 1, name: "Private Fair Dog", symbol: "PFDOG", maxSupply: MAX_SUPPLY, saleAmount: SALE, raiseAmount: RAISE, quoteAsset: await quote.getAddress(), tokenUri: "", tokenParams: "0x", tokenSalt: ethers.ZeroHash };
    await tokenModule.createToken(creator.address, tokenAddr, await vault.getAddress(), await curve.getAddress(), await trade.getAddress(), await migrate.getAddress(), await data.getAddress(), createParams, "1.0.0", "1.0.0");
    await curve.init(tokenAddr, core.address, createParams, encCurve(), "1.0.0");
    await trade.init(tokenAddr, core.address, encTrade(semAddr, groupId), "1.0.0");
    await data.connect(deployer).init(tokenAddr, core.address, "0x", "1.0.0");
    await migrate.init(tokenAddr, core.address, ethers.ZeroAddress, encMigrate(), "1.0.0"); // no fee router in unit tests

    const scope = BigInt(tokenAddr);
    const prove = (id, g, buyer, sc = scope) => generateProof(id, g, BigInt(buyer), sc);
    const ctx = (trader, proof, o = {}) => ({ token: tokenAddr, trader, amount: MIN_BUY, isBuy: true, timestamp: o.timestamp, blockNumber: 1, remainingForSale: SALE, totalRaised: 0, curveQuote: PRICE, proof });
    const hook = (trader, proof, amount, timestamp) => data.connect(core).afterHook({ token: tokenAddr, trader, requestedAmount: amount, executedAmount: amount, isBuy: true, timestamp, blockNumber: 1, curveQuote: PRICE, traderQuote: 0, proof });
    return { semaphore, semAddr, groupId, group, otherGroup, alice, bob, carol, token, tokenAddr, vault, curve, trade, data, migrate, core, w1, w2, w3, outsider, prove, ctx, hook, createParams };
  }

  async function decodeError(trade, result) {
    expect(result.allowed).to.equal(false);
    return trade.interface.parseError(result.revertData).name;
  }

  it("blocks a buy without a proof during the private window", async function () {
    const s = await suite();
    const r = await s.trade.evaluate(s.ctx(s.w1.address, "0x", { timestamp: await now() }));
    expect(await decodeError(s.trade, r)).to.equal("PFProofRequired");
  });

  it("allows a member's proof, capped at the per-person cap", async function () {
    const s = await suite();
    const p = await s.prove(s.alice, s.group, s.w1.address);
    const r = await s.trade.evaluate(s.ctx(s.w1.address, encProof(p), { timestamp: await now() }));
    expect(r.allowed).to.equal(true);
    expect(r.maxAmount).to.equal(PERSON_CAP);
  });

  it("rejects a proof replayed from another wallet (bound to the buyer)", async function () {
    const s = await suite();
    const p = await s.prove(s.alice, s.group, s.w1.address);
    const r = await s.trade.evaluate(s.ctx(s.w2.address, encProof(p), { timestamp: await now() }));
    expect(await decodeError(s.trade, r)).to.equal("PFProofWrongBuyer");
  });

  it("rejects a proof made for another token (scope)", async function () {
    const s = await suite();
    const p = await s.prove(s.alice, s.group, s.w1.address, 12345n);
    const r = await s.trade.evaluate(s.ctx(s.w1.address, encProof(p), { timestamp: await now() }));
    expect(await decodeError(s.trade, r)).to.equal("PFProofWrongScope");
  });

  it("rejects a proof from someone outside the eligible group", async function () {
    const s = await suite();
    const p = await s.prove(s.carol, s.otherGroup, s.w3.address);
    const r = await s.trade.evaluate(s.ctx(s.w3.address, encProof(p), { timestamp: await now() }));
    expect(await decodeError(s.trade, r)).to.equal("PFProofInvalid");
  });

  it("holds the cap per person across fresh wallets, and keeps people separate", async function () {
    const s = await suite();
    const t = await now();
    // Alice buys most of her cap from wallet 1.
    const p1 = await s.prove(s.alice, s.group, s.w1.address);
    await s.hook(s.w1.address, encProof(p1), PERSON_CAP - 100n * UNIT, t);
    // From a fresh wallet her nullifier is the same: only 100 tokens are left.
    const p2 = await s.prove(s.alice, s.group, s.w2.address);
    expect(p2.nullifier).to.equal(p1.nullifier);
    const r2 = await s.trade.evaluate(s.ctx(s.w2.address, encProof(p2), { timestamp: t }));
    expect(r2.allowed).to.equal(true);
    expect(r2.maxAmount).to.equal(100n * UNIT);
    await s.hook(s.w2.address, encProof(p2), 100n * UNIT, t);
    const r3 = await s.trade.evaluate(s.ctx(s.w2.address, encProof(p2), { timestamp: t }));
    expect(await decodeError(s.trade, r3)).to.equal("PFPersonCapReached");
    // Bob still has his whole cap.
    const pb = await s.prove(s.bob, s.group, s.w3.address);
    const rb = await s.trade.evaluate(s.ctx(s.w3.address, encProof(pb), { timestamp: t }));
    expect(rb.maxAmount).to.equal(PERSON_CAP);
    expect(await s.data.privateBuyers()).to.equal(1n);
    expect(await s.data.spentBy(p1.nullifier)).to.equal(PERSON_CAP);
  });

  it("only Core can record spending", async function () {
    const s = await suite();
    const p = await s.prove(s.alice, s.group, s.w1.address);
    await expect(s.data.connect(s.outsider).afterHook({ token: s.tokenAddr, trader: s.w1.address, requestedAmount: 1, executedAmount: 1, isBuy: true, timestamp: await now(), blockNumber: 1, curveQuote: 0, traderQuote: 0, proof: encProof(p) }))
      .to.be.revertedWith("PFData: only fourCore");
  });

  it("opens buying to everyone after the window, and stops counting proofs", async function () {
    const s = await suite();
    await warp(WINDOW + 1n);
    const t = await now();
    const r = await s.trade.evaluate(s.ctx(s.outsider.address, "0x", { timestamp: t }));
    expect(r.allowed).to.equal(true);
    expect(r.maxAmount).to.equal(MAX_BUY);
    const p = await s.prove(s.alice, s.group, s.w1.address);
    await s.hook(s.w1.address, encProof(p), 50n * UNIT, t);
    expect(await s.data.spentBy(p.nullifier)).to.equal(0n);
  });

  it("graduates on the soft cap, never on the deadline alone", async function () {
    const s = await suite();
    const mctx = (raised, soldOut, timestamp) => ({ token: s.tokenAddr, totalRaised: raised, remainingForSale: SALE, soldOut, timestamp });
    expect((await s.migrate.connect(s.core).evaluate(mctx(SOFT_CAP - 1n, false, await now()))).canMigrate).to.equal(false);
    expect((await s.migrate.connect(s.core).evaluate(mctx(SOFT_CAP, false, await now()))).canMigrate).to.equal(true);
    await warp(DURATION + 1n);
    expect((await s.migrate.connect(s.core).evaluate(mctx(SOFT_CAP - 1n, false, await now()))).canMigrate).to.equal(false);
  });

  it("refunds at the full price after a missed target, and stops buys", async function () {
    const s = await suite();
    await s.vault.set(10n * UNIT, false);
    const sell = { token: s.tokenAddr, trader: s.w1.address, amount: 1_000n * UNIT, isBuy: false, remainingForSale: SALE, totalRaised: 10n * UNIT, timestamp: 0, proof: "0x" };
    const before = await s.curve.evaluate(sell);
    expect(before.quoteAmount).to.equal((1_000n * UNIT * PRICE * 9_500n) / (UNIT * 10_000n)); // 5% sell penalty
    expect(await s.migrate.refundMode()).to.equal(false);
    await warp(DURATION + 1n);
    expect(await s.migrate.refundMode()).to.equal(true);
    const after = await s.curve.evaluate(sell);
    expect(after.executable).to.equal(true);
    expect(after.quoteAmount).to.equal((1_000n * UNIT * PRICE) / UNIT); // no penalty
    const buy = await s.curve.evaluate({ ...sell, isBuy: true, amount: MIN_BUY });
    expect(buy.executable).to.equal(false);
  });

  it("is not in refund mode once the soft cap was reached", async function () {
    const s = await suite();
    await s.vault.set(SOFT_CAP, false);
    await warp(DURATION + 1n);
    expect(await s.migrate.refundMode()).to.equal(false);
  });

  it("validator pins the Semaphore contract and the group, and caps the sale length", async function () {
    const s = await suite();
    const v = await ethers.deployContract("PrivateFairPresetValidator", [{ expectedPresetId: 0, requiredQuoteAsset: ethers.ZeroAddress, requiredSemaphore: s.semAddr, requiredGroupId: s.groupId, minSaleAmount: 0, maxSaleAmount: 0, maxRaiseAmount: 0 }]);
    const params = { ...s.createParams, curveParams: encCurve(), tradeParams: encTrade(s.semAddr, s.groupId), migrateParams: encMigrate(), vaultParams: "0x", customDataParams: "0x" };
    const full = { ...params, tokenParams: "0x" };
    await v.validate.staticCall(1, full).catch((e) => { throw new Error("valid params rejected: " + e.message); });
    const fake = ethers.Wallet.createRandom().address;
    await expect(v.validate(1, { ...full, tradeParams: encTrade(fake, s.groupId) })).to.be.revertedWith("PFValidator: wrong semaphore");
    await expect(v.validate(1, { ...full, migrateParams: encMigrate({ softCap: 0n }) })).to.be.revertedWith("PFValidator: bad soft cap");
    // a creator's own group (they'd be its admin and could add members at will)
    const ownGroup = await s.semaphore["createGroup()"].staticCall();
    await expect(v.validate(1, { ...full, tradeParams: encTrade(s.semAddr, ownGroup) })).to.be.revertedWith("PFValidator: wrong group");
    await expect(v.validate(1, { ...full, migrateParams: encMigrate({ duration: 31n * 24n * 3600n }) })).to.be.revertedWith("PFValidator: sale too long");
  });
});
