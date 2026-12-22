import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  VersionedTransaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { config } from '../config/index.js';
import { logger } from './logger.js';

let connection: Connection | null = null;
let wallet: Keypair | null = null;

export function getConnection(): Connection {
  if (!connection) {
    connection = new Connection(config.solana.rpcUrl, {
      commitment: 'confirmed',
      wsEndpoint: config.solana.wsUrl,
    });
  }
  return connection;
}

export function getWallet(): Keypair {
  if (!wallet) {
    if (!config.solana.walletPrivateKey) {
      throw new Error('WALLET_PRIVATE_KEY not set');
    }
    wallet = Keypair.fromSecretKey(bs58.decode(config.solana.walletPrivateKey));
    logger.info({ publicKey: wallet.publicKey.toBase58() }, 'Wallet loaded');
  }
  return wallet;
}

export async function getBalance(): Promise<number> {
  const conn = getConnection();
  const w = getWallet();
  const lamports = await conn.getBalance(w.publicKey);
  return lamports / LAMPORTS_PER_SOL;
}

export async function sendTransaction(tx: Transaction): Promise<string> {
  const conn = getConnection();
  const w = getWallet();
  const signature = await sendAndConfirmTransaction(conn, tx, [w], {
    commitment: 'confirmed',
    maxRetries: 3,
  });
  return signature;
}

export async function sendVersionedTransaction(tx: VersionedTransaction): Promise<string> {
  const conn = getConnection();
  const w = getWallet();
  tx.sign([w]);
  const rawTx = tx.serialize();
  const signature = await conn.sendRawTransaction(rawTx, {
    skipPreflight: false,
    maxRetries: 3,
  });
  await conn.confirmTransaction(signature, 'confirmed');
  return signature;
}

export function lamportsToSOL(lamports: number | bigint): number {
  return Number(lamports) / LAMPORTS_PER_SOL;
}

export function solToLamports(sol: number): number {
  return Math.floor(sol * LAMPORTS_PER_SOL);
}
