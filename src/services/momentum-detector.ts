import { logger } from '../utils/logger.js';
import type { TradeEvent, TokenCreationEvent } from '../types/index.js';

interface TokenMomentum {
  mint: string;
  symbol: string;
  trades: TradeEvent[];
  createdAt: number;
  buyPressure: number;      // buy volume / total volume
  velocitySOL: number;      // SOL volume per minute
  accelerating: boolean;    // is velocity increasing?
  uniqueBuyerRate: number;  // unique buyers per minute
  consecutiveBuys: number;  // current streak of buys
  priceMultiplier: number;  // current price / initial price
}

export class MomentumDetector {
  private tokenData = new Map<string, TokenMomentum>();
  private readonly WINDOW_MS = 5 * 60 * 1000; // 5-minute analysis window
  private readonly MIN_TRADES_FOR_SIGNAL = 5;

  registerToken(event: TokenCreationEvent): void {
    this.tokenData.set(event.mint, {
      mint: event.mint,
      symbol: event.symbol,
      trades: [],
      createdAt: Date.now(),
      buyPressure: 0,
      velocitySOL: 0,
      accelerating: false,
      uniqueBuyerRate: 0,
      consecutiveBuys: 0,
      priceMultiplier: 1,
    });
  }

  addTrade(trade: TradeEvent): void {
    const data = this.tokenData.get(trade.mint);
    if (!data) return;

    data.trades.push(trade);

    // Keep only recent trades within window (use latest trade's time as reference)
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

    // Acceleration: compare first-half vs second-half velocity
    const midpoint = Math.floor(trades.length / 2);
    if (midpoint > 0) {
      const firstHalf = trades.slice(0, midpoint);
      const secondHalf = trades.slice(midpoint);
      const v1 = firstHalf.reduce((s, t) => s + t.solAmount, 0);
      const v2 = secondHalf.reduce((s, t) => s + t.solAmount, 0);
      data.accelerating = v2 > v1 * 1.2; // 20% increase threshold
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
  }

  evaluateMomentum(mint: string): {
    score: number;         // 0-100
    shouldBuy: boolean;
    reasons: string[];
  } {
    const data = this.tokenData.get(mint);
    if (!data || data.trades.length < this.MIN_TRADES_FOR_SIGNAL) {
      return { score: 0, shouldBuy: false, reasons: ['Insufficient trade data'] };
    }

    let score = 0;
    const reasons: string[] = [];

    // Buy pressure (0-25 points)
    if (data.buyPressure > 0.8) {
      score += 25;
      reasons.push(`Strong buy pressure: ${(data.buyPressure * 100).toFixed(0)}%`);
    } else if (data.buyPressure > 0.6) {
      score += 15;
      reasons.push(`Good buy pressure: ${(data.buyPressure * 100).toFixed(0)}%`);
    }

    // Volume velocity (0-25 points)
    if (data.velocitySOL > 5) {
      score += 25;
      reasons.push(`High velocity: ${data.velocitySOL.toFixed(1)} SOL/min`);
    } else if (data.velocitySOL > 1) {
      score += 15;
      reasons.push(`Moderate velocity: ${data.velocitySOL.toFixed(1)} SOL/min`);
    }

    // Acceleration (0-20 points)
    if (data.accelerating) {
      score += 20;
      reasons.push('Volume accelerating');
    }

    // Unique buyer rate (0-15 points)
    if (data.uniqueBuyerRate > 5) {
      score += 15;
      reasons.push(`High unique buyer rate: ${data.uniqueBuyerRate.toFixed(1)}/min`);
    } else if (data.uniqueBuyerRate > 2) {
      score += 10;
      reasons.push(`Good unique buyer rate: ${data.uniqueBuyerRate.toFixed(1)}/min`);
    }

    // Consecutive buys streak (0-15 points)
    if (data.consecutiveBuys > 10) {
      score += 15;
      reasons.push(`Buy streak: ${data.consecutiveBuys}`);
    } else if (data.consecutiveBuys > 5) {
      score += 10;
      reasons.push(`Buy streak: ${data.consecutiveBuys}`);
    }

    // Don't chase pumps already 3x+
    if (data.priceMultiplier > 3) {
      score -= 20;
      reasons.push(`Already ${data.priceMultiplier.toFixed(1)}x - risky entry`);
    }

    score = Math.max(0, Math.min(100, score));
    const shouldBuy = score >= 60;

    return { score, shouldBuy, reasons };
  }

  removeToken(mint: string): void {
    this.tokenData.delete(mint);
  }

  getActiveTokenCount(): number {
    return this.tokenData.size;
  }
}
