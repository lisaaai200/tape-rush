# Tape Rush — 2-minute demo script

**0:00–0:12 Hook.** "Trading is more fun as a game. Tape Rush turns 60-second market calls into card packs, fully on-chain on Solana, gasless and real-time thanks to MagicBlock." Show the title screen with live BTC/ETH/SOL tickers moving.

**0:12–0:30 Setup.** Connect Phantom (devnet). Click *Set up player*: one tx creates the player PDA, one delegates it to the Ephemeral Rollup. Point at the explorer link.

**0:30–0:55 Open a pack (VRF).** Click *Open market pack*. Status shows "Drawing with VRF…" then three cards flip in (e.g. ETH Rare x2 60 s). Say: "Randomness comes from MagicBlock VRF, requested and delivered inside the rollup in about a second — nobody, including us, can pick the cards."

**0:55–1:30 Play a round (ER).** Click UP on a card. Clock counts down, the box goes green/red as the live Pyth Lazer price (updated every 50–200 ms on the ER) crosses the entry. No wallet popups: moves are signed by a session key and cost zero fees. At 0 the app auto-settles: points, streak, leaderboard update instantly.

**1:30–1:45 Commit to Solana.** Open the explorer: the settle transaction committed the player and leaderboard back to Solana devnet. Show *End session* (commit + undelegate).

**1:45–2:00 Close.** "VRF for fair packs, Ephemeral Rollups for real-time gasless rounds, a live oracle and a shared leaderboard. Points only — no deposits. Code and program ID in the repo."

Recording: browser at 1280×720, Phantom on devnet with a little devnet SOL, at least one full round on screen.
