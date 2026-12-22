import { logger } from '../utils/logger.js';
import { config } from '../config/index.js';
import type { TokenAnalysis } from '../types/index.js';

export interface StrategyDecision {
  action: 'buy' | 'skip' | 'watch';
  confidence: number;  // 0-100
  reasons: string[];
  suggestedAmountSOL?: number;
}

export class SniperStrategy {
  /**
   * Main decision engine: should we buy this token?
   *
   * Combines safety score, momentum score, and social signals
   * into a single buy/skip/watch decision.
   */
  evaluate(
    analysis: TokenAnalysis,
    momentumScore: number,
    socialScore: number,
    momentumReasons: string[],
  ): StrategyDecision {
    const reasons: string[] = [];

    // === HARD FILTERS (instant reject) ===

    if (analysis.safetyScore < config.bot.minSafetyScore) {
      return {
        action: 'skip',
        confidence: 95,
        reasons: [`Safety score too low: ${analysis.safetyScore}/100`],
      };
    }

    if (config.bot.requireMintRevoked && !analysis.mintAuthorityRevoked) {
      return {
        action: 'skip',
        confidence: 100,
        reasons: ['Mint authority not revoked'],
      };
    }

    if (config.bot.requireFreezeRevoked && !analysis.freezeAuthorityRevoked) {
      return {
        action: 'skip',
        confidence: 100,
        reasons: ['Freeze authority not revoked'],
      };
    }

    if (analysis.riskFlags.includes('known_scam_deployer')) {
      return {
        action: 'skip',
        confidence: 100,
        reasons: ['Known scam deployer'],
      };
    }

    if (analysis.currentMarketCapSOL > config.bot.maxMarketCapSOL) {
      return {
        action: 'skip',
        confidence: 90,
        reasons: [`Market cap too high: ${analysis.currentMarketCapSOL.toFixed(1)} SOL`],
      };
    }

    if (analysis.currentMarketCapSOL < config.bot.minMarketCapSOL) {
      return {
        action: 'watch',
        confidence: 50,
        reasons: [`Market cap too low: ${analysis.currentMarketCapSOL.toFixed(2)} SOL, watching`],
      };
    }

    // === SCORING ===

    // Weighted composite score
    const weights = { safety: 0.30, momentum: 0.50, social: 0.20 };
    const compositeScore =
      analysis.safetyScore * weights.safety +
      momentumScore * weights.momentum +
      socialScore * weights.social;

    reasons.push(`Composite: ${compositeScore.toFixed(0)}/100`);
    reasons.push(`Safety: ${analysis.safetyScore}, Momentum: ${momentumScore}, Social: ${socialScore}`);
    reasons.push(...momentumReasons);

    // === DECISION ===

    if (compositeScore >= 70) {
      // Strong signal - buy with full size
      const amount = this.calculatePositionSize(compositeScore, analysis.currentMarketCapSOL);
      return {
        action: 'buy',
        confidence: compositeScore,
        reasons,
        suggestedAmountSOL: amount,
      };
    }

    if (compositeScore >= 50) {
      // Decent signal - buy with reduced size
      const amount = this.calculatePositionSize(compositeScore, analysis.currentMarketCapSOL) * 0.5;
      return {
        action: 'buy',
        confidence: compositeScore,
        reasons: [...reasons, 'Reduced position (medium confidence)'],
        suggestedAmountSOL: amount,
      };
    }

    if (compositeScore >= 30) {
      return {
        action: 'watch',
        confidence: compositeScore,
        reasons: [...reasons, 'Watching for momentum improvement'],
      };
    }

    return {
      action: 'skip',
      confidence: 100 - compositeScore,
      reasons: [...reasons, 'Score too low'],
    };
  }

  private calculatePositionSize(confidence: number, marketCapSOL: number): number {
    let size = config.bot.maxBuyAmountSOL;

    // Scale down for lower confidence
    if (confidence < 80) size *= 0.7;
    if (confidence < 60) size *= 0.5;

    // Scale down for very low market cap (more volatile)
    if (marketCapSOL < 2) size *= 0.5;

    return Math.max(0.01, size);
  }
}
