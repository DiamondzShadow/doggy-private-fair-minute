// Demo service for the Doggy Diamondz Private Fair Minute (BNB Smart Chain testnet only).
// - POST /api/join  {commitment}: adds a Semaphore identity commitment to the launch's group (the demo admits anyone;
//   a real launch admits one verified person per commitment). The browser keeps the identity; only the commitment
//   comes here.
// - GET  /api/group: the group's commitments (from chain events), which the browser needs to build a proof.
// - POST /api/buy   {wallet, amount, proof}: asks the launch's trade module whether the buy is allowed (the same
//   on-chain check OpenFour Core runs), and if so records it as the demo's stand-in Core, like Core's afterHook.
//   No tokens move in the demo; on Four.meme's OpenFour Core this is the real buy.
// - GET  /api/state: public launch numbers.
// The service never sees who anyone is: it gets a commitment once, then proofs that don't reveal which commitment.
import { ethers } from "ethers";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, normalize, extname } from "node:path";
import d from "../out/testnet-demo.json";

const PORT = Number(process.env.PORT ?? 8802);
const RPC = "https://bsc-testnet-rpc.publicnode.com";
const SEMAPHORE_FROM_BLOCK = 149_897_272;
const MAX_MEMBERS = 500;
const JOINS_PER_IP_PER_DAY = 3;
const BUYS_PER_IP_PER_HOUR = 30;
const DIST = join(import.meta.dir, "dist");
const UNIT = 10n ** 18n;

const pk = process.env.DEMO_CORE_PK;
if (!pk) throw new Error("DEMO_CORE_PK missing");
const provider = new ethers.JsonRpcProvider(RPC, 97, { staticNetwork: true });
const core = new ethers.Wallet(pk, provider);
const coder = ethers.AbiCoder.defaultAbiCoder();
const PROOF_T = "tuple(uint256 merkleTreeDepth,uint256 merkleTreeRoot,uint256 nullifier,uint256 message,uint256 scope,uint256[8] points)";
const CTX = "tuple(address token,address trader,uint256 amount,bool isBuy,uint256 timestamp,uint256 blockNumber,uint256 remainingForSale,uint256 totalRaised,uint256 curveQuote,bytes proof)";
const HOOK = "tuple(address token,address trader,uint256 requestedAmount,uint256 executedAmount,bool isBuy,uint256 timestamp,uint256 blockNumber,uint256 curveQuote,uint256 traderQuote,bytes proof)";
const ERRORS = ["error PFProofRequired(address)", "error PFProofWrongScope(uint256,uint256)", "error PFProofWrongBuyer(uint256,uint256)", "error PFProofInvalid()", "error PFPersonCapReached(uint256,uint256,uint256)", "error PFMissingCustomData(address)"];
const trade = new ethers.Contract(d.trade, [`function evaluate(${CTX} ctx) view returns (tuple(bool allowed,uint256 minAmount,uint256 maxAmount,tuple(address recipient,uint16 bps)[] fees,bytes revertData))`, ...ERRORS], provider);
const data = new ethers.Contract(d.customData, [`function afterHook(${HOOK} ctx)`, "function spentBy(uint256) view returns (uint256)", "function privateBuyers() view returns (uint256)", "function privateVolume() view returns (uint256)"], core);
const semaphore = new ethers.Contract(d.semaphore, [
  "function addMember(uint256,uint256)", "function getMerkleTreeSize(uint256) view returns (uint256)", "function hasMember(uint256,uint256) view returns (bool)",
  "event MemberAdded(uint256 indexed groupId, uint256 index, uint256 identityCommitment, uint256 merkleTreeRoot)",
  "event MembersAdded(uint256 indexed groupId, uint256 startIndex, uint256[] identityCommitments, uint256 merkleTreeRoot)",
], core);

// One sender, so the demo wallet's nonces never collide.
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Group members, in index order, from chain events.
const members: string[] = [];
let scanned = SEMAPHORE_FROM_BLOCK - 1;
async function syncMembers() {
  const head = await provider.getBlockNumber();
  while (scanned < head) {
    const to = Math.min(head, scanned + 5_000);
    const logs = await provider.getLogs({ address: d.semaphore, fromBlock: scanned + 1, toBlock: to, topics: [null, ethers.toBeHex(BigInt(d.groupId), 32)] });
    for (const l of logs) {
      const ev = semaphore.interface.parseLog(l);
      if (ev?.name === "MemberAdded") members[Number(ev.args.index)] = ev.args.identityCommitment.toString();
      if (ev?.name === "MembersAdded") (ev.args.identityCommitments as bigint[]).forEach((c, i) => (members[Number(ev.args.startIndex) + i] = c.toString()));
    }
    scanned = to;
  }
  return members.filter((m) => m !== undefined);
}

const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs: number) {
  const since = Date.now() - windowMs;
  const list = (hits.get(key) ?? []).filter((t) => t > since);
  if (list.length >= max) return true;
  list.push(Date.now());
  hits.set(key, list);
  return false;
}
const ipOf = (req: Request) => req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for") ?? "local";
const reason = (revertData: string) => {
  try {
    const e = trade.interface.parseError(revertData);
    return { PFProofRequired: "A buy in the private window needs a proof.", PFProofWrongScope: "That proof was made for another launch.", PFProofWrongBuyer: "That proof was made for another wallet.", PFProofInvalid: "That proof isn't from a member of this launch's group.", PFPersonCapReached: "You've reached your cap for the private window.", PFMissingCustomData: "The launch isn't set up." }[e?.name ?? ""] ?? "Not allowed.";
  } catch { return "Not allowed."; }
};

