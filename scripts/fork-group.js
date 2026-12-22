// Creates the eligibility group for the OpenFour-fork launch (admin = deployer) and adds two test identities.
const { ethers } = require("ethers");
const { Identity } = require("@semaphore-protocol/core");
const fs = require("fs"); const path = require("path");
const RPC = "https://bsc-testnet-rpc.publicnode.com";
const SEMAPHORE = "0x2F6aCbdd25FF081efE2f2f4fF239189DaC6C67a9";
(async () => {
  const w = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, new ethers.JsonRpcProvider(RPC, 97, { staticNetwork: true }));
  const s = new ethers.Contract(SEMAPHORE, ["function createGroup(address) returns (uint256)", "function addMembers(uint256,uint256[])", "function getMerkleTreeSize(uint256) view returns (uint256)"], w);
  const ids = [new Identity(process.env.FORK_ID_A), new Identity(process.env.FORK_ID_B)];
  const groupId = await s.createGroup.staticCall(w.address);
  await (await s.createGroup(w.address, { gasPrice: 100_000_000n })).wait();
  await (await s.addMembers(groupId, ids.map((i) => i.commitment), { gasPrice: 100_000_000n })).wait();
  const out = { semaphore: SEMAPHORE, groupId: groupId.toString(), admin: w.address, commitments: ids.map((i) => i.commitment.toString()), size: (await s.getMerkleTreeSize(groupId)).toString() };
  fs.mkdirSync(path.join(__dirname, "..", "out"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "..", "out", "fork-group.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
})().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
