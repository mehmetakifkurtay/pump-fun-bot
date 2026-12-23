import { Connection } from '@solana/web3.js';
import { logger } from '../utils/logger.js';

interface RpcEndpoint {
  name: string;
  url: string;
  wsUrl: string;
  priority: number; // lower = higher priority
  rateLimit: number; // max requests per second
  healthy: boolean;
  lastError: number;
  requestCount: number;
  lastReset: number;
}

export class RpcManager {
  private endpoints: RpcEndpoint[] = [];
  private connections = new Map<string, Connection>();
  private currentIdx = 0;

  constructor() {
    this.addEndpoints();
    logger.info({ count: this.endpoints.length, primary: this.endpoints[0]?.name }, 'RPC Manager initialized');
  }

  private addEndpoints(): void {
    // 1) Helius (best for Pump.fun — enhanced APIs, high rate limits)
    const heliusKey = process.env.HELIUS_API_KEY;
    const heliusUrl = process.env.HELIUS_RPC_URL;
    if (heliusUrl || heliusKey) {
      const url = heliusUrl || `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`;
      const wsUrl = url.replace('https://', 'wss://');
      this.endpoints.push({
        name: 'helius',
        url,
        wsUrl,
        priority: 1,
        rateLimit: 50, // free tier: 50 rps
        healthy: true,
        lastError: 0,
        requestCount: 0,
        lastReset: Date.now(),
      });
    }

    // 2) QuickNode
    const qnUrl = process.env.QUICKNODE_RPC_URL;
    if (qnUrl) {
      this.endpoints.push({
        name: 'quicknode',
        url: qnUrl,
        wsUrl: qnUrl.replace('https://', 'wss://'),
        priority: 2,
        rateLimit: 25,
        healthy: true,
        lastError: 0,
        requestCount: 0,
        lastReset: Date.now(),
      });
    }

    // 3) Alchemy
    const alchemyUrl = process.env.ALCHEMY_RPC_URL;
    if (alchemyUrl) {
      this.endpoints.push({
        name: 'alchemy',
        url: alchemyUrl,
        wsUrl: alchemyUrl.replace('https://', 'wss://'),
        priority: 3,
        rateLimit: 25,
        healthy: true,
        lastError: 0,
        requestCount: 0,
        lastReset: Date.now(),
      });
    }

    // 4) Public Solana RPC (fallback, heavily rate limited)
    const publicUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
    this.endpoints.push({
      name: 'public',
      url: publicUrl,
      wsUrl: publicUrl.replace('https://', 'wss://'),
      priority: 99,
      rateLimit: 2, // very conservative for public
      healthy: true,
      lastError: 0,
      requestCount: 0,
      lastReset: Date.now(),
    });

    // Sort by priority
    this.endpoints.sort((a, b) => a.priority - b.priority);
  }

  getConnection(): Connection {
    const ep = this.getBestEndpoint();
    let conn = this.connections.get(ep.url);
    if (!conn) {
      conn = new Connection(ep.url, {
        commitment: 'confirmed',
        disableRetryOnRateLimit: true,
      });
      this.connections.set(ep.url, conn);
    }
    ep.requestCount++;
    return conn;
  }

  getEndpointInfo(): { name: string; url: string; wsUrl: string; rateLimit: number } {
    const ep = this.getBestEndpoint();
    return { name: ep.name, url: ep.url, wsUrl: ep.wsUrl, rateLimit: ep.rateLimit };
  }

  private getBestEndpoint(): RpcEndpoint {
    const now = Date.now();

    for (const ep of this.endpoints) {
      // Reset rate counter every second
      if (now - ep.lastReset > 1000) {
        ep.requestCount = 0;
        ep.lastReset = now;
      }

      // Unhealthy endpoints recover after 30s
      if (!ep.healthy && now - ep.lastError > 30_000) {
        ep.healthy = true;
        logger.info({ endpoint: ep.name }, 'RPC endpoint recovered');
      }

      if (ep.healthy && ep.requestCount < ep.rateLimit) {
        return ep;
      }
    }

    // All exhausted — return first healthy or last resort
    return this.endpoints.find(e => e.healthy) ?? this.endpoints[this.endpoints.length - 1];
  }

  markUnhealthy(url: string): void {
    const ep = this.endpoints.find(e => e.url === url);
    if (ep) {
      ep.healthy = false;
      ep.lastError = Date.now();
      logger.warn({ endpoint: ep.name }, 'RPC endpoint marked unhealthy');
    }
  }

  markHealthy(url: string): void {
    const ep = this.endpoints.find(e => e.url === url);
    if (ep) {
      ep.healthy = true;
    }
  }

  hasHelius(): boolean {
    return this.endpoints.some(e => e.name === 'helius' && e.healthy);
  }

  hasPremiumRpc(): boolean {
    return this.endpoints.some(e => e.name !== 'public' && e.healthy);
  }

  getStatus(): Array<{ name: string; healthy: boolean; rateLimit: number }> {
    return this.endpoints.map(e => ({
      name: e.name,
      healthy: e.healthy,
      rateLimit: e.rateLimit,
    }));
  }
}

// Singleton
export const rpcManager = new RpcManager();
