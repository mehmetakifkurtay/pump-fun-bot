export interface TokenCreationEvent {
  signature: string;
  mint: string;
  name: string;
  symbol: string;
  uri: string;         // metadata URI
  creator: string;     // deployer wallet
  timestamp: number;
  initialBuySOL?: number;
  bondingCurveAddress: string;
}

export interface TradeEvent {
  signature: string;
  mint: string;
  traderPublicKey: string;
  txType: 'buy' | 'sell';
  tokenAmount: number;
  solAmount: number;
  newTokenBalance: number;
  bondingCurveKey: string;
  vTokensInBondingCurve: number;
  vSolInBondingCurve: number;
  marketCapSol: number;
  timestamp: number;
}

export interface TokenAnalysis {
  mint: string;
  name: string;
  symbol: string;
  creator: string;
  safetyScore: number;        // 0-100
  riskFlags: RiskFlag[];
  holderAnalysis: HolderAnalysis;
  bondingCurveProgress: number; // 0-100%
  currentMarketCapSOL: number;
  volumeSOL: number;
  buyCount: number;
  sellCount: number;
  uniqueBuyers: number;
  uniqueSellers: number;
  creatorTokenPct: number;
  mintAuthorityRevoked: boolean;
  freezeAuthorityRevoked: boolean;
  socialSignals: SocialSignal[];
  timestamp: number;
}

export interface HolderAnalysis {
  totalHolders: number;
  top10HolderPct: number;    // % held by top 10
  top1HolderPct: number;     // % held by #1 holder
  uniqueWallets: number;
  suspiciousWallets: number; // wallets linked to known scams
  clusterCount: number;      // groups of related wallets
}

export type RiskFlag =
  | 'mint_authority_active'
  | 'freeze_authority_active'
  | 'high_creator_holding'
  | 'concentrated_holders'
  | 'low_holder_count'
  | 'known_scam_deployer'
  | 'duplicate_name'
  | 'low_liquidity'
  | 'insider_accumulation'
  | 'rapid_sells_after_buy';

export interface SocialSignal {
  source: 'x' | 'telegram' | 'other';
  mentionCount: number;
  sentiment: 'positive' | 'neutral' | 'negative';
  influencerMentions: number;
  timestamp: number;
}

export interface Position {
  id: string;
  mint: string;
  symbol: string;
  entryPriceSOL: number;
  entryMarketCapSOL: number;
  tokenAmount: number;
  solInvested: number;
  currentPriceSOL: number;
  currentValueSOL: number;
  profitMultiplier: number;   // current_value / invested
  peakMultiplier: number;     // highest multiplier reached (for trailing stop)
  lowestMultiplier: number;   // lowest multiplier reached (for recovery detection)
  recovered: boolean;         // true if position dipped and recovered
  lastTradeTime: number;      // timestamp of last trade for dead token detection
  entryTimestamp: number;
  status: 'open' | 'closed' | 'pending';
  partialSold: boolean;       // true if any partial sold
  partialSoldAmount: number;  // total SOL received from partial sells
  partialStage: number;       // 0 = none, 1 = scalp1 (30%), 2 = scalp2 (30% more)
  remainingPct: number;       // fraction of original position still held (1.0 = full)
  exitPriceSOL?: number;
  exitTimestamp?: number;
  exitReason?: 'target_hit' | 'stop_loss' | 'trailing_stop' | 'partial_profit' | 'rug_detected' | 'manual' | 'timeout' | 'scalp_timeout';
}

export interface BotConfig {
  mode: 'dry_run' | 'live';
  maxBuyAmountSOL: number;
  slippageBps: number;
  priorityFeeLamports: number;
  targetProfitMultiplier: number;
  stopLossPercentage: number;
  maxPositions: number;
  minMarketCapSOL: number;
  maxMarketCapSOL: number;
  minHolders: number;
  maxSingleHolderPct: number;
  requireMintRevoked: boolean;
  requireFreezeRevoked: boolean;
  monthlyTargetSOL: number;
  minSafetyScore: number;
}

export interface BotState {
  isRunning: boolean;
  startTime: number;
  totalTradesExecuted: number;
  totalProfitSOL: number;
  monthlyProfitSOL: number;
  positions: Position[];
  tokensAnalyzed: number;
  tokensSkipped: number;
  targetReached: boolean;
}

export interface BondingCurveState {
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
}
