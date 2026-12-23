import { logger } from '../utils/logger.js';
import type { TradeEvent, TokenCreationEvent } from '../types/index.js';

interface TokenState {
  creator: string;
  trades: TradeEvent[];
  creatorBuyVolSOL: number;
  creatorSellVolSOL: number;
  totalBuyVolSOL: number;
  totalSellVolSOL: number;
  peakMarketCapSOL: number;
  lastMarketCapSOL: number;
  createdAt: number;
  rugDetected: boolean;
}

export interface RugAlert {
  mint: string;
  type: 'dev_dump' | 'liquidity_drain' | 'massive_sell' | 'price_crash';
  severity: 'warning' | 'critical';
  details: string;
}

export class RugDetector {
  private tokens = new Map<string, TokenState>();
  private alertCallbacks: Array<(alert: RugAlert) => void> = [];

  onAlert(cb: (alert: RugAlert) => void): void {
    this.alertCallbacks.push(cb);
  }

  private emitAlert(alert: RugAlert): void {
    for (const cb of this.alertCallbacks) cb(alert);
  }

  registerToken(event: TokenCreationEvent): void {
    this.tokens.set(event.mint, {
      creator: event.creator,
      trades: [],
      creatorBuyVolSOL: event.initialBuySOL ?? 0,
      creatorSellVolSOL: 0,
      totalBuyVolSOL: event.initialBuySOL ?? 0,
      totalSellVolSOL: 0,
      peakMarketCapSOL: 0,
      lastMarketCapSOL: 0,
      createdAt: event.timestamp || Date.now(),
      rugDetected: false,
    });
  }

  processTrade(trade: TradeEvent): RugAlert | null {
    const state = this.tokens.get(trade.mint);
    if (!state || state.rugDetected) return null;

    state.trades.push(trade);
    if (state.trades.length > 200) state.trades.shift();

    state.lastMarketCapSOL = trade.marketCapSol;
    if (trade.marketCapSol > state.peakMarketCapSOL) {
      state.peakMarketCapSOL = trade.marketCapSol;
    }

    if (trade.txType === 'buy') {
      state.totalBuyVolSOL += trade.solAmount;
      if (trade.traderPublicKey === state.creator) {
        state.creatorBuyVolSOL += trade.solAmount;
      }
    } else {
      state.totalSellVolSOL += trade.solAmount;
      if (trade.traderPublicKey === state.creator) {
        state.creatorSellVolSOL += trade.solAmount;
      }
    }

    // Check rug patterns
    const alert = this.checkRug(trade, state);
    if (alert) {
      state.rugDetected = true;
      this.emitAlert(alert);
      logger.warn(alert, 'RUG DETECTED');
    }
    return alert;
  }

  private checkRug(trade: TradeEvent, state: TokenState): RugAlert | null {
    // 1) Dev dump: creator sells > 80% of their buy volume
    if (
      trade.traderPublicKey === state.creator &&
      trade.txType === 'sell' &&
      state.creatorBuyVolSOL > 0 &&
      state.creatorSellVolSOL > state.creatorBuyVolSOL * 0.8
    ) {
      return {
        mint: trade.mint,
        type: 'dev_dump',
        severity: 'critical',
        details: `Creator dumped ${state.creatorSellVolSOL.toFixed(3)} SOL (bought ${state.creatorBuyVolSOL.toFixed(3)} SOL)`,
      };
    }

    // 2) Massive single sell: one sell > 30% of total buy volume
    if (
      trade.txType === 'sell' &&
      state.totalBuyVolSOL > 0.5 &&
      trade.solAmount > state.totalBuyVolSOL * 0.3
    ) {
      return {
        mint: trade.mint,
        type: 'massive_sell',
        severity: 'critical',
        details: `Massive sell: ${trade.solAmount.toFixed(3)} SOL (${((trade.solAmount / state.totalBuyVolSOL) * 100).toFixed(0)}% of total buy vol)`,
      };
    }

    // 3) Price crash: dropped > 60% from peak in short time
    if (
      state.peakMarketCapSOL > 2 &&
      state.lastMarketCapSOL < state.peakMarketCapSOL * 0.4
    ) {
      return {
        mint: trade.mint,
        type: 'price_crash',
        severity: 'critical',
        details: `Price crashed ${((1 - state.lastMarketCapSOL / state.peakMarketCapSOL) * 100).toFixed(0)}% from peak (${state.peakMarketCapSOL.toFixed(2)} → ${state.lastMarketCapSOL.toFixed(2)} SOL)`,
      };
    }

    // 4) Liquidity drain: sell volume > 70% of buy volume in last 20 trades
    const recent = state.trades.slice(-20);
    if (recent.length >= 10) {
      const recentBuys = recent.filter(t => t.txType === 'buy').reduce((s, t) => s + t.solAmount, 0);
      const recentSells = recent.filter(t => t.txType === 'sell').reduce((s, t) => s + t.solAmount, 0);
      if (recentBuys > 0 && recentSells > recentBuys * 2.5) {
        return {
          mint: trade.mint,
          type: 'liquidity_drain',
          severity: 'warning',
          details: `Sell pressure 2.5x higher than buys in last ${recent.length} trades`,
        };
      }
    }

    return null;
  }

  isRugDetected(mint: string): boolean {
    return this.tokens.get(mint)?.rugDetected ?? false;
  }

  removeToken(mint: string): void {
    this.tokens.delete(mint);
  }
}
