import { logger } from '../utils/logger.js';
import { config } from '../config/index.js';
import type { TokenAnalysis } from '../types/index.js';

export interface StrategyDecision {
  action: 'buy' | 'skip' | 'watch';
  confidence: number;  // 0-100
  reasons: string[];
  suggestedAmountSOL?: number;
}

export interface PreFilterResult {
  pass: boolean;
  reasons: string[];
}

export class SniperStrategy {

  // ─── Tier 1: Pre-filter on token creation (no trades needed) ───
  preFilter(event: {
    name: string;
    symbol: string;
    creator: string;
    initialBuySOL?: number;
    creatorTrust: number;
    creatorReasons: string[];
    isSpammer: boolean;
    isKnownRugger: boolean;
  }): PreFilterResult {
    const reasons: string[] = [];

    // Known rugger or spammer — instant reject
    if (event.isKnownRugger) {
      return { pass: false, reasons: ['Known rug deployer'] };
    }
    if (event.isSpammer) {
      return { pass: false, reasons: ['Spam deployer (3+ tokens in 10min)'] };
    }

    // No name/symbol — spam
    if (!event.name?.trim() || !event.symbol?.trim()) {
      return { pass: false, reasons: ['No name or symbol'] };
    }

    // Initial buy too small — not committed creator
    const initBuy = event.initialBuySOL ?? 0;
    if (initBuy < 0.3) {
      return { pass: false, reasons: [`Initial buy too low: ${initBuy.toFixed(2)} SOL (min 0.3)`] };
    }

    // Initial buy suspiciously large — likely insider with exit plan
    if (initBuy > 30) {
      return { pass: false, reasons: [`Initial buy too high: ${initBuy.toFixed(2)} SOL (max 30)`] };
    }

    // Creator trust too low
    if (event.creatorTrust < 20) {
      return { pass: false, reasons: [`Creator trust too low: ${event.creatorTrust}`, ...event.creatorReasons] };
    }

    // Spam name patterns
    const name = event.name.toLowerCase();
    const spamPatterns = [
      /^test/i, /^aaa/i, /^asdf/i, /^qwer/i,
      /flipto diptoo/i,
    ];
    for (const p of spamPatterns) {
      if (p.test(event.name)) {
        return { pass: false, reasons: [`Spam name pattern: "${event.name}"`] };
      }
    }

    // Gibberish name filter: too many consonant clusters or non-ascii
    const sym = event.symbol.toUpperCase();
    if (sym.length > 10) {
      return { pass: false, reasons: [`Symbol too long: "${sym}"`] };
    }
    // Names with 5+ consecutive consonants are likely random
    if (/[bcdfghjklmnpqrstvwxyz]{5,}/i.test(name)) {
      return { pass: false, reasons: [`Gibberish name: "${event.name}"`] };
    }
    // All numbers or single char symbol
    if (/^\d+$/.test(sym) && sym.length > 4) {
      return { pass: false, reasons: [`Numeric-only symbol: "${sym}"`] };
    }

    // Passed pre-filters
    if (initBuy >= 1) reasons.push(`Good initial buy: ${initBuy.toFixed(2)} SOL`);
    if (event.creatorTrust > 40) reasons.push(`Creator trust: ${event.creatorTrust}`);

    return { pass: true, reasons };
  }

