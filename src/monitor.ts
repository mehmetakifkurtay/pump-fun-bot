import { PumpPortalStream } from './services/pumpportal-stream.js';
import { logger } from './utils/logger.js';
import type { TokenCreationEvent, TradeEvent } from './types/index.js';

/**
 * Monitor-only mode: watch Pump.fun in real-time without trading.
 * Useful for understanding the market and testing filters.
 */
async function main() {
  logger.info('=== Pump.fun Monitor Mode ===');
  logger.info('Watching new tokens and trades (no trading)');

  const stream = new PumpPortalStream();
  let tokenCount = 0;
  let tradeCount = 0;

  stream.on('tokenCreated', (event: TokenCreationEvent) => {
    tokenCount++;
    console.log(`\n[NEW TOKEN #${tokenCount}]`);
    console.log(`  Name: ${event.name} ($${event.symbol})`);
    console.log(`  Mint: ${event.mint}`);
    console.log(`  Creator: ${event.creator}`);
    console.log(`  Initial Buy: ${event.initialBuySOL ?? 'N/A'} SOL`);
    console.log(`  Time: ${new Date().toISOString()}`);

    // Subscribe to trades for this token
    stream.subscribeToTokenTrades(event.mint);

    // Unsubscribe after 2 minutes to prevent memory issues
    setTimeout(() => stream.unsubscribeFromTokenTrades(event.mint), 120_000);
  });

  stream.on('trade', (trade: TradeEvent) => {
    tradeCount++;
    const arrow = trade.txType === 'buy' ? '  BUY ' : '  SELL';
    console.log(
      `  ${arrow} ${trade.solAmount.toFixed(4)} SOL | ` +
      `MCap: ${trade.marketCapSol.toFixed(2)} SOL | ` +
      `Trader: ${trade.traderPublicKey.slice(0, 8)}...`
    );
  });

  // Stats every 30 seconds
  setInterval(() => {
    console.log(`\n--- Stats: ${tokenCount} tokens, ${tradeCount} trades ---`);
  }, 30_000);

  process.on('SIGINT', () => {
    stream.disconnect();
    process.exit(0);
  });

  await stream.connect();
}

main().catch(err => {
  logger.fatal({ err }, 'Monitor failed');
  process.exit(1);
});
