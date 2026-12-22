// Demo service for the Doggy Diamondz Private Fair Minute (BNB Smart Chain testnet only).
// - POST /api/join  {commitment}: adds a Semaphore identity commitment to the launch's group (the demo admits anyone;
//   a real launch admits one verified person per commitment). The browser keeps the identity; only the commitment
//   comes here.
// - GET  /api/group: the group's commitments (from chain events), which the browser needs to build a proof.
// - POST /api/buy   {wallet, amount, proof}: asks the launch's trade module whether the buy is allowed (the same
//   on-chain check OpenFour Core runs), and if so records it as the demo's stand-in Core, like Core's afterHook.
//   No tokens move in the demo; on Four.meme's OpenFour Core this is the real buy.
// - GET  /api/state: public launch numbers.
// Proofs don't reveal which commitment made them, but the service (and nginx/Cloudflare logs) see visitors' IPs at join and
// at buy, so the operator could link an IP to a commitment and its nullifier. A real launch uses a relayer.
import { ethers } from "ethers";
import { readFileSync, existsSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join, normalize, extname } from "node:path";
import d from "../out/testnet-demo.json";

const PORT = Number(process.env.PORT ?? 8802);
const RPC = "https://bsc-testnet-rpc.publicnode.com";
const SEMAPHORE_FROM_BLOCK = 149_897_272;
const MAX_MEMBERS = 500;
const JOINS_PER_IP_PER_DAY = 3;
const BUYS_PER_IP_PER_HOUR = 30;
const BUYS_PER_PASS_PER_HOUR = 6;
// Whole-site budgets, so no number of IPs can fill the group or empty the demo wallet quickly.
const JOINS_PER_HOUR = 40, JOINS_PER_DAY = 200;
const TXS_PER_HOUR = 60;
const MIN_BALANCE = ethers.parseEther("0.003"); // below this the demo sends nothing
const MAX_QUEUE = 20;
const TX_TIMEOUT_MS = 60_000;
const SEEN_FILE = process.env.SEEN_FILE ?? join(process.env.HOME ?? ".", ".doggy-pfm-seen-proofs.txt");
const DIST = join(import.meta.dir, "dist");
const UNIT = 10n ** 18n;

const pk = process.env.DEMO_CORE_PK;
if (!pk) throw new Error("DEMO_CORE_PK missing");
const provider = new ethers.JsonRpcProvider(RPC, 97, { staticNetwork: true });
// publicnode prunes logs after ~20k blocks (~17 h), so events are read from a full-history public RPC, and the member
// list is also saved to disk: a proof needs every member, and a restart must never depend on old history.
const LOGS_RPC = process.env.LOGS_RPC ?? "https://bnb-testnet.api.onfinality.io/public";
const logsProvider = new ethers.JsonRpcProvider(LOGS_RPC, 97, { staticNetwork: true });
const MEMBERS_FILE = join(process.env.HOME ?? ".", ".doggy-pfm-members.json");
// This server's own IP (screen recordings run here) skips the per-visitor limits; site-wide budgets still apply.
const TRUSTED_IPS = new Set((process.env.TRUSTED_IPS ?? "").split(",").map((x) => x.trim()).filter(Boolean));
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

// One sender, so the demo wallet's nonces never collide. A bounded queue, and every wait has a timeout, so one stuck
// transaction can't freeze the demo.
let queue: Promise<unknown> = Promise.resolve();
let queued = 0;
class Busy extends Error {}
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  if (queued >= MAX_QUEUE) return Promise.reject(new Busy());
  queued++;
  const p = queue.then(fn, fn).finally(() => queued--);
  queue = p.catch(() => {});
  return p;
};
const mined = async (tx: Promise<ethers.ContractTransactionResponse>) => {
  const r = await (await tx).wait(1, TX_TIMEOUT_MS);
  if (r?.status !== 1) throw new Error("failed");
  return r;
};

// Proofs are one-time: a proof already used (by its owner or copied from chain calldata) is refused.
const seen = new Set<string>(existsSync(SEEN_FILE) ? readFileSync(SEEN_FILE, "utf8").split("\n").filter(Boolean) : []);
if (!existsSync(SEEN_FILE)) writeFileSync(SEEN_FILE, "", { mode: 0o600 });
const markSeen = (h: string) => { seen.add(h); appendFileSync(SEEN_FILE, h + "\n"); };

