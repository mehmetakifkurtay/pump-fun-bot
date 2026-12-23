import { logger } from '../utils/logger.js';
import { config } from '../config/index.js';
import { MomentumDetector } from '../services/momentum-detector.js';
import { RugDetector } from '../services/rug-detector.js';
import type { BacktestDataset, RecordedEvent } from './data-loader.js';
import type { TokenCreationEvent, TradeEvent } from '../types/index.js';

export interface BacktestConfig {
  maxBuyAmountSOL: number;
  targetProfitMultiplier: number;
  stopLossPercentage: number;
  maxPositions: number;
  minSafetyScore: number;
  timeoutMs: number;
  partialProfitMultiplier: number;
  trailingStopActivation: number;
  trailingStopPercentage: number;
}

interface SimulatedPosition {
  id: string;
  mint: string;
  symbol: string;
  entryMarketCapSOL: number;
  solInvested: number;
  currentMarketCapSOL: number;
  profitMultiplier: number;
  entryTimestamp: number;
  exitTimestamp?: number;
  exitReason?: string;
  peakMultiplier: number;
  partialSold: boolean;
  partialProfitSOL: number;
}

export interface BacktestResult {
  config: BacktestConfig;
  dataset: { fileName: string; tokenCount: number; tradeCount: number; timeSpanMs: number };
  summary: {
    totalTokensAnalyzed: number;
    totalBuySignals: number;
    totalPositionsOpened: number;
    totalPositionsClosed: number;
    wins: number;
    losses: number;
    winRate: number;
    totalProfitSOL: number;
    totalInvestedSOL: number;
    roi: number;
    avgProfitMultiplier: number;
    avgHoldTimeMs: number;
    maxDrawdownPct: number;
    bestTrade: { symbol: string; multiplier: number } | null;
    worstTrade: { symbol: string; multiplier: number } | null;
    profitByHour: Map<number, number>;
  };
  positions: SimulatedPosition[];
  timeline: TimelineEntry[];
}

interface TimelineEntry {
  ts: number;
  event: string;
  details: object;
}

export class BacktestEngine {
  private momentum: MomentumDetector;
  private rugDetector: RugDetector;
  private btConfig: BacktestConfig;

  private positions: SimulatedPosition[] = [];
  private closedPositions: SimulatedPosition[] = [];
  private timeline: TimelineEntry[] = [];
  private tokenEvents = new Map<string, TokenCreationEvent>();
  private tradeHistory = new Map<string, TradeEvent[]>();
  private buySignalCount = 0;
  private tokensAnalyzed = 0;
  private balanceHistory: number[] = [];
  private evaluatedTokens = new Set<string>();
  private consecutiveLosses = 0;

  constructor(btConfig?: Partial<BacktestConfig>) {
    this.momentum = new MomentumDetector();
    this.rugDetector = new RugDetector();

    this.btConfig = {
      maxBuyAmountSOL: btConfig?.maxBuyAmountSOL ?? config.bot.maxBuyAmountSOL,
      targetProfitMultiplier: btConfig?.targetProfitMultiplier ?? config.bot.targetProfitMultiplier,
      stopLossPercentage: btConfig?.stopLossPercentage ?? config.bot.stopLossPercentage,
      maxPositions: btConfig?.maxPositions ?? config.bot.maxPositions,
      minSafetyScore: btConfig?.minSafetyScore ?? config.bot.minSafetyScore,
      timeoutMs: btConfig?.timeoutMs ?? 2 * 60 * 60 * 1000,
      partialProfitMultiplier: btConfig?.partialProfitMultiplier ?? 2,
      trailingStopActivation: btConfig?.trailingStopActivation ?? 1.5,
      trailingStopPercentage: btConfig?.trailingStopPercentage ?? 0.3,
    };
  }

  async run(dataset: BacktestDataset): Promise<BacktestResult> {
    logger.info(
      {
        events: dataset.events.length,
        tokens: dataset.tokenCount,
        trades: dataset.tradeCount,
        config: this.btConfig,
      },
      'Starting backtest',
    );

    this.reset();
    let eventsProcessed = 0;

    for (const event of dataset.events) {
      this.processEvent(event);
      eventsProcessed++;

      if (eventsProcessed % 5000 === 0) {
        logger.info({ progress: `${eventsProcessed}/${dataset.events.length}` }, 'Backtest progress');
      }
    }

    for (const pos of [...this.positions]) {
      this.closePosition(pos, 'backtest_end', dataset.endTime);
    }

    return this.buildResult(dataset);
  }

