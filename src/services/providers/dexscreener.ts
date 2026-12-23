import { logger } from '../../utils/logger.js';

const BASE_URL = 'https://api.dexscreener.com';

export interface DexScreenerPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; name: string; symbol: string };
  priceUsd: string;
  volume: { h24: number; h6: number; h1: number; m5: number };
  priceChange: { h24: number; h6: number; h1: number; m5: number };
  liquidity: { usd: number; base: number; quote: number };
  txns: {
    h24: { buys: number; sells: number };
    h6: { buys: number; sells: number };
    h1: { buys: number; sells: number };
    m5: { buys: number; sells: number };
  };
  fdv: number;
  marketCap: number;
  info?: {
    imageUrl?: string;
    websites?: Array<{ url: string }>;
    socials?: Array<{ type: string; url: string }>;
  };
  boosts?: { active: number };
}

export interface DexScreenerBoost {
  url: string;
  chainId: string;
  tokenAddress: string;
  icon?: string;
  name?: string;
  symbol?: string;
  amount: number;
  totalAmount: number;
}

export interface DexScreenerTokenProfile {
  url: string;
  chainId: string;
  tokenAddress: string;
  icon?: string;
  description?: string;
  links?: Array<{ type: string; label: string; url: string }>;
}

export class DexScreenerProvider {
  private lastRequestTime = 0;
  private readonly MIN_INTERVAL_MS = 1100; // ~60 req/min for profile endpoints
  private consecutiveErrors = 0;
  private backoffUntil = 0;

  private isBackedOff(): boolean {
    return Date.now() < this.backoffUntil;
  }

  private recordError(): void {
    this.consecutiveErrors++;
    const backoffMs = Math.min(60_000 * this.consecutiveErrors, 300_000);
    this.backoffUntil = Date.now() + backoffMs;
    if (this.consecutiveErrors <= 2) {
      logger.warn({ backoffMs, errors: this.consecutiveErrors }, 'DexScreener errors — backing off');
    }
  }

  private recordSuccess(): void {
    this.consecutiveErrors = 0;
  }

  private async throttle(): Promise<void> {
    const elapsed = Date.now() - this.lastRequestTime;
    if (elapsed < this.MIN_INTERVAL_MS) {
      await new Promise(r => setTimeout(r, this.MIN_INTERVAL_MS - elapsed));
    }
    this.lastRequestTime = Date.now();
  }

  async getTokenPairs(mintAddress: string): Promise<DexScreenerPair[]> {
    if (this.isBackedOff()) return [];
    try {
      await this.throttle();
      const res = await fetch(`${BASE_URL}/tokens/v1/solana/${mintAddress}`);
      if (!res.ok) return [];
      this.recordSuccess();
      const data = await res.json() as any;
      return Array.isArray(data) ? data : (data.pairs ?? []);
    } catch (err) {
      this.recordError();
      return [];
    }
  }

  async searchToken(query: string): Promise<DexScreenerPair[]> {
    if (this.isBackedOff()) return [];
    try {
      await this.throttle();
      const res = await fetch(`${BASE_URL}/latest/dex/search?q=${encodeURIComponent(query)}`);
      if (!res.ok) return [];
      this.recordSuccess();
      const data = await res.json() as any;
      return data.pairs ?? [];
    } catch (err) {
      this.recordError();
      return [];
    }
  }

  async getLatestBoostedTokens(): Promise<DexScreenerBoost[]> {
    if (this.isBackedOff()) return [];
    try {
      await this.throttle();
      const res = await fetch(`${BASE_URL}/token-boosts/latest/v1`);
      if (!res.ok) return [];
      this.recordSuccess();
      return await res.json() as DexScreenerBoost[];
    } catch (err) {
      this.recordError();
      return [];
    }
  }

  async getTopBoostedTokens(): Promise<DexScreenerBoost[]> {
    if (this.isBackedOff()) return [];
    try {
      await this.throttle();
      const res = await fetch(`${BASE_URL}/token-boosts/top/v1`);
      if (!res.ok) return [];
      this.recordSuccess();
      return await res.json() as DexScreenerBoost[];
    } catch (err) {
      this.recordError();
      return [];
    }
  }

  async getLatestTokenProfiles(): Promise<DexScreenerTokenProfile[]> {
    if (this.isBackedOff()) return [];
    try {
      await this.throttle();
      const res = await fetch(`${BASE_URL}/token-profiles/latest/v1`);
      if (!res.ok) return [];
      this.recordSuccess();
      return await res.json() as DexScreenerTokenProfile[];
    } catch (err) {
      this.recordError();
      return [];
    }
  }

  extractSocialLinks(pair: DexScreenerPair): { twitter?: string; telegram?: string; website?: string } {
    const result: { twitter?: string; telegram?: string; website?: string } = {};
    if (!pair.info) return result;

    for (const social of pair.info.socials ?? []) {
      if (social.type === 'twitter') result.twitter = social.url;
      if (social.type === 'telegram') result.telegram = social.url;
    }
    for (const site of pair.info.websites ?? []) {
      result.website = site.url;
    }
    return result;
  }
}
