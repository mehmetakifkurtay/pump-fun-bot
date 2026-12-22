import { Connection, PublicKey } from '@solana/web3.js';
import { getConnection } from '../utils/solana.js';
import { logger } from '../utils/logger.js';
import { config } from '../config/index.js';
import type {
  TokenCreationEvent,
  TradeEvent,
  TokenAnalysis,
  HolderAnalysis,
  RiskFlag,
  BondingCurveState,
} from '../types/index.js';

const PUMP_PROGRAM = new PublicKey(config.pump.programId);

export class TokenAnalyzer {
  private connection: Connection;
  private tradeHistory = new Map<string, TradeEvent[]>();
  private knownScamDeployers = new Set<string>();

  constructor() {
    this.connection = getConnection();
  }

  recordTrade(trade: TradeEvent): void {
    const trades = this.tradeHistory.get(trade.mint) ?? [];
    trades.push(trade);
    if (trades.length > 500) trades.shift();
    this.tradeHistory.set(trade.mint, trades);
  }

  async analyzeToken(event: TokenCreationEvent): Promise<TokenAnalysis> {
    const trades = this.tradeHistory.get(event.mint) ?? [];
    const riskFlags: RiskFlag[] = [];

    // Check mint & freeze authority
    const mintAuthorityRevoked = await this.checkMintAuthorityRevoked(event.mint);
    const freezeAuthorityRevoked = await this.checkFreezeAuthorityRevoked(event.mint);

    if (!mintAuthorityRevoked) riskFlags.push('mint_authority_active');
    if (!freezeAuthorityRevoked) riskFlags.push('freeze_authority_active');

    // Check deployer history
    if (this.knownScamDeployers.has(event.creator)) {
      riskFlags.push('known_scam_deployer');
    }

    // Analyze holders from trade data
    const holderAnalysis = this.analyzeHolders(trades);
    if (holderAnalysis.totalHolders < config.bot.minHolders) {
      riskFlags.push('low_holder_count');
    }
    if (holderAnalysis.top1HolderPct > config.bot.maxSingleHolderPct) {
      riskFlags.push('concentrated_holders');
    }

    // Check creator holding
    const creatorTokenPct = this.getCreatorHoldingPct(trades, event.creator);
    if (creatorTokenPct > 0.1) riskFlags.push('high_creator_holding');

    // Detect insider accumulation patterns
    if (this.detectInsiderAccumulation(trades)) {
      riskFlags.push('insider_accumulation');
    }

    // Calculate trade metrics
    const buys = trades.filter(t => t.txType === 'buy');
    const sells = trades.filter(t => t.txType === 'sell');
    const uniqueBuyers = new Set(buys.map(t => t.traderPublicKey)).size;
    const uniqueSellers = new Set(sells.map(t => t.traderPublicKey)).size;
    const volumeSOL = trades.reduce((sum, t) => sum + t.solAmount, 0);

    // Market cap from latest trade
    const latestTrade = trades[trades.length - 1];
    const currentMarketCapSOL = latestTrade?.marketCapSol ?? 0;

    // Bonding curve progress
    const bondingCurveProgress = latestTrade
      ? this.calculateBondingCurveProgress(latestTrade)
      : 0;

    // Safety score (0-100)
    const safetyScore = this.calculateSafetyScore(riskFlags, holderAnalysis, {
      uniqueBuyers,
      uniqueSellers,
      buyCount: buys.length,
      sellCount: sells.length,
    });

    return {
      mint: event.mint,
      name: event.name,
      symbol: event.symbol,
      creator: event.creator,
      safetyScore,
      riskFlags,
      holderAnalysis,
      bondingCurveProgress,
      currentMarketCapSOL,
      volumeSOL,
      buyCount: buys.length,
      sellCount: sells.length,
      uniqueBuyers,
      uniqueSellers,
      creatorTokenPct,
      mintAuthorityRevoked,
      freezeAuthorityRevoked,
      socialSignals: [],
      timestamp: Date.now(),
    };
  }

  private async checkMintAuthorityRevoked(mint: string): Promise<boolean> {
    try {
      const info = await this.connection.getParsedAccountInfo(new PublicKey(mint));
      const data = (info.value?.data as any)?.parsed?.info;
      return data?.mintAuthority === null;
    } catch {
      return false;
    }
  }

  private async checkFreezeAuthorityRevoked(mint: string): Promise<boolean> {
    try {
      const info = await this.connection.getParsedAccountInfo(new PublicKey(mint));
      const data = (info.value?.data as any)?.parsed?.info;
      return data?.freezeAuthority === null;
    } catch {
      return false;
    }
  }