  // ─── Tier 2: Full evaluation (after collecting trades) ─────────
  evaluate(
    analysis: TokenAnalysis,
    momentumScore: number,
    socialScore: number,
    momentumReasons: string[],
    creatorTrust: number,
    adaptive?: {
      themeBonus: number;
      themePenalty: number;
      themes: string[];
      penaltyReasons: string[];
      buyThreshold: number;
      fullBuyThreshold: number;
      positionSizeMultiplier: number;
      smartBuyerCount: number;
      avgBuyerScore: number;
      hasWhale: boolean;
    },
  ): StrategyDecision {
    const reasons: string[] = [];

    // === HARD FILTERS ===

    // Hard safety reject only for truly dangerous tokens
    if (analysis.safetyScore < 25) {
      return {
        action: 'skip',
        confidence: 95,
        reasons: [`Safety score too low: ${analysis.safetyScore}/100`],
      };
    }

    if (analysis.riskFlags.includes('known_scam_deployer')) {
      return { action: 'skip', confidence: 100, reasons: ['Known scam deployer'] };
    }

    if (analysis.currentMarketCapSOL > config.bot.maxMarketCapSOL) {
      return { action: 'skip', confidence: 90, reasons: [`MCap too high: ${analysis.currentMarketCapSOL.toFixed(1)} SOL`] };
    }

    // === SCORING (adjusted for no social data reality) ===

    // When social is 0, redistribute weight to safety + momentum + creator
    const hasSocial = socialScore > 0;
    const weights = hasSocial
      ? { safety: 0.25, momentum: 0.40, social: 0.15, creator: 0.20 }
      : { safety: 0.30, momentum: 0.45, social: 0.00, creator: 0.25 };

    const compositeScore =
      analysis.safetyScore * weights.safety +
      momentumScore * weights.momentum +
      socialScore * weights.social +
      creatorTrust * weights.creator;

    reasons.push(`Score: ${compositeScore.toFixed(0)}/100 (S:${analysis.safetyScore} M:${momentumScore} C:${creatorTrust})`);
    reasons.push(...momentumReasons.slice(0, 3));

    // === BONUS/PENALTY ===

    let adjusted = compositeScore;

    // Volume bonus: high SOL volume = real interest
    if (analysis.volumeSOL > 5) {
      adjusted += 8;
      reasons.push(`High volume: ${analysis.volumeSOL.toFixed(1)} SOL`);
    } else if (analysis.volumeSOL > 2) {
      adjusted += 4;
    }

    // Holder diversity bonus
    if (analysis.holderAnalysis.totalHolders > 20) {
      adjusted += 5;
      reasons.push(`Good holder count: ${analysis.holderAnalysis.totalHolders}`);
    }

    // Whale concentration penalty
    if (analysis.holderAnalysis.top1HolderPct > 0.7) {
      adjusted -= 10;
      reasons.push(`Top holder ${(analysis.holderAnalysis.top1HolderPct * 100).toFixed(0)}%`);
    }

    // Holder diversity bonus
    if (analysis.holderAnalysis.totalHolders >= 10) {
      adjusted += 8;
      reasons.push(`Good holder diversity: ${analysis.holderAnalysis.totalHolders}`);
    } else if (analysis.holderAnalysis.totalHolders >= 5) {
      adjusted += 5;
    }

    // Buy/sell ratio — healthy market has some sells
    if (analysis.buyCount > analysis.sellCount * 3 && analysis.sellCount > 0) {
      adjusted += 5;
      reasons.push('Strong buy/sell ratio');
    } else if (analysis.sellCount > analysis.buyCount) {
      adjusted -= 5;
    }

    // Theme bonus/penalty from trending theme detector
    if (adaptive) {
      if (adaptive.themeBonus > 0) {
        adjusted += adaptive.themeBonus;
        reasons.push(`Trending theme: ${adaptive.themes.join(', ')} (+${adaptive.themeBonus})`);
      }
      if (adaptive.themePenalty < 0) {
        adjusted += adaptive.themePenalty;
        reasons.push(`Rug pattern: ${adaptive.penaltyReasons.join(', ')} (${adaptive.themePenalty})`);
      }

      // Smart wallet bonus
      if (adaptive.smartBuyerCount > 0) {
        const walletBonus = Math.min(15, adaptive.smartBuyerCount * 8);
        adjusted += walletBonus;
        reasons.push(`Smart wallets: ${adaptive.smartBuyerCount} (+${walletBonus})`);
      }
      if (adaptive.hasWhale) {
        adjusted += 5;
        reasons.push('Whale buyer detected');
      }
    }

    adjusted = Math.max(0, Math.min(100, adjusted));

    // === DECISION (thresholds adapt to win rate) ===

    const fullThreshold = adaptive?.fullBuyThreshold ?? 60;
    const scalpThreshold = adaptive?.buyThreshold ?? 45;
    const sizeMult = adaptive?.positionSizeMultiplier ?? 1.0;

    if (adjusted >= fullThreshold) {
      const amount = this.calculatePositionSize(adjusted, analysis.currentMarketCapSOL) * sizeMult;
      return { action: 'buy', confidence: adjusted, reasons, suggestedAmountSOL: amount };
    }

    if (adjusted >= scalpThreshold) {
      const amount = this.calculatePositionSize(adjusted, analysis.currentMarketCapSOL) * 0.5 * sizeMult;
      return {
        action: 'buy',
        confidence: adjusted,
        reasons: [...reasons, 'Scalp position (medium confidence)'],
        suggestedAmountSOL: amount,
      };
    }

    if (adjusted >= 30) {
      return { action: 'watch', confidence: adjusted, reasons: [...reasons, 'Watching'] };
    }

    return { action: 'skip', confidence: 100 - adjusted, reasons: [...reasons, 'Score too low'] };
  }

  private calculatePositionSize(confidence: number, marketCapSOL: number): number {
    const max = config.bot.maxBuyAmountSOL;

    // Scale linearly: 40 score → 30% of max, 60 → 60%, 80+ → 100%
    const scaleFactor = Math.min(1, Math.max(0.3, (confidence - 30) / 50));
    let size = max * scaleFactor;

    // MCap sweet spot bonus (30-100 SOL = most liquid new tokens)
    if (marketCapSOL >= 30 && marketCapSOL <= 100) size *= 1.1;
    // Very low MCap = more volatile, reduce
    else if (marketCapSOL < 10) size *= 0.6;

    return Math.max(0.01, Math.min(max, size));
  }
}
