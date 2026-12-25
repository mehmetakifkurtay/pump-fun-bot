import { logger } from '../utils/logger.js';
import { getBalance } from '../utils/solana.js';
import { config } from '../config/index.js';
import { SwapExecutor } from './swap-executor.js';
import type { TokenAnalysis, Position, BotState } from '../types/index.js';

export class Trader {
  private swapExecutor = new SwapExecutor();
  private state: BotState = {
    isRunning: false,
    startTime: Date.now(),
    totalTradesExecuted: 0,
    totalProfitSOL: 0,
    monthlyProfitSOL: 0,
    positions: [],
    tokensAnalyzed: 0,
    tokensSkipped: 0,
    targetReached: false,
  };

  // --- Loss streak protection ---
  private consecutiveLosses = 0;
  private readonly MAX_CONSECUTIVE_LOSSES = 3;
  private cooldownUntil = 0;
  private readonly COOLDOWN_MS = 10 * 60 * 1000; // 10 min cooldown after streak

  // --- Scalp + ride profit taking (adaptive) ---
  private scalpTake1 = 1.12;             // micro-scalp at 12% gain
  private scalpTake2 = 1.4;              // second take at 40%
  private readonly TRAILING_STOP_ACTIVATION = 1.08;  // activate trailing very early
  private readonly TRAILING_STOP_PERCENTAGE = 0.12;  // tight trail (12% from peak)
  private readonly SCALP_TIMEOUT_MS = 25_000;        // 25s timeout — cloud needs faster exits
  private readonly FAST_EXIT_MS = 10_000;            // 10s micro-rug check (tighter for cloud)

  updateScalpTargets(take1: number, take2: number): void {
    this.scalpTake1 = take1;
    this.scalpTake2 = take2;
  }

  getState(): BotState {
    return { ...this.state };
  }

  getConsecutiveLosses(): number {
    return this.consecutiveLosses;
  }

  isOnCooldown(): boolean {
    if (Date.now() < this.cooldownUntil) return true;
    return false;
  }

  canOpenPosition(): boolean {
    if (this.isOnCooldown()) {
      logger.info(
        { cooldownRemainingMs: this.cooldownUntil - Date.now(), consecutiveLosses: this.consecutiveLosses },
        'On cooldown after loss streak',
      );
      return false;
    }

    const openPositions = this.state.positions.filter(p => p.status === 'open');
    return openPositions.length < config.bot.maxPositions;
  }

  hasReachedTarget(): boolean {
    return this.state.monthlyProfitSOL >= config.bot.monthlyTargetSOL;
  }

  getPositionSizeMultiplier(): number {
    // Reduce position size after losses
    if (this.consecutiveLosses >= 2) return 0.5; // half size after 2 losses
    if (this.consecutiveLosses >= 1) return 0.75; // 75% after 1 loss
    return 1;
  }

  async executeBuy(analysis: TokenAnalysis): Promise<Position | null> {
    if (!this.canOpenPosition()) return null;

    if (this.hasReachedTarget()) {
      this.state.targetReached = true;
      return null;
    }

    const sizeMultiplier = this.getPositionSizeMultiplier();
    const buyAmountSOL = config.bot.maxBuyAmountSOL * sizeMultiplier;

    if (sizeMultiplier < 1) {
      logger.info(
        { sizeMultiplier, consecutiveLosses: this.consecutiveLosses, buyAmountSOL },
        'Reduced position size due to recent losses',
      );
    }

    if (config.bot.mode === 'dry_run') {
      return this.simulateBuy(analysis, buyAmountSOL);
    }

    return this.realBuy(analysis, buyAmountSOL);
  }

