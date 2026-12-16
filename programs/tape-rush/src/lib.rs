//! Tape Rush: a points-only trading arcade on Solana devnet.
//!
//! * Market packs are drawn with MagicBlock VRF (asset, timeframe, multiplier rarity).
//! * Player + leaderboard accounts are delegated to a MagicBlock Ephemeral Rollup (ER),
//!   so every round (call UP/DOWN, settle) is gasless and sub-second.
//! * Prices come from MagicBlock's real-time pricing oracle (Pyth Lazer feeds pushed into the ER).
//! * State is committed back to Solana at round end, and undelegated when the session ends.
//!
//! No deposits, no tokens, no real money: points only.

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::{
    anchor::{commit, delegate, ephemeral, vrf, vrf_callback},
    cpi::DelegateConfig,
    ephem::MagicIntentBundleBuilder,
    vrf::instructions::{create_request_scoped_randomness_ix, RequestRandomnessParams},
    vrf::types::SerializableAccountMeta,
};
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;

declare_id!("BnfsqSb89rsmMgbkKh9gveEEQvtkAXEifA69G7Gg4xt9");

pub const PLAYER_SEED: &[u8] = b"tr_player";
pub const BOARD_SEED: &[u8] = b"tr_board";

/// MagicBlock pricing oracle program (owner of the Pyth Lazer feed accounts on the ER).
pub const PRICE_ORACLE_PROGRAM_ID: Pubkey = pubkey!("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");
/// Feed PDAs: seeds ["price_feed", "pyth-lazer", lazer_id]; BTC=1, ETH=2, SOL=6. Exponent -8.
pub const FEEDS: [Pubkey; 3] = [
    pubkey!("71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr"), // BTC/USD
    pubkey!("5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG"), // ETH/USD
    pubkey!("ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu"), // SOL/USD
];
pub const MAX_PRICE_AGE_SECONDS: u64 = 30;
pub const CARDS_PER_PACK: usize = 3;
pub const BOARD_SIZE: usize = 10;
/// Seconds after expiry in which a round can still be settled normally.
/// Settling later counts as a miss, so waiting never helps a losing call.
pub const SETTLE_GRACE_SECONDS: i64 = 15;
pub const DURATIONS: [u16; 3] = [30, 60, 90];
/// Multipliers per rarity: Common, Rare, Epic, Legendary.
pub const MULTIPLIERS: [u8; 4] = [1, 2, 3, 5];

#[ephemeral]
#[program]
pub mod tape_rush {
    use super::*;

    // ------------------------------------------------------------------ base layer

    /// Create the global leaderboard (once).
    pub fn init_board(ctx: Context<InitBoard>) -> Result<()> {
        let board = &mut ctx.accounts.board;
        board.total_rounds = 0;
        board.total_packs = 0;
        board.entries = [BoardEntry::default(); BOARD_SIZE];
        Ok(())
    }

    /// Create a player profile. "session" is a browser-held key allowed to play rounds
    /// on the ER without a wallet popup on every move (it can never move funds: there are none).
    pub fn init_player(ctx: Context<InitPlayer>, session: Pubkey) -> Result<()> {
        let p = &mut ctx.accounts.player;
        p.authority = ctx.accounts.authority.key();
        p.session = session;
        p.points = 0;
        p.rounds = 0;
        p.wins = 0;
        p.streak = 0;
        p.best_streak = 0;
        p.packs = 0;
        p.pack_pending = false;
        p.cards = [Card::default(); CARDS_PER_PACK];
        p.round = Round::default();
        p.last_outcome = 0;
        Ok(())
    }

