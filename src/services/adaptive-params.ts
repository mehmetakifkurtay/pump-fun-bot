import { logger } from '../utils/logger.js';

interface TradeRecord {
  mint: string;
  symbol: string;
  profitSOL: number;
  multiplier: number;
  holdTimeMs: number;
  confidence: number;
  timestamp: number;
}

export class AdaptiveParams {
  private history: TradeRecord[] = [];
  private readonly MAX_HISTORY = 50;
  private readonly LOOKBACK_MS = 2 * 60 * 60 * 1000; // 2 hours

  // Base parameters
  private baseBuyThreshold = 40;
  private baseFullBuyThreshold = 55;

  // Current adjusted parameters
  private _buyThreshold = 40;
  private _fullBuyThreshold = 55;
  private _positionSizeMultiplier = 1.0;
  private _scalpTake1 = 1.3;
  private _scalpTake2 = 1.7;
  private _marketCooldownUntil = 0;

  get buyThreshold(): number { return this._buyThreshold; }
  get fullBuyThreshold(): number { return this._fullBuyThreshold; }
  get positionSizeMultiplier(): number { return this._positionSizeMultiplier; }
  get scalpTake1(): number { return this._scalpTake1; }
  get scalpTake2(): number { return this._scalpTake2; }
  get isMarketCooldown(): boolean { return Date.now() < this._marketCooldownUntil; }
  get cooldownRemainingMs(): number { return Math.max(0, this._marketCooldownUntil - Date.now()); }

  recordTrade(record: TradeRecord): void {
    this.history.push(record);
    if (this.history.length > this.MAX_HISTORY) {
      this.history.shift();
    }
    this.recalculate();
  }

  private getRecentTrades(): TradeRecord[] {
    const cutoff = Date.now() - this.LOOKBACK_MS;
    return this.history.filter(t => t.timestamp > cutoff);
  }

  private recalculate(): void {
    const recent = this.getRecentTrades();
    if (recent.length < 3) return; // Need minimum data

    const wins = recent.filter(t => t.profitSOL > 0);
    const losses = recent.filter(t => t.profitSOL <= 0);
    const winRate = wins.length / recent.length;
    const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.profitSOL, 0) / wins.length : 0;
    const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((s, t) => s + t.profitSOL, 0) / losses.length) : 0;

    // Win rate based threshold adjustment
    if (winRate > 0.6) {
      // Winning streak — be more aggressive
      this._buyThreshold = Math.max(35, this.baseBuyThreshold - 5);
      this._fullBuyThreshold = Math.max(50, this.baseFullBuyThreshold - 5);
      this._positionSizeMultiplier = Math.min(1.5, 1.0 + (winRate - 0.5));
    } else if (winRate < 0.3) {
      // Losing streak — be more conservative
      this._buyThreshold = Math.min(60, this.baseBuyThreshold + 10);
      this._fullBuyThreshold = Math.min(75, this.baseFullBuyThreshold + 10);
      this._positionSizeMultiplier = Math.max(0.5, 1.0 - (0.5 - winRate));
    } else {
      // Normal — reset to base
      this._buyThreshold = this.baseBuyThreshold;
      this._fullBuyThreshold = this.baseFullBuyThreshold;
      this._positionSizeMultiplier = 1.0;
    }

    // Scalp threshold adjustment based on avg profit
    if (avgWin > 0.02) {
      // Tokens moving well — let winners ride more
      this._scalpTake1 = 1.4;
      this._scalpTake2 = 2.0;
    } else if (avgWin < 0.005 && winRate < 0.5) {
      // Small gains — take profits faster
      this._scalpTake1 = 1.2;
      this._scalpTake2 = 1.5;
    } else {
      this._scalpTake1 = 1.3;
      this._scalpTake2 = 1.7;
    }

    // Market cooldown: if last 5 trades all losses, pause for 3 minutes
    if (recent.length >= 5) {
      const last5 = recent.slice(-5);
      const all5Losses = last5.every(t => t.profitSOL <= 0);
      if (all5Losses && !this.isMarketCooldown) {
        this._marketCooldownUntil = Date.now() + 3 * 60 * 1000;
        logger.warn({ losses: 5 }, 'MARKET COOLDOWN — 5 consecutive losses, pausing 3 min');
      }
    }

    logger.info({
      recentTrades: recent.length,
      winRate: `${(winRate * 100).toFixed(0)}%`,
      avgWin: avgWin.toFixed(4),
      avgLoss: avgLoss.toFixed(4),
      buyThreshold: this._buyThreshold,
      fullBuyThreshold: this._fullBuyThreshold,
      posMultiplier: this._positionSizeMultiplier.toFixed(2),
      scalpTake1: this._scalpTake1,
      scalpTake2: this._scalpTake2,
      cooldown: this.isMarketCooldown,
    }, 'Adaptive params updated');
  }

  getStats(): {
    totalTrades: number;
    recentTrades: number;
    winRate: number;
    avgProfitSOL: number;
  } {
    const recent = this.getRecentTrades();
    const wins = recent.filter(t => t.profitSOL > 0);
    return {
      totalTrades: this.history.length,
      recentTrades: recent.length,
      winRate: recent.length > 0 ? wins.length / recent.length : 0,
      avgProfitSOL: recent.length > 0 ? recent.reduce((s, t) => s + t.profitSOL, 0) / recent.length : 0,
    };
  }
}
