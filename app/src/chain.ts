import { Buffer } from "buffer";
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import idlJson from "./idl.json";

export const idl = idlJson as anchor.Idl & { address: string };
export const PROGRAM_ID = new PublicKey(import.meta.env.VITE_PROGRAM_ID ?? idl.address);
export const BASE_RPC = import.meta.env.VITE_BASE_RPC ?? "https://api.devnet.solana.com";
export const ER_RPC = import.meta.env.VITE_ER_RPC ?? "https://devnet-as.magicblock.app";
export const VALIDATOR = new PublicKey("MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");
export const EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
export const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
export const ASSETS = ["BTC", "ETH", "SOL"] as const;
export const RARITY = ["Common", "Rare", "Epic", "Legendary"] as const;
export const FEEDS = ["71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr", "5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG", "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu"].map((k) => new PublicKey(k));
export const PRICE_EXPONENT = -8;

export const baseConn = new Connection(BASE_RPC, "confirmed");
export const erConn = new Connection(ER_RPC, { commitment: "confirmed", wsEndpoint: ER_RPC.replace("https", "wss") });

export const playerPda = (auth: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("tr_player"), auth.toBuffer()], PROGRAM_ID)[0];
export const boardPda = () => PublicKey.findProgramAddressSync([Buffer.from("tr_board")], PROGRAM_ID)[0];

/** Browser-held session key: signs ER moves so the wallet does not pop up on every call. */
export function sessionKey(): Keypair {
  const k = "tapeRushSession:" + PROGRAM_ID.toBase58();
  const s = localStorage.getItem(k);
  if (s) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s)));
  const kp = Keypair.generate();
  localStorage.setItem(k, JSON.stringify(Array.from(kp.secretKey)));
  return kp;
}

/** Devnet-only test wallet kept in this browser (no extension needed). Never use it for real funds. */
/** Minimal wallet around a Keypair (legacy + versioned txs), usable in the browser build. */
export function keypairWallet(kp: Keypair) {
  const sign = <T extends Transaction | VersionedTransaction>(t: T): T => {
    if (t instanceof VersionedTransaction) t.sign([kp]); else (t as Transaction).partialSign(kp);
    return t;
  };
  return { publicKey: kp.publicKey, payer: kp, signTransaction: async <T extends Transaction | VersionedTransaction>(t: T) => sign(t),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(ts: T[]) => ts.map(sign) };
}

export function burnerWallet(): PhantomLike & { isBurner: true } {
  const k = "tapeRushBurner:devnet";
  const s = localStorage.getItem(k);
  const kp = s ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s))) : Keypair.generate();
  if (!s) localStorage.setItem(k, JSON.stringify(Array.from(kp.secretKey)));
  return { isBurner: true, ...(keypairWallet(kp) as unknown as PhantomLike) };
}

export type PhantomLike = { publicKey: PublicKey; signTransaction<T extends Transaction>(t: T): Promise<T>; signAllTransactions<T extends Transaction>(t: T[]): Promise<T[]> };
export function getPhantom(): any { return (window as any).phantom?.solana ?? (window as any).solana; }

export function programs(wallet: PhantomLike) {
  const w = wallet as unknown as anchor.Wallet;
  const base = new anchor.Program(idl, new anchor.AnchorProvider(baseConn, w, { commitment: "confirmed" }));
  const er = new anchor.Program(idl, new anchor.AnchorProvider(erConn, w, { commitment: "confirmed", skipPreflight: true }));
  const sess = sessionKey();
  // anchor.Wallet (NodeWallet) is not in anchor's browser bundle, so wrap the keypair by hand.
  const sessWallet = keypairWallet(sess) as unknown as anchor.Wallet;
  const erSession = new anchor.Program(idl, new anchor.AnchorProvider(erConn, sessWallet, { commitment: "confirmed", skipPreflight: true }));
  return { base, er, erSession, sess };
}

export function decodePrice(data: Buffer): { price: number; publishTime: number } {
  return { price: Number(data.readBigInt64LE(73)) * 10 ** PRICE_EXPONENT, publishTime: Number(data.readBigInt64LE(93)) };
}
export const fmt = (n: number) => n >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : n.toFixed(4);
