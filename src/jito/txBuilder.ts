import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/**
 * Build a tiny, self-contained payload transaction for infrastructure testing:
 * a 0-lamport self-transfer plus a memo tag, with an explicit compute-unit
 * limit so the agent can raise it on compute-exceeded recovery. This is the
 * canonical "no-op" tx used to exercise the submission path without side
 * effects beyond fees/tips.
 */
export function buildPayloadTx(params: {
  payer: Keypair;
  recentBlockhash: string;
  memo: string;
  computeUnitLimit?: number;
}): VersionedTransaction {
  const { payer, recentBlockhash, memo, computeUnitLimit } = params;
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit ?? 200_000 }),
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: payer.publicKey,
      lamports: 0,
    }),
    {
      programId: MEMO_PROGRAM_ID,
      keys: [],
      data: Buffer.from(memo, "utf8"),
    },
  ];
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash,
    instructions,
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([payer]);
  return tx;
}