  private analyzeHolders(trades: TradeEvent[]): HolderAnalysis {
    const balances = new Map<string, number>();

    for (const trade of trades) {
      const current = balances.get(trade.traderPublicKey) ?? 0;
      if (trade.txType === 'buy') {
        balances.set(trade.traderPublicKey, current + trade.tokenAmount);
      } else {
        balances.set(trade.traderPublicKey, Math.max(0, current - trade.tokenAmount));
      }
    }

    // Remove zero balances
    for (const [k, v] of balances) {
      if (v <= 0) balances.delete(k);
    }

    const holders = Array.from(balances.entries())
      .sort((a, b) => b[1] - a[1]);

    const totalSupplyHeld = holders.reduce((s, [, v]) => s + v, 0);

    const top10 = holders.slice(0, 10);
    const top10Pct = totalSupplyHeld > 0
      ? top10.reduce((s, [, v]) => s + v, 0) / totalSupplyHeld
      : 0;

    const top1Pct = holders.length > 0 && totalSupplyHeld > 0
      ? holders[0][1] / totalSupplyHeld
      : 0;

    return {
      totalHolders: holders.length,
      top10HolderPct: top10Pct,
      top1HolderPct: top1Pct,
      uniqueWallets: holders.length,
      suspiciousWallets: 0, // TODO: cross-reference with known scam wallets
      clusterCount: 0,      // TODO: wallet clustering analysis
    };
  }

  private getCreatorHoldingPct(trades: TradeEvent[], creator: string): number {
    let creatorBalance = 0;
    let totalBought = 0;

    for (const t of trades) {
      if (t.traderPublicKey === creator) {
        if (t.txType === 'buy') creatorBalance += t.tokenAmount;
        else creatorBalance = Math.max(0, creatorBalance - t.tokenAmount);
      }
      if (t.txType === 'buy') totalBought += t.tokenAmount;
    }

    return totalBought > 0 ? creatorBalance / totalBought : 0;
  }

  private detectInsiderAccumulation(trades: TradeEvent[]): boolean {
    // Flag if a small number of wallets (< 3) account for > 50% of buy volume
    // in the first 30 seconds
    if (trades.length === 0) return false;

    const firstTimestamp = trades[0].timestamp;
    const earlyBuys = trades.filter(
      t => t.txType === 'buy' && t.timestamp - firstTimestamp < 30_000
    );

    if (earlyBuys.length < 3) return false;

    const buyerVolume = new Map<string, number>();
    let totalEarlyVolume = 0;

    for (const t of earlyBuys) {
      buyerVolume.set(t.traderPublicKey, (buyerVolume.get(t.traderPublicKey) ?? 0) + t.solAmount);
      totalEarlyVolume += t.solAmount;
    }

    const sortedBuyers = Array.from(buyerVolume.entries()).sort((a, b) => b[1] - a[1]);
    const top3Volume = sortedBuyers.slice(0, 3).reduce((s, [, v]) => s + v, 0);

    return totalEarlyVolume > 0 && top3Volume / totalEarlyVolume > 0.5;
  }

  private calculateBondingCurveProgress(trade: TradeEvent): number {
    // Approximate: bonding curve fills at ~85 SOL
    const totalSOL = 85;
    return Math.min(100, (trade.vSolInBondingCurve / totalSOL) * 100);
  }

  private calculateSafetyScore(
    flags: RiskFlag[],
    holders: HolderAnalysis,
    metrics: { uniqueBuyers: number; uniqueSellers: number; buyCount: number; sellCount: number },
  ): number {
    let score = 100;

    // Deduct for risk flags
    const flagPenalties: Record<RiskFlag, number> = {
      mint_authority_active: 30,
      freeze_authority_active: 25,
      high_creator_holding: 15,
      concentrated_holders: 20,
      low_holder_count: 10,
      known_scam_deployer: 50,
      duplicate_name: 5,
      low_liquidity: 10,
      insider_accumulation: 25,
      rapid_sells_after_buy: 15,
    };

    for (const flag of flags) {
      score -= flagPenalties[flag] ?? 5;
    }

    // Bonus for organic activity patterns
    if (metrics.uniqueBuyers > 20) score += 5;
    if (holders.totalHolders > 50) score += 5;
    if (metrics.buyCount > 0 && metrics.sellCount / metrics.buyCount < 0.3) score += 5;

    return Math.max(0, Math.min(100, score));
  }

  clearTokenData(mint: string): void {
    this.tradeHistory.delete(mint);
  }
}
