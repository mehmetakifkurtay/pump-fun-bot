import { logger } from '../utils/logger.js';
import { config } from '../config/index.js';
import { DexScreenerProvider, type DexScreenerPair } from './providers/dexscreener.js';
import { BirdeyeProvider } from './providers/birdeye.js';
import { XTwitterProvider, type Tweet } from './providers/x-twitter.js';
import { analyzeSentiment, batchSentiment, type Sentiment } from './providers/sentiment.js';
import type { SocialSignal } from '../types/index.js';

interface TokenSocialData {
  mint: string;
  symbol: string;
  lastChecked: number;
  dexScreenerData: DexScreenerPairData | null;
  twitterMentions: Tweet[];
  isBoosted: boolean;
  isTrending: boolean;
  hasSocialLinks: boolean;
  boostAmount: number;
}

interface DexScreenerPairData {
  priceChange5m: number;
  priceChange1h: number;
  volume1h: number;
  volume5m: number;
  txnsBuys5m: number;
  txnsSells5m: number;
  txnsBuys1h: number;
  txnsSells1h: number;
  liquidity: number;
  fdv: number;
  hasTwitter: boolean;
  hasTelegram: boolean;
  hasWebsite: boolean;
  pairAddress: string;
}

export class SocialMonitor {
  private tokenSocial = new Map<string, TokenSocialData>();
  private checkInterval: NodeJS.Timeout | null = null;
  private boostedTokensCache: Set<string> = new Set();
  private trendingTokensCache: Set<string> = new Set();
  private lastBoostedCheck = 0;
  private lastTrendingCheck = 0;

  private dexScreener: DexScreenerProvider;
  private birdeye: BirdeyeProvider;
  private xTwitter: XTwitterProvider;

  constructor() {
    this.dexScreener = new DexScreenerProvider();
    this.birdeye = new BirdeyeProvider(
      process.env.BIRDEYE_API_KEY ?? '',
    );
    this.xTwitter = new XTwitterProvider(
      process.env.TWITTER_BEARER_TOKEN ?? '',
      process.env.SOCIALDATA_API_KEY ?? '',
    );

    logger.info({
      dexScreener: 'enabled (free)',
      birdeye: this.birdeye.isConfigured() ? 'enabled' : 'disabled (no API key)',
      xTwitter: this.xTwitter.isConfigured() ? 'enabled' : 'disabled (no API key)',
    }, 'Social monitor providers');
  }

  startMonitoring(intervalMs = 15_000): void {
    logger.info('Social monitor started');
    this.checkInterval = setInterval(() => this.tick(), intervalMs);
    this.tick(); // first tick immediately
  }

  stopMonitoring(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
  }

  trackToken(mint: string, symbol: string): void {
    if (this.tokenSocial.has(mint)) return;
    this.tokenSocial.set(mint, {
      mint,
      symbol,
      lastChecked: 0,
      dexScreenerData: null,
      twitterMentions: [],
      isBoosted: false,
      isTrending: false,
      hasSocialLinks: false,
      boostAmount: 0,
    });
  }

  untrackToken(mint: string): void {
    this.tokenSocial.delete(mint);
  }

  // =========================================================
  //  Main tick — runs every interval
  // =========================================================
  private async tick(): Promise<void> {
    // Refresh global caches (boosted/trending) every 30s
    const now = Date.now();
    if (now - this.lastBoostedCheck > 30_000) {
      await this.refreshBoostedTokens();
      this.lastBoostedCheck = now;
    }
    if (now - this.lastTrendingCheck > 60_000) {
      await this.refreshTrendingTokens();
      this.lastTrendingCheck = now;
    }

    // Check individual tokens
    for (const [mint, data] of this.tokenSocial) {
      if (now - data.lastChecked < 10_000) continue;
      try {
        await this.checkToken(data);
      } catch (err) {
        logger.error({ err, mint }, 'Social check failed');
      }
    }
  }

