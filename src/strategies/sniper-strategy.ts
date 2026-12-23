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
      /flipto diptoo/i, // seen in live data as spam bot
    ];
    for (const p of spamPatterns) {
      if (p.test(event.name)) {
        return { pass: false, reasons: [`Spam name pattern: "${event.name}"`] };
      }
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

    // Whale concentration penalty — strengthened
    if (analysis.holderAnalysis.top1HolderPct > 0.6) {
      adjusted -= 20;
      reasons.push(`WARN: Top holder ${(analysis.holderAnalysis.top1HolderPct * 100).toFixed(0)}% — rug risk`);
    } else if (analysis.holderAnalysis.top1HolderPct > 0.4) {
      adjusted -= 10;
      reasons.push(`Top holder ${(analysis.holderAnalysis.top1HolderPct * 100).toFixed(0)}%`);
    }

    // MCap entry penalty — buying high = catching the top
    if (analysis.currentMarketCapSOL > 80) {
      adjusted -= 10;
      reasons.push(`High MCap entry: ${analysis.currentMarketCapSOL.toFixed(0)} SOL`);
    }

    // Holder count bonus/penalty
    if (analysis.holderAnalysis.totalHolders < 3) {
      adjusted -= 10;
      reasons.push(`Only ${analysis.holderAnalysis.totalHolders} holder(s) — no diversity`);
    } else if (analysis.holderAnalysis.totalHolders >= 10) {
      adjusted += 10;
      reasons.push(`Good holder diversity: ${analysis.holderAnalysis.totalHolders}`);
    }

    // Buy/sell ratio — healthy market has some sells
    if (analysis.buyCount > analysis.sellCount * 3 && analysis.sellCount > 0) {
      adjusted += 5;
      reasons.push('Strong buy/sell ratio');
    } else if (analysis.sellCount > analysis.buyCount) {
      adjusted -= 5;
    }

    adjusted = Math.max(0, Math.min(100, adjusted));

    // === DECISION ===

    if (adjusted >= 70) {
      const amount = this.calculatePositionSize(adjusted, analysis.currentMarketCapSOL);
      return { action: 'buy', confidence: adjusted, reasons, suggestedAmountSOL: amount };
    }

    if (adjusted >= 55) {
      const amount = this.calculatePositionSize(adjusted, analysis.currentMarketCapSOL) * 0.5;
      return {
        action: 'buy',
        confidence: adjusted,
        reasons: [...reasons, 'Reduced position (medium confidence)'],
        suggestedAmountSOL: amount,
      };
    }

    if (adjusted >= 35) {
      return { action: 'watch', confidence: adjusted, reasons: [...reasons, 'Watching'] };
    }

    return { action: 'skip', confidence: 100 - adjusted, reasons: [...reasons, 'Score too low'] };
  }

  private calculatePositionSize(confidence: number, marketCapSOL: number): number {
    let size = config.bot.maxBuyAmountSOL;

    if (confidence < 80) size *= 0.7;
    if (confidence < 60) size *= 0.5;

    // Smaller position for very low mcap (more volatile)
    if (marketCapSOL < 2) size *= 0.5;

    // Larger position for sweet-spot mcap
    if (marketCapSOL >= 5 && marketCapSOL <= 20) size *= 1.2;

    return Math.max(0.01, Math.min(config.bot.maxBuyAmountSOL, size));
  }
}
