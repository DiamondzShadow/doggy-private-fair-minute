# Doggy Diamondz Private Fair Minute

**A token launch where every real person gets the same fair shot, and nobody can see which person bought.**

A launch preset for [Four.meme's OpenFour](https://github.com/four-meme-community/openfour-docs) engine on BNB Chain. For the first minutes of a sale (the private window), a buy needs a zero-knowledge proof that the buyer is one verified person in the launch's group. Each person is capped, however many fresh wallets they use, and the proof never says which person they are. After the window, anyone can buy. If the sale misses its soft cap, everyone can sell back at the fixed sale price (Core trading fees aside).

Built for the BNB Chain Privacy Hackathon (Four.meme track) by Doggy Diamondz.

- **Live demo:** https://fairminute.diamondz.one (BNB Smart Chain testnet): get a pass, prove and buy, try to cheat
- **Testnet contracts** (chain 97, from our build; addresses in [`out/testnet-demo.json`](out/testnet-demo.json)): Semaphore `0x2F6aCbdd25FF081efE2f2f4fF239189DaC6C67a9` (group 0), demo token FPUP `0x1DDdcC3d8D262975375Acd11dAc43b9aD01E56aA`, `PrivateFairTradeModule` `0x98c3f6cb8F0844a3C8C4f4828062f463fC27F835`, `PrivateFairCustomDataModule` `0xC0faCB3995a8CE6F2757716f4999e07c14Ace2fF`
- **On Four.meme's OpenFour engine (BNB testnet fork, 12-22):** we forked OpenFour with Four.meme's `fork-deploy` kit (Core `0xFC8f588bF9CCa0D1832F2735236Fc3eecdbc7381`, Registry `0xAbEc65d7d4a72F96fE49b4F14E472ef89Efe24b2`) and registered the Private Fair Minute preset (`presets/private-fair.json`, preset id `1797927939141`, eligibility group 1). Through the real Core (`scripts/create-and-buy-private.js`): token `0x06492B1CEa23e2550d5A29D7e0BFDD408dDe6b0c` created; a buy with no proof is refused (`CoreErrTradeRejected`); a buy with a Semaphore proof goes through and Core's after-trade hook records it under the person's nullifier (spentBy = 10); a buy past the 50-token cap is refused (`CoreErrTradeMax`, Core enforces the module's max). Addresses and transactions: `out/openfour-fork.json`, `out/private-fair-registration.json`, `out/private-fair-fork-run.json`.
- In the demo, a testnet service wallet stands in for OpenFour Core and records each allowed buy the way Core's after-trade hook does (no tokens move). The demo contracts were deployed before the validator and mock-vault fixes in d4d1c45.

## The problem

Fair launches get sniped. One person with fifty wallets buys the first minute, and the per-wallet cap means nothing. The usual fix, a KYC'd allowlist, publishes who bought what. Private Fair Minute caps the **person**, not the wallet, and keeps the person private.

## How it works

| Phase | Who can buy | Cap |
|---|---|---|
| Private window (set per launch, at most 1 day) | Members of the launch's Semaphore group, with a proof | `perPersonCap` per person, across all their wallets |
| Open sale | Anyone | The per-trade limit (`maxBuyAmount`) only |
| Missed soft cap after the deadline | Nobody (refund mode) | Sells pay back the fixed sale price with no sell penalty (Core trading fees aside) |

1. **Eligibility.** The launch names a [Semaphore v4](https://semaphore.pse.dev) group. A person joins once with an identity commitment; the group holds commitments, not names or wallets.
2. **Buying in the window.** The buyer's browser makes a Semaphore proof with `scope = token address` and `message = buying wallet`, and passes it as the `proof` bytes OpenFour already carries into every trade. `PrivateFairTradeModule` checks it with the Semaphore contract during Core's `evaluate`:
   - wrong token (`scope`) → refused, so a proof can't be reused on another launch;
   - wrong wallet (`message`) → refused, so a proof seen in the mempool can't be replayed from another wallet;
   - not a member, or a stale group root → refused.
3. **Per-person cap.** The proof's nullifier is the same for one person on one token, whatever wallet they use. `PrivateFairCustomDataModule` records spending per nullifier from Core's `afterHook`, and the trade module allows at most `perPersonCap - spent`.
4. **Soft cap and refunds.** `PrivateFairMigrateModule` graduates the token to PancakeSwap only on the soft cap or a sell-out, never on the deadline alone. If the deadline passes below the soft cap, `PrivateFairCurveModule` enters refund mode: buys stop and sells pay the full fixed price.
5. **Guard rails.** `PrivateFairPresetValidator` pins the Semaphore contract and the eligibility group (a launch can't point at a fake verifier, or at a group its creator admins and fills), bounds the window (at most 1 day), the cap and the sale (at most 30 days), and requires `0 < softCap <= raise` and a sale longer than the window.

## Threat model

**Protected:** which person bought. Each person's total is public under a per-launch pseudonym (the nullifier, in `spentBy` and the `PrivateBuy` event), but the pseudonym can't be tied to who they are. On chain there are wallets and nullifiers; a nullifier can't be linked to the identity commitment and differs per token. But one person's nullifier is the same on every wallet they buy with in a launch, so those wallets are publicly linked to each other.

**Not protected:**
- Wallets and amounts are public, as for any token. A person who funds their buying wallet from a known wallet links themselves; use a fresh wallet.
- With a small group or a quiet window, timing narrows who bought.
- Network metadata: whoever runs the join and buy endpoints (or your RPC) sees your IP and timing, and could link an IP to a commitment and its nullifier. Use a relayer or send your own transaction.
- Anyone who already sold at a penalty before the deadline doesn't get the penalty back in refund mode.

**Trust:**
- The group admin decides who is a person. One admin who adds fake members can give themselves more caps. Membership should come from a sybil-resistant check (for Doggy Diamondz: one verified account per person, the identity commitment generated in the person's browser). The admin can't spend for anyone or, cryptographically, see who bought. The validator pins the group, so this admin is the platform, not a launch's creator.
- Semaphore's trusted setup and verifier, Four.meme's Core, Registry and Vault.

**Not audited.** Built on OpenFour's unaudited developer samples; testnet only.

## Contracts

| Path | Role |
|---|---|
| `contracts/modules/privatefair/PrivateFairTradeModule.sol` | Proof check in the window, per-person cap |
| `contracts/modules/privatefair/PrivateFairCustomDataModule.sol` | Spending per nullifier, from Core's afterHook |
| `contracts/modules/privatefair/PrivateFairCurveModule.sol` | Fixed price; refund mode after a missed soft cap |
| `contracts/modules/privatefair/PrivateFairMigrateModule.sol` | Graduates on soft cap or sell-out only |
| `contracts/validators/PrivateFairPresetValidator.sol` | Pins Semaphore, bounds window, cap and soft cap |
| `contracts/semaphore/SemaphoreDeps.sol` | Builds Semaphore v4 for local tests |

Everything else comes from the OpenFour developer startup (commit 079a45e, MIT): see [docs/OPENFOUR-STARTUP.md](docs/OPENFOUR-STARTUP.md).

## Run it

```bash
npm install
npx hardhat compile
npx hardhat test        # 12 Private Fair Minute tests with real Semaphore proofs + 13 OpenFour starter tests
```

The build is plain (non-viaIR) except `StandardTokenModule`, which needs viaIR; the Semaphore verifier and Poseidon build the way PSE ships them.

## License

MIT