  private simulateBuy(analysis: TokenAnalysis, amountSOL: number): Position {
    const position: Position = {
      id: `sim_${Date.now()}_${analysis.mint.slice(0, 8)}`,
      mint: analysis.mint,
      symbol: analysis.symbol,
      entryPriceSOL: analysis.currentMarketCapSOL,
      entryMarketCapSOL: analysis.currentMarketCapSOL,
      tokenAmount: 0,
      solInvested: amountSOL,
      currentPriceSOL: analysis.currentMarketCapSOL,
      currentValueSOL: amountSOL,
      profitMultiplier: 1,
      peakMultiplier: 1,
      lowestMultiplier: 1,
      recovered: false,
      lastTradeTime: Date.now(),
      entryTimestamp: Date.now(),
      status: 'open',
      partialSold: false,
      partialSoldAmount: 0,
      partialStage: 0,
      remainingPct: 1.0,
    };

    this.state.positions.push(position);
    this.state.totalTradesExecuted++;

    logger.info(
      {
        mode: 'DRY_RUN',
        symbol: analysis.symbol,
        mint: analysis.mint,
        amountSOL,
        marketCapSOL: analysis.currentMarketCapSOL,
        safetyScore: analysis.safetyScore,
      },
      'SIMULATED BUY executed',
    );

    return position;
  }

  private async realBuy(analysis: TokenAnalysis, amountSOL: number): Promise<Position | null> {
    try {
      const balance = await getBalance();
      if (balance < amountSOL + 0.01) {
        logger.warn({ balance, needed: amountSOL }, 'Insufficient balance');
        return null;
      }

      const result = await this.swapExecutor.buyOnBondingCurve(
        analysis.mint,
        amountSOL,
        config.bot.slippageBps,
      );

      if (!result.success) {
        logger.error({ error: result.error, mint: analysis.mint }, 'Buy failed');
        return null;
      }

      const tokenBalance = await this.swapExecutor.getTokenBalance(analysis.mint);

      const position: Position = {
        id: `live_${Date.now()}_${analysis.mint.slice(0, 8)}`,
        mint: analysis.mint,
        symbol: analysis.symbol,
        entryPriceSOL: analysis.currentMarketCapSOL,
        entryMarketCapSOL: analysis.currentMarketCapSOL,
        tokenAmount: Number(tokenBalance),
        solInvested: amountSOL,
        currentPriceSOL: analysis.currentMarketCapSOL,
        currentValueSOL: amountSOL,
        profitMultiplier: 1,
        peakMultiplier: 1,
        lowestMultiplier: 1,
        recovered: false,
        lastTradeTime: Date.now(),
        entryTimestamp: Date.now(),
        status: 'open',
        partialSold: false,
        partialSoldAmount: 0,
        partialStage: 0,
        remainingPct: 1.0,
      };

      this.state.positions.push(position);
      this.state.totalTradesExecuted++;

      logger.info(
        {
          mode: 'LIVE',
          symbol: analysis.symbol,
          mint: analysis.mint,
          signature: result.signature,
          amountSOL,
          tokensReceived: tokenBalance.toString(),
        },
        'REAL BUY executed',
      );

      return position;
    } catch (err) {
      logger.error({ err, mint: analysis.mint }, 'Buy execution failed');
      return null;
    }
  }

  async executeSell(position: Position, reason: Position['exitReason']): Promise<boolean> {
    if (config.bot.mode === 'dry_run') {
      return this.simulateSell(position, reason);
    }
    return this.realSell(position, reason);
  }

