import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import type { AppConfig } from "../config/index.js";

/**
 * Load the signing keypair from either a base58 secret key or a json file
 * (the array-of-bytes format produced by `solana-keygen`).
 */
export function loadWallet(cfg: AppConfig): Keypair {
  if (cfg.walletSecretKey && cfg.walletSecretKey.trim().length > 0) {
    return Keypair.fromSecretKey(bs58.decode(cfg.walletSecretKey.trim()));
  }
  if (cfg.walletKeypairPath) {
    const bytes = JSON.parse(readFileSync(cfg.walletKeypairPath, "utf8")) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  }
  throw new Error(
    "No wallet configured. Set WALLET_SECRET_KEY (base58) or WALLET_KEYPAIR_PATH.",
  );
}

/** Optional Jito auth keypair (base58). */
export function loadJitoAuthKeypair(cfg: AppConfig): Keypair | undefined {
  if (!cfg.jitoAuthKeypair || cfg.jitoAuthKeypair.trim().length === 0) return undefined;
  return Keypair.fromSecretKey(bs58.decode(cfg.jitoAuthKeypair.trim()));
}
