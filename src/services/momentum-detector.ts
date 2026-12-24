import { logger } from '../utils/logger.js';
import type { TradeEvent, TokenCreationEvent } from '../types/index.js';

interface TokenMomentum {
  mint: string;
  symbol: string;
  trades: TradeEvent[];
  createdAt: number;
  buyPressure: number;
  velocitySOL: number;
  accelerating: boolean;
  uniqueBuyerRate: number;
  consecutiveBuys: number;
  priceMultiplier: number;
  bundledBuys: boolean;
  dipRecovery: boolean;
  tradeVelocity: number;
}

export class MomentumDetector {
  private tokenData = new Map<string, TokenMomentum>();
  private readonly WINDOW_MS = 5 * 60 * 1000;
  private readonly MIN_TRADES_FOR_SIGNAL = 1;

  registerToken(event: TokenCreationEvent): void {
    this.tokenData.set(event.mint, {
      mint: event.mint,
      symbol: event.symbol,
      trades: [],
      createdAt: event.timestamp || Date.now(),
      buyPressure: 0,
      velocitySOL: 0,
      accelerating: false,
      uniqueBuyerRate: 0,
      consecutiveBuys: 0,
      priceMultiplier: 1,
      bundledBuys: false,
      dipRecovery: false,
      tradeVelocity: 0,
    });
  }

  addTrade(trade: TradeEvent): void {
    const data = this.tokenData.get(trade.mint);
    if (!data) return;

    data.trades.push(trade);

    const refTime = trade.timestamp || Date.now();
    const cutoff = refTime - this.WINDOW_MS;
    data.trades = data.trades.filter(t => t.timestamp > cutoff);

    this.updateMetrics(data);
  }

  private updateMetrics(data: TokenMomentum): void {
    const trades = data.trades;
    if (trades.length === 0) return;

    const buys = trades.filter(t => t.txType === 'buy');
    const sells = trades.filter(t => t.txType === 'sell');

    // Buy pressure
    const buyVolume = buys.reduce((s, t) => s + t.solAmount, 0);
    const sellVolume = sells.reduce((s, t) => s + t.solAmount, 0);
    const totalVolume = buyVolume + sellVolume;
    data.buyPressure = totalVolume > 0 ? buyVolume / totalVolume : 0;

    // Velocity (SOL per minute)
    const timeSpanMs = Math.max(1000, trades[trades.length - 1].timestamp - trades[0].timestamp);
    data.velocitySOL = totalVolume / (timeSpanMs / 60_000);

    // Acceleration
    const midpoint = Math.floor(trades.length / 2);
    if (midpoint > 0) {
      const v1 = trades.slice(0, midpoint).reduce((s, t) => s + t.solAmount, 0);
      const v2 = trades.slice(midpoint).reduce((s, t) => s + t.solAmount, 0);
      data.accelerating = v2 > v1 * 1.2;
    }

    // Unique buyer rate
    const uniqueBuyers = new Set(buys.map(t => t.traderPublicKey)).size;
    data.uniqueBuyerRate = uniqueBuyers / (timeSpanMs / 60_000);

    // Consecutive buys streak
    let streak = 0;
    for (let i = trades.length - 1; i >= 0; i--) {
      if (trades[i].txType === 'buy') streak++;
      else break;
    }
    data.consecutiveBuys = streak;

    // Price multiplier
    if (trades.length > 1) {
      const firstMcap = trades[0].marketCapSol;
      const lastMcap = trades[trades.length - 1].marketCapSol;
      data.priceMultiplier = firstMcap > 0 ? lastMcap / firstMcap : 1;
    }

    // Trade velocity (trades per second)
    data.tradeVelocity = trades.length / Math.max(1, timeSpanMs / 1000);

    // Dip & recover detection: price dropped 15%+ then recovered
    data.dipRecovery = this.detectDipRecovery(trades);

    // Bundled buy detection: multiple buys within 2 seconds from different wallets
    data.bundledBuys = this.detectBundledBuys(buys);
  }

  private detectBundledBuys(buys: TradeEvent[]): boolean {
    if (buys.length < 3) return false;

    // Group buys by 2-second windows
    const windows = new Map<number, TradeEvent[]>();
    for (const buy of buys) {
      const windowKey = Math.floor(buy.timestamp / 2000);
      const group = windows.get(windowKey) ?? [];
      group.push(buy);
      windows.set(windowKey, group);
    }

    // If any window has 3+ buys from different wallets, it's bundled
    for (const [, group] of windows) {
      if (group.length >= 3) {
        const uniqueWallets = new Set(group.map(t => t.traderPublicKey)).size;
        if (uniqueWallets >= 3) return true;
      }
    }
    return false;
  }