  async executePartialSell(position: Position, pctToSell: number, stage: number): Promise<boolean> {
    if (config.bot.mode === 'dry_run') {
      const sellValue = position.currentValueSOL * pctToSell;
      const sellCost = position.solInvested * pctToSell;
      const profit = sellValue - sellCost;

      position.partialSold = true;
      position.partialSoldAmount += sellValue;
      position.partialStage = stage;
      position.remainingPct -= pctToSell;
      position.solInvested *= (1 - pctToSell);

      this.state.totalProfitSOL += profit;
      this.state.monthlyProfitSOL += profit;
      this.state.totalTradesExecuted++;

      logger.info(
        {
          mode: 'DRY_RUN',
          symbol: position.symbol,
          stage,
          pctSold: `${(pctToSell * 100).toFixed(0)}%`,
          multiplier: position.profitMultiplier.toFixed(2),
          solReceived: sellValue.toFixed(4),
          profit: profit.toFixed(4),
          remainingPct: `${(position.remainingPct * 100).toFixed(0)}%`,
        },
        `SCALP TAKE ${stage}`,
      );
      return true;
    }

    try {
      const tokenBalance = await this.swapExecutor.getTokenBalance(position.mint);
      if (tokenBalance === 0n) return false;

      const tokensToSell = BigInt(Math.floor(Number(tokenBalance) * (pctToSell / position.remainingPct)));
      const result = await this.swapExecutor.sellOnBondingCurve(
        position.mint, tokensToSell, config.bot.slippageBps,
      );

      if (!result.success) {
        logger.error({ error: result.error }, 'Partial sell failed');
        return false;
      }

      const solReceived = result.solReceived ?? 0;
      const sellCost = position.solInvested * pctToSell;
      const profit = solReceived - sellCost;

      position.partialSold = true;
      position.partialSoldAmount += solReceived;
      position.partialStage = stage;
      position.remainingPct -= pctToSell;
      position.solInvested *= (1 - pctToSell);
      position.tokenAmount = Number(tokenBalance - tokensToSell);

      this.state.totalProfitSOL += profit;
      this.state.monthlyProfitSOL += profit;
      this.state.totalTradesExecuted++;

      logger.info(
        {
          mode: 'LIVE',
          symbol: position.symbol,
          stage,
          signature: result.signature,
          solReceived,
          multiplier: position.profitMultiplier.toFixed(2),
        },
        `SCALP TAKE ${stage}`,
      );
      return true;
    } catch (err) {
      logger.error({ err, mint: position.mint }, 'Partial sell failed');
      return false;
    }
  }

  private simulateSell(position: Position, reason: Position['exitReason']): boolean {
    position.status = 'closed';
    position.exitTimestamp = Date.now();
    position.exitReason = reason;
    position.exitPriceSOL = position.currentPriceSOL;

    // If partial was already sold, only calculate remaining half
    const remainingValue = position.partialSold
      ? position.currentValueSOL / 2
      : position.currentValueSOL;
    const remainingCost = position.partialSold
      ? position.solInvested / 2
      : position.solInvested;

    const profit = remainingValue - remainingCost;
    this.state.totalProfitSOL += profit;
    this.state.monthlyProfitSOL += profit;
    this.state.totalTradesExecuted++;

    // Track loss streak
    const totalProfit = profit + (position.partialSoldAmount > 0 ? position.partialSoldAmount - position.solInvested / 2 : 0);
    this.updateLossStreak(totalProfit);

    logger.info(
      {
        mode: 'DRY_RUN',
        symbol: position.symbol,
        reason,
        invested: position.solInvested,
        value: position.currentValueSOL,
        profit,
        multiplier: position.profitMultiplier,
        partialSold: position.partialSold,
        consecutiveLosses: this.consecutiveLosses,
      },
      'SIMULATED SELL executed',
    );

    return true;
  }

