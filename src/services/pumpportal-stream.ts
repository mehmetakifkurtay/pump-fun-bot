import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import type { TokenCreationEvent, TradeEvent } from '../types/index.js';

export class PumpPortalStream extends EventEmitter {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private reconnectDelay = 1000;
  private pingInterval: NodeJS.Timeout | null = null;
  private subscribedTokens = new Set<string>();
  public rawMessageCount = 0;

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      logger.info('Connecting to PumpPortal WebSocket...');

      const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
      const wsOpts: WebSocket.ClientOptions = {
        ca: process.env.NODE_EXTRA_CA_CERTS
          ? require('fs').readFileSync(process.env.NODE_EXTRA_CA_CERTS)
          : undefined,
      };
      if (proxyUrl) {
        wsOpts.agent = new HttpsProxyAgent(proxyUrl, {
          ca: wsOpts.ca,
        });
      }
      this.ws = new WebSocket(config.pumpPortal.wsUrl, wsOpts);

      this.ws.on('open', () => {
        logger.info('PumpPortal WebSocket connected');
        this.reconnectAttempts = 0;
        this.startPing();
        this.subscribeToNewTokens();
        resolve();
      });

      this.ws.on('message', (data: Buffer) => {
        try {
          this.rawMessageCount++;
          const msg = JSON.parse(data.toString());
          if (msg.txType !== 'create' && msg.txType !== 'buy' && msg.txType !== 'sell') {
            logger.info({ type: msg.txType, keys: Object.keys(msg).join(','), raw: JSON.stringify(msg).slice(0, 400) }, 'Non-trade WS message');
          }
          this.handleMessage(msg);
        } catch (err) {
          logger.error({ err, raw: data.toString().slice(0, 200) }, 'Failed to parse WS message');
        }
      });

      this.ws.on('close', (code, reason) => {
        logger.warn({ code, reason: reason.toString() }, 'PumpPortal WebSocket closed');
        this.stopPing();
        this.scheduleReconnect();
      });

      this.ws.on('error', (err) => {
        logger.error({ err }, 'PumpPortal WebSocket error');
        if (this.reconnectAttempts === 0) reject(err);
      });
    });
  }

  private subscribeToNewTokens(): void {
    this.send({
      method: 'subscribeNewToken',
    });
    logger.info('Subscribed to new token creations');
  }

  subscribeToTokenTrades(mint: string): void {
    if (this.subscribedTokens.has(mint)) return;
    this.send({
      method: 'subscribeTokenTrade',
      keys: [mint],
    });
    this.subscribedTokens.add(mint);
    logger.info({ mint }, 'Subscribed to token trades');
  }

  unsubscribeFromTokenTrades(mint: string): void {
    if (!this.subscribedTokens.has(mint)) return;
    this.send({
      method: 'unsubscribeTokenTrade',
      keys: [mint],
    });
    this.subscribedTokens.delete(mint);
  }

  private handleMessage(msg: any): void {
    if (msg.txType === 'create') {
      const event: TokenCreationEvent = {
        signature: msg.signature ?? '',
        mint: msg.mint ?? '',
        name: msg.name ?? '',
        symbol: msg.symbol ?? '',
        uri: msg.uri ?? '',
        creator: msg.traderPublicKey ?? '',
        timestamp: Date.now(),
        initialBuySOL: msg.solAmount ? Number(msg.solAmount) : undefined,
        bondingCurveAddress: msg.bondingCurveKey ?? '',
      };
      this.emit('tokenCreated', event);
    } else if (msg.txType === 'buy' || msg.txType === 'sell') {
      const event: TradeEvent = {
        signature: msg.signature ?? '',
        mint: msg.mint ?? '',
        traderPublicKey: msg.traderPublicKey ?? '',
        txType: msg.txType,
        tokenAmount: Number(msg.tokenAmount ?? 0),
        solAmount: Number(msg.solAmount ?? 0),
        newTokenBalance: Number(msg.newTokenBalance ?? 0),
        bondingCurveKey: msg.bondingCurveKey ?? '',
        vTokensInBondingCurve: Number(msg.vTokensInBondingCurve ?? 0),
        vSolInBondingCurve: Number(msg.vSolInBondingCurve ?? 0),
        marketCapSol: Number(msg.marketCapSol ?? 0),
        timestamp: Date.now(),
      };
      this.emit('trade', event);
    }
  }

  private send(payload: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private startPing(): void {
    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.ping();
      }
    }, 30_000);
  }

  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      logger.error('Max reconnect attempts reached, giving up');
      this.emit('fatal', new Error('Max reconnect attempts'));
      return;
    }
    const delay = this.reconnectDelay * Math.pow(2, this.reconnectAttempts);
    this.reconnectAttempts++;
    logger.info({ attempt: this.reconnectAttempts, delay }, 'Scheduling reconnect');
    setTimeout(() => this.connect().catch(() => {}), delay);
  }

  disconnect(): void {
    this.stopPing();
    this.ws?.close();
    this.ws = null;
  }
}