  private detectDipRecovery(trades: TradeEvent[]): boolean {
    if (trades.length < 5) return false;
    const mcaps = trades.map(t => t.marketCapSol);
    const peak = Math.max(...mcaps.slice(0, -2));
    const trough = Math.min(...mcaps.slice(Math.floor(mcaps.length / 3)));
    const current = mcaps[mcaps.length - 1];
    // Dipped 15%+ from peak, then recovered to within 5% of peak
    return trough < peak * 0.85 && current > peak * 0.95;
  }

  evaluateMomentum(mint: string): {
    score: number;
    shouldBuy: boolean;
    reasons: string[];
  } {
    const data = this.tokenData.get(mint);
    if (!data || data.trades.length < this.MIN_TRADES_FOR_SIGNAL) {
      return { score: 0, shouldBuy: false, reasons: ['Insufficient trade data'] };
    }

    let score = 0;
    const reasons: string[] = [];

    // Bundled buys = red flag (likely insider manipulation)
    if (data.bundledBuys) {
      score -= 25;
      reasons.push('WARN: Bundled buys detected (possible insider)');
    }

    // Buy pressure (0-25 points)
    if (data.buyPressure > 0.85) {
      score += 25;
      reasons.push(`Strong buy pressure: ${(data.buyPressure * 100).toFixed(0)}%`);
    } else if (data.buyPressure > 0.65) {
      score += 15;
      reasons.push(`Good buy pressure: ${(data.buyPressure * 100).toFixed(0)}%`);
    } else if (data.buyPressure > 0.5) {
      score += 5;
    }

    // Volume velocity (0-25 points) — adjusted thresholds for real data
    if (data.velocitySOL > 3) {
      score += 25;
      reasons.push(`High velocity: ${data.velocitySOL.toFixed(1)} SOL/min`);
    } else if (data.velocitySOL > 0.5) {
      score += 15;
      reasons.push(`Moderate velocity: ${data.velocitySOL.toFixed(1)} SOL/min`);
    } else if (data.velocitySOL > 0.1) {
      score += 5;
    }

    // Acceleration (0-20 points)
    if (data.accelerating) {
      score += 20;
      reasons.push('Volume accelerating');
    }

    // Unique buyer rate (0-15 points) — adjusted for real data
    if (data.uniqueBuyerRate > 3) {
      score += 15;
      reasons.push(`High unique buyers: ${data.uniqueBuyerRate.toFixed(1)}/min`);
    } else if (data.uniqueBuyerRate > 1) {
      score += 10;
      reasons.push(`Good unique buyers: ${data.uniqueBuyerRate.toFixed(1)}/min`);
    }

    // Consecutive buys streak (0-15 points) — lower thresholds
    if (data.consecutiveBuys > 7) {
      score += 15;
      reasons.push(`Buy streak: ${data.consecutiveBuys}`);
    } else if (data.consecutiveBuys > 3) {
      score += 10;
      reasons.push(`Buy streak: ${data.consecutiveBuys}`);
    }

    // Dip & recovery: strong organic support signal
    if (data.dipRecovery) {
      score += 15;
      reasons.push('Dip recovered — organic support');
    }

    // High trade velocity: viral interest
    if (data.tradeVelocity > 0.5) {
      score += 10;
      reasons.push(`High trade velocity: ${data.tradeVelocity.toFixed(1)}/s`);
    } else if (data.tradeVelocity > 0.2) {
      score += 5;
    }

    // Don't chase pumps — SPCX was 3x when we bought and crashed immediately
    if (data.priceMultiplier > 3) {
      score -= 30;
      reasons.push(`Already ${data.priceMultiplier.toFixed(1)}x — late entry, high rug risk`);
    } else if (data.priceMultiplier > 2) {
      score -= 10;
      reasons.push(`Price up ${data.priceMultiplier.toFixed(1)}x — elevated entry`);
    } else if (data.priceMultiplier > 1.3) {
      score += 10;
      reasons.push(`Price up ${data.priceMultiplier.toFixed(1)}x — healthy growth`);
    }

    // Sustained volume (not just one spike) — require activity spread over time
    if (data.trades.length >= 3) {
      const timeRange = data.trades[data.trades.length - 1].timestamp - data.trades[0].timestamp;
      if (timeRange < 3000 && data.trades.length > 5) {
        score -= 15;
        reasons.push('All trades in <3s burst — likely coordinated');
      }
    }

    score = Math.max(0, Math.min(100, score));
    const shouldBuy = score >= 55;

    return { score, shouldBuy, reasons };
  }

  getTokenData(mint: string): TokenMomentum | undefined {
    return this.tokenData.get(mint);
  }

  removeToken(mint: string): void {
    this.tokenData.delete(mint);
  }

  getActiveTokenCount(): number {
    return this.tokenData.size;
  }
}
