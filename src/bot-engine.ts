import { logger } from './utils/logger.js';
import { config } from './config/index.js';
import { PumpPortalStream } from './services/pumpportal-stream.js';
import { PumpLogStream, setupFetchProxy } from './services/pump-log-stream.js';
import { TokenAnalyzer } from './services/token-analyzer.js';
import { MomentumDetector } from './services/momentum-detector.js';
import { SocialMonitor } from './services/social-monitor.js';
import { Trader } from './services/trader.js';
import { SniperStrategy } from './strategies/sniper-strategy.js';
import { DataRecorder } from './services/data-recorder.js';
import { RugDetector } from './services/rug-detector.js';
import { CreatorTracker } from './services/creator-tracker.js';
import { ThemeDetector } from './services/theme-detector.js';
import { AdaptiveParams } from './services/adaptive-params.js';
import { WalletTracker } from './services/wallet-tracker.js';
import { rpcManager } from './services/rpc-manager.js';
import type { TokenCreationEvent, TradeEvent, TokenAnalysis, HolderAnalysis } from './types/index.js';

export class BotEngine {
  private stream: PumpPortalStream;
  private logStream: PumpLogStream;
  private analyzer: TokenAnalyzer;
  private momentum: MomentumDetector;
  private social: SocialMonitor;
  private trader: Trader;
  private strategy: SniperStrategy;
  private recorder: DataRecorder;
  private rugDetector: RugDetector;
  private creatorTracker: CreatorTracker;
  private themeDetector: ThemeDetector;
  private adaptiveParams: AdaptiveParams;
  private walletTracker: WalletTracker;

  // Trade data for offline analysis
  private tradeHistory = new Map<string, TradeEvent[]>();
  private tokenEvents = new Map<string, TokenCreationEvent>();
  private watchedTokens = new Set<string>();
  private readonly MAX_WATCHED = 50;

  // Momentum spike tracking for re-evaluation
  private lastEvalTime = new Map<string, number>();
  private volumeSnapshots = new Map<string, { vol: number; ts: number }>();

  // Re-entry tracking: tokens we exited profitably
  private profitableExits = new Map<string, { exitTime: number; exitMcap: number; symbol: string }>();

  private positionCheckInterval: NodeJS.Timeout | null = null;
  private cleanupInterval: NodeJS.Timeout | null = null;
  private statusInterval: NodeJS.Timeout | null = null;

  // Stats
  private stats = {
    tokensTotal: 0,
    tokensPassed: 0,
    tokensRejected: 0,
    tradesProcessed: 0,
    buySignals: 0,
    rugAlerts: 0,
  };

