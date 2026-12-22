import { BotEngine } from './bot-engine.js';
import { logger } from './utils/logger.js';
import { config } from './config/index.js';
import { getBalance } from './utils/solana.js';

async function main() {
  logger.info('=== Pump.fun Sniper Bot ===');
  logger.info({ mode: config.bot.mode }, 'Operating mode');

  if (config.bot.mode === 'live') {
    try {
      const balance = await getBalance();
      logger.info({ balance: `${balance.toFixed(4)} SOL` }, 'Wallet balance');
      if (balance < 0.05) {
        logger.error('Wallet balance too low. Need at least 0.05 SOL');
        process.exit(1);
      }
    } catch (err) {
      logger.error({ err }, 'Failed to check wallet balance');
      process.exit(1);
    }
  }

  const bot = new BotEngine();

  // Graceful shutdown
  const shutdown = () => {
    logger.info('Shutdown signal received');
    bot.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Status report every 60 seconds
  setInterval(() => {
    logger.info(bot.getStatus(), 'Status report');
  }, 60_000);

  try {
    await bot.start();
  } catch (err) {
    logger.fatal({ err }, 'Failed to start bot');
    process.exit(1);
  }
}

main();