  private async realSell(position: Position, reason: Position['exitReason']): Promise<boolean> {
    try {
      const tokenBalance = await this.swapExecutor.getTokenBalance(position.mint);
      if (tokenBalance === 0n) {
        logger.warn({ mint: position.mint }, 'No tokens to sell');
        return false;
      }

      const result = await this.swapExecutor.sellOnBondingCurve(
        position.mint,
        tokenBalance,
        config.bot.slippageBps,
      );

      if (!result.success) {
        logger.error({ error: result.error, mint: position.mint }, 'Sell failed');
        return false;
      }

      position.status = 'closed';
      position.exitTimestamp = Date.now();
      position.exitReason = reason;
      position.exitPriceSOL = position.currentPriceSOL;

      const profit = (result.solReceived ?? 0) - position.solInvested;
      this.state.totalProfitSOL += profit;
      this.state.monthlyProfitSOL += profit;
      this.state.totalTradesExecuted++;

      this.updateLossStreak(profit + position.partialSoldAmount);

      logger.info(
        {
          mode: 'LIVE',
          symbol: position.symbol,
          reason,
          signature: result.signature,
          solReceived: result.solReceived,
          profit,
          multiplier: position.profitMultiplier,
          consecutiveLosses: this.consecutiveLosses,
        },
        'REAL SELL executed',
      );

      return true;
    } catch (err) {
      logger.error({ err, mint: position.mint }, 'Sell execution failed');
      return false;
    }
  }

  private updateLossStreak(profitSOL: number): void {
    if (profitSOL < 0) {
      this.consecutiveLosses++;
      if (this.consecutiveLosses >= this.MAX_CONSECUTIVE_LOSSES) {
        this.cooldownUntil = Date.now() + this.COOLDOWN_MS;
        logger.warn(
          { consecutiveLosses: this.consecutiveLosses, cooldownMs: this.COOLDOWN_MS },
          'Loss streak detected! Entering cooldown.',
        );
      }
    } else {
      this.consecutiveLosses = 0;
    }
  }

  updatePositionPrice(mint: string, newMarketCapSOL: number): void {
    for (const pos of this.state.positions) {
      if (pos.mint === mint && pos.status === 'open') {
        pos.currentPriceSOL = newMarketCapSOL;
        if (pos.entryMarketCapSOL > 0) {
          pos.profitMultiplier = newMarketCapSOL / pos.entryMarketCapSOL;
          pos.currentValueSOL = pos.solInvested * pos.profitMultiplier;
          if (pos.profitMultiplier > pos.peakMultiplier) {
            pos.peakMultiplier = pos.profitMultiplier;
          }
          pos.lastTradeTime = Date.now();
          if (pos.profitMultiplier < pos.lowestMultiplier) {
            pos.lowestMultiplier = pos.profitMultiplier;
          }
          // Recovery: dipped below 0.9x then came back above 1.0x
          if (!pos.recovered && pos.lowestMultiplier < 0.9 && pos.profitMultiplier > 1.0) {
            pos.recovered = true;
            logger.info({ symbol: pos.symbol, low: pos.lowestMultiplier.toFixed(2), now: pos.profitMultiplier.toFixed(2) }, 'POSITION RECOVERED — extending patience');
          }
        }
      }
    }
  }

