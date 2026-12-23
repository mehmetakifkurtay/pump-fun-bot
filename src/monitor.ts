import { PumpPortalStream } from './services/pumpportal-stream.js';
import { PumpLogStream, setupFetchProxy } from './services/pump-log-stream.js';
import { DataRecorder } from './services/data-recorder.js';
import { MomentumDetector } from './services/momentum-detector.js';
import { RugDetector } from './services/rug-detector.js';
import { CreatorTracker } from './services/creator-tracker.js';
import { SniperStrategy } from './strategies/sniper-strategy.js';
import { rpcManager } from './services/rpc-manager.js';
import { logger } from './utils/logger.js';
import type { TokenCreationEvent, TradeEvent, TokenAnalysis, HolderAnalysis } from './types/index.js';

async function main() {
  await setupFetchProxy();

  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║          PUMP.FUN BOT — MONITOR MODE v2                 ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
  const rpcStatus = rpcManager.getStatus();
  const rpcInfo = rpcManager.getEndpointInfo();
  console.log('  Token creation: PumpPortal WebSocket');
  console.log(`  Trade data: ${rpcInfo.name} (${rpcManager.hasPremiumRpc() ? 'PREMIUM' : 'PUBLIC'}) ${rpcInfo.rateLimit} rps`);
  console.log('  RPC endpoints:');
  for (const ep of rpcStatus) {
    console.log(`    ${ep.healthy ? '+' : '-'} ${ep.name.padEnd(12)} ${ep.rateLimit} rps`);
  }
  console.log('');
  console.log('  FILTERS:');
  console.log('    Pre-filter: initBuy 0.3-30 SOL, no spam, creator trust');
  console.log('    Strategy: safety+momentum+creator composite scoring');
  console.log('    Rug detect: dev dump, massive sell, price crash, drain');
  console.log('    Creator tracking: spam/rug deployer memory');
  console.log('');
  console.log('  Ctrl+C ile durdur');
  console.log('');

  const stream = new PumpPortalStream();
  const logStream = new PumpLogStream();
  const recorder = new DataRecorder();
  const momentum = new MomentumDetector();
  const rugDetector = new RugDetector();
  const creatorTracker = new CreatorTracker();
  const strategy = new SniperStrategy();

  const tradeHistory = new Map<string, TradeEvent[]>();
  const tokenEvents = new Map<string, TokenCreationEvent>();
  const watchedTokens = new Set<string>(); // tokens that passed pre-filter

  let tokenCount = 0;
  let preFilterPassed = 0;
  let preFilterRejected = 0;
  let tradeCount = 0;
  let buySignalCount = 0;
  let watchSignalCount = 0;
  let rugAlertCount = 0;
  const startTime = Date.now();

  recorder.start();

  // --- Token creation from PumpPortal ---
  stream.on('tokenCreated', (event: TokenCreationEvent) => {
    tokenCount++;
    recorder.recordTokenCreation(event);

    // Track creator
    creatorTracker.recordCreation(
      event.creator, event.mint, event.name, event.initialBuySOL ?? 0
    );

    // === TIER 1: Pre-filter ===
    const creatorEval = creatorTracker.evaluate(event.creator);
    const preFilter = strategy.preFilter({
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
      preFilterRejected++;
      // Show rejected tokens dimmed (only first reason)
      const reason = preFilter.reasons[0] ?? 'filtered';
      console.log(
        `  [#${tokenCount}] SKIP ${event.symbol || '???'} — ${reason}`
      );
      return;
    }

    preFilterPassed++;
    watchedTokens.add(event.mint);
    tokenEvents.set(event.mint, event);
    tradeHistory.set(event.mint, []);
    momentum.registerToken(event);
    rugDetector.registerToken(event);

    console.log(
      `\n  [TOKEN #${preFilterPassed}] ${event.name} ($${event.symbol})` +
      `  mint:${event.mint.slice(0, 12)}...` +
      `  initBuy:${event.initialBuySOL?.toFixed(2) ?? '?'} SOL` +
      `  creator_trust:${creatorEval.trustScore}`
    );
    if (preFilter.reasons.length > 0) {
      console.log(`    ${preFilter.reasons.join(' | ')}`);
    }

    // Evaluate at 10s (quick check) and 30s (full eval)
    setTimeout(() => evaluateToken(event, 'early'), 10_000);
    setTimeout(() => evaluateToken(event, 'full'), 30_000);

    // Cleanup after 3 minutes
    setTimeout(() => {
      watchedTokens.delete(event.mint);
      tradeHistory.delete(event.mint);
      tokenEvents.delete(event.mint);
      momentum.removeToken(event.mint);
      rugDetector.removeToken(event.mint);
    }, 180_000);
  });

  // --- Trade handler ---
  function handleTrade(trade: TradeEvent) {
    // Only process trades for tokens that passed pre-filter
    if (!watchedTokens.has(trade.mint)) return;

    tradeCount++;
    recorder.recordTrade(trade);

    let trades = tradeHistory.get(trade.mint);
    if (!trades) {
      trades = [];
      tradeHistory.set(trade.mint, trades);
    }
    trades.push(trade);
    if (trades.length > 500) trades.shift();

    momentum.addTrade(trade);

    // Rug detection
    const alert = rugDetector.processTrade(trade);
    if (alert) {
      rugAlertCount++;
      const event = tokenEvents.get(trade.mint);
      creatorTracker.recordRug(event?.creator ?? '');
      console.log(
        `\n  ⚠ RUG [${event?.symbol ?? trade.mint.slice(0, 8)}] ` +
        `${alert.type} (${alert.severity})` +
        `\n    ${alert.details}`
      );
    }

    // Print significant trades (> 0.1 SOL or every 10th)
    if (trade.solAmount > 0.1 || (trades.length % 10 === 0)) {
      const arrow = trade.txType === 'buy' ? ' BUY ' : ' SELL';
      const event = tokenEvents.get(trade.mint);
      const sym = (event?.symbol ?? trade.mint.slice(0, 8)).padEnd(10);
      console.log(
        `    ${arrow} ${sym} ${trade.solAmount.toFixed(4)} SOL | ` +
        `MCap: ${trade.marketCapSol.toFixed(1)} SOL | ` +
        `${trade.traderPublicKey.slice(0, 8)}...`
      );
    }
  }

  stream.on('trade', handleTrade);
  logStream.on('trade', handleTrade);

  function evaluateToken(event: TokenCreationEvent, phase: 'early' | 'full') {
    const trades = tradeHistory.get(event.mint);
    if (!trades || trades.length < 2) return;

    // Skip early eval if we have < 3 trades, wait for full
    if (phase === 'early' && trades.length < 3) return;

    const analysis = offlineAnalyze(event, trades);
    const momentumResult = momentum.evaluateMomentum(event.mint);
    const creatorEval = creatorTracker.evaluate(event.creator);

    const decision = strategy.evaluate(
      analysis, momentumResult.score, 0, momentumResult.reasons, creatorEval.trustScore
    );

    recorder.recordDecision(event.mint, {
      action: decision.action,
      confidence: decision.confidence,
      safety: analysis.safetyScore,
      momentum: momentumResult.score,
      reasons: decision.reasons,
    });

    if (decision.action === 'buy') {
      buySignalCount++;
      const ageS = ((Date.now() - (event.timestamp || Date.now())) / 1000).toFixed(0);
      console.log(
        `\n  >>> BUY SIGNAL #${buySignalCount} [${event.symbol}] ` +
        `(${phase}) conf:${decision.confidence.toFixed(0)}% ` +
        `age:${ageS}s`
      );
      console.log(
        `      safety:${analysis.safetyScore} momentum:${momentumResult.score} ` +
        `creator:${creatorEval.trustScore} ` +
        `mcap:${analysis.currentMarketCapSOL.toFixed(1)} SOL ` +
        `holders:${analysis.holderAnalysis.totalHolders} ` +
        `vol:${analysis.volumeSOL.toFixed(2)} SOL`
      );
      if (decision.suggestedAmountSOL) {
        console.log(`      suggested: ${decision.suggestedAmountSOL.toFixed(3)} SOL`);
      }
      if (decision.reasons.length > 0) {
        console.log(`      ${decision.reasons.slice(0, 4).join(' | ')}`);
      }
    } else if (decision.action === 'watch' && phase === 'early') {
      watchSignalCount++;
      console.log(
        `    ~ WATCH [${event.symbol}] score:${decision.confidence.toFixed(0)} ` +
        `trades:${trades.length} — ${decision.reasons[0] ?? ''}`
      );
    }
  }

  function offlineAnalyze(event: TokenCreationEvent, trades: TradeEvent[]): TokenAnalysis {
    const buys = trades.filter(t => t.txType === 'buy');
    const sells = trades.filter(t => t.txType === 'sell');
    const uniqueBuyers = new Set(buys.map(t => t.traderPublicKey)).size;
    const uniqueSellers = new Set(sells.map(t => t.traderPublicKey)).size;
    const volumeSOL = trades.reduce((s, t) => s + t.solAmount, 0);
    const latestTrade = trades[trades.length - 1];

    // Build holder map
    const balances = new Map<string, number>();
    for (const t of trades) {
      const cur = balances.get(t.traderPublicKey) ?? 0;
      balances.set(t.traderPublicKey, t.txType === 'buy' ? cur + t.tokenAmount : Math.max(0, cur - t.tokenAmount));
    }
    for (const [k, v] of balances) { if (v <= 0) balances.delete(k); }
    const holders = [...balances.entries()].sort((a, b) => b[1] - a[1]);
    const totalHeld = holders.reduce((s, [, v]) => s + v, 0);
    const top1Pct = holders.length > 0 && totalHeld > 0 ? holders[0][1] / totalHeld : 0;
    const top10 = holders.slice(0, 10);
    const top10Pct = totalHeld > 0 ? top10.reduce((s, [, v]) => s + v, 0) / totalHeld : 0;

    const holderAnalysis: HolderAnalysis = {
      totalHolders: holders.length,
      top10HolderPct: top10Pct,
      top1HolderPct: top1Pct,
      uniqueWallets: holders.length,
      suspiciousWallets: 0,
      clusterCount: 0,
    };

    // Safety scoring (adjusted for Pump.fun bonding curve reality)
    let safetyScore = 65; // start slightly lower — bonding curve tokens inherently risky

    // Holder distribution
    if (holders.length < 3) safetyScore -= 25;
    else if (holders.length < 5) safetyScore -= 15;
    else if (holders.length < 10) safetyScore -= 5;
    else if (holders.length > 20) safetyScore += 5;

    // Whale concentration
    if (top1Pct > 0.6) safetyScore -= 30;
    else if (top1Pct > 0.4) safetyScore -= 20;
    else if (top1Pct > 0.25) safetyScore -= 10;
    else if (top1Pct < 0.15) safetyScore += 5;

    // Buyer diversity
    if (uniqueBuyers < 2) safetyScore -= 20;
    else if (uniqueBuyers < 4) safetyScore -= 5;
    else if (uniqueBuyers > 10) safetyScore += 10;
    else if (uniqueBuyers > 5) safetyScore += 5;

    // Buy/sell ratio (healthy = mostly buys early on)
    if (buys.length > sells.length * 3) safetyScore += 5;
    if (sells.length > buys.length) safetyScore -= 10;

    // Buyer > seller diversity
    if (uniqueBuyers > uniqueSellers * 2) safetyScore += 5;

    // Creator behavior
    const creatorBuyVol = buys.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    const creatorSellVol = sells.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    const creatorTokenPct = creatorBuyVol > 0 ? creatorSellVol / creatorBuyVol : 0;

    if (creatorSellVol > creatorBuyVol * 0.5) safetyScore -= 25; // creator dumping
    else if (creatorSellVol === 0 && creatorBuyVol > 0) safetyScore += 5; // creator holding

    // Volume sanity
    if (volumeSOL > 5) safetyScore += 5; // real interest
    if (volumeSOL < 0.3) safetyScore -= 10; // ghost token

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
      creatorTokenPct,
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      socialSignals: [],
      timestamp: Date.now(),
    };
  }

  // Status report every 30s
  setInterval(() => {
    const elapsed = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
    const creatorStats = creatorTracker.getStats();
    console.log(
      `\n─── ${elapsed}min | ` +
      `tokens:${tokenCount} passed:${preFilterPassed} rejected:${preFilterRejected} | ` +
      `trades:${tradeCount} signals:${buySignalCount} watch:${watchSignalCount} rugs:${rugAlertCount} | ` +
      `creators:${creatorStats.tracked} spammers:${creatorStats.spammers} ───`
    );
  }, 30_000);

  // Cleanup creator tracker every 5 min
  setInterval(() => creatorTracker.cleanup(), 300_000);

  process.on('SIGINT', () => {
    console.log('\n\nDurduruluyor...');
    recorder.stop();
    stream.disconnect();
    logStream.stop();
    const creatorStats = creatorTracker.getStats();
    console.log(
      `\nOzet: ${tokenCount} token (${preFilterPassed} passed, ${preFilterRejected} rejected)` +
      `\n  ${tradeCount} trade, ${buySignalCount} buy signal, ${rugAlertCount} rug alert` +
      `\n  Creators: ${creatorStats.tracked} tracked, ${creatorStats.spammers} spammers, ${creatorStats.ruggers} ruggers`
    );
    console.log(`Veriler kaydedildi: ./data/recordings/`);
    process.exit(0);
  });

  console.log('Baglaniyor...');
  await Promise.all([
    stream.connect(),
    logStream.start(),
  ]);
  console.log('Aktif!\n');
}

main().catch(err => {
  logger.fatal({ err }, 'Monitor failed');
  process.exit(1);
});
