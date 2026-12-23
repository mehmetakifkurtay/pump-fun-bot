import { Connection, PublicKey } from '@solana/web3.js';
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { logger } from '../utils/logger.js';
import type { TradeEvent } from '../types/index.js';

export async function setupFetchProxy(): Promise<void> {
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxyUrl) return;
  try {
    const { ProxyAgent, setGlobalDispatcher } = await import('undici');
    const ca = process.env.NODE_EXTRA_CA_CERTS
      ? readFileSync(process.env.NODE_EXTRA_CA_CERTS)
      : undefined;
    const agent = new ProxyAgent({ uri: proxyUrl, connect: { ca } });
    setGlobalDispatcher(agent);
    logger.info('Global fetch proxy configured via undici');
  } catch {
    logger.warn('undici not available, fetch may not go through proxy');
  }
}

const PUMP_FUN_PROGRAM = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');

export class PumpLogStream extends EventEmitter {
  private connection: Connection;
  private polling = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastSignature: string | null = null;
  private watchedMints = new Set<string>();
  public tradeCount = 0;
  private pollIntervalMs: number;

  constructor(rpcUrl: string, pollIntervalMs = 5000) {
    super();
    this.pollIntervalMs = pollIntervalMs;

    // @solana/web3.js uses global fetch which respects NODE_EXTRA_CA_CERTS
    // The proxy is handled via HTTPS_PROXY env var automatically by node fetch
    this.connection = new Connection(rpcUrl, {
      commitment: 'confirmed',
    });
  }

  watchMint(mint: string): void {
    this.watchedMints.add(mint);
  }

  unwatchMint(mint: string): void {
    this.watchedMints.delete(mint);
  }

  async start(): Promise<void> {
    logger.info('Starting Pump.fun trade polling via Solana RPC HTTP...');
    this.polling = true;
    this.poll();
  }

  private async poll(): Promise<void> {
    if (!this.polling) return;

    try {
      const opts: any = { limit: 20 };
      if (this.lastSignature) {
        opts.until = this.lastSignature;
      }

      const sigs = await this.connection.getSignaturesForAddress(
        PUMP_FUN_PROGRAM,
        opts,
      );

      if (sigs.length > 0) {
        // Newest first, process oldest to newest
        if (!this.lastSignature) {
          this.lastSignature = sigs[0].signature;
          logger.info({ count: sigs.length }, 'Initial RPC sync - skipping old signatures');
        } else {
          // Process each tx (newest first → reverse for chronological order)
          for (const sig of sigs.reverse()) {
            if (sig.err) continue;
            try {
              await this.processTransaction(sig.signature);
            } catch {
              // Skip failed tx parsing
            }
          }
          this.lastSignature = sigs[sigs.length - 1]?.signature ?? this.lastSignature;
        }
      }
    } catch (err: any) {
      if (err?.message?.includes('429')) {
        logger.warn('RPC rate limited, backing off');
        this.pollIntervalMs = Math.min(this.pollIntervalMs * 2, 15000);
      } else {
        logger.error({ err: err?.message }, 'RPC poll error');
      }
    }

    if (this.polling) {
      this.pollTimer = setTimeout(() => this.poll(), this.pollIntervalMs);
    }
  }

  private async processTransaction(signature: string): Promise<void> {
    const tx = await this.connection.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 0,
    });
    if (!tx?.meta?.logMessages) return;

    const logs = tx.meta.logMessages;
    const accounts = tx.transaction.message.accountKeys.map(k =>
      typeof k === 'string' ? k : k.pubkey.toBase58()
    );

    // Look for trade event data in logs
    for (const line of logs) {
      if (!line.startsWith('Program data:')) continue;

      try {
        const b64 = line.slice('Program data: '.length).trim();
        const buf = Buffer.from(b64, 'base64');

        if (buf.length >= 8 + 32 + 8 + 8 + 1 + 32 + 8 + 8 + 8) {
          const trade = this.parseTradeEvent(buf, signature);
          if (trade) {
            this.tradeCount++;
            this.emit('trade', trade);
          }
        }
      } catch {
        // Not a trade event
      }
    }
  }

  private parseTradeEvent(buf: Buffer, signature: string): TradeEvent | null {
    try {
      let offset = 8; // skip discriminator

      const mintBytes = buf.subarray(offset, offset + 32);
      const mint = new PublicKey(mintBytes).toBase58();
      offset += 32;

      const solAmountRaw = buf.readBigUInt64LE(offset);
      const solAmount = Number(solAmountRaw) / 1e9;
      offset += 8;

      const tokenAmountRaw = buf.readBigUInt64LE(offset);
      const tokenAmount = Number(tokenAmountRaw) / 1e6;
      offset += 8;

      const isBuy = buf[offset] === 1;
      offset += 1;

      const userBytes = buf.subarray(offset, offset + 32);
      const user = new PublicKey(userBytes).toBase58();
      offset += 32;

      const timestamp = Number(buf.readBigInt64LE(offset));
      offset += 8;

      const vSolReserves = Number(buf.readBigUInt64LE(offset)) / 1e9;
      offset += 8;

      const vTokenReserves = Number(buf.readBigUInt64LE(offset)) / 1e6;
      offset += 8;

      const pricePerToken = vTokenReserves > 0 ? vSolReserves / vTokenReserves : 0;
      const marketCapSol = pricePerToken * 1_000_000_000;

      return {
        signature,
        mint,
        traderPublicKey: user,
        txType: isBuy ? 'buy' : 'sell',
        tokenAmount,
        solAmount,
        newTokenBalance: 0,
        bondingCurveKey: '',
        vTokensInBondingCurve: vTokenReserves * 1e6,
        vSolInBondingCurve: vSolReserves * 1e9,
        marketCapSol,
        timestamp: timestamp * 1000,
      };
    } catch {
      return null;
    }
  }

  async stop(): Promise<void> {
    this.polling = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    logger.info('Pump.fun trade polling stopped');
  }
}
