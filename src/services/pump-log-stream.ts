import { Connection, PublicKey } from '@solana/web3.js';
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { logger } from '../utils/logger.js';
import { rpcManager } from './rpc-manager.js';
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
  private polling = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastSignature: string | null = null;
  public tradeCount = 0;
  private pollIntervalMs: number;
  private basePollInterval: number;
  private consecutiveErrors = 0;
  private pendingTxFetches = 0;
  private maxConcurrentFetches: number;

  constructor(pollIntervalMs?: number) {
    super();
    const info = rpcManager.getEndpointInfo();
    const isPremium = rpcManager.hasPremiumRpc();

    // Conservative intervals — cloud proxy has its own rate limits
    this.basePollInterval = pollIntervalMs ?? (isPremium ? 3000 : 6000);
    this.pollIntervalMs = this.basePollInterval;
    this.maxConcurrentFetches = isPremium ? 3 : 1;

    logger.info({
      endpoint: info.name,
      interval: this.pollIntervalMs,
      premium: isPremium,
      rateLimit: info.rateLimit,
    }, 'Trade stream configured');
  }

  async start(): Promise<void> {
    logger.info({ interval: this.pollIntervalMs }, 'Starting Pump.fun trade polling');
    this.polling = true;
    this.poll();
  }

  private async poll(): Promise<void> {
    if (!this.polling) return;

    try {
      const conn = rpcManager.getConnection();
      const fetchLimit = rpcManager.hasPremiumRpc() ? 15 : 8;
      const opts: any = { limit: fetchLimit };
      if (this.lastSignature) {
        opts.until = this.lastSignature;
      }

      const sigs = await conn.getSignaturesForAddress(PUMP_FUN_PROGRAM, opts);

      if (sigs.length > 0) {
        if (!this.lastSignature) {
          this.lastSignature = sigs[0].signature;
          logger.info({ count: sigs.length }, 'Initial RPC sync — skipping old signatures');
        } else {
          // Process in chronological order, with concurrency control
          const toProcess = sigs.reverse().filter(s => !s.err);
          await this.processBatch(toProcess.map(s => s.signature), conn);
          this.lastSignature = sigs[sigs.length - 1]?.signature ?? this.lastSignature;
        }
      }

      this.consecutiveErrors = 0;
      // Gradually return to base interval after success
      if (this.pollIntervalMs > this.basePollInterval) {
        this.pollIntervalMs = Math.max(this.basePollInterval, Math.floor(this.pollIntervalMs * 0.7));
      }
    } catch (err: any) {
      this.consecutiveErrors++;
      const msg = err?.message ?? '';
      if (msg.includes('429')) {
        this.pollIntervalMs = Math.min(this.pollIntervalMs * 2, 30000);
        logger.warn({ interval: this.pollIntervalMs, errors: this.consecutiveErrors }, 'RPC rate limited, backing off');
      } else {
        this.pollIntervalMs = Math.min(this.pollIntervalMs * 1.5, 15000);
        logger.error({ err: msg, interval: this.pollIntervalMs }, 'RPC poll error');
      }
    }

    if (this.polling) {
      this.pollTimer = setTimeout(() => this.poll(), this.pollIntervalMs);
    }
  }

  private async processBatch(signatures: string[], conn: Connection): Promise<void> {
    // Process transactions with controlled concurrency to avoid 429s
    const chunks: string[][] = [];
    for (let i = 0; i < signatures.length; i += this.maxConcurrentFetches) {
      chunks.push(signatures.slice(i, i + this.maxConcurrentFetches));
    }

    for (const chunk of chunks) {
      const results = await Promise.allSettled(
        chunk.map(sig => this.processTransaction(sig, conn))
      );
      // Delay between chunks to stay under proxy rate limit
      if (chunks.length > 1) {
        await new Promise(r => setTimeout(r, 500));
      }
    }
  }

  private async processTransaction(signature: string, conn: Connection): Promise<void> {
    const tx = await conn.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 1,
    });
    if (!tx?.meta?.logMessages) return;

    for (const line of tx.meta.logMessages) {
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
        // not a trade event
      }
    }
  }

  private parseTradeEvent(buf: Buffer, signature: string): TradeEvent | null {
    try {
      let offset = 8; // skip discriminator

      const mint = new PublicKey(buf.subarray(offset, offset + 32)).toBase58();
      offset += 32;

      const solAmount = Number(buf.readBigUInt64LE(offset)) / 1e9;
      offset += 8;

      const tokenAmount = Number(buf.readBigUInt64LE(offset)) / 1e6;
      offset += 8;

      const isBuy = buf[offset] === 1;
      offset += 1;

      const user = new PublicKey(buf.subarray(offset, offset + 32)).toBase58();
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

  getMode(): string {
    const info = rpcManager.getEndpointInfo();
    return `${info.name}-poll`;
  }

  async stop(): Promise<void> {
    this.polling = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    logger.info('Pump.fun trade stream stopped');
  }
}