// Before any transaction: the site-wide hourly budget and the wallet's floor.
const txTimes: number[] = [];
async function canSpend(): Promise<string | null> {
  const hour = Date.now() - 3_600_000;
  while (txTimes.length && txTimes[0] < hour) txTimes.shift();
  if (txTimes.length >= TXS_PER_HOUR) return "The demo is busy. Try again in a little while.";
  if ((await provider.getBalance(core.address)) < MIN_BALANCE) return "The demo is out of test gas for now.";
  txTimes.push(Date.now());
  return null;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Group members, in index order, from chain events.
const saved = existsSync(MEMBERS_FILE) ? (JSON.parse(readFileSync(MEMBERS_FILE, "utf8")) as { members: string[]; scanned: number }) : null;
const members: string[] = saved?.members ?? [];
let scanned = saved?.scanned ?? SEMAPHORE_FROM_BLOCK - 1;
let syncing: Promise<string[]> | null = null;
let syncedAt = 0;
function syncMembers(force = false): Promise<string[]> {
  if (!force && Date.now() - syncedAt < 5_000) return Promise.resolve(members.filter((m) => m !== undefined));
  syncing ??= doSync().finally(() => { syncing = null; syncedAt = Date.now(); });
  return syncing;
}
async function doSync() {
  const head = await provider.getBlockNumber();
  while (scanned < head) {
    const to = Math.min(head, scanned + 5_000);
    const logs = await logsProvider.getLogs({ address: d.semaphore, fromBlock: scanned + 1, toBlock: to, topics: [null, ethers.toBeHex(BigInt(d.groupId), 32)] });
    for (const l of logs) {
      const ev = semaphore.interface.parseLog(l);
      if (ev?.name === "MemberAdded") members[Number(ev.args.index)] = ev.args.identityCommitment.toString();
      if (ev?.name === "MembersAdded") (ev.args.identityCommitments as bigint[]).forEach((c, i) => (members[Number(ev.args.startIndex) + i] = c.toString()));
    }
    scanned = to;
    writeFileSync(MEMBERS_FILE, JSON.stringify({ members, scanned }), { mode: 0o600 });
  }
  return members.filter((m) => m !== undefined);
}

const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs: number) {
  if (TRUSTED_IPS.has(key.split(":").slice(1).join(":"))) return false;
  const since = Date.now() - windowMs;
  const list = (hits.get(key) ?? []).filter((t) => t > since);
  if (list.length >= max) return true;
  list.push(Date.now());
  hits.set(key, list);
  return false;
}
setInterval(() => { const day = Date.now() - 86_400_000; for (const [k, v] of hits) if (!v.some((t) => t > day)) hits.delete(k); }, 600_000);
// nginx overwrites CF-Connecting-IP with the real client address. IPv6 is keyed by its /64, which one person controls.
const ipOf = (req: Request) => {
  const ip = (req.headers.get("cf-connecting-ip") ?? "").trim();
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
};
// Site-wide counters are checked first and charged only when a transaction is really sent.
const budgetLeft = (key: string, max: number, windowMs: number) => (hits.get(key) ?? []).filter((t) => t > Date.now() - windowMs).length < max;
const charge = (key: string) => hits.set(key, [...(hits.get(key) ?? []).filter((t) => t > Date.now() - 86_400_000), Date.now()]);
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
    if ((await syncMembers(true)).length >= MAX_MEMBERS) return json({ error: "The demo group is full." }, 429);
    if (!budgetLeft("join:all", JOINS_PER_HOUR, 3_600_000) || !budgetLeft("join:all", JOINS_PER_DAY, 86_400_000)) return json({ error: "Lots of people are joining. Try again in a little while." }, 429);
    const busy = await canSpend();
    if (busy) return json({ error: busy }, 503);
    charge("join:all");
    await mined(semaphore.addMember(d.groupId, commitment));
    return json({ ok: true, members: (await syncMembers(true)).length });
  }).catch((e) => json({ error: e instanceof Busy ? "The demo is busy. Try again in a moment." : "The chain didn't accept it just now. Try again in a minute." }, 502));
}

export const buyMessage = (wallet: string, amount: bigint, nullifier: string, at: number) =>
  `Private Fair Minute demo buy\nlaunch ${d.token}\nwallet ${wallet}\namount ${amount}\nnullifier ${nullifier}\nat ${at}`;