  checkPositionExits(): Array<{ position: Position; reason: Position['exitReason']; partial?: boolean; pctToSell?: number; stage?: number }> {
    const exits: Array<{ position: Position; reason: Position['exitReason']; partial?: boolean; pctToSell?: number; stage?: number }> = [];

    for (const pos of this.state.positions) {
      if (pos.status !== 'open') continue;

      const ageMs = Date.now() - pos.entryTimestamp;

      // 1) Target hit (full sell) — 5x
      if (pos.profitMultiplier >= config.bot.targetProfitMultiplier) {
        exits.push({ position: pos, reason: 'target_hit' });
        continue;
      }

      // 2) Fast exit: if dropping in first 10s, cut losses early
      if (ageMs > this.FAST_EXIT_MS && ageMs < this.SCALP_TIMEOUT_MS && pos.profitMultiplier < 0.95) {
        logger.info({ symbol: pos.symbol, mult: pos.profitMultiplier.toFixed(2), ageMs }, 'FAST EXIT — micro-rug');
        exits.push({ position: pos, reason: 'stop_loss' });
        continue;
      }

      // 3) Scalp take 1: sell 25% at ~12% gain
      if (pos.partialStage < 1 && pos.profitMultiplier >= this.scalpTake1) {
        exits.push({ position: pos, reason: 'partial_profit', partial: true, pctToSell: 0.25, stage: 1 });
      }

      // 4) Scalp take 2: sell 25% more at ~40% gain
      if (pos.partialStage === 1 && pos.profitMultiplier >= this.scalpTake2) {
        exits.push({ position: pos, reason: 'partial_profit', partial: true, pctToSell: 0.25, stage: 2 });
      }

      // 4b) Scalp take 3: sell half of remainder at 3x (moonbag the rest)
      if (pos.partialStage === 2 && pos.profitMultiplier >= 3.0) {
        exits.push({ position: pos, reason: 'partial_profit', partial: true, pctToSell: 0.5, stage: 3 });
      }

      // 5) Profit lock ratchet: once you've seen high peaks, protect the gains
      //    Peak 1.5x → floor 1.15x, Peak 2x → floor 1.5x, Peak 3x → floor 2x
      const ratchetFloor = pos.peakMultiplier >= 3.0 ? 2.0
        : pos.peakMultiplier >= 2.0 ? 1.5
        : pos.peakMultiplier >= 1.5 ? 1.15
        : 0;
      if (ratchetFloor > 0 && pos.profitMultiplier <= ratchetFloor) {
        logger.info({ symbol: pos.symbol, mult: pos.profitMultiplier.toFixed(2), peak: pos.peakMultiplier.toFixed(2), floor: ratchetFloor }, 'PROFIT LOCK — protecting gains');
        exits.push({ position: pos, reason: 'trailing_stop' });
        continue;
      }

      // 6) Dynamic trailing stop: wider trail for strong momentum, tighter for weak
      if (pos.peakMultiplier >= this.TRAILING_STOP_ACTIVATION) {
        const dynamicTrail = pos.peakMultiplier >= 2.0 ? 0.18
          : pos.peakMultiplier >= 1.5 ? 0.15
          : this.TRAILING_STOP_PERCENTAGE;
        const trailingThreshold = pos.peakMultiplier * (1 - dynamicTrail);
        if (pos.profitMultiplier <= trailingThreshold) {
          exits.push({ position: pos, reason: 'trailing_stop' });
          continue;
        }
      }

      // 7) Stop loss — tighter after partial sell (breakeven protection)
      const stopLevel = pos.partialStage >= 1
        ? 0.98   // breakeven stop after first take
        : (1 - config.bot.stopLossPercentage);
      if (pos.profitMultiplier <= stopLevel) {
        exits.push({ position: pos, reason: 'stop_loss' });
        continue;
      }

      // 7) Scalp timeout: 30s — give recovered positions double time
      const effectiveTimeout = pos.recovered ? this.SCALP_TIMEOUT_MS * 2 : this.SCALP_TIMEOUT_MS;
      if (ageMs > effectiveTimeout && pos.partialStage === 0) {
        if (pos.profitMultiplier < 1.05) {
          exits.push({ position: pos, reason: 'scalp_timeout' });
          continue;
        }
      }

      // 8) Dead token: no trades for 20s and no profit — abandon
      const tradeSilenceMs = Date.now() - pos.lastTradeTime;
      if (tradeSilenceMs > 20_000 && pos.profitMultiplier < 1.03 && pos.partialStage === 0) {
        logger.info({ symbol: pos.symbol, silenceSec: (tradeSilenceMs / 1000).toFixed(0), mult: pos.profitMultiplier.toFixed(2) }, 'DEAD TOKEN — no trades, exiting');
        exits.push({ position: pos, reason: 'scalp_timeout' });
        continue;
      }

      // 9) Timeout: close after 5 min if below 1.3x (keep capital moving faster)
      if (ageMs > 5 * 60 * 1000 && pos.profitMultiplier < 1.3) {
        exits.push({ position: pos, reason: 'timeout' });
      }
    }

    return exits;
  }

  getOpenPositions(): Position[] {
    return this.state.positions.filter(p => p.status === 'open');
  }
}
