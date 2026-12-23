import { PumpPortalStream } from './services/pumpportal-stream.js';
import { PumpLogStream, setupFetchProxy } from './services/pump-log-stream.js';
import { DataRecorder } from './services/data-recorder.js';
import { MomentumDetector } from './services/momentum-detector.js';
import { RugDetector } from './services/rug-detector.js';
import { SniperStrategy } from './strategies/sniper-strategy.js';
import { rpcManager } from './services/rpc-manager.js';
import { logger } from './utils/logger.js';
import type { TokenCreationEvent, TradeEvent, TokenAnalysis, HolderAnalysis } from './types/index.js';

async function main() {
  // Setup proxy for Solana RPC fetch calls
  await setupFetchProxy();

  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║          PUMP.FUN BOT — MONITOR MODE (REAL DATA)        ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
  // Show RPC status
  const rpcStatus = rpcManager.getStatus();
  const rpcInfo = rpcManager.getEndpointInfo();
  console.log('  Trading yok, sadece izleme + veri kaydi + analiz');
  console.log('  Token creation: PumpPortal WebSocket');
  console.log(`  Trade data: ${rpcInfo.name} (${rpcManager.hasPremiumRpc() ? 'PREMIUM' : 'PUBLIC'}) ${rpcInfo.rateLimit} rps`);
  console.log('  RPC endpoints:');
  for (const ep of rpcStatus) {
    console.log(`    ${ep.healthy ? '+' : '-'} ${ep.name.padEnd(12)} ${ep.rateLimit} rps`);
  }
  console.log('  Veriler ./data/recordings/ altina kaydedilir');
  console.log('  Ctrl+C ile durdur');
  console.log('');

  const stream = new PumpPortalStream();
  const logStream = new PumpLogStream();
  const recorder = new DataRecorder();
  const momentum = new MomentumDetector();
  const rugDetector = new RugDetector();
  const strategy = new SniperStrategy();

  const tradeHistory = new Map<string, TradeEvent[]>();
  const tokenEvents = new Map<string, TokenCreationEvent>();

  let tokenCount = 0;
  let tradeCount = 0;
  let buySignalCount = 0;
  let rugAlertCount = 0;
  const startTime = Date.now();

  recorder.start();

  // --- Token creation from PumpPortal ---
  stream.on('tokenCreated', (event: TokenCreationEvent) => {
    tokenCount++;
    recorder.recordTokenCreation(event);

    tokenEvents.set(event.mint, event);
    tradeHistory.set(event.mint, []);
    momentum.registerToken(event);
    rugDetector.registerToken(event);

    console.log(
      `\n[TOKEN #${tokenCount}] ${event.name} ($${event.symbol})` +
      `  mint:${event.mint.slice(0, 12)}...` +
      `  creator:${event.creator.slice(0, 8)}...` +
      `  initBuy:${event.initialBuySOL?.toFixed(2) ?? '?'} SOL`
    );

    // Evaluate token after collecting 15s of trade data
    setTimeout(() => evaluateToken(event), 15_000);

    // Cleanup after 3 minutes
    setTimeout(() => {
      tradeHistory.delete(event.mint);
      tokenEvents.delete(event.mint);
      momentum.removeToken(event.mint);
      rugDetector.removeToken(event.mint);
    }, 180_000);
  });

  // --- Trade handler (shared between PumpPortal and RPC stream) ---
  function handleTrade(trade: TradeEvent) {
    // Only process trades for tokens we're watching
    if (!tokenEvents.has(trade.mint) && !tradeHistory.has(trade.mint)) return;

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
      console.log(
        `\n  ⚠ RUG ALERT [${event?.symbol ?? trade.mint.slice(0, 8)}] ` +
        `type:${alert.type} severity:${alert.severity}` +
        `\n    ${alert.details}`
      );
    }

    // Print significant trades (> 0.1 SOL or every 20th)
    if (trade.solAmount > 0.1 || (trades && trades.length % 20 === 0)) {
      const arrow = trade.txType === 'buy' ? '  BUY ' : '  SELL';
      const event = tokenEvents.get(trade.mint);
      const sym = event?.symbol ?? trade.mint.slice(0, 8);
      console.log(
        `  ${arrow} ${sym.padEnd(10)} ${trade.solAmount.toFixed(4)} SOL | ` +
        `MCap: ${trade.marketCapSol.toFixed(2)} SOL | ` +
        `${trade.traderPublicKey.slice(0, 8)}...`
      );
    }
  }

  // PumpPortal trades (if API key provided)
  stream.on('trade', handleTrade);

  // Solana RPC trades (free, program log parsing)
  logStream.on('trade', handleTrade);

  function evaluateToken(event: TokenCreationEvent) {
    const trades = tradeHistory.get(event.mint);
    if (!trades || trades.length < 5) return;

    const analysis = offlineAnalyze(event, trades);
    const momentumResult = momentum.evaluateMomentum(event.mint);
    const decision = strategy.evaluate(analysis, momentumResult.score, 0, momentumResult.reasons);

    recorder.recordDecision(event.mint, {
      action: decision.action,
      confidence: decision.confidence,
      safety: analysis.safetyScore,
      momentum: momentumResult.score,
      reasons: decision.reasons,
    });

    if (decision.action === 'buy') {
      buySignalCount++;
      console.log(
        `\n  >>> BUY SIGNAL #${buySignalCount} [${event.symbol}] ` +
        `conf:${(decision.confidence * 100).toFixed(0)}% ` +
        `safety:${analysis.safetyScore} momentum:${momentumResult.score} ` +
        `mcap:${analysis.currentMarketCapSOL.toFixed(2)} SOL ` +
        `holders:${analysis.holderAnalysis.totalHolders} ` +
        `buyers:${analysis.uniqueBuyers}`
      );
      if (decision.reasons.length > 0) {
        console.log(`      reasons: ${decision.reasons.join(', ')}`);
      }
    }
  }

  function offlineAnalyze(event: TokenCreationEvent, trades: TradeEvent[]): TokenAnalysis {
    const buys = trades.filter(t => t.txType === 'buy');
    const sells = trades.filter(t => t.txType === 'sell');
    const uniqueBuyers = new Set(buys.map(t => t.traderPublicKey)).size;
    const uniqueSellers = new Set(sells.map(t => t.traderPublicKey)).size;
    const volumeSOL = trades.reduce((s, t) => s + t.solAmount, 0);
    const latestTrade = trades[trades.length - 1];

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

    let safetyScore = 70;
    if (holders.length < 5) safetyScore -= 20;
    else if (holders.length < 10) safetyScore -= 10;
    if (top1Pct > 0.5) safetyScore -= 25;
    else if (top1Pct > 0.3) safetyScore -= 15;
    if (uniqueBuyers < 3) safetyScore -= 15;
    if (buys.length > sells.length * 2) safetyScore += 5;
    if (uniqueBuyers > uniqueSellers * 1.5) safetyScore += 5;

    const creatorBuyVol = buys.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    const creatorSellVol = sells.filter(t => t.traderPublicKey === event.creator).reduce((s, t) => s + t.solAmount, 0);
    const creatorTokenPct = creatorBuyVol > 0 ? creatorSellVol / creatorBuyVol : 0;
    if (creatorBuyVol > 0 && creatorSellVol > creatorBuyVol * 0.5) safetyScore -= 20;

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

  // Status report
  setInterval(() => {
    const elapsed = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
    console.log(
      `\n─── ${elapsed} min | ` +
      `tokens:${tokenCount} trades:${tradeCount} ` +
      `signals:${buySignalCount} rugs:${rugAlertCount} ` +
      `${logStream.getMode()}:${logStream.tradeCount} ───`
    );
  }, 30_000);

  process.on('SIGINT', () => {
    console.log('\n\nDurduruluyor...');
    recorder.stop();
    stream.disconnect();
    logStream.stop();
    console.log(
      `\nOzet: ${tokenCount} token, ${tradeCount} trade, ` +
      `${buySignalCount} buy signal, ${rugAlertCount} rug alert`
    );
    console.log(`Veriler kaydedildi: ./data/recordings/`);
    process.exit(0);
  });

  // Start both streams
  console.log('Baglaniyor...');
  await Promise.all([
    stream.connect(),
    logStream.start(),
  ]);

  console.log('Her iki stream de aktif!');
}

main().catch(err => {
  logger.fatal({ err }, 'Monitor failed');
  process.exit(1);
});
