// The visitor's pass (a Semaphore identity) lives only in this browser. The service gets its public commitment once,
// then proofs that don't say which member made them.
import { Identity, Group, generateProof } from "@semaphore-protocol/core";
import { Wallet } from "ethers";

const KEY = "pfm-pass-v1";
const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
let info = null;
let last = null; // { wallet } of the last allowed buy, for the cheat test
const keys = new Map(); // demo wallets made here: address -> key, so this browser can sign its own buys

function status(id, text, kind = "") { const el = $(id); el.textContent = text; el.className = "status " + kind; }
const pass = () => { const k = localStorage.getItem(KEY); return k ? Identity.import(k) : null; };
const fresh = () => { const w = Wallet.createRandom(); keys.set(w.address, w); $("wallet").value = w.address; };

async function loadState() {
  try {
    info = await (await fetch("/api/state")).json();
    $("p-members").textContent = fmt(info.members);
    $("p-buyers").textContent = fmt(info.privateBuyers);
    $("p-volume").textContent = `${fmt(info.privateVolume)} FPUP`;
    $("p-ends").textContent = new Date(info.windowEnd * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    $("s-cap").textContent = fmt(info.cap);
    $("p-addrs").textContent = `Launch token ${info.token} · trade module ${info.trade} · Semaphore ${info.semaphore}, group ${info.groupId}`;
  } catch { /* the numbers stay as dots */ }
}

function showPass() {
  const id = pass();
  $("join").textContent = id ? "Pass ready" : "Get a pass";
  $("join").disabled = !!id;
  $("buy").disabled = !id;
  if (id) status("join-status", "You hold a pass in this browser. It's never sent anywhere.", "ok");
}

$("join").onclick = async () => {
  $("join").disabled = true;
  const id = new Identity();
  status("join-status", "Adding your pass's fingerprint to the group… about 10 seconds.");
  try {
    const r = await fetch("/api/join", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commitment: id.commitment.toString() }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "failed");
    localStorage.setItem(KEY, id.export());
    showPass();
    loadState();
  } catch (e) { status("join-status", e.message, "bad"); $("join").disabled = false; }
};

async function prove(wallet) {
  const g = await (await fetch("/api/group")).json();
  const group = new Group(g.members.map(BigInt));
  return generateProof(pass(), group, BigInt(wallet), BigInt(info.token));
}

// The buying wallet signs each buy, so nobody can spend a copied proof for a wallet they don't hold.
async function send(wallet, proof, amount, signer = keys.get(wallet)) {
  const at = Date.now();
  const msg = `Private Fair Minute demo buy\nlaunch ${info.token}\nwallet ${wallet}\namount ${BigInt(amount) * 10n ** 18n}\nnullifier ${proof.nullifier}\nat ${at}`;
  const signature = signer ? await signer.signMessage(msg) : "0x";
  const r = await fetch("/api/buy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet, amount: String(amount), proof: { ...proof, points: proof.points.map(String) }, signature, at }) });
  return r.json();
}

$("fresh").onclick = fresh;

$("buy").onclick = async () => {
  const wallet = $("wallet").value.trim();
  const amount = Number($("amount").value);
  if (!keys.has(wallet)) return status("buy-status", "Use a demo wallet made here: press New wallet.", "bad");
  if (!Number.isInteger(amount) || amount < 1 || amount > 10000) return status("buy-status", "Buy between 1 and 10,000 FPUP.", "bad");
  $("buy").disabled = true;
  try {
    status("buy-status", "Making your proof in this browser…");
    const t = performance.now();
    const proof = await prove(wallet);
    status("buy-status", `Proof made in ${((performance.now() - t) / 1000).toFixed(1)}s. The launch is checking it on chain…`);
    const j = await send(wallet, proof, amount);
    if (j.error) throw new Error(j.error);
    if (!j.allowed) {
      status("buy-status", `Refused: ${j.reason}`, "bad");
    } else {
      last = { wallet };
      $("replay").disabled = false;
      $("s-spent").textContent = fmt(j.spent);
      $("s-left").textContent = fmt(j.left);
      status("buy-status", `Bought ${fmt(amount)} FPUP. You have ${fmt(j.left)} left in the private window, on any wallet.`, "ok");
      loadState();
    }
  } catch (e) { status("buy-status", e.message || "Something went wrong.", "bad"); }
  $("buy").disabled = !pass();
};

$("replay").onclick = async () => {
  if (!last) return;
  const thief = "another wallet";
  $("replay").disabled = true;
  status("cheat-status", `Making a proof for your wallet, then sending it from ${thief}…`);
  try {
    const proof = await prove(last.wallet); // valid, but bound to your wallet
    const thiefKey = Wallet.createRandom(); // the thief signs with their own wallet
    const j = await send(thiefKey.address, proof, 1, thiefKey);
    status("cheat-status", j.allowed ? "It went through. That shouldn't happen." : `Refused: ${j.reason}`, j.allowed ? "bad" : "ok");
  } catch { status("cheat-status", "Couldn't reach the launch.", "bad"); }
  $("replay").disabled = false;
};

fresh();
showPass();
loadState();
