import { Connection, Keypair, VersionedTransaction, TransactionMessage, SystemProgram, PublicKey } from '@solana/web3.js';
import { logger } from '../utils/logger.js';
import { getConnection, getWallet } from '../utils/solana.js';

const JITO_ENDPOINTS = [
  'https://mainnet.block-engine.jito.wtf',
  'https://amsterdam.mainnet.block-engine.jito.wtf',
  'https://frankfurt.mainnet.block-engine.jito.wtf',
  'https://ny.mainnet.block-engine.jito.wtf',
  'https://tokyo.mainnet.block-engine.jito.wtf',
];

const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4bPYoZ4FmN2SpZBdGNextxg',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSLHq7CJWaYJUMy43zF',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];

export interface JitoBundleResult {
  success: boolean;
  bundleId?: string;
  error?: string;
}

export class JitoBundle {
  private connection: Connection;
  private wallet: Keypair;
  private endpointIndex = 0;

  constructor() {
    this.connection = getConnection();
    this.wallet = getWallet();
  }

  private getEndpoint(): string {
    const endpoint = JITO_ENDPOINTS[this.endpointIndex % JITO_ENDPOINTS.length];
    this.endpointIndex++;
    return endpoint;
  }

  private getRandomTipAccount(): PublicKey {
    const idx = Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length);
    return new PublicKey(JITO_TIP_ACCOUNTS[idx]);
  }

  async sendBundle(
    transactions: VersionedTransaction[],
    tipLamports: number = 10_000,
  ): Promise<JitoBundleResult> {
    try {
      // Add tip transaction
      const tipTx = await this.createTipTransaction(tipLamports);
      const allTxs = [...transactions, tipTx];

      // Sign all transactions
      for (const tx of allTxs) {
        tx.sign([this.wallet]);
      }

      // Serialize
      const serialized = allTxs.map(tx =>
        Buffer.from(tx.serialize()).toString('base64'),
      );

      // Send to Jito
      const endpoint = this.getEndpoint();
      const response = await fetch(`${endpoint}/api/v1/bundles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'sendBundle',
          params: [serialized],
        }),
      });

      const data = await response.json() as any;

      if (data.error) {
        logger.error({ error: data.error, endpoint }, 'Jito bundle rejected');
        return { success: false, error: data.error.message ?? JSON.stringify(data.error) };
      }

      const bundleId = data.result;
      logger.info({ bundleId, endpoint, txCount: allTxs.length, tipLamports }, 'Jito bundle sent');

      return { success: true, bundleId };
    } catch (err) {
      logger.error({ err }, 'Jito bundle send failed');
      return { success: false, error: (err as Error).message };
    }
  }

  async sendTransaction(
    tx: VersionedTransaction,
    tipLamports: number = 10_000,
  ): Promise<JitoBundleResult> {
    return this.sendBundle([tx], tipLamports);
  }

  private async createTipTransaction(tipLamports: number): Promise<VersionedTransaction> {
    const blockhash = await this.connection.getLatestBlockhash();
    const tipAccount = this.getRandomTipAccount();

    const message = new TransactionMessage({
      payerKey: this.wallet.publicKey,
      recentBlockhash: blockhash.blockhash,
      instructions: [
        SystemProgram.transfer({
          fromPubkey: this.wallet.publicKey,
          toPubkey: tipAccount,
          lamports: tipLamports,
        }),
      ],
    }).compileToV0Message();

    return new VersionedTransaction(message);
  }

  async getBundleStatus(bundleId: string): Promise<string> {
    try {
      const endpoint = this.getEndpoint();
      const response = await fetch(`${endpoint}/api/v1/bundles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getBundleStatuses',
          params: [[bundleId]],
        }),
      });

      const data = await response.json() as any;
      const status = data.result?.value?.[0]?.confirmation_status;
      return status ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }
}
