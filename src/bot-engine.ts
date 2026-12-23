import { logger } from './utils/logger.js';
import { config } from './config/index.js';
import { PumpPortalStream } from './services/pumpportal-stream.js';
import { TokenAnalyzer } from './services/token-analyzer.js';
import { MomentumDetector } from './services/momentum-detector.js';
import { SocialMonitor } from './services/social-monitor.js';
import { Trader } from './services/trader.js';
import { SniperStrategy } from './strategies/sniper-strategy.js';
import { DataRecorder } from './services/data-recorder.js';
import { RugDetector } from './services/rug-detector.js';
import type { TokenCreationEvent, TradeEvent } from './types/index.js';

export class BotEngine {
  private stream: PumpPortalStream;
  private analyzer: TokenAnalyzer;
  private momentum: MomentumDetector;
  private social: SocialMonitor;
  private trader: Trader;
  private strategy: SniperStrategy;
  private recorder: DataRecorder;
  private rugDetector: RugDetector;

  // Tokens being watched (recently created, collecting trade data)
  private watchedTokens = new Map<string, { event: TokenCreationEvent; since: number }>();
  private readonly WATCH_DURATION_MS = 3 * 60 * 1000; // watch for 3 min before deciding
  private readonly MAX_WATCHED = 50; // max tokens to track simultaneously

  private positionCheckInterval: NodeJS.Timeout | null = null;
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor() {
    this.stream = new PumpPortalStream();
    this.analyzer = new TokenAnalyzer();
    this.momentum = new MomentumDetector();
    this.social = new SocialMonitor();
    this.trader = new Trader();
    this.strategy = new SniperStrategy();
    this.recorder = new DataRecorder();
    this.rugDetector = new RugDetector();

    // Wire rug detection alerts — immediately sell
    this.rugDetector.onAlert(alert => {
      const openPositions = this.trader.getOpenPositions();
      const affected = openPositions.find(p => p.mint === alert.mint);
      if (affected) {
        logger.warn(
          { symbol: affected.symbol, type: alert.type, details: alert.details },
          'RUG ALERT — emergency sell!',
        );
        this.trader.executeSell(affected, 'rug_detected').then(success => {
          if (success) this.stopWatching(affected.mint);
        });
      }
    });
  }

  async start(): Promise<void> {
    logger.info(
      {
        mode: config.bot.mode,
        maxBuy: config.bot.maxBuyAmountSOL,
        targetMultiplier: config.bot.targetProfitMultiplier,
        stopLoss: config.bot.stopLossPercentage,
        maxPositions: config.bot.maxPositions,
      },
      'Starting Pump.fun Bot Engine',
    );

    // Start data recorder for backtest data collection
    this.recorder.start();

    // Connect to PumpPortal
    await this.stream.connect();

    // Wire up event handlers
    this.stream.on('tokenCreated', (event: TokenCreationEvent) => {
      this.recorder.recordTokenCreation(event);
      this.onTokenCreated(event);
    });
    this.stream.on('trade', (trade: TradeEvent) => {
      this.recorder.recordTrade(trade);
      this.onTrade(trade);
    });
    this.stream.on('fatal', (err: Error) => {
      logger.fatal({ err }, 'Fatal stream error, shutting down');
      this.stop();
    });

    // Start social monitoring
    this.social.startMonitoring();

    // Position monitoring - check every 5 seconds
    this.positionCheckInterval = setInterval(() => this.checkPositions(), 5_000);

    // Cleanup old watched tokens every 30 seconds
    this.cleanupInterval = setInterval(() => this.cleanupWatchedTokens(), 30_000);

    logger.info('Bot engine running. Listening for new tokens...');
  }

  private onTokenCreated(event: TokenCreationEvent): void {
    // Don't track too many tokens at once
    if (this.watchedTokens.size >= this.MAX_WATCHED) return;

    logger.info(
      {
        name: event.name,
        symbol: event.symbol,
        mint: event.mint,
        creator: event.creator.slice(0, 8) + '...',
        initialBuy: event.initialBuySOL,
      },
      'New token detected',
    );

    // Register with detectors
    this.momentum.registerToken(event);
    this.rugDetector.registerToken(event);

    // Start tracking social mentions
    this.social.trackToken(event.mint, event.symbol);

    // Subscribe to trade events for this token
    this.stream.subscribeToTokenTrades(event.mint);

    // Add to watched tokens
    this.watchedTokens.set(event.mint, { event, since: Date.now() });
  }

  private onTrade(trade: TradeEvent): void {
    // Record for analysis
    this.analyzer.recordTrade(trade);
    this.momentum.addTrade(trade);
    this.rugDetector.processTrade(trade);

    // Update open positions
    this.trader.updatePositionPrice(trade.mint, trade.marketCapSol);

    // If this is a watched token with enough data, evaluate it
    const watched = this.watchedTokens.get(trade.mint);
    if (watched) {
      const ageMs = Date.now() - watched.since;
      // Evaluate periodically (every ~10 trades or after minimum watch time)
      if (ageMs > 15_000) {
        this.evaluateToken(watched.event).catch(err =>
          logger.error({ err, mint: trade.mint }, 'Token evaluation failed')
        );
      }
    }
  }