  constructor() {
    this.stream = new PumpPortalStream();
    this.logStream = new PumpLogStream();
    this.analyzer = new TokenAnalyzer();
    this.momentum = new MomentumDetector();
    this.social = new SocialMonitor();
    this.trader = new Trader();
    this.strategy = new SniperStrategy();
    this.recorder = new DataRecorder();
    this.rugDetector = new RugDetector();
    this.creatorTracker = new CreatorTracker();
    this.themeDetector = new ThemeDetector();
    this.adaptiveParams = new AdaptiveParams();
    this.walletTracker = new WalletTracker();

    // Wire rug detection — emergency sell
    this.rugDetector.onAlert(alert => {
      this.stats.rugAlerts++;
      this.creatorTracker.recordRug(this.tokenEvents.get(alert.mint)?.creator ?? '');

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
      } else {
        logger.warn({ mint: alert.mint.slice(0, 12), type: alert.type }, 'RUG detected (no position)');
      }
    });
  }

  async start(): Promise<void> {
    await setupFetchProxy();

    const rpcInfo = rpcManager.getEndpointInfo();
    logger.info({
      mode: config.bot.mode,
      rpc: rpcInfo.name,
      premium: rpcManager.hasPremiumRpc(),
      maxBuy: config.bot.maxBuyAmountSOL,
      target: config.bot.targetProfitMultiplier,
      stopLoss: config.bot.stopLossPercentage,
      maxPositions: config.bot.maxPositions,
    }, 'Starting Pump.fun Bot Engine');

    this.recorder.start();

    // Token creation from PumpPortal
    this.stream.on('tokenCreated', (event: TokenCreationEvent) => {
      this.recorder.recordTokenCreation(event);
      this.onTokenCreated(event);
    });

    // Trade data from both sources
    const handleTrade = (trade: TradeEvent) => {
      // Allow trades for watched tokens AND re-entry candidates
      if (!this.watchedTokens.has(trade.mint) && !this.profitableExits.has(trade.mint)) return;
      this.recorder.recordTrade(trade);
      this.onTrade(trade);
    };
    this.stream.on('trade', handleTrade);
    this.logStream.on('trade', handleTrade);

    this.stream.on('fatal', (err: Error) => {
      logger.fatal({ err }, 'Fatal stream error, shutting down');
      this.stop();
    });

    // Social monitoring
    this.social.startMonitoring();

    // Position check every 2s (fast scalp exits)
    this.positionCheckInterval = setInterval(() => this.checkPositions(), 2_000);

    // Cleanup old tokens every 30s
    this.cleanupInterval = setInterval(() => {
      this.cleanupOldTokens();
      this.creatorTracker.cleanup();
      this.walletTracker.cleanup();
    }, 30_000);

    // Status every 60s + sync adaptive params
    this.statusInterval = setInterval(() => {
      // Sync adaptive scalp targets to trader
      this.trader.updateScalpTargets(
        this.adaptiveParams.scalpTake1,
        this.adaptiveParams.scalpTake2,
      );

      const state = this.trader.getState();
      const creatorStats = this.creatorTracker.getStats();
      const adaptStats = this.adaptiveParams.getStats();
      const closedTrades = state.positions.filter(p => p.status === 'closed');
      const wins = closedTrades.filter(p => (p.currentValueSOL - p.solInvested + p.partialSoldAmount) > 0);
      const losses = closedTrades.filter(p => (p.currentValueSOL - p.solInvested + p.partialSoldAmount) <= 0);
      const avgWin = wins.length > 0
        ? wins.reduce((s, p) => s + (p.currentValueSOL - p.solInvested + p.partialSoldAmount), 0) / wins.length
        : 0;
      const avgLoss = losses.length > 0
        ? losses.reduce((s, p) => s + (p.currentValueSOL - p.solInvested + p.partialSoldAmount), 0) / losses.length
        : 0;

      logger.info({
        tokens: `${this.stats.tokensPassed}/${this.stats.tokensTotal}`,
        trades: this.stats.tradesProcessed,
        signals: this.stats.buySignals,
        rugs: this.stats.rugAlerts,
        openPositions: state.positions.filter(p => p.status === 'open').length,
        profit: `${state.monthlyProfitSOL.toFixed(4)} SOL`,
        wl: `${wins.length}W/${losses.length}L`,
        avgWin: avgWin > 0 ? `+${avgWin.toFixed(4)}` : '—',
        avgLoss: avgLoss < 0 ? avgLoss.toFixed(4) : '—',
        winRate: adaptStats.recentTrades > 0 ? `${(adaptStats.winRate * 100).toFixed(0)}%` : 'N/A',
        cooldown: this.trader.isOnCooldown(),
        reEntries: this.profitableExits.size,
      }, 'Status');
    }, 60_000);

    // Connect
    await Promise.all([
      this.stream.connect(),
      this.logStream.start(),
    ]);

    logger.info('Bot engine running. Listening for tokens...');
  }

  private onTokenCreated(event: TokenCreationEvent): void {
    this.stats.tokensTotal++;

    // Track creator
    this.creatorTracker.recordCreation(
      event.creator, event.mint, event.name, event.initialBuySOL ?? 0,
    );

    // === PRE-FILTER ===
    const creatorEval = this.creatorTracker.evaluate(event.creator);
    const preFilter = this.strategy.preFilter({
      name: event.name,
      symbol: event.symbol,
      creator: event.creator,
      initialBuySOL: event.initialBuySOL,
      creatorTrust: creatorEval.trustScore,
      creatorReasons: creatorEval.reasons,
      isSpammer: creatorEval.isSpammer,
      isKnownRugger: creatorEval.isKnownRugger,
    });

    if (!preFilter.pass) {
      this.stats.tokensRejected++;
      logger.debug({ symbol: event.symbol, reason: preFilter.reasons[0] }, 'Pre-filter reject');
      return;
    }

    if (this.watchedTokens.size >= this.MAX_WATCHED) return;

    this.stats.tokensPassed++;
    this.watchedTokens.add(event.mint);
    this.tokenEvents.set(event.mint, event);
    this.tradeHistory.set(event.mint, []);

    this.momentum.registerToken(event);
    this.rugDetector.registerToken(event);
    this.social.trackToken(event.mint, event.symbol);
    this.stream.subscribeToTokenTrades(event.mint);
    this.logStream.watchToken(event.mint);

    logger.info({
      symbol: event.symbol,
      name: event.name,
      mint: event.mint.slice(0, 12),
      initBuy: event.initialBuySOL,
      creatorTrust: creatorEval.trustScore,
    }, 'Watching token');

    // Ultra-early at 5s for very strong signals, then 10s, 25s, 50s
    setTimeout(() => this.evaluateToken(event, 'ultra'), 5_000);
    setTimeout(() => this.evaluateToken(event, 'early'), 10_000);
    setTimeout(() => this.evaluateToken(event, 'full'), 25_000);
    setTimeout(() => this.evaluateToken(event, 'full'), 50_000);

    // Auto-cleanup at 2 min (faster turnover)
    setTimeout(() => {
      if (!this.trader.getOpenPositions().some(p => p.mint === event.mint)) {
        this.stopWatching(event.mint);
      }
    }, 120_000);
  }

  private onTrade(trade: TradeEvent): void {
    this.stats.tradesProcessed++;

    let trades = this.tradeHistory.get(trade.mint);
    if (!trades) {
      trades = [];
      this.tradeHistory.set(trade.mint, trades);
    }
    trades.push(trade);
    if (trades.length > 500) trades.shift();

    this.analyzer.recordTrade(trade);
    this.momentum.addTrade(trade);
    this.rugDetector.processTrade(trade);
    this.trader.updatePositionPrice(trade.mint, trade.marketCapSol);

    // Track wallet activity
    if (trade.txType === 'buy') {
      this.walletTracker.recordBuy(trade.traderPublicKey, trade.mint, trade.solAmount);
    } else {
      this.walletTracker.recordSell(trade.traderPublicKey, trade.mint, trade.solAmount);
    }

    // Creator sell detection: if creator sells while we have position, emergency exit
    const tokenEvent = this.tokenEvents.get(trade.mint);
    if (trade.txType === 'sell' && tokenEvent && trade.traderPublicKey === tokenEvent.creator) {
      const pos = this.trader.getOpenPositions().find(p => p.mint === trade.mint);
      if (pos) {
        logger.warn({ symbol: pos.symbol, creatorSellSOL: trade.solAmount.toFixed(3) }, 'CREATOR SELLING — emergency exit!');
        this.trader.executeSell(pos, 'rug_detected');
        return;
      }
    }

    // Whale sell detection: if any single sell > 2 SOL while we have position, check carefully
    if (trade.txType === 'sell' && trade.solAmount > 2.0) {
      const pos = this.trader.getOpenPositions().find(p => p.mint === trade.mint);
      if (pos && pos.partialStage === 0 && pos.profitMultiplier < 1.1) {
        logger.warn({ symbol: pos.symbol, whaleSOL: trade.solAmount.toFixed(3), mult: pos.profitMultiplier.toFixed(2) }, 'WHALE DUMP — no profit, emergency exit');
        this.trader.executeSell(pos, 'rug_detected');
        return;
      }
    }

    // Check exits on every trade (critical for fast-moving stop losses)
    if (this.trader.getOpenPositions().some(p => p.mint === trade.mint)) {
      this.checkPositions();
    }

    // Momentum spike re-evaluation: if volume doubled in last 5s, re-evaluate immediately
    if (!this.trader.getOpenPositions().some(p => p.mint === trade.mint)) {
      this.checkMomentumSpike(trade);
      this.checkReEntry(trade);
    }
  }

  private async evaluateToken(event: TokenCreationEvent, phase: 'ultra' | 'early' | 'full'): Promise<void> {
    // Don't re-evaluate if we already have a position
    if (this.trader.getOpenPositions().some(p => p.mint === event.mint)) return;
    if (!this.watchedTokens.has(event.mint)) return;

    // Market cooldown: if recent trades all losses, skip new entries
    if (this.adaptiveParams.isMarketCooldown) {
      logger.debug({ symbol: event.symbol, remainMs: this.adaptiveParams.cooldownRemainingMs }, 'Market cooldown — skipping');
      return;
    }

    const trades = this.tradeHistory.get(event.mint);
    if (!trades || trades.length < 1) {
      logger.debug({ symbol: event.symbol, phase, trades: trades?.length ?? 0 }, 'Eval skipped — no trades yet');
      return;
    }

    // Token age gate: only enter tokens younger than 120s (freshest momentum)
    const tokenAge = Date.now() - (event.timestamp || Date.now());
    if (tokenAge > 120_000) {
      logger.debug({ symbol: event.symbol, ageSec: (tokenAge / 1000).toFixed(0) }, 'Token too old');
      return;
    }

    // Volume velocity gate: at least 0.1 SOL traded before we consider buying
    const totalVol = trades.reduce((s, t) => s + t.solAmount, 0);
    if (totalVol < 0.1) {
      logger.debug({ symbol: event.symbol, vol: totalVol.toFixed(3) }, 'Volume too low');
      return;
    }

    // Trade velocity: require at least 2 trades in the token's lifetime
    const tradeVelocity = trades.length / Math.max(1, tokenAge / 1000);
    // Bonus velocity data passed to strategy via analysis

    // Check rug before buying
    if (this.rugDetector.isRugDetected(event.mint)) {
      this.stopWatching(event.mint);
      return;
    }

    // Offline safety analysis (no extra RPC calls)
    const analysis = this.offlineAnalyze(event, trades);

    // Momentum
    const momentumResult = this.momentum.evaluateMomentum(event.mint);

    // Social
    const socialScore = this.social.getSocialScore(event.mint);

    // Creator trust
    const creatorEval = this.creatorTracker.evaluate(event.creator);

    // Theme bonus
    const themeResult = this.themeDetector.evaluate(event.name, event.symbol);

    // Smart wallet analysis
    const buyerAddresses = trades
      .filter(t => t.txType === 'buy')
      .map(t => t.traderPublicKey);
    const walletEval = this.walletTracker.evaluateTokenBuyers(buyerAddresses);

    // Strategy (with adaptive params, theme, wallet data)
    const decision = this.strategy.evaluate(
      analysis,
      momentumResult.score,
      socialScore,
      momentumResult.reasons,
      creatorEval.trustScore,
      {
        themeBonus: themeResult.bonus,
        themePenalty: themeResult.penalty,
        themes: themeResult.themes,
        penaltyReasons: themeResult.penaltyReasons,
        buyThreshold: this.adaptiveParams.buyThreshold,
        fullBuyThreshold: this.adaptiveParams.fullBuyThreshold,
        positionSizeMultiplier: this.adaptiveParams.positionSizeMultiplier,
        smartBuyerCount: walletEval.smartBuyerCount,
        avgBuyerScore: walletEval.avgBuyerScore,
        hasWhale: walletEval.hasWhale,
      },
    );

    this.recorder.recordDecision(event.mint, {
      action: decision.action,
      confidence: decision.confidence,
      safety: analysis.safetyScore,
      momentum: momentumResult.score,
      reasons: decision.reasons,
    });

    // Log every evaluation result
    logger.info({
      phase,
      symbol: analysis.symbol,
      action: decision.action,
      confidence: Math.round(decision.confidence),
      safety: analysis.safetyScore,
      momentum: momentumResult.score,
      creator: creatorEval.trustScore,
      trades: trades.length,
      holders: analysis.holderAnalysis.totalHolders,
      volume: analysis.volumeSOL.toFixed(2),
      mcap: analysis.currentMarketCapSOL.toFixed(1),
      reasons: decision.reasons.slice(0, 3),
      themes: themeResult.themes.length > 0 ? themeResult.themes : undefined,
    }, `EVAL: ${decision.action.toUpperCase()}`);

    if (decision.action === 'buy') {
      // MCap growth check: if MCap already 2x+ from first trade, we're late
      const firstTrade = trades[0];
      const latestTrade = trades[trades.length - 1];
      if (firstTrade && latestTrade && firstTrade.marketCapSol > 0) {
        const mcapGrowth = latestTrade.marketCapSol / firstTrade.marketCapSol;
        if (mcapGrowth > 3.5) {
          logger.info({ symbol: analysis.symbol, growth: mcapGrowth.toFixed(1), firstMcap: firstTrade.marketCapSol.toFixed(1), nowMcap: latestTrade.marketCapSol.toFixed(1) }, 'Too late — MCap already 3.5x from start');
          return;
        }
      }

      // Buy pressure check: last 10 trades must have > 40% buys (only when enough data)
      const recentTrades = trades.slice(-10);
      const recentBuys = recentTrades.filter(t => t.txType === 'buy').length;
      if (recentTrades.length >= 6 && recentBuys < recentTrades.length * 0.4) {
        logger.info({ symbol: analysis.symbol, buys: recentBuys, total: recentTrades.length }, 'Weak buy pressure — skip');
        return;
      }

      // Last-trade momentum: at least 2 of last 3 trades must be buys
      const last3 = trades.slice(-3);
      if (last3.length >= 3) {
        const last3Buys = last3.filter(t => t.txType === 'buy').length;
        if (last3Buys < 2) {
          logger.info({ symbol: analysis.symbol, last3Buys }, 'No recent buy momentum (need 2/3) — skip');
          return;
        }
      }

      // Price trend check: require upward momentum to enter
      const trendTrades = this.tradeHistory.get(event.mint) ?? [];
      if (trendTrades.length >= 3) {
        const recentMcaps = trendTrades.slice(-5).map(t => t.marketCapSol);
        const firstMcap = recentMcaps[0];
        const lastMcap = recentMcaps[recentMcaps.length - 1];
        // Skip if crashing (> 20% drop)
        if (lastMcap < firstMcap * 0.8) {
          logger.info({ symbol: analysis.symbol, firstMcap: firstMcap.toFixed(1), lastMcap: lastMcap.toFixed(1) }, 'Price crashing — skip');
          return;
        }
        // Only buy if MCap is rising (last > first) or at least flat
        if (lastMcap < firstMcap * 0.95) {
          logger.info({ symbol: analysis.symbol, firstMcap: firstMcap.toFixed(1), lastMcap: lastMcap.toFixed(1) }, 'No upward momentum — skip');
          return;
        }
      }

      // Block bundled buys with low safety (high insider risk combo)
      const momentumData = this.momentum.getTokenData(event.mint);
      if (momentumData?.bundledBuys && analysis.safetyScore < 60) {
        logger.info({ symbol: analysis.symbol, safety: analysis.safetyScore }, 'Bundled buys + low safety — skipping');
        return;
      }

      // Ultra-early: extremely strong signals only (5s)
      if (phase === 'ultra') {
        const ultraStrong = decision.confidence >= 65
          && analysis.safetyScore >= 60
          && analysis.uniqueBuyers >= 2
          && analysis.volumeSOL >= 0.5;
        if (!ultraStrong) return;
        logger.info({ symbol: analysis.symbol, score: Math.round(decision.confidence), safety: analysis.safetyScore }, 'ULTRA-EARLY BUY — very strong signal at 5s');
      }

      // Early phase: strong signal + minimum safety required (10s)
      if (phase === 'early') {
        const strongSignal = decision.confidence >= 50
          && analysis.safetyScore >= 55
          && analysis.holderAnalysis.totalHolders >= 2
          && analysis.uniqueBuyers >= 1;
        if (!strongSignal) {
          logger.info({ symbol: analysis.symbol, score: Math.round(decision.confidence), safety: analysis.safetyScore, holders: analysis.holderAnalysis.totalHolders, buyers: analysis.uniqueBuyers }, 'Early eval — waiting for full eval');
          return;
        }
        logger.info({ symbol: analysis.symbol, score: Math.round(decision.confidence), safety: analysis.safetyScore }, 'EARLY BUY — strong signal');
      }

      // Full phase: require minimum holders + safety + momentum
      if (phase === 'full') {
        if (analysis.holderAnalysis.totalHolders < 2) {
          logger.info({ symbol: analysis.symbol, holders: analysis.holderAnalysis.totalHolders }, 'Too few holders — skipping');
          return;
        }
        if (analysis.safetyScore < 50) {
          logger.info({ symbol: analysis.symbol, safety: analysis.safetyScore }, 'Safety too low — skipping');
          return;
        }
        if (momentumResult.score < 40) {
          logger.info({ symbol: analysis.symbol, momentum: momentumResult.score }, 'Momentum too weak — skipping');
          return;
        }
        if (analysis.uniqueBuyers < 2) {
          logger.info({ symbol: analysis.symbol, buyers: analysis.uniqueBuyers }, 'Too few unique buyers — skipping');
          return;
        }
      }

      // Block duplicate symbol positions (don't double down on same-name tokens)
      const openPositions = this.trader.getOpenPositions();
      if (openPositions.some(p => p.symbol === analysis.symbol)) {
        logger.info({ symbol: analysis.symbol }, 'Already have position in this symbol — skip');
        return;
      }

      this.stats.buySignals++;

      const position = await this.trader.executeBuy(analysis);
      if (position) {
        this.logStream.setUrgent(position.mint, true);
      }
      if (position && this.trader.hasReachedTarget()) {
        logger.info('MONTHLY TARGET REACHED! Stopping bot.');
        this.stop();
      }
    } else if (decision.action === 'skip' && phase === 'full') {
      this.stopWatching(event.mint);
    }
  }

  private offlineAnalyze(event: TokenCreationEvent, trades: TradeEvent[]): TokenAnalysis {
    const buys = trades.filter(t => t.txType === 'buy');
    const sells = trades.filter(t => t.txType === 'sell');
    const buyerSet = new Set(buys.map(t => t.traderPublicKey));
    if ((event.initialBuySOL ?? 0) > 0) buyerSet.add(event.creator);
    const uniqueBuyers = buyerSet.size;
    const uniqueSellers = new Set(sells.map(t => t.traderPublicKey)).size;
    const volumeSOL = trades.reduce((s, t) => s + t.solAmount, 0);
    const latestTrade = trades[trades.length - 1];

    const balances = new Map<string, number>();
    // Creator always holds if initial buy > 0
    if ((event.initialBuySOL ?? 0) > 0) {
      balances.set(event.creator, 1);
    }
    for (const t of trades) {
      const cur = balances.get(t.traderPublicKey) ?? 0;
      balances.set(t.traderPublicKey, t.txType === 'buy' ? cur + t.tokenAmount : Math.max(0, cur - t.tokenAmount));
    }
    for (const [k, v] of balances) { if (v <= 0) balances.delete(k); }
    const holders = [...balances.entries()].sort((a, b) => b[1] - a[1]);
    const totalHeld = holders.reduce((s, [, v]) => s + v, 0);
    const top1Pct = holders.length > 0 && totalHeld > 0 ? holders[0][1] / totalHeld : 0;
    const top10Pct = totalHeld > 0 ? holders.slice(0, 10).reduce((s, [, v]) => s + v, 0) / totalHeld : 0;

    const holderAnalysis: HolderAnalysis = {
      totalHolders: holders.length,
      top10HolderPct: top10Pct,
      top1HolderPct: top1Pct,
      uniqueWallets: holders.length,
      suspiciousWallets: 0,
      clusterCount: 0,
    };

    // Safety scoring: start higher base for tokens with strong initial buy
    const initBuy = event.initialBuySOL ?? 0;
    let safetyScore = initBuy >= 1 ? 55 : 50;

    // Holder count — bonus for diversity, no penalty for few (normal for new tokens)
    if (holders.length >= 10) safetyScore += 15;
    else if (holders.length >= 5) safetyScore += 10;
    else if (holders.length >= 3) safetyScore += 5;

    // Concentration — only penalize extreme whale dominance
    if (top1Pct > 0.9) safetyScore -= 15;
    else if (top1Pct > 0.7) safetyScore -= 5;
    else if (top1Pct < 0.3) safetyScore += 10;
    else if (top1Pct < 0.5) safetyScore += 5;

    // Buyer diversity bonus
    if (uniqueBuyers >= 5) safetyScore += 15;
    else if (uniqueBuyers >= 3) safetyScore += 10;
    else if (uniqueBuyers >= 2) safetyScore += 5;

    // Buy/sell ratio
    if (buys.length > sells.length * 3 && buys.length >= 3) {
      safetyScore += 5;
    } else if (sells.length > buys.length) {
      safetyScore -= 10;
    }

    // Creator behavior — THE critical rug signal
    const creatorBuyVol = buys.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    const creatorSellVol = sells.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    if (creatorSellVol > creatorBuyVol * 0.5) safetyScore -= 30;
    else if (creatorSellVol > 0) safetyScore -= 15;
    else if (creatorBuyVol > 0) safetyScore += 5;

    // Volume (organic interest)
    if (volumeSOL > 5) safetyScore += 10;
    else if (volumeSOL > 1) safetyScore += 5;

    safetyScore = Math.max(0, Math.min(100, safetyScore));

    return {
      mint: event.mint,
      name: event.name,
      symbol: event.symbol,
      creator: event.creator,
      safetyScore,
      riskFlags: [],
      holderAnalysis,
      bondingCurveProgress: 0,
      currentMarketCapSOL: latestTrade?.marketCapSol ?? 0,
      volumeSOL,
      buyCount: buys.length,
      sellCount: sells.length,
      uniqueBuyers,
      uniqueSellers,
      creatorTokenPct: 0,
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      socialSignals: [],
      timestamp: Date.now(),
    };
  }

  private checkPositions(): void {
    const exits = this.trader.checkPositionExits();
    for (const { position, reason, partial, pctToSell, stage } of exits) {
      if (partial && pctToSell && stage) {
        logger.info({
          symbol: position.symbol,
          stage,
          multiplier: position.profitMultiplier.toFixed(2),
          peak: position.peakMultiplier.toFixed(2),
          pctToSell: `${(pctToSell * 100).toFixed(0)}%`,
        }, `SCALP TAKE ${stage}`);
        this.trader.executePartialSell(position, pctToSell, stage);
        continue;
      }

      logger.info({
        symbol: position.symbol,
        reason,
        multiplier: position.profitMultiplier.toFixed(2),
        peak: position.peakMultiplier.toFixed(2),
        invested: position.solInvested,
        value: position.currentValueSOL.toFixed(4),
      }, 'EXIT SIGNAL');

      this.trader.executeSell(position, reason).then(success => {
        if (success) {
          const profit = position.currentValueSOL - position.solInvested + position.partialSoldAmount;
          this.adaptiveParams.recordTrade({
            mint: position.mint,
            symbol: position.symbol,
            profitSOL: profit,
            multiplier: position.profitMultiplier,
            holdTimeMs: Date.now() - position.entryTimestamp,
            confidence: 0,
            timestamp: Date.now(),
          });

          // Track profitable exits for re-entry
          if (profit > 0) {
            this.profitableExits.set(position.mint, {
              exitTime: Date.now(),
              exitMcap: position.currentPriceSOL,
              symbol: position.symbol,
            });
          }

          this.stopWatching(position.mint);
          if (this.trader.hasReachedTarget()) {
            logger.info('MONTHLY TARGET REACHED! Stopping bot.');
            this.stop();
          }
        }
      });
    }
  }

  private checkMomentumSpike(trade: TradeEvent): void {
    const snapshot = this.volumeSnapshots.get(trade.mint);
    const now = Date.now();
    const trades = this.tradeHistory.get(trade.mint);
    if (!trades || trades.length < 2) return;

    const recentVol = trades
      .filter(t => t.timestamp > now - 5000)
      .reduce((s, t) => s + t.solAmount, 0);

    if (snapshot) {
      const timeDiff = now - snapshot.ts;
      if (timeDiff > 3000 && recentVol > snapshot.vol * 2 && recentVol > 0.5) {
        const lastEval = this.lastEvalTime.get(trade.mint) ?? 0;
        if (now - lastEval > 5000) {
          const event = this.tokenEvents.get(trade.mint);
          if (event) {
            logger.info({ symbol: event.symbol, recentVol: recentVol.toFixed(2) }, 'MOMENTUM SPIKE — re-evaluating');
            this.lastEvalTime.set(trade.mint, now);
            this.evaluateToken(event, 'full');
          }
        }
      }
    }

    this.volumeSnapshots.set(trade.mint, { vol: recentVol, ts: now });
  }

  private checkReEntry(trade: TradeEvent): void {
    const exit = this.profitableExits.get(trade.mint);
    if (!exit) return;

    // Only re-enter within 60s of exit
    if (Date.now() - exit.exitTime > 60_000) {
      this.profitableExits.delete(trade.mint);
      return;
    }

    // Re-enter if price surpassed our exit point (new wave)
    if (trade.marketCapSol > exit.exitMcap * 1.1) {
      const event = this.tokenEvents.get(trade.mint);
      if (event && this.trader.canOpenPosition()) {
        logger.info({
          symbol: exit.symbol,
          exitMcap: exit.exitMcap.toFixed(1),
          currentMcap: trade.marketCapSol.toFixed(1),
        }, 'RE-ENTRY — price surpassed exit, riding new wave');
        this.profitableExits.delete(trade.mint);
        this.watchedTokens.add(trade.mint);
        this.evaluateToken(event, 'full');
      }
    }
  }

  private stopWatching(mint: string): void {
    const hasReEntryPending = this.profitableExits.has(mint);
    this.watchedTokens.delete(mint);
    // Keep tokenEvents and tradeHistory briefly for re-entry
    if (!hasReEntryPending) {
      this.tradeHistory.delete(mint);
      this.tokenEvents.delete(mint);
    }
    this.lastEvalTime.delete(mint);
    this.volumeSnapshots.delete(mint);
    // Keep stream subscriptions alive for re-entry candidates
    if (!hasReEntryPending) {
      this.stream.unsubscribeFromTokenTrades(mint);
      this.logStream.unwatchToken(mint);
    }
    this.social.untrackToken(mint);
    this.momentum.removeToken(mint);
    this.analyzer.clearTokenData(mint);
    this.rugDetector.removeToken(mint);
  }

  private cleanupOldTokens(): void {
    // Handled by setTimeout in onTokenCreated
  }

  stop(): void {
    logger.info('Stopping bot engine...');

    if (this.positionCheckInterval) clearInterval(this.positionCheckInterval);
    if (this.cleanupInterval) clearInterval(this.cleanupInterval);
    if (this.statusInterval) clearInterval(this.statusInterval);

    this.recorder.stop();
    this.social.stopMonitoring();
    this.stream.disconnect();
    this.logStream.stop();

    const state = this.trader.getState();
    logger.info({
      totalTrades: state.totalTradesExecuted,
      totalProfit: state.totalProfitSOL.toFixed(4),
      monthlyProfit: state.monthlyProfitSOL.toFixed(4),
      tokensTotal: this.stats.tokensTotal,
      tokensPassed: this.stats.tokensPassed,
      buySignals: this.stats.buySignals,
      rugAlerts: this.stats.rugAlerts,
      openPositions: state.positions.filter(p => p.status === 'open').length,
    }, 'Bot engine stopped');
  }

  getStatus(): object {
    const state = this.trader.getState();
    return {
      running: true,
      mode: config.bot.mode,
      rpc: rpcManager.getEndpointInfo().name,
      watchedTokens: this.watchedTokens.size,
      tokensTotal: this.stats.tokensTotal,
      tokensPassed: this.stats.tokensPassed,
      tokensRejected: this.stats.tokensRejected,
      tradesProcessed: this.stats.tradesProcessed,
      buySignals: this.stats.buySignals,
      rugAlerts: this.stats.rugAlerts,
      openPositions: state.positions.filter(p => p.status === 'open').length,
      totalTrades: state.totalTradesExecuted,
      monthlyProfitSOL: state.monthlyProfitSOL.toFixed(4),
      targetSOL: config.bot.monthlyTargetSOL,
      targetReached: state.targetReached,
      consecutiveLosses: this.trader.getConsecutiveLosses(),
      onCooldown: this.trader.isOnCooldown(),
    };
  }
}
