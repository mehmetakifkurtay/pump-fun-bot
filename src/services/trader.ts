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

  getState(): BotState {
    return { ...this.state };
  }

  canOpenPosition(): boolean {
    const openPositions = this.state.positions.filter(p => p.status === 'open');
    return openPositions.length < config.bot.maxPositions;
  }

  hasReachedTarget(): boolean {
    return this.state.monthlyProfitSOL >= config.bot.monthlyTargetSOL;
  }

  async executeBuy(analysis: TokenAnalysis): Promise<Position | null> {
    if (!this.canOpenPosition()) {
      logger.info('Max positions reached, skipping');
      return null;
    }

    if (this.hasReachedTarget()) {
      logger.info(
        { monthlyProfit: this.state.monthlyProfitSOL, target: config.bot.monthlyTargetSOL },
        'Monthly target reached! Bot should stop.',
      );
      this.state.targetReached = true;
      return null;
    }

    const buyAmountSOL = config.bot.maxBuyAmountSOL;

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
      tokenAmount: 0, // simulated
      solInvested: amountSOL,
      currentPriceSOL: analysis.currentMarketCapSOL,
      currentValueSOL: amountSOL,
      profitMultiplier: 1,
      entryTimestamp: Date.now(),
      status: 'open',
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

      // Try bonding curve first (faster, cheaper), fallback to Jupiter
      const result = await this.swapExecutor.buyOnBondingCurve(
        analysis.mint,
        amountSOL,
        config.bot.slippageBps,
      );

      if (!result.success) {
        logger.error({ error: result.error, mint: analysis.mint }, 'Buy failed');
        return null;
      }

      // Get actual token balance after buy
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
        entryTimestamp: Date.now(),
        status: 'open',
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
          marketCapSOL: analysis.currentMarketCapSOL,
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

  private simulateSell(position: Position, reason: Position['exitReason']): boolean {
    position.status = 'closed';
    position.exitTimestamp = Date.now();
    position.exitReason = reason;
    position.exitPriceSOL = position.currentPriceSOL;

    const profit = position.currentValueSOL - position.solInvested;
    this.state.totalProfitSOL += profit;
    this.state.monthlyProfitSOL += profit;
    this.state.totalTradesExecuted++;

    logger.info(
      {
        mode: 'DRY_RUN',
        symbol: position.symbol,
        reason,
        invested: position.solInvested,
        value: position.currentValueSOL,
        profit,
        multiplier: position.profitMultiplier,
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

      // Try bonding curve first, fallback to Jupiter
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

      const profit = position.currentValueSOL - position.solInvested;
      this.state.totalProfitSOL += profit;
      this.state.monthlyProfitSOL += profit;
      this.state.totalTradesExecuted++;

      logger.info(
        {
          mode: 'LIVE',
          symbol: position.symbol,
          reason,
          signature: result.signature,
          invested: position.solInvested,
          solReceived: result.solReceived,
          profit,
          multiplier: position.profitMultiplier,
        },
        'REAL SELL executed',
      );

      return true;
    } catch (err) {
      logger.error({ err, mint: position.mint }, 'Sell execution failed');
      return false;
    }
  }

  updatePositionPrice(mint: string, newMarketCapSOL: number): void {
    for (const pos of this.state.positions) {
      if (pos.mint === mint && pos.status === 'open') {
        pos.currentPriceSOL = newMarketCapSOL;
        if (pos.entryMarketCapSOL > 0) {
          pos.profitMultiplier = newMarketCapSOL / pos.entryMarketCapSOL;
          pos.currentValueSOL = pos.solInvested * pos.profitMultiplier;
        }
      }
    }
  }

  checkPositionExits(): Array<{ position: Position; reason: Position['exitReason'] }> {
    const exits: Array<{ position: Position; reason: Position['exitReason'] }> = [];

    for (const pos of this.state.positions) {
      if (pos.status !== 'open') continue;

      if (pos.profitMultiplier >= config.bot.targetProfitMultiplier) {
        exits.push({ position: pos, reason: 'target_hit' });
      } else if (pos.profitMultiplier <= (1 - config.bot.stopLossPercentage)) {
        exits.push({ position: pos, reason: 'stop_loss' });
      }

      // Timeout: close after 2 hours if no significant movement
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
