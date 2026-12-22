// Live check of the testnet demo with real Semaphore proofs: membership, the per-person cap across wallets, and
// replay protection. Uses DEMO_CORE_PK (group admin + demo core). Reads out/testnet-demo.json.
const { ethers } = require("ethers");
const { Identity, Group, generateProof } = require("@semaphore-protocol/core");
const d = require("../out/testnet-demo.json");
const provider = new ethers.JsonRpcProvider("https://bsc-testnet-rpc.publicnode.com", 97, { staticNetwork: true });
const core = new ethers.Wallet(process.env.DEMO_CORE_PK, provider);
const coder = ethers.AbiCoder.defaultAbiCoder();
const PROOF_T = "tuple(uint256 merkleTreeDepth,uint256 merkleTreeRoot,uint256 nullifier,uint256 message,uint256 scope,uint256[8] points)";
const enc = (p) => coder.encode([PROOF_T], [[p.merkleTreeDepth, p.merkleTreeRoot, p.nullifier, p.message, p.scope, p.points]]);
const CTX = "tuple(address token,address trader,uint256 amount,bool isBuy,uint256 timestamp,uint256 blockNumber,uint256 remainingForSale,uint256 totalRaised,uint256 curveQuote,bytes proof)";
const trade = new ethers.Contract(d.trade, [`function evaluate(${CTX} ctx) view returns (tuple(bool allowed,uint256 minAmount,uint256 maxAmount,tuple(address recipient,uint16 bps)[] fees,bytes revertData))`, "error PFProofRequired(address)", "error PFProofWrongScope(uint256,uint256)", "error PFProofWrongBuyer(uint256,uint256)", "error PFProofInvalid()", "error PFPersonCapReached(uint256,uint256,uint256)", "error PFMissingCustomData(address)"], provider);
const semaphore = new ethers.Contract(d.semaphore, ["function addMembers(uint256,uint256[])", "function getMerkleTreeSize(uint256) view returns (uint256)"], core);
const HOOK = "tuple(address token,address trader,uint256 requestedAmount,uint256 executedAmount,bool isBuy,uint256 timestamp,uint256 blockNumber,uint256 curveQuote,uint256 traderQuote,bytes proof)";
const data = new ethers.Contract(d.customData, [`function afterHook(${HOOK} ctx)`, "function spentBy(uint256) view returns (uint256)"], core);

(async () => {
  const alice = new Identity("doggy-demo-check-alice"), bob = new Identity("doggy-demo-check-bob");
  if ((await semaphore.getMerkleTreeSize(d.groupId)) === 0n) await (await semaphore.addMembers(d.groupId, [alice.commitment, bob.commitment])).wait();
  const group = new Group([alice.commitment, bob.commitment]);
  const [w1, w2] = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
  const ts = BigInt((await provider.getBlock("latest")).timestamp);
  const ctx = (trader, proof, amount = 10n ** 18n) => ({ token: d.token, trader, amount, isBuy: true, timestamp: ts, blockNumber: 1, remainingForSale: 0, totalRaised: 0, curveQuote: BigInt(d.price), proof });
  const why = (r) => r.allowed ? `allowed, up to ${ethers.formatEther(r.maxAmount)}` : `refused: ${trade.interface.parseError(r.revertData)?.name}`;

  const t0 = Date.now();
  const p1 = await generateProof(alice, group, BigInt(w1), BigInt(d.token));
  console.log(`proof made in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log("no proof:            ", why(await trade.evaluate(ctx(w1, "0x"))));
  console.log("alice, wallet 1:     ", why(await trade.evaluate(ctx(w1, enc(p1)))));
  console.log("alice's proof, w2:   ", why(await trade.evaluate(ctx(w2, enc(p1)))));
  // demo core records a 2,000-token buy for alice's nullifier, as OpenFour Core's afterHook would
  await (await data.afterHook({ token: d.token, trader: w1, requestedAmount: 2000n * 10n ** 18n, executedAmount: 2000n * 10n ** 18n, isBuy: true, timestamp: ts, blockNumber: 1, curveQuote: BigInt(d.price), traderQuote: 0, proof: enc(p1) })).wait();
  const p2 = await generateProof(alice, group, BigInt(w2), BigInt(d.token));
  console.log("alice, new wallet 2: ", why(await trade.evaluate(ctx(w2, enc(p2)))), "| same person:", p1.nullifier === p2.nullifier);
  const pb = await generateProof(bob, group, BigInt(w2), BigInt(d.token));
  console.log("bob, wallet 2:       ", why(await trade.evaluate(ctx(w2, enc(pb)))));
  const outsider = new Identity("not-a-member");
  const po = await generateProof(outsider, new Group([outsider.commitment]), BigInt(w1), BigInt(d.token));
  console.log("outsider:            ", why(await trade.evaluate(ctx(w1, enc(po)))));
  process.exit(0);
})().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
