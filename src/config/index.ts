import dotenv from 'dotenv';
import type { BotConfig } from '../types/index.js';

dotenv.config();

function env(key: string, fallback?: string): string {
  const val = process.env[key] ?? fallback;
  if (val === undefined) throw new Error(`Missing env: ${key}`);
  return val;
}

function envNum(key: string, fallback: number): number {
  const val = process.env[key];
  return val ? Number(val) : fallback;
}

function envBool(key: string, fallback: boolean): boolean {
  const val = process.env[key];
  if (!val) return fallback;
  return val === 'true' || val === '1';
}

export const config = {
  solana: {
    rpcUrl: env('HELIUS_RPC_URL', env('SOLANA_RPC_URL', 'https://api.mainnet-beta.solana.com')),
    wsUrl: env('SOLANA_WS_URL', 'wss://api.mainnet-beta.solana.com'),
    walletPrivateKey: env('WALLET_PRIVATE_KEY', ''),
    heliusApiKey: env('HELIUS_API_KEY', ''),
    quicknodeRpcUrl: env('QUICKNODE_RPC_URL', ''),
    alchemyRpcUrl: env('ALCHEMY_RPC_URL', ''),
  },

  pumpPortal: {
    wsUrl: env('PUMPPORTAL_WS_URL', 'wss://pumpportal.fun/api/data'),
    apiKey: env('PUMPPORTAL_API_KEY', ''),
  },

  bot: {
    mode: env('MODE', 'dry_run') as BotConfig['mode'],
    maxBuyAmountSOL: envNum('MAX_BUY_AMOUNT_SOL', 0.1),
    slippageBps: envNum('SLIPPAGE_BPS', 1500),
    priorityFeeLamports: envNum('PRIORITY_FEE_LAMPORTS', 100000),
    targetProfitMultiplier: envNum('TARGET_PROFIT_MULTIPLIER', 5),
    stopLossPercentage: envNum('STOP_LOSS_PERCENTAGE', 0.5),
    maxPositions: envNum('MAX_POSITIONS', 5),
    minMarketCapSOL: envNum('MIN_MARKET_CAP_SOL', 1),
    maxMarketCapSOL: envNum('MAX_MARKET_CAP_SOL', 200),
    minHolders: envNum('MIN_HOLDERS', 10),
    maxSingleHolderPct: envNum('MAX_SINGLE_HOLDER_PCT', 0.15),
    requireMintRevoked: envBool('REQUIRE_MINT_REVOKED', true),
    requireFreezeRevoked: envBool('REQUIRE_FREEZE_REVOKED', true),
    monthlyTargetSOL: envNum('MONTHLY_TARGET_SOL', 5),
    minSafetyScore: envNum('MIN_SAFETY_SCORE', 60),
  } satisfies BotConfig,

  logging: {
    level: env('LOG_LEVEL', 'info'),
  },

  // Pump.fun program addresses
  pump: {
    programId: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    feeRecipient: 'CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbCJodKB5CBCM9',
    eventAuthority: 'Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1',
    migrationAuthority: '39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg',
  },
} as const;
