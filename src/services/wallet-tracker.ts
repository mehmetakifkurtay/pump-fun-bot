import { logger } from '../utils/logger.js';

interface WalletProfile {
  address: string;
  buys: number;
  sells: number;
  profitableTrades: number;
  totalBuySOL: number;
  totalSellSOL: number;
  tokensTraded: Set<string>;
  lastSeen: number;
}

export class WalletTracker {
  private wallets = new Map<string, WalletProfile>();
  private readonly MAX_WALLETS = 2000;
  private readonly CLEANUP_AGE_MS = 60 * 60 * 1000; // 1 hour

  recordBuy(address: string, mint: string, solAmount: number): void {
    const profile = this.getOrCreate(address);
    profile.buys++;
    profile.totalBuySOL += solAmount;
    profile.tokensTraded.add(mint);
    profile.lastSeen = Date.now();
  }

  recordSell(address: string, mint: string, solAmount: number): void {
    const profile = this.getOrCreate(address);
    profile.sells++;
    profile.totalSellSOL += solAmount;
    profile.tokensTraded.add(mint);
    profile.lastSeen = Date.now();

    if (profile.totalSellSOL > profile.totalBuySOL) {
      profile.profitableTrades++;
    }
  }

  getWalletScore(address: string): number {
    const profile = this.wallets.get(address);
    if (!profile) return 0;

    let score = 0;

    // Active trader bonus
    if (profile.buys >= 5) score += 10;
    else if (profile.buys >= 3) score += 5;

    // Profitable trader bonus
    const profitRatio = profile.buys > 0 ? profile.profitableTrades / profile.buys : 0;
    if (profitRatio > 0.5 && profile.buys >= 3) {
      score += 15;
    } else if (profitRatio > 0.3) {
      score += 8;
    }

    // High volume trader
    if (profile.totalBuySOL > 5) score += 10;
    else if (profile.totalBuySOL > 1) score += 5;

    // Diversified (trades many tokens)
    if (profile.tokensTraded.size >= 5) score += 5;

    return Math.min(30, score);
  }

  evaluateTokenBuyers(buyerAddresses: string[]): {
    smartBuyerCount: number;
    avgBuyerScore: number;
    hasWhale: boolean;
  } {
    let totalScore = 0;
    let smartCount = 0;
    let hasWhale = false;

    for (const addr of buyerAddresses) {
      const score = this.getWalletScore(addr);
      totalScore += score;
      if (score >= 15) {
        smartCount++;
      }
      const profile = this.wallets.get(addr);
      if (profile && profile.totalBuySOL > 10) {
        hasWhale = true;
      }
    }

    return {
      smartBuyerCount: smartCount,
      avgBuyerScore: buyerAddresses.length > 0 ? totalScore / buyerAddresses.length : 0,
      hasWhale,
    };
  }

  cleanup(): void {
    const cutoff = Date.now() - this.CLEANUP_AGE_MS;
    for (const [addr, profile] of this.wallets) {
      if (profile.lastSeen < cutoff) {
        this.wallets.delete(addr);
      }
    }

    // If still too many, remove lowest activity
    if (this.wallets.size > this.MAX_WALLETS) {
      const sorted = [...this.wallets.entries()]
        .sort((a, b) => a[1].buys - b[1].buys);
      const toRemove = sorted.slice(0, sorted.length - this.MAX_WALLETS);
      for (const [addr] of toRemove) {
        this.wallets.delete(addr);
      }
    }
  }

  getStats(): { trackedWallets: number; smartWallets: number } {
    let smart = 0;
    for (const [, p] of this.wallets) {
      if (this.getWalletScore(p.address) >= 15) smart++;
    }
    return { trackedWallets: this.wallets.size, smartWallets: smart };
  }

  private getOrCreate(address: string): WalletProfile {
    let profile = this.wallets.get(address);
    if (!profile) {
      profile = {
        address,
        buys: 0,
        sells: 0,
        profitableTrades: 0,
        totalBuySOL: 0,
        totalSellSOL: 0,
        tokensTraded: new Set(),
        lastSeen: Date.now(),
      };
      this.wallets.set(address, profile);
    }
    return profile;
  }
}