  private reset(): void {
    this.positions = [];
    this.closedPositions = [];
    this.timeline = [];
    this.tokenEvents.clear();
    this.tradeHistory.clear();
    this.buySignalCount = 0;
    this.tokensAnalyzed = 0;
    this.balanceHistory = [];
    this.evaluatedTokens.clear();
    this.consecutiveLosses = 0;
    this.rugDetector = new RugDetector();
  }

  private processEvent(event: RecordedEvent): void {
    if (event.type === 'token_created') {
      this.onTokenCreated(event.data as TokenCreationEvent);
    } else if (event.type === 'trade') {
      this.onTrade(event.data as TradeEvent, event.ts);
    }
  }

  private onTokenCreated(event: TokenCreationEvent): void {
    this.tokenEvents.set(event.mint, event);
    this.tradeHistory.set(event.mint, []);
    this.momentum.registerToken(event);
    this.rugDetector.registerToken(event);
  }

  private onTrade(trade: TradeEvent, ts: number): void {
    const trades = this.tradeHistory.get(trade.mint);
    if (trades) {
      trades.push(trade);
    }
    this.momentum.addTrade(trade);

    // Rug detection
    const rugAlert = this.rugDetector.processTrade(trade);
    if (rugAlert) {
      const affected = this.positions.find(p => p.mint === trade.mint);
      if (affected) {
        this.closePosition(affected, 'rug_detected', ts);
      }
    }

    // Update open positions
    for (const pos of this.positions) {
      if (pos.mint === trade.mint && pos.entryMarketCapSOL > 0) {
        pos.currentMarketCapSOL = trade.marketCapSol;
        pos.profitMultiplier = trade.marketCapSol / pos.entryMarketCapSOL;
        if (pos.profitMultiplier > pos.peakMultiplier) {
          pos.peakMultiplier = pos.profitMultiplier;
        }
      }
    }

    this.checkExits(ts);

    // Entry evaluation — skip if on cooldown
    if (this.consecutiveLosses >= 3) return;
    if (this.positions.length >= this.btConfig.maxPositions) return;
    if (this.positions.some(p => p.mint === trade.mint)) return;
    if (this.evaluatedTokens.has(trade.mint)) return;
    if (this.rugDetector.isRugDetected(trade.mint)) return;

    const tokenTrades = this.tradeHistory.get(trade.mint);
    if (!tokenTrades || tokenTrades.length < 10) return;

    const tokenEvent = this.tokenEvents.get(trade.mint);
    if (!tokenEvent) return;

    this.evaluateEntry(tokenEvent, tokenTrades, trade, ts);
  }

  private evaluateEntry(
    tokenEvent: TokenCreationEvent,
    trades: TradeEvent[],
    latestTrade: TradeEvent,
    ts: number,
  ): void {
    this.tokensAnalyzed++;
    this.evaluatedTokens.add(tokenEvent.mint);

    // Offline safety analysis (no RPC calls)
    const safetyScore = this.offlineSafetyScore(trades, tokenEvent);
    const momentumResult = this.momentum.evaluateMomentum(tokenEvent.mint);

    // Composite score: safety 40%, momentum 60% (no social in backtest)
    const compositeScore = safetyScore * 0.4 + momentumResult.score * 0.6;

    if (compositeScore < 50 || safetyScore < this.btConfig.minSafetyScore) return;

    this.buySignalCount++;
    const confidence = compositeScore / 100;
    // Reduce size after consecutive losses
    const lossPenalty = this.consecutiveLosses >= 2 ? 0.5 : this.consecutiveLosses >= 1 ? 0.75 : 1;
    const amount = this.btConfig.maxBuyAmountSOL * Math.min(1, confidence) * lossPenalty;

    const pos: SimulatedPosition = {
      id: `bt_${ts}_${tokenEvent.mint.slice(0, 8)}`,
      mint: tokenEvent.mint,
      symbol: tokenEvent.symbol,
      entryMarketCapSOL: latestTrade.marketCapSol,
      solInvested: amount,
      currentMarketCapSOL: latestTrade.marketCapSol,
      profitMultiplier: 1,
      entryTimestamp: ts,
      peakMultiplier: 1,
      partialSold: false,
      partialProfitSOL: 0,
    };

    this.positions.push(pos);
    this.timeline.push({
      ts,
      event: 'BUY',
      details: {
        symbol: tokenEvent.symbol,
        mint: tokenEvent.mint,
        mcap: latestTrade.marketCapSol,
        amount,
        safety: safetyScore,
        momentum: momentumResult.score,
        composite: compositeScore,
      },
    });
  }