async function buy(req: Request) {
  let wallet: string, amount: bigint, p: Record<string, unknown>, signature: string, at: number;
  try {
    const b = (await req.json()) as { wallet?: unknown; amount?: unknown; proof?: Record<string, unknown>; signature?: unknown; at?: unknown };
    if (typeof b.signature !== "string" || typeof b.at !== "number") throw 0;
    signature = b.signature;
    at = b.at;
    if (typeof b.wallet !== "string" || !ethers.isAddress(b.wallet)) throw 0;
    wallet = ethers.getAddress(b.wallet);
    if (typeof b.amount !== "string" || !/^\d{1,6}$/.test(b.amount)) throw 0;
    amount = BigInt(b.amount) * UNIT;
    if (amount < BigInt(d.minBuy)) throw 0;
    p = b.proof ?? {};
    if (!Array.isArray(p.points) || p.points.length !== 8) throw 0;
  } catch { return json({ error: "Bad request." }, 400); }
  if (limited(`buy:${ipOf(req)}`, BUYS_PER_IP_PER_HOUR, 3_600_000)) return json({ error: "Too many tries. Wait a little." }, 429);
  let proof: string;
  try {
    proof = coder.encode([PROOF_T], [[p.merkleTreeDepth, p.merkleTreeRoot, p.nullifier, p.message, p.scope, p.points]]);
  } catch { return json({ error: "That isn't a proof." }, 400); }
  const proofId = ethers.keccak256(proof);
  // The buying wallet must sign the buy: a proof copied from chain calldata (even an altered copy, which Groth16
  // allows) can't be spent for its wallet without that wallet's key. On OpenFour Core the buyer is msg.sender.
  if (Math.abs(Date.now() - at) > 120_000) return json({ allowed: false, reason: "That buy request expired. Try again." });
  try {
    if (ethers.verifyMessage(buyMessage(wallet, amount, p.nullifier as string, at), signature) !== wallet) throw 0;
  } catch { return json({ allowed: false, reason: "The buy must be signed by the buying wallet." }); }
  // Each pass (nullifier) gets a slice of the site-wide budget, so a few passes can't use it all.
  if (limited(`buy:n:${String(p.nullifier)}`, BUYS_PER_PASS_PER_HOUR, 3_600_000)) return json({ allowed: false, reason: "That's the most buys for one pass this hour. Try again later." });
  if (seen.has(proofId)) return json({ allowed: false, reason: "That proof was already used. Each buy needs a fresh proof." });
  return serial(async () => {
    const block = await provider.getBlock("latest");
    if (block!.timestamp >= Number(d.windowEnd)) return json({ allowed: false, reason: "The private window of this demo launch is over." });
    if (seen.has(proofId)) return json({ allowed: false, reason: "That proof was already used. Each buy needs a fresh proof." });
    const ctx = { token: d.token, trader: wallet, amount, isBuy: true, timestamp: block!.timestamp, blockNumber: block!.number, remainingForSale: 0, totalRaised: 0, curveQuote: BigInt(d.price), proof };
    const res = await trade.evaluate(ctx);
    if (!res.allowed) return json({ allowed: false, reason: reason(res.revertData) });
    if (amount < res.minAmount || amount > res.maxAmount) return json({ allowed: false, reason: `You can buy up to ${Number(ethers.formatEther(res.maxAmount)).toLocaleString("en-US")} FPUP now.`, max: ethers.formatEther(res.maxAmount) });
    const busy = await canSpend();
    if (busy) return json({ error: busy }, 503);
    markSeen(proofId); // before sending: a proof that reached the chain must never be accepted again
    const r = await mined(data.afterHook({ token: d.token, trader: wallet, requestedAmount: amount, executedAmount: amount, isBuy: true, timestamp: block!.timestamp, blockNumber: block!.number, curveQuote: BigInt(d.price), traderQuote: 0, proof }));
    const spent = await data.spentBy(p.nullifier as string);
    return json({ allowed: true, tx: r?.hash, spent: ethers.formatEther(spent), left: ethers.formatEther(BigInt(d.perPersonCap) - spent) });
  }).catch((e) => json({ error: e instanceof Busy ? "The demo is busy. Try again in a moment." : "The chain didn't accept it just now. Try again in a minute." }, 502));
}

let stateCache: { at: number; body: unknown } | null = null;
async function state() {
  if (stateCache && Date.now() - stateCache.at < 5_000) return json(stateCache.body);
  const [list, buyers, volume] = await Promise.all([syncMembers(), data.privateBuyers().catch(() => 0n), data.privateVolume().catch(() => 0n)]);
  stateCache = { at: Date.now(), body: { members: list.length, privateBuyers: buyers, privateVolume: ethers.formatEther(volume), windowEnd: Number(d.windowEnd), cap: ethers.formatEther(BigInt(d.perPersonCap)), token: d.token, trade: d.trade, semaphore: d.semaphore, groupId: d.groupId } };
  return json({ members: list.length, privateBuyers: buyers, privateVolume: ethers.formatEther(volume), windowEnd: Number(d.windowEnd), cap: ethers.formatEther(BigInt(d.perPersonCap)), token: d.token, trade: d.trade, semaphore: d.semaphore, groupId: d.groupId });
}

const TYPES: Record<string, string> = { ".mp4": "video/mp4", ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".json": "application/json" };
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
  development: false,
  maxRequestBodySize: 16 * 1024,
  error: () => new Response("Something went wrong.", { status: 500 }),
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
    try { return serveStatic(pathname); } catch { return new Response("Not found", { status: 404 }); }
  },
});
console.log(`private fair minute demo on 127.0.0.1:${PORT}, core ${core.address}`);
