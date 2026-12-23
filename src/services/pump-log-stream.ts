import { Connection, PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';
import { HttpsProxyAgent } from 'https-proxy-agent';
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
  private wsConn: WebSocket | null = null;
  private mode: 'helius-ws' | 'polling' = 'polling';
  public tradeCount = 0;
  private pollIntervalMs: number;
  private basePollInterval: number;
  private consecutiveErrors = 0;

  constructor(pollIntervalMs?: number) {
    super();
    const info = rpcManager.getEndpointInfo();

    // Helius enhanced WS: much faster, no polling needed
    if (rpcManager.hasHelius()) {
      this.mode = 'helius-ws';
      this.pollIntervalMs = 0;
      this.basePollInterval = 0;
      logger.info({ endpoint: info.name }, 'Will use Helius Enhanced WebSocket for trades');
    } else {
      this.mode = 'polling';
      // Scale poll interval by rate limit
      this.basePollInterval = pollIntervalMs ?? Math.max(2000, Math.ceil(1000 / Math.max(1, info.rateLimit / 3)));
      this.pollIntervalMs = this.basePollInterval;
      logger.info({ endpoint: info.name, interval: this.pollIntervalMs }, 'Will use RPC polling for trades');
    }
  }

  async start(): Promise<void> {
    if (this.mode === 'helius-ws') {
      await this.startHeliusWs();
    } else {
      this.startPolling();
    }
  }

  // ─── Helius Enhanced WebSocket ────────────────────────────────
  private async startHeliusWs(): Promise<void> {
    const info = rpcManager.getEndpointInfo();
    const wsUrl = info.wsUrl;

    logger.info({ wsUrl: wsUrl.replace(/api-key=[^&]+/, 'api-key=***') }, 'Connecting Helius Enhanced WebSocket...');

    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
    const wsOpts: WebSocket.ClientOptions = {
      ca: process.env.NODE_EXTRA_CA_CERTS
        ? readFileSync(process.env.NODE_EXTRA_CA_CERTS)
        : undefined,
    };
    if (proxyUrl) {
      wsOpts.agent = new HttpsProxyAgent(proxyUrl, { ca: wsOpts.ca });
    }

    this.wsConn = new WebSocket(wsUrl, wsOpts);

    this.wsConn.on('open', () => {
      logger.info('Helius WebSocket connected');
      this.consecutiveErrors = 0;

      // Subscribe to Pump.fun program logs
      this.wsConn!.send(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'logsSubscribe',
        params: [
          { mentions: [PUMP_FUN_PROGRAM.toBase58()] },
          { commitment: 'confirmed' },
        ],
      }));
    });

    this.wsConn.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.method === 'logsNotification') {
          this.handleLogNotification(msg.params);
        }
      } catch {
        // ignore parse errors
      }
    });

    this.wsConn.on('error', (err) => {
      logger.error({ err: (err as Error).message }, 'Helius WS error');
      this.consecutiveErrors++;
    });

    this.wsConn.on('close', () => {
      logger.warn('Helius WS closed, falling back to polling');
      this.mode = 'polling';
      this.basePollInterval = 2000;
      this.pollIntervalMs = 2000;
      this.startPolling();
      // Try to reconnect WS after 10s
      setTimeout(() => {
        if (this.mode === 'polling') {
          this.mode = 'helius-ws';
          this.polling = false;
          this.startHeliusWs().catch(() => {});
        }
      }, 10_000);
    });
  }

  private handleLogNotification(params: any): void {
    const result = params?.result;
    if (!result?.value?.logs || result?.value?.err) return;

    const signature = result.value.signature;
    const logs: string[] = result.value.logs;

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
        // not a trade event
      }
    }
  }

  // ─── HTTP Polling (fallback) ──────────────────────────────────
  private startPolling(): void {
    logger.info({ interval: this.pollIntervalMs }, 'Starting Pump.fun trade polling');
    this.polling = true;
    this.poll();
  }

  private async poll(): Promise<void> {
    if (!this.polling) return;

    try {
      const conn = rpcManager.getConnection();
      const opts: any = { limit: 15 };
      if (this.lastSignature) {
        opts.until = this.lastSignature;
      }

      const sigs = await conn.getSignaturesForAddress(PUMP_FUN_PROGRAM, opts);

      if (sigs.length > 0) {
        if (!this.lastSignature) {
          this.lastSignature = sigs[0].signature;
          logger.info({ count: sigs.length }, 'Initial RPC sync — skipping old signatures');
        } else {
          // Process in chronological order (oldest first)
          for (const sig of sigs.reverse()) {
            if (sig.err) continue;
            try {
              await this.processTransaction(sig.signature, conn);
            } catch {
              // skip
            }
          }
          this.lastSignature = sigs[sigs.length - 1]?.signature ?? this.lastSignature;
        }
      }

      this.consecutiveErrors = 0;
      // Gradually return to base interval after success
      if (this.pollIntervalMs > this.basePollInterval) {
        this.pollIntervalMs = Math.max(this.basePollInterval, this.pollIntervalMs * 0.8);
      }
    } catch (err: any) {
      this.consecutiveErrors++;
      const msg = err?.message ?? '';
      if (msg.includes('429')) {
        this.pollIntervalMs = Math.min(this.pollIntervalMs * 2, 30000);
        logger.warn({ interval: this.pollIntervalMs }, 'RPC rate limited, backing off');
      } else {
        this.pollIntervalMs = Math.min(this.pollIntervalMs * 1.5, 15000);
        logger.error({ err: msg, interval: this.pollIntervalMs }, 'RPC poll error');
      }
    }

    if (this.polling) {
      this.pollTimer = setTimeout(() => this.poll(), this.pollIntervalMs);
    }
  }

  private async processTransaction(signature: string, conn: Connection): Promise<void> {
    const tx = await conn.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 0,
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

  // ─── Trade Event Parser ───────────────────────────────────────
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
    return this.mode;
  }

  async stop(): Promise<void> {
    this.polling = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wsConn) {
      this.wsConn.close();
      this.wsConn = null;
    }
    logger.info('Pump.fun trade stream stopped');
  }
}
