// Private Fair Minute on a real OpenFour fork (BNB testnet): create the token through OpenFour Core, then
//   1. buy with no proof            -> refused by PrivateFairTradeModule (via Core)
//   2. buy with a Semaphore proof   -> accepted; Core's afterHook records it under the person's nullifier
//   3. buy past the per-person cap  -> refused
// Adapted from scripts/create-and-trade.js. env: PRESET=private-fair, FORK_JSON, DEPLOYER_PRIVATE_KEY, FORK_ID_A
// (a test identity secret that is a member of the preset's group).
const { ethers } = require("ethers");
const { Identity, Group, generateProof } = require("@semaphore-protocol/core");
const { appendWorkbenchToken, connectFork, loadRegistration, outDir, parseCreatedToken, signCreate, writeJson } = require("./lib/demo");
const { encodeCreateArgs, fetchPresetSchemas, flattenCreateForm } = require("./lib/schema");
const { loadPreset } = require("./lib/preset");

const PROOF_T = "tuple(uint256 merkleTreeDepth,uint256 merkleTreeRoot,uint256 nullifier,uint256 message,uint256 scope,uint256[8] points)";
const enc = (p) => ethers.AbiCoder.defaultAbiCoder().encode([PROOF_T], [[p.merkleTreeDepth, p.merkleTreeRoot, p.nullifier, p.message, p.scope, p.points]]);
const UNIT = 10n ** 18n;

async function main() {
  const hre = require("hardhat");
  const { preset, slug } = loadPreset();
  const ctx = await connectFork(hre);
  const { signer, chainId, core, tools, addresses, overrides } = ctx;
  const { registration } = loadRegistration(slug);
  const presetId = BigInt(process.env.PRESET_ID || registration.presetId);
  const quoteAsset = hre.ethers.getAddress(addresses.wbnb || (await core.wrappedNative()));
  const now = BigInt(Math.floor(Date.now() / 1000));
  const form = flattenCreateForm(preset.create, {});
  const schemas = await fetchPresetSchemas(tools, presetId);
  const createArgs = encodeCreateArgs({ requestId: BigInt(Date.now()), presetId, validTimestamp: now + 3600n, createFee: 0n, presaleQuote: 0n, quoteAsset, form, schemas });
  const { caller, signature } = await signCreate(signer, chainId, createArgs);
  await core.createToken.staticCall(createArgs, signature, overrides);
  const createRec = await (await core.createToken(createArgs, signature, overrides)).wait();
  const token = parseCreatedToken(createRec, core);
  appendWorkbenchToken({ tokenAddress: token, name: form.name, symbol: form.symbol, presetId: presetId.toString(), presetName: preset.name, creator: caller, txHash: createRec.hash, chainId, quoteAsset, createdAt: new Date().toISOString() });
  console.log("created", token, "tx", createRec.hash);

  const results = { token, createTx: createRec.hash };
  const tradeIface = new ethers.Interface((await hre.artifacts.readArtifact("PrivateFairTradeModule")).abi);
  const tryBuy = async (label, amount, proof) => {
    try {
      const est = await tools.estimateBuy.staticCall(token, caller, amount, 0n, proof);
      const maxPay = (est.userPays * 10500n) / 10000n;
      await core.buy.staticCall(token, amount, maxPay, 0n, proof, { ...overrides, value: maxPay });
      const rec = await (await core.buy(token, amount, maxPay, 0n, proof, { ...overrides, value: maxPay })).wait();
      console.log(`${label}: bought ${amount / UNIT} tokens, tx ${rec.hash}`);
      results[label] = { ok: true, tx: rec.hash };
    } catch (e) {
      const data = e.data || e.info?.error?.data || e.error?.data;
      let reason = e.shortMessage || e.message;
      for (const c of [tradeIface, core.interface]) { try { const p = c?.parseError(data); if (p) { reason = p.name; break; } } catch {} }
      console.log(`${label}: refused (${reason.slice(0, 120)})`);
      results[label] = { ok: false, reason: reason.slice(0, 200) };
    }
  };

  const group = new Group(JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "..", "out", "fork-group.json"), "utf8")).commitments.map(BigInt));
  const alice = new Identity(process.env.FORK_ID_A);
  await tryBuy("noProof", 10n * UNIT, "0x");
  const p1 = await generateProof(alice, group, BigInt(caller), BigInt(token));
  await tryBuy("withProof", 10n * UNIT, enc(p1));
  const p2 = await generateProof(alice, group, BigInt(caller), BigInt(token));
  await tryBuy("pastCap", 45n * UNIT, enc(p2));
  writeJson(require("path").join(outDir(), `${slug}-fork-run.json`), results);
}

main().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