    /// Delegate the player's PDA to the Ephemeral Rollup.
    pub fn delegate_player(ctx: Context<DelegatePlayer>) -> Result<()> {
        ctx.accounts.delegate_player(
            &ctx.accounts.authority,
            &[PLAYER_SEED, ctx.accounts.authority.key().as_ref()],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|a| a.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Delegate the shared leaderboard to the Ephemeral Rollup (anyone can call).
    pub fn delegate_board(ctx: Context<DelegateBoard>) -> Result<()> {
        ctx.accounts.delegate_board(
            &ctx.accounts.payer,
            &[BOARD_SEED],
            DelegateConfig {
                validator: ctx.remaining_accounts.first().map(|a| a.key()),
                ..Default::default()
            },
        )?;
        Ok(())
    }

    // ------------------------------------------------------------------ ephemeral rollup

    /// Rotate the session key (authority only).
    pub fn set_session(ctx: Context<SetSession>, session: Pubkey) -> Result<()> {
        ctx.accounts.player.session = session;
        Ok(())
    }

    /// Open a market pack: request VRF randomness. Cards are revealed in the callback.
    pub fn open_pack(ctx: Context<OpenPack>, client_seed: u8) -> Result<()> {
        let p = &ctx.accounts.player;
        require!(p.is_signer_allowed(&ctx.accounts.payer.key()), TapeError::NotYourPlayer);
        require!(!p.pack_pending, TapeError::PackPending);
        require!(!p.round.active, TapeError::RoundActive);
        require!(p.cards.iter().all(|c| c.used || c.multiplier == 0), TapeError::CardsLeft);

        let ix = create_request_scoped_randomness_ix(RequestRandomnessParams {
            payer: ctx.accounts.payer.key(),
            oracle_queue: ctx.accounts.oracle_queue.key(),
            callback_program_id: ID,
            callback_discriminator: instruction::RevealPack::DISCRIMINATOR.to_vec(),
            caller_seed: [client_seed; 32],
            accounts_metas: Some(vec![SerializableAccountMeta {
                pubkey: ctx.accounts.player.key(),
                is_signer: false,
                is_writable: true,
            }]),
            ..Default::default()
        });
        ctx.accounts.player.pack_pending = true;
        ctx.accounts.player.exit(&crate::ID)?;
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    /// VRF callback: turn 32 random bytes into 3 cards.
    pub fn reveal_pack(ctx: Context<RevealPack>, randomness: [u8; 32]) -> Result<()> {
        let p = &mut ctx.accounts.player;
        p.cards = cards_from_randomness(&randomness);
        p.pack_pending = false;
        p.packs = p.packs.saturating_add(1);
        msg!("pack revealed: {:?}", p.cards);
        Ok(())
    }

    /// Start a round with one card: snapshot the live oracle price, call UP (0) or DOWN (1).
    pub fn start_round(ctx: Context<StartRound>, card_index: u8, direction: u8) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &mut ctx.accounts.player;
        require!(p.is_signer_allowed(&ctx.accounts.signer.key()), TapeError::NotYourPlayer);
        require!(!p.round.active, TapeError::RoundActive);
        require!(direction <= 1, TapeError::BadDirection);
        let idx = card_index as usize;
        require!(idx < CARDS_PER_PACK, TapeError::BadCard);
        let card = p.cards[idx];
        require!(card.multiplier > 0 && !card.used, TapeError::BadCard);

        let price = read_price(&ctx.accounts.price_feed, card.asset)?;
        p.cards[idx].used = true;
        p.round = Round {
            active: true,
            card_index,
            asset: card.asset,
            direction,
            multiplier: card.multiplier,
            duration: card.duration,
            entry_price: price,
            start_ts: now,
            expiry_ts: now + card.duration as i64,
            exit_price: 0,
        };
        Ok(())
    }

    /// Settle the active round against the live oracle price, update points and the
    /// on-chain leaderboard, then commit player + board back to Solana.
    pub fn settle_round(ctx: Context<SettleRound>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        {
            let p = &mut ctx.accounts.player;
            require!(p.is_signer_allowed(&ctx.accounts.payer.key()), TapeError::NotYourPlayer);
            require!(p.round.active, TapeError::NoRound);
            require!(now >= p.round.expiry_ts, TapeError::TooEarly);

            let exit = read_price(&ctx.accounts.price_feed, p.round.asset)?;
            let outcome = round_outcome(p.round.entry_price, exit, p.round.direction, now, p.round.expiry_ts);
            let mult = p.round.multiplier as u64;
            p.apply_outcome(outcome, mult);
            p.round.exit_price = exit;
            p.round.active = false;
            msg!("round settled: outcome={} entry={} exit={} points={}", outcome, p.round.entry_price, exit, p.points);

            let b = &mut ctx.accounts.board;
            b.total_rounds = b.total_rounds.saturating_add(1);
            b.upsert(p.authority, p.points, p.best_streak);
        }
        ctx.accounts.player.exit(&crate::ID)?;
        ctx.accounts.board.exit(&crate::ID)?;

        // Round end: commit the player and the leaderboard back to Solana.
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit(&[
            ctx.accounts.player.to_account_info(),
            ctx.accounts.board.to_account_info(),
        ])
        .build_and_invoke()?;
        Ok(())
    }

    /// End the session: commit the final state and hand the player PDA back to Solana.
    pub fn end_session(ctx: Context<EndSession>) -> Result<()> {
        require!(
            ctx.accounts.player.is_signer_allowed(&ctx.accounts.payer.key()),
            TapeError::NotYourPlayer
        );
        require!(!ctx.accounts.player.round.active, TapeError::RoundActive);
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.player.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }
}

// ---------------------------------------------------------------------- helpers

// Pure game logic (no accounts, no sysvars) so it can be unit-tested off-chain.

/// Outcome codes stored in `Player::last_outcome`.
pub const OUTCOME_WIN: u8 = 1;
pub const OUTCOME_LOSS: u8 = 2;
pub const OUTCOME_PUSH: u8 = 3;
/// Settled after the grace window: scored like a loss.
pub const OUTCOME_LATE: u8 = 4;

/// Map a 0..99 roll to a rarity: 55% Common, 30% Rare, 12% Epic, 3% Legendary.
pub fn rarity_from_roll(roll: u16) -> u8 {
    if roll < 55 { 0 } else if roll < 85 { 1 } else if roll < 97 { 2 } else { 3 }
}

/// One card from 4 random bytes: [asset, roll_lo, roll_hi, duration].
pub fn card_from_bytes(b: [u8; 4]) -> Card {
    let rarity = rarity_from_roll(u16::from_le_bytes([b[1], b[2]]) % 100);
    Card {
        asset: b[0] % 3,
        rarity,
        multiplier: MULTIPLIERS[rarity as usize],
        duration: DURATIONS[(b[3] % 3) as usize],
        used: false,
    }
}

/// Turn 32 VRF bytes into a pack (cards use bytes 0..12).
pub fn cards_from_randomness(r: &[u8; 32]) -> [Card; CARDS_PER_PACK] {
    let mut cards = [Card::default(); CARDS_PER_PACK];
    for (i, c) in cards.iter_mut().enumerate() {
        let o = i * 4;
        *c = card_from_bytes([r[o], r[o + 1], r[o + 2], r[o + 3]]);
    }
    cards
}

/// True if settling at `now` is past the grace window after `expiry_ts`.
pub fn is_late(now: i64, expiry_ts: i64) -> bool {
    now > expiry_ts + SETTLE_GRACE_SECONDS
}

/// Outcome of a round. direction 0 = UP, 1 = DOWN.
pub fn round_outcome(entry: i64, exit: i64, direction: u8, now: i64, expiry_ts: i64) -> u8 {
    if is_late(now, expiry_ts) {
        OUTCOME_LATE
    } else if exit == entry {
        OUTCOME_PUSH
    } else if (exit > entry) == (direction == 0) {
        OUTCOME_WIN
    } else {
        OUTCOME_LOSS
    }
}

/// Points for a win: 100 x multiplier + 20 x current streak (streak bonus capped at 10).
pub fn win_points(multiplier: u64, streak: u16) -> u64 {
    100 * multiplier + 20u64 * (streak.min(10) as u64)
}

/// Points lost on a miss (loss or late settle).
pub fn miss_points(multiplier: u64) -> u64 {
    25 * multiplier
}

fn read_price(feed: &UncheckedAccount, asset: u8) -> Result<i64> {
    let expected = FEEDS[asset as usize];
    require_keys_eq!(feed.key(), expected, TapeError::WrongFeed);
    require_keys_eq!(*feed.owner, PRICE_ORACLE_PROGRAM_ID, TapeError::WrongFeed);
    let info = feed.to_account_info();
    let data = info.try_borrow_data()?;
    let update = PriceUpdateV2::try_deserialize_unchecked(&mut data.as_ref())?;
    let price = update.get_price_no_older_than(&Clock::get()?, MAX_PRICE_AGE_SECONDS, &expected.to_bytes())?;
    require!(price.price > 0, TapeError::BadPrice);
    Ok(price.price)
}

// ---------------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct InitBoard<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Board::LEN, seeds = [BOARD_SEED], bump)]
    pub board: Account<'info, Board>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitPlayer<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Player::LEN,
        seeds = [PLAYER_SEED, authority.key().as_ref()], bump)]
    pub player: Account<'info, Player>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegatePlayer<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// CHECK: the player PDA to delegate
    #[account(mut, del, seeds = [PLAYER_SEED, authority.key().as_ref()], bump)]
    pub player: UncheckedAccount<'info>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateBoard<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the board PDA to delegate
    #[account(mut, del, seeds = [BOARD_SEED], bump)]
    pub board: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SetSession<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [PLAYER_SEED, authority.key().as_ref()], bump, has_one = authority)]
    pub player: Account<'info, Player>,
}