  // =========================================================
  //  Global cache refreshers
  // =========================================================
  private async refreshBoostedTokens(): Promise<void> {
    try {
      const boosted = await this.dexScreener.getTopBoostedTokens();
      this.boostedTokensCache.clear();
      for (const b of boosted) {
        if (b.chainId === 'solana') {
          this.boostedTokensCache.add(b.tokenAddress);
          // Update any tracked token
          const data = this.tokenSocial.get(b.tokenAddress);
          if (data) {
            data.isBoosted = true;
            data.boostAmount = b.totalAmount;
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Failed to refresh boosted tokens');
    }
  }

  private async refreshTrendingTokens(): Promise<void> {
    if (!this.birdeye.isConfigured()) return;
    try {
      const trending = await this.birdeye.getTrendingTokens(50);
      this.trendingTokensCache.clear();
      for (const t of trending) {
        this.trendingTokensCache.add(t.address);
        const data = this.tokenSocial.get(t.address);
        if (data) {
          data.isTrending = true;
        }
      }
    } catch (err) {
      logger.error({ err }, 'Failed to refresh trending tokens');
    }
  }

  // =========================================================
  //  Per-token check
  // =========================================================
  private async checkToken(data: TokenSocialData): Promise<void> {
    data.lastChecked = Date.now();

    // 1. DexScreener pair data (free, always available)
    await this.fetchDexScreenerData(data);

    // 2. Check boosted cache
    data.isBoosted = this.boostedTokensCache.has(data.mint);

    // 3. Check trending cache
    data.isTrending = this.trendingTokensCache.has(data.mint);

    // 4. Twitter search (if configured)
    if (this.xTwitter.isConfigured()) {
      await this.fetchTwitterMentions(data);
    }
  }

  private async fetchDexScreenerData(data: TokenSocialData): Promise<void> {
    const pairs = await this.dexScreener.getTokenPairs(data.mint);
    if (pairs.length === 0) return;

    // Pick the pair with highest liquidity
    const best = pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];

    const socials = this.dexScreener.extractSocialLinks(best);

    data.dexScreenerData = {
      priceChange5m: best.priceChange?.m5 ?? 0,
      priceChange1h: best.priceChange?.h1 ?? 0,
      volume1h: best.volume?.h1 ?? 0,
      volume5m: best.volume?.m5 ?? 0,
      txnsBuys5m: best.txns?.m5?.buys ?? 0,
      txnsSells5m: best.txns?.m5?.sells ?? 0,
      txnsBuys1h: best.txns?.h1?.buys ?? 0,
      txnsSells1h: best.txns?.h1?.sells ?? 0,
      liquidity: best.liquidity?.usd ?? 0,
      fdv: best.fdv ?? 0,
      hasTwitter: !!socials.twitter,
      hasTelegram: !!socials.telegram,
      hasWebsite: !!socials.website,
      pairAddress: best.pairAddress ?? '',
    };

    data.hasSocialLinks = !!(socials.twitter || socials.telegram || socials.website);
  }

  private async fetchTwitterMentions(data: TokenSocialData): Promise<void> {
    // Search for $SYMBOL OR contract address
    const query = `($${data.symbol} OR ${data.mint}) -is:retweet lang:en`;
    const result = await this.xTwitter.searchRecent(query, 30);
    data.twitterMentions = result.tweets;
  }

  // =========================================================
  //  Scoring API (used by strategy)
  // =========================================================

  getSocialSignal(mint: string): SocialSignal | null {
    const data = this.tokenSocial.get(mint);
    if (!data) return null;

    const mentionCount = data.twitterMentions.length;
    const influencerMentions = data.twitterMentions.filter(
      t => t.authorFollowerCount > 10_000
    ).length;

    let sentiment: Sentiment = 'neutral';
    if (data.twitterMentions.length > 0) {
      const result = batchSentiment(data.twitterMentions.map(t => t.text));
      sentiment = result.dominant;
    }

    return {
      source: 'x',
      mentionCount,
      sentiment,
      influencerMentions,
      timestamp: Date.now(),
    };
  }

  getSocialScore(mint: string): number {
    const data = this.tokenSocial.get(mint);
    if (!data) return 0;

    let score = 0;

    // --- DexScreener signals (0-40 points) ---

    // Boosted token = someone paid to promote it (double-edged signal)
    if (data.isBoosted) {
      score += 10;
      if (data.boostAmount > 500) score += 5; // heavily boosted
    }

    // Has social links = project is more legit
    if (data.hasSocialLinks) score += 10;
    if (data.dexScreenerData?.hasTwitter) score += 3;
    if (data.dexScreenerData?.hasTelegram) score += 3;
    if (data.dexScreenerData?.hasWebsite) score += 4;

    // DexScreener trading momentum
    if (data.dexScreenerData) {
      const d = data.dexScreenerData;

      // Buy/sell ratio in last 5 minutes
      const totalTxn5m = d.txnsBuys5m + d.txnsSells5m;
      if (totalTxn5m > 0) {
        const buyRatio = d.txnsBuys5m / totalTxn5m;
        if (buyRatio > 0.7) score += 10;
        else if (buyRatio > 0.6) score += 5;
      }
    }

    // --- Birdeye trending (0-15 points) ---
    if (data.isTrending) score += 15;

    // --- Twitter signals (0-45 points) ---
    const tweets = data.twitterMentions;

    if (tweets.length > 0) {
      // Volume (0-15)
      if (tweets.length > 20) score += 15;
      else if (tweets.length > 10) score += 10;
      else if (tweets.length > 3) score += 5;

      // Influencer mentions (0-15)
      const influencers = tweets.filter(t => t.authorFollowerCount > 10_000);
      const bigInfluencers = tweets.filter(t => t.authorFollowerCount > 100_000);
      if (bigInfluencers.length > 0) score += 15;
      else if (influencers.length > 2) score += 12;
      else if (influencers.length > 0) score += 8;

      // Engagement (0-5)
      const totalEngagement = tweets.reduce(
        (s, t) => s + t.likeCount + t.retweetCount * 2, 0,
      );
      if (totalEngagement > 500) score += 5;
      else if (totalEngagement > 100) score += 3;

      // Sentiment (0-10)
      const sentimentResult = batchSentiment(tweets.map(t => t.text));
      if (sentimentResult.dominant === 'positive') score += 10;
      else if (sentimentResult.dominant === 'negative') score -= 10;
    }

    return Math.max(0, Math.min(100, score));
  }

  getDetailedReport(mint: string): object | null {
    const data = this.tokenSocial.get(mint);
    if (!data) return null;

    const signal = this.getSocialSignal(mint);
    return {
      mint: data.mint,
      symbol: data.symbol,
      score: this.getSocialScore(mint),
      isBoosted: data.isBoosted,
      boostAmount: data.boostAmount,
      isTrending: data.isTrending,
      hasSocialLinks: data.hasSocialLinks,
      dexScreener: data.dexScreenerData,
      twitter: signal ? {
        mentionCount: signal.mentionCount,
        influencerMentions: signal.influencerMentions,
        sentiment: signal.sentiment,
      } : null,
      providersActive: {
        dexScreener: true,
        birdeye: this.birdeye.isConfigured(),
        xTwitter: this.xTwitter.isConfigured(),
      },
    };
  }

  getTrackedCount(): number {
    return this.tokenSocial.size;
  }
}