  private offlineSafetyScore(trades: TradeEvent[], event: TokenCreationEvent): number {
    let score = 70; // base score (assume mint/freeze revoked since we can't check)

    const buys = trades.filter(t => t.txType === 'buy');
    const sells = trades.filter(t => t.txType === 'sell');
    const uniqueBuyers = new Set(buys.map(t => t.traderPublicKey));
    const uniqueSellers = new Set(sells.map(t => t.traderPublicKey));

    // Holder analysis from trades
    const balances = new Map<string, number>();
    for (const t of trades) {
      const cur = balances.get(t.traderPublicKey) ?? 0;
      balances.set(t.traderPublicKey, t.txType === 'buy' ? cur + t.tokenAmount : Math.max(0, cur - t.tokenAmount));
    }
    for (const [k, v] of balances) {
      if (v <= 0) balances.delete(k);
    }

    const holders = [...balances.entries()].sort((a, b) => b[1] - a[1]);
    const totalHeld = holders.reduce((s, [, v]) => s + v, 0);

    // Penalty: too few holders
    if (holders.length < 5) score -= 20;
    else if (holders.length < 10) score -= 10;

    // Penalty: top holder concentration
    if (holders.length > 0 && totalHeld > 0) {
      const top1Pct = holders[0][1] / totalHeld;
      if (top1Pct > 0.5) score -= 25;
      else if (top1Pct > 0.3) score -= 15;
      else if (top1Pct > 0.2) score -= 5;
    }

    // Penalty: too few unique buyers
    if (uniqueBuyers.size < 3) score -= 15;

    // Bonus: healthy buy/sell ratio
    if (buys.length > sells.length * 2) score += 5;

    // Bonus: unique buyers > unique sellers (organic)
    if (uniqueBuyers.size > uniqueSellers.size * 1.5) score += 5;

    // Penalty: creator dumping (creator sells > 50% of their buys)
    const creatorBuyVol = buys.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    const creatorSellVol = sells.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    if (creatorBuyVol > 0 && creatorSellVol > creatorBuyVol * 0.5) score -= 20;

    // Penalty: insider accumulation (top 3 wallets > 50% of early buy volume)
    const earlyBuys = buys.slice(0, Math.min(10, buys.length));
    const earlyBuyVol = earlyBuys.reduce((s, t) => s + t.solAmount, 0);
    if (earlyBuyVol > 0) {
      const walletVol = new Map<string, number>();
      for (const t of earlyBuys) {
        walletVol.set(t.traderPublicKey, (walletVol.get(t.traderPublicKey) ?? 0) + t.solAmount);
      }
      const topEarly = [...walletVol.values()].sort((a, b) => b - a).slice(0, 3);
      const topEarlyVol = topEarly.reduce((s, v) => s + v, 0);
      if (topEarlyVol > earlyBuyVol * 0.5) score -= 10;
    }

    return Math.max(0, Math.min(100, score));
  }

  private checkExits(ts: number): void {
    const toClose: Array<{ pos: SimulatedPosition; reason: string }> = [];

    for (const pos of this.positions) {
      // 1) Target hit
      if (pos.profitMultiplier >= this.btConfig.targetProfitMultiplier) {
        toClose.push({ pos, reason: 'target_hit' });
        continue;
      }

      // 2) Partial profit: sell half at 2x (once)
      if (!pos.partialSold && pos.profitMultiplier >= this.btConfig.partialProfitMultiplier) {
        const halfProfit = (pos.solInvested * pos.profitMultiplier) / 2;
        pos.partialSold = true;
        pos.partialProfitSOL = halfProfit;
        pos.solInvested = pos.solInvested / 2;
        this.timeline.push({
          ts, event: 'PARTIAL_SELL',
          details: { symbol: pos.symbol, multiplier: pos.profitMultiplier, secured: halfProfit },
        });
      }

      // 3) Trailing stop: activates above threshold, trails from peak
      if (pos.peakMultiplier >= this.btConfig.trailingStopActivation) {
        const trailingThreshold = pos.peakMultiplier * (1 - this.btConfig.trailingStopPercentage);
        if (pos.profitMultiplier <= trailingThreshold) {
          toClose.push({ pos, reason: 'trailing_stop' });
          continue;
        }
      }

      // 4) Fixed stop loss
      if (pos.profitMultiplier <= (1 - this.btConfig.stopLossPercentage)) {
        toClose.push({ pos, reason: 'stop_loss' });
        continue;
      }

      // 5) Timeout
      if (ts - pos.entryTimestamp > this.btConfig.timeoutMs && pos.profitMultiplier < 1.5) {
        toClose.push({ pos, reason: 'timeout' });
      }
    }

    for (const { pos, reason } of toClose) {
      this.closePosition(pos, reason, ts);
    }
  }