#[vrf]
#[derive(Accounts)]
pub struct OpenPack<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [PLAYER_SEED, player.authority.as_ref()], bump)]
    pub player: Account<'info, Player>,
    /// CHECK: validated by the VRF program (ephemeral queue when delegated)
    #[account(mut)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct RevealPack<'info> {
    #[account(mut)]
    pub player: Account<'info, Player>,
}

#[derive(Accounts)]
pub struct StartRound<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [PLAYER_SEED, player.authority.as_ref()], bump)]
    pub player: Account<'info, Player>,
    /// CHECK: pinned + owner-checked in read_price
    pub price_feed: UncheckedAccount<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct SettleRound<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [PLAYER_SEED, player.authority.as_ref()], bump)]
    pub player: Account<'info, Player>,
    #[account(mut, seeds = [BOARD_SEED], bump)]
    pub board: Account<'info, Board>,
    /// CHECK: pinned + owner-checked in read_price
    pub price_feed: UncheckedAccount<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct EndSession<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [PLAYER_SEED, player.authority.as_ref()], bump)]
    pub player: Account<'info, Player>,
}

// ---------------------------------------------------------------------- state

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug)]
pub struct Card {
    pub asset: u8,      // 0 BTC, 1 ETH, 2 SOL
    pub rarity: u8,     // 0 Common, 1 Rare, 2 Epic, 3 Legendary
    pub multiplier: u8, // 1 / 2 / 3 / 5
    pub duration: u16,  // seconds
    pub used: bool,
}
impl Card { pub const LEN: usize = 1 + 1 + 1 + 2 + 1; }

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug)]
pub struct Round {
    pub active: bool,
    pub card_index: u8,
    pub asset: u8,
    pub direction: u8, // 0 up, 1 down
    pub multiplier: u8,
    pub duration: u16,
    pub entry_price: i64,
    pub exit_price: i64,
    pub start_ts: i64,
    pub expiry_ts: i64,
}
impl Round { pub const LEN: usize = 5 + 2 + 8 * 4; }

