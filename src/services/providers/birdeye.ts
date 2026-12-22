import { logger } from '../../utils/logger.js';

const BASE_URL = 'https://public-api.birdeye.so';

export interface BirdeyeTrendingToken {
  address: string;
  symbol: string;
  name: string;
  price: number;
  volume24h: number;
  volume24hChangePercent: number;
  liquidity: number;
  marketCap: number;
  rank: number;
}

export class BirdeyeProvider {
  private apiKey: string;
  private lastRequestTime = 0;
  private readonly MIN_INTERVAL_MS = 500;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0 && this.apiKey !== 'your_birdeye_api_key';
  }

  private async throttle(): Promise<void> {
    const elapsed = Date.now() - this.lastRequestTime;
    if (elapsed < this.MIN_INTERVAL_MS) {
      await new Promise(r => setTimeout(r, this.MIN_INTERVAL_MS - elapsed));
    }
    this.lastRequestTime = Date.now();
  }

  private headers(): Record<string, string> {
    return {
      'X-API-KEY': this.apiKey,
      'x-chain': 'solana',
      'Accept': 'application/json',
    };
  }

  async getTrendingTokens(limit = 20): Promise<BirdeyeTrendingToken[]> {
    if (!this.isConfigured()) return [];
    try {
      await this.throttle();
      const params = new URLSearchParams({
        sort_by: 'rank',
        sort_type: 'asc',
        offset: '0',
        limit: limit.toString(),
      });
      const res = await fetch(`${BASE_URL}/defi/token_trending?${params}`, {
        headers: this.headers(),
      });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'Birdeye trending request failed');
        return [];
      }
      const data = await res.json() as any;
      return (data.data?.items ?? []).map((item: any) => ({
        address: item.address,
        symbol: item.symbol,
        name: item.name,
        price: item.price ?? 0,
        volume24h: item.volume24h ?? item.v24hUSD ?? 0,
        volume24hChangePercent: item.volume24hChangePercent ?? item.v24hChangePercent ?? 0,
        liquidity: item.liquidity ?? 0,
        marketCap: item.mc ?? item.marketCap ?? 0,
        rank: item.rank ?? 0,
      }));
    } catch (err) {
      logger.error({ err }, 'Birdeye getTrending failed');
      return [];
    }
  }

  async isTokenTrending(mintAddress: string): Promise<boolean> {
    const trending = await this.getTrendingTokens(50);
    return trending.some(t => t.address === mintAddress);
  }
}
