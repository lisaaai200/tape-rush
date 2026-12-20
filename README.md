# Tape Rush

Live demo (devnet): https://lisaaai200.github.io/tape-rush/

Demo video (2 min, live devnet gameplay): [tape-rush-demo.mp4](https://github.com/lisaaai200/tape-rush/releases/download/v1.0-blitz/tape-rush-demo.mp4)

A points-only trading arcade on Solana devnet. Rip open a **market pack**, get three cards
(asset, timeframe, multiplier rarity) drawn with **MagicBlock VRF**, then call each card UP or DOWN
against a live price. Every round runs inside a **MagicBlock Ephemeral Rollup**: gasless,
sub-second, and committed back to Solana when the round ends. A shared on-chain leaderboard updates
in real time.

No deposits, no tokens, no real money. Devnet only.

Theme: *Play the Market: Entertainment Finance* (MagicBlock Solana Blitz v11).

## How it plays

1. **Set up**: create your player PDA on Solana and delegate it to the Ephemeral Rollup (2 devnet txs).
2. **Open a pack**: `open_pack` runs on the ER and requests randomness from MagicBlock VRF. The VRF
   oracle calls back `reveal_pack` with 32 verifiable random bytes, which become 3 cards:
   - asset: BTC / ETH / SOL
   - timeframe: 30 s / 60 s / 90 s
   - rarity: Common x1 (55%), Rare x2 (30%), Epic x3 (12%), Legendary x5 (3%)
3. **Play a card**: `start_round` snapshots the live oracle price on the ER and starts the clock.
4. **Settle**: at expiry the app calls `settle_round`, which reads the live price again, scores the call,
   updates the leaderboard, and commits the player + leaderboard back to Solana in the same instruction.
5. **End session**: `end_session` commits and undelegates the player PDA back to Solana.

Scoring: win = 100 × multiplier + 20 × current streak (cap 10). Miss = −25 × multiplier (floored at 0).
Flat = push. A round settled more than 15 s after expiry counts as a miss, so waiting never helps a losing call.

## Screenshots

**VRF-drawn market pack & live leaderboard**

![Market pack cards and leaderboard](docs/screenshots/pack-cards.png)

**Live 60-second round streaming Pyth Lazer prices on the Ephemeral Rollup**

![Live round with sparkline](docs/screenshots/live-round.png)

**Auto-settlement and base-layer commit**

![Settled round and updated leaderboard](docs/screenshots/settled-leaderboard.png)

## Architecture

```
            Solana devnet (base layer)                         MagicBlock Ephemeral Rollup (devnet-as)
  ┌──────────────────────────────────────┐   delegate   ┌──────────────────────────────────────────────┐
  │ init_board / init_player             │ ───────────▶ │ open_pack ──VRF request──▶ VRF oracle         │
  │ delegate_board / delegate_player     │              │ reveal_pack ◀──callback (32 random bytes)     │
  │                                      │              │ start_round  (reads Pyth Lazer feed on ER)    │
  │ Player / Board accounts (committed)  │ ◀─ commit ── │ settle_round (score + leaderboard + commit)   │
  │                                      │ ◀─ undeleg ─ │ end_session  (commit_and_undelegate)          │
  └──────────────────────────────────────┘              └──────────────────────────────────────────────┘
```

- **Program** (`programs/tape-rush`, Anchor 1.0.2, `ephemeral-rollups-sdk` 0.16 with `anchor` + `vrf`).
  - `Player` PDA `["tr_player", wallet]`: points, streaks, current 3 cards, active round.
  - `Board` PDA `["tr_board"]`: top-10 leaderboard, total rounds. Delegated, so every settle updates it in real time.
- **Ephemeral Rollups**: `#[ephemeral]` program, `#[delegate]` contexts for player and board,
  `MagicIntentBundleBuilder::commit` at every round end, `commit_and_undelegate` on session end.
- **VRF**: `create_request_scoped_randomness_ix` against the ephemeral oracle queue, `#[vrf]` request and
  `#[vrf_callback]` reveal (only the VRF program identity can call it).
- **Prices**: MagicBlock's real-time pricing oracle (Pyth Lazer, 50–200 ms updates) on the ER. Feed PDAs
  of `PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd` with seeds `["price_feed","pyth-lazer",id]`
  (BTC=1, ETH=2, SOL=6). The program pins each feed address, checks the owner, requires a positive price
  and a publish time under 30 s old.
- **Session key**: the app keeps a browser-only key that the player PDA accepts for ER moves, so rounds don't
  pop the wallet every time. It can't move funds (there are none). The key holds **0 lamports**: ER transactions
  cost no fees, so it signs and fee-pays `open_pack` (VRF request), `start_round` and `settle_round` (incl. the
  commit to Solana) on its own (verified on devnet, see `docs/SESSION_KEY_TEST.md`). If the stored key is not the
  one linked to the player, the app asks for one `set_session` signature, and falls back to wallet-signed moves.
- **Frontend** (`app/`, Vite + React): Phantom on devnet, or a built-in **devnet test wallet** (a throwaway key kept
  in the browser, so you can try it without an extension; send it ~0.02 devnet SOL once, since the public devnet
  airdrop is closed), live price tickers streamed over the ER websocket, pack opening, round clock with auto-settle,
  live leaderboard. Tested end to end in a desktop browser on devnet: setup 8.2 s (2 base-layer txs), VRF pack
  1.6 s, `start_round` 0.8 s, auto-settle + commit 0.9 s, no wallet popups after setup.

## Run it

Requirements: Rust 1.89, Solana CLI 4.x (`cargo build-sbf`), Anchor 1.0.2, Node 20+.

```bash
# program
cargo build-sbf --tools-version v1.58 --arch v3 --manifest-path programs/tape-rush/Cargo.toml
anchor idl build -o target/idl/tape_rush.json
solana program deploy target/deploy/tape_rush.so -u devnet

# unit tests (pure game logic: VRF card mapping, rarity odds, scoring, leaderboard)
cargo test -p tape-rush
cd app && npm test && cd ..

# end-to-end devnet script (setup, VRF pack, one round, commit)
cd scripts && npm i && KEYPAIR=~/devnet.json node e2e.mjs
# zero-lamport session key as ER fee payer
KEYPAIR=~/devnet.json node session-key-test.mjs

# web app
cd app && npm i && npm run dev     # VITE_PROGRAM_ID / VITE_ER_RPC can override defaults
```

Note: devnet currently rejects new SBPF v0–v2 deployments, so build with `--arch v3`.

## Devnet addresses

- Program (devnet): `BnfsqSb89rsmMgbkKh9gveEEQvtkAXEifA69G7Gg4xt9` ([explorer](https://explorer.solana.com/address/BnfsqSb89rsmMgbkKh9gveEEQvtkAXEifA69G7Gg4xt9?cluster=devnet))
- IDL: `app/src/idl.json` (used by the web app and the scripts; regenerate with `anchor idl build -o target/idl/tape_rush.json` and copy)
- ER endpoint: `https://devnet-as.magicblock.app`, validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57`

## License

MIT