#[account]
pub struct Player {
    pub authority: Pubkey,
    pub session: Pubkey,
    pub points: u64,
    pub rounds: u32,
    pub wins: u32,
    pub streak: u16,
    pub best_streak: u16,
    pub packs: u32,
    pub pack_pending: bool,
    pub last_outcome: u8,
    pub cards: [Card; CARDS_PER_PACK],
    pub round: Round,
}
impl Player {
    pub const LEN: usize = 32 + 32 + 8 + 4 + 4 + 2 + 2 + 4 + 1 + 1 + Card::LEN * CARDS_PER_PACK + Round::LEN;
    pub fn is_signer_allowed(&self, k: &Pubkey) -> bool { *k == self.authority || *k == self.session }
    /// Apply a settled outcome: points, wins, streaks, round count and last_outcome.
    pub fn apply_outcome(&mut self, outcome: u8, multiplier: u64) {
        match outcome {
            OUTCOME_WIN => {
                self.points = self.points.saturating_add(win_points(multiplier, self.streak));
                self.wins = self.wins.saturating_add(1);
                self.streak = self.streak.saturating_add(1);
                self.best_streak = self.best_streak.max(self.streak);
            }
            OUTCOME_LOSS | OUTCOME_LATE => {
                self.points = self.points.saturating_sub(miss_points(multiplier));
                self.streak = 0;
            }
            _ => {}
        }
        self.rounds = self.rounds.saturating_add(1);
        self.last_outcome = outcome;
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug)]
pub struct BoardEntry {
    pub player: Pubkey,
    pub points: u64,
    pub best_streak: u16,
}
impl BoardEntry { pub const LEN: usize = 32 + 8 + 2; }

