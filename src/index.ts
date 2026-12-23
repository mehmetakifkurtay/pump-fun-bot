import { BotEngine } from './bot-engine.js';
import { logger } from './utils/logger.js';
import { config } from './config/index.js';
import { getBalance } from './utils/solana.js';
import { rpcManager } from './services/rpc-manager.js';

async function main() {
  logger.info('════════════════════════════════════════');
  logger.info('  Pump.fun Sniper Bot — Real Trade Mode ');
  logger.info('════════════════════════════════════════');

  const rpcInfo = rpcManager.getEndpointInfo();
  logger.info({
    mode: config.bot.mode,
    rpc: rpcInfo.name,
    premium: rpcManager.hasPremiumRpc(),
    maxBuy: `${config.bot.maxBuyAmountSOL} SOL`,
    target: `${config.bot.targetProfitMultiplier}x`,
    stopLoss: `${(config.bot.stopLossPercentage * 100).toFixed(0)}%`,
    maxPositions: config.bot.maxPositions,
    slippage: `${config.bot.slippageBps}bps`,
  }, 'Configuration');

  if (config.bot.mode === 'live') {
    if (!process.env.WALLET_PRIVATE_KEY) {
      logger.error('WALLET_PRIVATE_KEY required for live mode. Set it in .env');
      process.exit(1);
    }

    try {
      const balance = await getBalance();
      logger.info({ balance: `${balance.toFixed(4)} SOL` }, 'Wallet balance');

      if (balance < config.bot.maxBuyAmountSOL + 0.01) {
        logger.error({
          balance,
          needed: config.bot.maxBuyAmountSOL + 0.01,
        }, 'Wallet balance too low for configured buy size');
        process.exit(1);
      }
    } catch (err) {
      logger.error({ err }, 'Failed to check wallet balance — is RPC working?');
      process.exit(1);
    }

    logger.warn('LIVE MODE — REAL SOL WILL BE USED!');
  } else {
    logger.info('DRY RUN mode — no real trades will be executed');
  }

  const bot = new BotEngine();

  const shutdown = () => {
    logger.info('Shutdown signal received');
    bot.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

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
