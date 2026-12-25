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

const PUMP_PROGRAM_ID = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');

interface WatchedToken {
  mint: string;
  bondingCurvePDA: PublicKey;
  lastSignature: string | null;
  initialized: boolean;
}

export class PumpLogStream extends EventEmitter {
  private polling = false;
  private pollTimer: NodeJS.Timeout | null = null;
  public tradeCount = 0;
  private pollIntervalMs: number;
  private basePollInterval: number;
  private consecutiveErrors = 0;
  private watchedTokens = new Map<string, WatchedToken>();
  private pollQueue: string[] = [];
  private currentPollIndex = 0;
  private urgentMints = new Set<string>();

  constructor(pollIntervalMs?: number) {
    super();
    const info = rpcManager.getEndpointInfo();
    const isPremium = rpcManager.hasPremiumRpc();

    this.basePollInterval = pollIntervalMs ?? (isPremium ? 2000 : 5000);
    this.pollIntervalMs = this.basePollInterval;

    logger.info({
      endpoint: info.name,
      interval: this.pollIntervalMs,
      premium: isPremium,
      rateLimit: info.rateLimit,
    }, 'Trade stream configured');
  }

  watchToken(mint: string): void {
    if (this.watchedTokens.has(mint)) return;

    const [bondingCurvePDA] = PublicKey.findProgramAddressSync(
      [Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()],
      PUMP_PROGRAM_ID,
    );

    this.watchedTokens.set(mint, {
      mint,
      bondingCurvePDA,
      lastSignature: null,
      initialized: false,
    });
    this.rebuildQueue();
  }

  unwatchToken(mint: string): void {
    this.watchedTokens.delete(mint);
    this.urgentMints.delete(mint);
    this.rebuildQueue();
  }

  setUrgent(mint: string, urgent: boolean): void {
    if (urgent) this.urgentMints.add(mint);
    else this.urgentMints.delete(mint);
  }

  private rebuildQueue(): void {
    this.pollQueue = [...this.watchedTokens.keys()];
    if (this.currentPollIndex >= this.pollQueue.length) {
      this.currentPollIndex = 0;
    }
  }

  async start(): Promise<void> {
    logger.info({ interval: this.pollIntervalMs }, 'Starting per-token trade polling');
    this.polling = true;
    this.poll();
  }

  private async poll(): Promise<void> {
    if (!this.polling) return;

    if (this.pollQueue.length === 0) {
      if (this.polling) {
        this.pollTimer = setTimeout(() => this.poll(), this.pollIntervalMs);
      }
      return;
    }

    // Poll up to N tokens per cycle — urgent tokens first
    const isPremium = rpcManager.hasPremiumRpc();
    const tokensPerCycle = isPremium ? 5 : 2;
    const tokensToPoll: WatchedToken[] = [];

    // Always poll urgent tokens first (open positions)
    for (const urgentMint of this.urgentMints) {
      const watched = this.watchedTokens.get(urgentMint);
      if (watched) tokensToPoll.push(watched);
    }

    // Fill remaining slots with round-robin
    const remaining = tokensPerCycle - tokensToPoll.length;
    for (let i = 0; i < Math.min(remaining, this.pollQueue.length); i++) {
      const mint = this.pollQueue[this.currentPollIndex];
      if (!this.urgentMints.has(mint)) {
        const watched = this.watchedTokens.get(mint);
        if (watched) tokensToPoll.push(watched);
      }
      this.currentPollIndex = (this.currentPollIndex + 1) % this.pollQueue.length;
    }

    try {
      await Promise.allSettled(
        tokensToPoll.map(w => this.pollToken(w))
      );
      this.consecutiveErrors = 0;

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
        logger.debug({ err: msg, interval: this.pollIntervalMs }, 'RPC poll error');
      }
    }

    if (this.polling) {
      const interval = this.urgentMints.size > 0
        ? Math.min(1000, this.pollIntervalMs)
        : this.pollIntervalMs;
      this.pollTimer = setTimeout(() => this.poll(), interval);
    }
  }

  private async pollToken(watched: WatchedToken): Promise<void> {
    const conn = rpcManager.getConnection();
    const opts: any = { limit: 10 };
    if (watched.lastSignature) {
      opts.until = watched.lastSignature;
    }

    const sigs = await conn.getSignaturesForAddress(watched.bondingCurvePDA, opts);

    if (sigs.length === 0) return;

    if (!watched.initialized) {
      watched.lastSignature = sigs[0].signature;
      watched.initialized = true;
      // Process recent transactions immediately on first poll (don't skip)
      if (sigs.length > 1) {
        const recentSigs = sigs.slice(1, 4).reverse().filter(s => !s.err);
        for (const sig of recentSigs) {
          try {
            await this.processTransaction(sig.signature, conn);
          } catch { /* skip */ }
        }
      }
      return;
    }

    const toProcess = sigs.reverse().filter(s => !s.err);

    for (const sig of toProcess) {
      try {
        await this.processTransaction(sig.signature, conn);
      } catch {
        // skip individual tx errors
      }
    }

    if (sigs.length > 0) {
      watched.lastSignature = sigs[0].signature;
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