  private async evaluateToken(event: TokenCreationEvent): Promise<void> {
    // Don't re-evaluate if we already have a position
    const openPositions = this.trader.getOpenPositions();
    if (openPositions.some(p => p.mint === event.mint)) return;

    // Safety analysis
    const analysis = await this.analyzer.analyzeToken(event);

    // Momentum analysis
    const momentumResult = this.momentum.evaluateMomentum(event.mint);

    // Social signals
    const socialScore = this.social.getSocialScore(event.mint);
    const socialReport = this.social.getDetailedReport(event.mint);
    if (socialReport) {
      logger.debug(socialReport, 'Social report');
    }

    // Check rug detection before buying
    if (this.rugDetector.isRugDetected(event.mint)) {
      logger.info({ symbol: event.symbol }, 'Skipping — rug detected');
      this.stopWatching(event.mint);
      return;
    }

    // Strategy decision
    const decision = this.strategy.evaluate(
      analysis,
      momentumResult.score,
      socialScore,
      momentumResult.reasons,
      50, // default creator trust in live mode
    );

    if (decision.action === 'buy') {
      logger.info(
        {
          symbol: analysis.symbol,
          mint: analysis.mint,
          confidence: decision.confidence,
          amount: decision.suggestedAmountSOL,
          reasons: decision.reasons,
          safety: analysis.safetyScore,
          momentum: momentumResult.score,
          social: socialScore,
          mcap: analysis.currentMarketCapSOL,
          holders: analysis.holderAnalysis.totalHolders,
        },
        'BUY SIGNAL',
      );

      const position = await this.trader.executeBuy(analysis);
      if (position && this.trader.hasReachedTarget()) {
        logger.info('MONTHLY TARGET REACHED! Stopping bot.');
        this.stop();
      }
    } else if (decision.action === 'skip') {
      // Stop watching this token
      this.stopWatching(event.mint);
    }
    // 'watch' = keep collecting data
  }

  private checkPositions(): void {
    const exits = this.trader.checkPositionExits();
    for (const { position, reason, partial } of exits) {
      if (partial) {
        // Partial profit — sell 50%, keep rest
        logger.info(
          {
            symbol: position.symbol,
            multiplier: position.profitMultiplier,
            peakMultiplier: position.peakMultiplier,
          },
          'PARTIAL PROFIT — selling 50%',
        );
        this.trader.executePartialSell(position);
        continue;
      }

      logger.info(
        {
          symbol: position.symbol,
          reason,
          multiplier: position.profitMultiplier,
          peakMultiplier: position.peakMultiplier,
          invested: position.solInvested,
          currentValue: position.currentValueSOL,
          partialSold: position.partialSold,
        },
        'EXIT SIGNAL',
      );

      this.trader.executeSell(position, reason).then(success => {
        if (success) {
          this.stopWatching(position.mint);
          if (this.trader.hasReachedTarget()) {
            logger.info('MONTHLY TARGET REACHED! Stopping bot.');
            this.stop();
          }
        }
      });
    }
  }

  private stopWatching(mint: string): void {
    this.watchedTokens.delete(mint);
    this.stream.unsubscribeFromTokenTrades(mint);
    this.social.untrackToken(mint);
    this.momentum.removeToken(mint);
    this.analyzer.clearTokenData(mint);
    this.rugDetector.removeToken(mint);
  }

  private cleanupWatchedTokens(): void {
    const now = Date.now();
    for (const [mint, data] of this.watchedTokens) {
      if (now - data.since > this.WATCH_DURATION_MS) {
        // If no position opened within watch window, give up
        const hasPosition = this.trader.getOpenPositions().some(p => p.mint === mint);
        if (!hasPosition) {
          this.stopWatching(mint);
        }
      }
    }
  }

  stop(): void {
    logger.info('Stopping bot engine...');

    if (this.positionCheckInterval) {
      clearInterval(this.positionCheckInterval);
      this.positionCheckInterval = null;
    }
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    this.recorder.stop();
    this.social.stopMonitoring();
    this.stream.disconnect();

    const state = this.trader.getState();
    logger.info(
      {
        totalTrades: state.totalTradesExecuted,
        totalProfit: state.totalProfitSOL,
        monthlyProfit: state.monthlyProfitSOL,
        tokensAnalyzed: state.tokensAnalyzed,
        openPositions: state.positions.filter(p => p.status === 'open').length,
      },
      'Bot engine stopped. Final stats:',
    );
  }

  getStatus(): object {
    const state = this.trader.getState();
    return {
      running: true,
      mode: config.bot.mode,
      watchedTokens: this.watchedTokens.size,
      trackingMomentum: this.momentum.getActiveTokenCount(),
      openPositions: state.positions.filter(p => p.status === 'open').length,
      totalTrades: state.totalTradesExecuted,
      monthlyProfitSOL: state.monthlyProfitSOL,
      targetSOL: config.bot.monthlyTargetSOL,
      targetReached: state.targetReached,
      consecutiveLosses: this.trader.getConsecutiveLosses(),
      onCooldown: this.trader.isOnCooldown(),
    };
  }
}
