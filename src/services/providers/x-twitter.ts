import { logger } from '../../utils/logger.js';

export interface Tweet {
  id: string;
  text: string;
  authorId: string;
  authorUsername: string;
  authorFollowerCount: number;
  createdAt: string;
  likeCount: number;
  retweetCount: number;
  replyCount: number;
}

export interface XSearchResult {
  tweets: Tweet[];
  totalResults: number;
}

/**
 * X/Twitter search provider.
 *
 * Supports two backends:
 * 1. Official X API v2 (requires TWITTER_BEARER_TOKEN, $200+/mo)
 * 2. SocialData.tools (requires SOCIALDATA_API_KEY, ~$0.20/1K results)
 *
 * Set the appropriate env var to activate.
 */
export class XTwitterProvider {
  private bearerToken: string;
  private socialDataKey: string;
  private lastRequestTime = 0;
  private readonly MIN_INTERVAL_MS = 2000;

  constructor(bearerToken: string, socialDataKey: string) {
    this.bearerToken = bearerToken;
    this.socialDataKey = socialDataKey;
  }

  isConfigured(): boolean {
    return this.hasOfficialApi() || this.hasSocialData();
  }

  private hasOfficialApi(): boolean {
    return this.bearerToken.length > 0 && !this.bearerToken.startsWith('your_');
  }

  private hasSocialData(): boolean {
    return this.socialDataKey.length > 0 && !this.socialDataKey.startsWith('your_');
  }

  private async throttle(): Promise<void> {
    const elapsed = Date.now() - this.lastRequestTime;
    if (elapsed < this.MIN_INTERVAL_MS) {
      await new Promise(r => setTimeout(r, this.MIN_INTERVAL_MS - elapsed));
    }
    this.lastRequestTime = Date.now();
  }

  async searchRecent(query: string, maxResults = 20): Promise<XSearchResult> {
    if (this.hasOfficialApi()) {
      return this.searchViaOfficialApi(query, maxResults);
    }
    if (this.hasSocialData()) {
      return this.searchViaSocialData(query, maxResults);
    }
    return { tweets: [], totalResults: 0 };
  }

  // --- Official X API v2 ---
  private async searchViaOfficialApi(query: string, maxResults: number): Promise<XSearchResult> {
    try {
      await this.throttle();
      const params = new URLSearchParams({
        query,
        max_results: Math.min(maxResults, 100).toString(),
        'tweet.fields': 'created_at,public_metrics,author_id',
        expansions: 'author_id',
        'user.fields': 'username,public_metrics',
      });

      const res = await fetch(
        `https://api.x.com/2/tweets/search/recent?${params}`,
        {
          headers: { Authorization: `Bearer ${this.bearerToken}` },
        },
      );

      if (!res.ok) {
        const errText = await res.text();
        logger.warn({ status: res.status, body: errText.slice(0, 200) }, 'X API search failed');
        return { tweets: [], totalResults: 0 };
      }

      const data = await res.json() as any;
      const users = new Map<string, any>();
      for (const u of data.includes?.users ?? []) {
        users.set(u.id, u);
      }

      const tweets: Tweet[] = (data.data ?? []).map((t: any) => {
        const user = users.get(t.author_id);
        return {
          id: t.id,
          text: t.text,
          authorId: t.author_id,
          authorUsername: user?.username ?? '',
          authorFollowerCount: user?.public_metrics?.followers_count ?? 0,
          createdAt: t.created_at,
          likeCount: t.public_metrics?.like_count ?? 0,
          retweetCount: t.public_metrics?.retweet_count ?? 0,
          replyCount: t.public_metrics?.reply_count ?? 0,
        };
      });

      return {
        tweets,
        totalResults: data.meta?.result_count ?? tweets.length,
      };
    } catch (err) {
      logger.error({ err }, 'X API search error');
      return { tweets: [], totalResults: 0 };
    }
  }

  // --- SocialData.tools ---
  private async searchViaSocialData(query: string, maxResults: number): Promise<XSearchResult> {
    try {
      await this.throttle();
      const res = await fetch(
        `https://api.socialdata.tools/twitter/search?query=${encodeURIComponent(query)}&type=Latest`,
        {
          headers: {
            Authorization: `Bearer ${this.socialDataKey}`,
            Accept: 'application/json',
          },
        },
      );

      if (!res.ok) {
        logger.warn({ status: res.status }, 'SocialData search failed');
        return { tweets: [], totalResults: 0 };
      }

      const data = await res.json() as any;
      const rawTweets = data.tweets ?? data.data ?? [];

      const tweets: Tweet[] = rawTweets.slice(0, maxResults).map((t: any) => ({
        id: t.id_str ?? t.id ?? '',
        text: t.full_text ?? t.text ?? '',
        authorId: t.user?.id_str ?? '',
        authorUsername: t.user?.screen_name ?? '',
        authorFollowerCount: t.user?.followers_count ?? 0,
        createdAt: t.created_at ?? '',
        likeCount: t.favorite_count ?? 0,
        retweetCount: t.retweet_count ?? 0,
        replyCount: t.reply_count ?? 0,
      }));

      return {
        tweets,
        totalResults: rawTweets.length,
      };
    } catch (err) {
      logger.error({ err }, 'SocialData search error');
      return { tweets: [], totalResults: 0 };
    }
  }
}