async function joinGroup(req: Request) {
  let commitment: bigint;
  try {
    const b = (await req.json()) as { commitment?: unknown };
    if (typeof b.commitment !== "string" || !/^\d{1,78}$/.test(b.commitment)) throw 0;
    commitment = BigInt(b.commitment);
    if (commitment === 0n || commitment >= 21888242871839275222246405745257275088548364400416034343698204186575808495617n) throw 0;
  } catch { return json({ error: "That isn't an identity commitment." }, 400); }
  if (limited(`join:${ipOf(req)}`, JOINS_PER_IP_PER_DAY, 86_400_000)) return json({ error: "Three joins a day per visitor. Try again tomorrow." }, 429);
  return serial(async () => {
    if (await semaphore.hasMember(d.groupId, commitment)) return json({ ok: true, already: true });
    if ((await syncMembers()).length >= MAX_MEMBERS) return json({ error: "The demo group is full." }, 429);
    const r = await (await semaphore.addMember(d.groupId, commitment)).wait();
    if (r?.status !== 1) throw new Error("failed");
    return json({ ok: true, members: (await syncMembers()).length });
  }).catch(() => json({ error: "The chain didn't accept it just now. Try again in a minute." }, 502));
}

async function buy(req: Request) {
  let wallet: string, amount: bigint, p: Record<string, unknown>;
  try {
    const b = (await req.json()) as { wallet?: unknown; amount?: unknown; proof?: Record<string, unknown> };
    if (typeof b.wallet !== "string" || !ethers.isAddress(b.wallet)) throw 0;
    wallet = ethers.getAddress(b.wallet);
    if (typeof b.amount !== "string" || !/^\d{1,6}$/.test(b.amount)) throw 0;
    amount = BigInt(b.amount) * UNIT;
    p = b.proof ?? {};
    if (!Array.isArray(p.points) || p.points.length !== 8) throw 0;
  } catch { return json({ error: "Bad request." }, 400); }
  if (limited(`buy:${ipOf(req)}`, BUYS_PER_IP_PER_HOUR, 3_600_000)) return json({ error: "Too many tries. Wait a little." }, 429);
  let proof: string;
  try {
    proof = coder.encode([PROOF_T], [[p.merkleTreeDepth, p.merkleTreeRoot, p.nullifier, p.message, p.scope, p.points]]);
  } catch { return json({ error: "That isn't a proof." }, 400); }
  return serial(async () => {
    const block = await provider.getBlock("latest");
    const ctx = { token: d.token, trader: wallet, amount, isBuy: true, timestamp: block!.timestamp, blockNumber: block!.number, remainingForSale: 0, totalRaised: 0, curveQuote: BigInt(d.price), proof };
    const res = await trade.evaluate(ctx);
    if (!res.allowed) return json({ allowed: false, reason: reason(res.revertData) });
    if (amount < res.minAmount || amount > res.maxAmount) return json({ allowed: false, reason: `You can buy up to ${Number(ethers.formatEther(res.maxAmount)).toLocaleString("en-US")} FPUP now.`, max: ethers.formatEther(res.maxAmount) });
    const r = await (await data.afterHook({ token: d.token, trader: wallet, requestedAmount: amount, executedAmount: amount, isBuy: true, timestamp: block!.timestamp, blockNumber: block!.number, curveQuote: BigInt(d.price), traderQuote: 0, proof })).wait();
    const spent = await data.spentBy(p.nullifier as string);
    return json({ allowed: true, tx: r?.hash, spent: ethers.formatEther(spent), left: ethers.formatEther(BigInt(d.perPersonCap) - spent) });
  }).catch(() => json({ error: "The chain didn't accept it just now. Try again in a minute." }, 502));
}

async function state() {
  const [list, buyers, volume] = await Promise.all([syncMembers(), data.privateBuyers().catch(() => 0n), data.privateVolume().catch(() => 0n)]);
  return json({ members: list.length, privateBuyers: buyers, privateVolume: ethers.formatEther(volume), windowEnd: Number(d.windowEnd), cap: ethers.formatEther(BigInt(d.perPersonCap)), token: d.token, trade: d.trade, semaphore: d.semaphore, groupId: d.groupId });
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".json": "application/json" };
function serveStatic(pathname: string) {
  const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  let file = join(DIST, rel);
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
  return new Response(readFileSync(file), { headers: { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "x-content-type-options": "nosniff" } });
}

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    try {
      if (pathname === "/api/state" && req.method === "GET") return await state();
      if (pathname === "/api/group" && req.method === "GET") return json({ groupId: d.groupId, members: await syncMembers() });
      if (pathname === "/api/join" && req.method === "POST") return await joinGroup(req);
      if (pathname === "/api/buy" && req.method === "POST") return await buy(req);
    } catch { return json({ error: "Couldn't read the chain just now." }, 502); }
    if (pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
    if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
    return serveStatic(pathname);
  },
});
console.log(`private fair minute demo on 127.0.0.1:${PORT}, core ${core.address}`);
