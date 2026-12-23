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

  // --- Trailing stop / partial profit config ---
  private readonly PARTIAL_PROFIT_MULTIPLIER = 2;    // sell 50% at 2x
  private readonly TRAILING_STOP_ACTIVATION = 1.5;   // activate trailing stop at 1.5x
  private readonly TRAILING_STOP_PERCENTAGE = 0.3;    // trail by 30% from peak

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
      entryTimestamp: Date.now(),
      status: 'open',
      partialSold: false,
      partialSoldAmount: 0,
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
        entryTimestamp: Date.now(),
        status: 'open',
        partialSold: false,
        partialSoldAmount: 0,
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

  async executePartialSell(position: Position): Promise<boolean> {
    if (position.partialSold) return false;

    if (config.bot.mode === 'dry_run') {
      const halfValue = position.currentValueSOL / 2;
      position.partialSold = true;
      position.partialSoldAmount = halfValue;
      position.solInvested = position.solInvested / 2; // effectively halve risk

      const profit = halfValue - (position.solInvested); // profit from the sold half
      this.state.totalProfitSOL += profit;
      this.state.monthlyProfitSOL += profit;
      this.state.totalTradesExecuted++;

      logger.info(
        {
          mode: 'DRY_RUN',
          symbol: position.symbol,
          multiplier: position.profitMultiplier,
          halfSold: halfValue,
        },
        'PARTIAL SELL — secured 50% profit',
      );
      return true;
    }

    // Real partial sell
    try {
      const tokenBalance = await this.swapExecutor.getTokenBalance(position.mint);
      if (tokenBalance === 0n) return false;

      const halfTokens = tokenBalance / 2n;
      const result = await this.swapExecutor.sellOnBondingCurve(
        position.mint,
        halfTokens,
        config.bot.slippageBps,
      );

      if (!result.success) {
        logger.error({ error: result.error }, 'Partial sell failed');
        return false;
      }

      position.partialSold = true;
      position.partialSoldAmount = result.solReceived ?? 0;
      position.tokenAmount = Number(tokenBalance - halfTokens);

      const profit = position.partialSoldAmount - (position.solInvested / 2);
      this.state.totalProfitSOL += profit;
      this.state.monthlyProfitSOL += profit;
      this.state.totalTradesExecuted++;

      logger.info(
        {
          mode: 'LIVE',
          symbol: position.symbol,
          signature: result.signature,
          solReceived: position.partialSoldAmount,
          multiplier: position.profitMultiplier,
        },
        'PARTIAL SELL — secured 50% profit',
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
        }
      }
    }
  }

  checkPositionExits(): Array<{ position: Position; reason: Position['exitReason']; partial?: boolean }> {
    const exits: Array<{ position: Position; reason: Position['exitReason']; partial?: boolean }> = [];

    for (const pos of this.state.positions) {
      if (pos.status !== 'open') continue;

      // 1) Target hit (full sell)
      if (pos.profitMultiplier >= config.bot.targetProfitMultiplier) {
        exits.push({ position: pos, reason: 'target_hit' });
        continue;
      }

      // 2) Partial profit: sell 50% at 2x (only once)
      if (!pos.partialSold && pos.profitMultiplier >= this.PARTIAL_PROFIT_MULTIPLIER) {
        exits.push({ position: pos, reason: 'partial_profit', partial: true });
        // don't continue — let remaining ride
      }

      // 3) Trailing stop: activates above 1.5x, trails 30% from peak
      if (pos.peakMultiplier >= this.TRAILING_STOP_ACTIVATION) {
        const trailingThreshold = pos.peakMultiplier * (1 - this.TRAILING_STOP_PERCENTAGE);
        if (pos.profitMultiplier <= trailingThreshold) {
          exits.push({ position: pos, reason: 'trailing_stop' });
          continue;
        }
      }

      // 4) Fixed stop loss (before trailing activates)
      if (pos.profitMultiplier <= (1 - config.bot.stopLossPercentage)) {
        exits.push({ position: pos, reason: 'stop_loss' });
        continue;
      }

      // 5) Timeout: close after 2 hours if below 1.5x
      const ageMs = Date.now() - pos.entryTimestamp;
      if (ageMs > 2 * 60 * 60 * 1000 && pos.profitMultiplier < 1.5) {
        exits.push({ position: pos, reason: 'timeout' });
      }
    }

    return exits;
  }

  getOpenPositions(): Position[] {
    return this.state.positions.filter(p => p.status === 'open');
  }
}
