# Session key as ER fee payer (devnet, 14 Dec 2026)

Script: `scripts/session-key-test.mjs`. A fresh `Keypair` with **0 lamports** on both Solana devnet and the
ER is linked with `set_session` (wallet-signed on the ER), then used as the only signer **and fee payer**.

| Step (on ER `devnet-as.magicblock.app`) | Result |
|---|---|
| `start_round` (session = signer + fee payer) | OK |
| `settle_round` (session = payer of the commit intent + fee payer) | OK, fee ◎0, player + board committed to Solana |
| `open_pack` (session = VRF request payer + fee payer) | OK, VRF callback revealed the pack in ~2 s |

Repeated three times (twice before and once after a program upgrade) with the same result.
Conclusion: no funding, airdrop or program-side change is needed for the session key. The wallet is only needed for
`init_player` + `delegate_player` on Solana (base fees) and one `set_session` on the ER when the browser key changes.
