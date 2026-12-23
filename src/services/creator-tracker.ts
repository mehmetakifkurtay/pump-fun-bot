import { logger } from '../utils/logger.js';

interface CreatorProfile {
  address: string;
  tokenCount: number;
  firstSeen: number;
  lastSeen: number;
  tokens: Array<{ mint: string; name: string; initialBuySOL: number; timestamp: number }>;
  avgInitialBuy: number;
  rugCount: number;
}

export class CreatorTracker {
  private creators = new Map<string, CreatorProfile>();
  private readonly SPAM_THRESHOLD = 3; // 3+ tokens in tracking window = spam
  private readonly TRACKING_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

  recordCreation(creator: string, mint: string, name: string, initialBuySOL: number): void {
    const now = Date.now();
    let profile = this.creators.get(creator);

    if (!profile) {
      profile = {
        address: creator,
        tokenCount: 0,
        firstSeen: now,
        lastSeen: now,
        tokens: [],
        avgInitialBuy: 0,
        rugCount: 0,
      };
      this.creators.set(creator, profile);
    }

    profile.tokenCount++;
    profile.lastSeen = now;
    profile.tokens.push({ mint, name, initialBuySOL, timestamp: now });

    // Keep only recent tokens
    profile.tokens = profile.tokens.filter(t => now - t.timestamp < this.TRACKING_WINDOW_MS);
    profile.tokenCount = profile.tokens.length;

    const totalBuy = profile.tokens.reduce((s, t) => s + t.initialBuySOL, 0);
    profile.avgInitialBuy = profile.tokens.length > 0 ? totalBuy / profile.tokens.length : 0;
  }

  recordRug(creator: string): void {
    const profile = this.creators.get(creator);
    if (profile) profile.rugCount++;
  }

  evaluate(creator: string): {
    isSpammer: boolean;
    isKnownRugger: boolean;
    recentTokens: number;
    trustScore: number; // 0-100
    reasons: string[];
  } {
    const profile = this.creators.get(creator);
    const reasons: string[] = [];

    if (!profile) {
      return { isSpammer: false, isKnownRugger: false, recentTokens: 0, trustScore: 50, reasons: ['New creator'] };
    }

    let trustScore = 50;
    const isSpammer = profile.tokenCount >= this.SPAM_THRESHOLD;
    const isKnownRugger = profile.rugCount >= 2;

    if (isSpammer) {
      trustScore -= 40;
      reasons.push(`Spam deployer: ${profile.tokenCount} tokens in ${this.TRACKING_WINDOW_MS / 60000}min`);
    }

    if (isKnownRugger) {
      trustScore -= 50;
      reasons.push(`Known rugger: ${profile.rugCount} rugs`);
    } else if (profile.rugCount === 1) {
      trustScore -= 25;
      reasons.push('1 previous rug');
    }

    // Low initial buys = likely spam
    if (profile.avgInitialBuy < 0.1) {
      trustScore -= 15;
      reasons.push(`Low avg initial buy: ${profile.avgInitialBuy.toFixed(3)} SOL`);
    }

    // Multiple tokens with same tiny buy = bot deployer
    if (profile.tokenCount >= 2 && profile.avgInitialBuy < 0.07) {
      trustScore -= 20;
      reasons.push('Bot deployer pattern');
    }

    trustScore = Math.max(0, Math.min(100, trustScore));

    return {
      isSpammer,
      isKnownRugger,
      recentTokens: profile.tokenCount,
      trustScore,
      reasons,
    };
  }

  cleanup(): void {
    const now = Date.now();
    for (const [addr, profile] of this.creators) {
      if (now - profile.lastSeen > this.TRACKING_WINDOW_MS * 2) {
        this.creators.delete(addr);
      }
    }
  }

  getStats(): { tracked: number; spammers: number; ruggers: number } {
    let spammers = 0;
    let ruggers = 0;
    for (const p of this.creators.values()) {
      if (p.tokenCount >= this.SPAM_THRESHOLD) spammers++;
      if (p.rugCount >= 2) ruggers++;
    }
    return { tracked: this.creators.size, spammers, ruggers };
  }
}