#[account]
pub struct Board {
    pub total_rounds: u64,
    pub total_packs: u64,
    pub entries: [BoardEntry; BOARD_SIZE],
}
impl Board {
    pub const LEN: usize = 8 + 8 + BoardEntry::LEN * BOARD_SIZE;
    /// Insert/update a player and keep entries sorted by points (desc).
    pub fn upsert(&mut self, player: Pubkey, points: u64, best_streak: u16) {
        let mut list: Vec<BoardEntry> = self.entries.iter().copied()
            .filter(|e| e.player != Pubkey::default() && e.player != player).collect();
        list.push(BoardEntry { player, points, best_streak });
        list.sort_by(|a, b| b.points.cmp(&a.points));
        list.truncate(BOARD_SIZE);
        let mut out = [BoardEntry::default(); BOARD_SIZE];
        for (i, e) in list.into_iter().enumerate() { out[i] = e; }
        self.entries = out;
    }
}

#[error_code]
pub enum TapeError {
    #[msg("signer is neither the player's wallet nor its session key")] NotYourPlayer,
    #[msg("a pack is already being drawn")] PackPending,
    #[msg("a round is in progress")] RoundActive,
    #[msg("play the cards you have before opening a new pack")] CardsLeft,
    #[msg("direction must be 0 (up) or 1 (down)")] BadDirection,
    #[msg("invalid or used card")] BadCard,
    #[msg("wrong price feed for this card")] WrongFeed,
    #[msg("oracle price must be positive")] BadPrice,
    #[msg("no active round")] NoRound,
    #[msg("round has not expired yet")] TooEarly,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn player() -> Player {
        Player {
            authority: Pubkey::new_unique(),
            session: Pubkey::new_unique(),
            points: 0, rounds: 0, wins: 0, streak: 0, best_streak: 0, packs: 0,
            pack_pending: false, last_outcome: 0,
            cards: [Card::default(); CARDS_PER_PACK],
            round: Round::default(),
        }
    }

    #[test]
    fn pack_is_deterministic_and_in_range() {
        let r = [7u8; 32];
        let a = cards_from_randomness(&r);
        let b = cards_from_randomness(&r);
        for (x, y) in a.iter().zip(b.iter()) {
            assert_eq!(x.asset, y.asset);
            assert!(x.asset < 3 && x.rarity < 4 && DURATIONS.contains(&x.duration));
            assert_eq!(x.multiplier, MULTIPLIERS[x.rarity as usize]);
        }
    }

    #[test]
    fn rarity_thresholds() {
        assert_eq!(rarity_from_roll(0), 0);
        assert_eq!(rarity_from_roll(54), 0);
        assert_eq!(rarity_from_roll(55), 1);
        assert_eq!(rarity_from_roll(84), 1);
        assert_eq!(rarity_from_roll(85), 2);
        assert_eq!(rarity_from_roll(96), 2);
        assert_eq!(rarity_from_roll(97), 3);
        assert_eq!(rarity_from_roll(99), 3);
    }

    #[test]
    fn rarity_distribution_over_all_rolls() {
        let mut n = [0u32; 4];
        for roll in 0..100u16 { n[rarity_from_roll(roll) as usize] += 1; }
        assert_eq!(n, [55, 30, 12, 3]);
    }

    #[test]
    fn multiplier_per_rarity() {
        assert_eq!(MULTIPLIERS, [1, 2, 3, 5]);
        // roll = u16 LE of bytes 1..3, mod 100
        let legendary = card_from_bytes([0, 99, 0, 0]);
        assert_eq!((legendary.rarity, legendary.multiplier), (3, 5));
        let epic = card_from_bytes([0, 90, 0, 0]);
        assert_eq!((epic.rarity, epic.multiplier), (2, 3));
        let rare = card_from_bytes([0, 60, 0, 0]);
        assert_eq!((rare.rarity, rare.multiplier), (1, 2));
        let common = card_from_bytes([0, 10, 0, 0]);
        assert_eq!((common.rarity, common.multiplier), (0, 1));
    }

    #[test]
    fn card_byte_layout() {
        // asset = b0 % 3, duration = DURATIONS[b3 % 3], roll uses both b1 and b2 (LE)
        let c = card_from_bytes([5, 0x2c, 0x01, 4]); // roll = 0x012c = 300 -> 0 -> Common
        assert_eq!(c.asset, 2);
        assert_eq!(c.duration, 60);
        assert_eq!(c.rarity, 0);
        assert!(!c.used);
        let c = card_from_bytes([3, 0x61, 0x00, 2]); // roll 97 -> Legendary
        assert_eq!((c.asset, c.duration, c.rarity), (0, 90, 3));
    }

    #[test]
    fn pack_uses_bytes_in_groups_of_four() {
        let mut r = [0u8; 32];
        r[0..4].copy_from_slice(&[1, 99, 0, 0]);
        r[4..8].copy_from_slice(&[2, 60, 0, 1]);
        r[8..12].copy_from_slice(&[0, 10, 0, 2]);
        r[12..].fill(0xff); // ignored
        let p = cards_from_randomness(&r);
        assert_eq!((p[0].asset, p[0].rarity, p[0].duration), (1, 3, 30));
        assert_eq!((p[1].asset, p[1].rarity, p[1].duration), (2, 1, 60));
        assert_eq!((p[2].asset, p[2].rarity, p[2].duration), (0, 0, 90));
    }

    #[test]
    fn outcome_up_and_down() {
        let (now, exp) = (1_000, 1_000);
        assert_eq!(round_outcome(100, 101, 0, now, exp), OUTCOME_WIN);
        assert_eq!(round_outcome(100, 99, 0, now, exp), OUTCOME_LOSS);
        assert_eq!(round_outcome(100, 99, 1, now, exp), OUTCOME_WIN);
        assert_eq!(round_outcome(100, 101, 1, now, exp), OUTCOME_LOSS);
        assert_eq!(round_outcome(100, 100, 0, now, exp), OUTCOME_PUSH);
        assert_eq!(round_outcome(100, 100, 1, now, exp), OUTCOME_PUSH);
    }

    #[test]
    fn late_settle_beats_everything() {
        let exp = 1_000;
        assert!(!is_late(exp + SETTLE_GRACE_SECONDS, exp));
        assert!(is_late(exp + SETTLE_GRACE_SECONDS + 1, exp));
        assert_eq!(round_outcome(100, 200, 0, exp + SETTLE_GRACE_SECONDS, exp), OUTCOME_WIN);
        assert_eq!(round_outcome(100, 200, 0, exp + SETTLE_GRACE_SECONDS + 1, exp), OUTCOME_LATE);
        assert_eq!(round_outcome(100, 100, 0, exp + 60, exp), OUTCOME_LATE);
    }

    #[test]
    fn win_and_miss_points() {
        assert_eq!(win_points(1, 0), 100);
        assert_eq!(win_points(5, 0), 500);
        assert_eq!(win_points(2, 3), 260);
        assert_eq!(win_points(1, 10), 300);
        assert_eq!(win_points(1, 50), 300); // streak bonus capped at 10
        assert_eq!(miss_points(1), 25);
        assert_eq!(miss_points(5), 125);
    }

    #[test]
    fn apply_outcome_streaks_and_points() {
        let mut p = player();
        p.apply_outcome(OUTCOME_WIN, 1); // +100, streak 1
        p.apply_outcome(OUTCOME_WIN, 2); // +200 + 20
        p.apply_outcome(OUTCOME_WIN, 3); // +300 + 40
        assert_eq!((p.points, p.wins, p.streak, p.best_streak, p.rounds), (660, 3, 3, 3, 3));
        p.apply_outcome(OUTCOME_PUSH, 5); // nothing but a round
        assert_eq!((p.points, p.streak, p.rounds, p.last_outcome), (660, 3, 4, OUTCOME_PUSH));
        p.apply_outcome(OUTCOME_LOSS, 2); // -50, streak reset
        assert_eq!((p.points, p.streak, p.best_streak, p.last_outcome), (610, 0, 3, OUTCOME_LOSS));
        p.apply_outcome(OUTCOME_LATE, 5); // -125
        assert_eq!((p.points, p.streak, p.rounds, p.wins), (485, 0, 6, 3));
    }

    #[test]
    fn points_never_go_negative() {
        let mut p = player();
        p.apply_outcome(OUTCOME_LOSS, 5);
        assert_eq!(p.points, 0);
        p.points = 10;
        p.apply_outcome(OUTCOME_LATE, 1);
        assert_eq!(p.points, 0);
    }

    #[test]
    fn signer_check() {
        let p = player();
        assert!(p.is_signer_allowed(&p.authority));
        assert!(p.is_signer_allowed(&p.session));
        assert!(!p.is_signer_allowed(&Pubkey::new_unique()));
    }

    #[test]
    fn account_sizes_match_borsh() {
        let p = player();
        assert_eq!(borsh::to_vec(&p).unwrap().len(), Player::LEN);
        let b = Board { total_rounds: 0, total_packs: 0, entries: [BoardEntry::default(); BOARD_SIZE] };
        assert_eq!(borsh::to_vec(&b).unwrap().len(), Board::LEN);
    }

    #[test]
    fn board_sorts_and_dedupes() {
        let mut b = Board { total_rounds: 0, total_packs: 0, entries: [BoardEntry::default(); BOARD_SIZE] };
        let k1 = Pubkey::new_unique(); let k2 = Pubkey::new_unique();
        b.upsert(k1, 100, 1); b.upsert(k2, 300, 2); b.upsert(k1, 500, 3);
        assert_eq!(b.entries[0].player, k1); assert_eq!(b.entries[0].points, 500);
        assert_eq!(b.entries[1].player, k2); assert_eq!(b.entries[2].player, Pubkey::default());
    }

    #[test]
    fn board_keeps_top_ten() {
        let mut b = Board { total_rounds: 0, total_packs: 0, entries: [BoardEntry::default(); BOARD_SIZE] };
        let keys: Vec<Pubkey> = (0..15).map(|_| Pubkey::new_unique()).collect();
        for (i, k) in keys.iter().enumerate() { b.upsert(*k, (i as u64) * 10, 0); }
        assert_eq!(b.entries[0].points, 140);
        assert_eq!(b.entries[BOARD_SIZE - 1].points, 50);
        assert!(b.entries.windows(2).all(|w| w[0].points >= w[1].points));
        // a low score does not enter a full board
        b.upsert(Pubkey::new_unique(), 1, 0);
        assert_eq!(b.entries[BOARD_SIZE - 1].points, 50);
    }
}