  private closePosition(pos: SimulatedPosition, reason: string, ts: number): void {
    pos.exitTimestamp = ts;
    pos.exitReason = reason;

    this.closedPositions.push(pos);
    this.positions = this.positions.filter(p => p.id !== pos.id);

    // PnL: remaining portion + any partial profit already secured
    const remainingPnl = pos.solInvested * (pos.profitMultiplier - 1);
    const totalPnl = remainingPnl + (pos.partialSold ? pos.partialProfitSOL - pos.solInvested : 0);
    this.balanceHistory.push(totalPnl);

    // Track loss streak
    if (totalPnl < 0) {
      this.consecutiveLosses++;
    } else {
      this.consecutiveLosses = 0;
    }

    this.timeline.push({
      ts,
      event: 'SELL',
      details: {
        symbol: pos.symbol,
        reason,
        multiplier: pos.profitMultiplier,
        peakMultiplier: pos.peakMultiplier,
        pnl: totalPnl,
        partialSold: pos.partialSold,
        holdTimeMs: ts - pos.entryTimestamp,
        consecutiveLosses: this.consecutiveLosses,
      },
    });

    // Cleanup
    this.momentum.removeToken(pos.mint);
    this.rugDetector.removeToken(pos.mint);
  }

  private buildResult(dataset: BacktestDataset): BacktestResult {
    const all = this.closedPositions;
    const wins = all.filter(p => p.profitMultiplier > 1);
    const losses = all.filter(p => p.profitMultiplier <= 1);

    const totalInvested = all.reduce((s, p) => s + p.solInvested, 0);
    const totalReturned = all.reduce((s, p) => s + p.solInvested * p.profitMultiplier, 0);
    const totalProfit = totalReturned - totalInvested;

    const avgMultiplier = all.length > 0
      ? all.reduce((s, p) => s + p.profitMultiplier, 0) / all.length
      : 0;

    const avgHoldTime = all.length > 0
      ? all.reduce((s, p) => s + (p.exitTimestamp! - p.entryTimestamp), 0) / all.length
      : 0;

    // Max drawdown
    let peak = 0;
    let maxDrawdown = 0;
    let cumulative = 0;
    for (const pnl of this.balanceHistory) {
      cumulative += pnl;
      if (cumulative > peak) peak = cumulative;
      const dd = peak > 0 ? (peak - cumulative) / peak : 0;
      if (dd > maxDrawdown) maxDrawdown = dd;
    }

    const best = all.length > 0
      ? all.reduce((best, p) => p.profitMultiplier > best.profitMultiplier ? p : best)
      : null;
    const worst = all.length > 0
      ? all.reduce((worst, p) => p.profitMultiplier < worst.profitMultiplier ? p : worst)
      : null;

    return {
      config: this.btConfig,
      dataset: {
        fileName: dataset.fileName,
        tokenCount: dataset.tokenCount,
        tradeCount: dataset.tradeCount,
        timeSpanMs: dataset.timeSpanMs,
      },
      summary: {
        totalTokensAnalyzed: this.tokensAnalyzed,
        totalBuySignals: this.buySignalCount,
        totalPositionsOpened: all.length,
        totalPositionsClosed: all.length,
        wins: wins.length,
        losses: losses.length,
        winRate: all.length > 0 ? wins.length / all.length : 0,
        totalProfitSOL: totalProfit,
        totalInvestedSOL: totalInvested,
        roi: totalInvested > 0 ? totalProfit / totalInvested : 0,
        avgProfitMultiplier: avgMultiplier,
        avgHoldTimeMs: avgHoldTime,
        maxDrawdownPct: maxDrawdown * 100,
        bestTrade: best ? { symbol: best.symbol, multiplier: best.profitMultiplier } : null,
        worstTrade: worst ? { symbol: worst.symbol, multiplier: worst.profitMultiplier } : null,
        profitByHour: new Map(),
      },
      positions: all,
      timeline: this.timeline,
    };
  }
}
