import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { logger } from '../utils/logger.js';
import type { TokenCreationEvent, TradeEvent } from '../types/index.js';

export interface RecordedEvent {
  type: 'token_created' | 'trade' | 'decision';
  data: any;
  ts: number;
}

export interface BacktestDataset {
  events: RecordedEvent[];
  tokenCount: number;
  tradeCount: number;
  timeSpanMs: number;
  startTime: number;
  endTime: number;
  fileName: string;
}

export function loadRecording(filePath: string): BacktestDataset {
  if (!existsSync(filePath)) {
    throw new Error(`Recording not found: ${filePath}`);
  }

  const content = readFileSync(filePath, 'utf-8');
  const lines = content.trim().split('\n').filter(l => l.length > 0);

  const events: RecordedEvent[] = [];
  let tokenCount = 0;
  let tradeCount = 0;

  for (const line of lines) {
    try {
      const event = JSON.parse(line) as RecordedEvent;
      events.push(event);
      if (event.type === 'token_created') tokenCount++;
      if (event.type === 'trade') tradeCount++;
    } catch {
      // skip malformed lines
    }
  }

  events.sort((a, b) => a.ts - b.ts);

  const startTime = events[0]?.ts ?? 0;
  const endTime = events[events.length - 1]?.ts ?? 0;

  logger.info(
    { file: filePath, events: events.length, tokens: tokenCount, trades: tradeCount },
    'Dataset loaded',
  );

  return {
    events,
    tokenCount,
    tradeCount,
    timeSpanMs: endTime - startTime,
    startTime,
    endTime,
    fileName: filePath,
  };
}

export function listRecordings(dataDir = './data/recordings'): string[] {
  if (!existsSync(dataDir)) return [];
  return readdirSync(dataDir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => join(dataDir, f))
    .sort();
}

export function generateSyntheticData(opts: {
  tokenCount: number;
  avgTradesPerToken: number;
  winnerRatio: number; // 0-1, what fraction go 5x+
  durationMs: number;
}): BacktestDataset {
  const events: RecordedEvent[] = [];
  const startTime = Date.now() - opts.durationMs;
  let ts = startTime;

  for (let i = 0; i < opts.tokenCount; i++) {
    const mint = `SyntheticMint${i.toString().padStart(6, '0')}`;
    const isWinner = Math.random() < opts.winnerRatio;

    // Token creation event
    const createEvent: TokenCreationEvent = {
      signature: `sig_${mint}`,
      mint,
      name: `SynToken${i}`,
      symbol: `SYN${i}`,
      uri: '',
      creator: `Creator${(i % 50).toString().padStart(4, '0')}`,
      timestamp: ts,
      initialBuySOL: 0.5 + Math.random() * 2,
      bondingCurveAddress: `BC_${mint}`,
    };

    events.push({ type: 'token_created', data: createEvent, ts });

    // Generate trades
    const tradeCount = Math.floor(opts.avgTradesPerToken * (0.5 + Math.random()));
    let marketCap = 1 + Math.random() * 3; // start 1-4 SOL mcap
    const baseMultiplier = isWinner ? 1.03 : 0.98; // winners trend up

    for (let j = 0; j < tradeCount; j++) {
      ts += Math.floor(1000 + Math.random() * 5000); // 1-6 seconds between trades
      const isBuy = Math.random() < (isWinner ? 0.65 : 0.4);
      const change = (Math.random() * 0.1) * (isBuy ? 1 : -1) * baseMultiplier;
      marketCap = Math.max(0.1, marketCap * (1 + change));

      const trade: TradeEvent = {
        signature: `sig_${mint}_${j}`,
        mint,
        traderPublicKey: `Trader${Math.floor(Math.random() * 200).toString().padStart(4, '0')}`,
        txType: isBuy ? 'buy' : 'sell',
        tokenAmount: Math.floor(1000 + Math.random() * 100000),
        solAmount: 0.01 + Math.random() * 0.5,
        newTokenBalance: 0,
        bondingCurveKey: `BC_${mint}`,
        vTokensInBondingCurve: 500_000_000,
        vSolInBondingCurve: marketCap * 10,
        marketCapSol: marketCap,
        timestamp: ts,
      };

      events.push({ type: 'trade', data: trade, ts });
    }

    ts += Math.floor(5000 + Math.random() * 30000); // gap between tokens
  }

  events.sort((a, b) => a.ts - b.ts);
  const endTime = events[events.length - 1]?.ts ?? startTime;

  return {
    events,
    tokenCount: opts.tokenCount,
    tradeCount: events.filter(e => e.type === 'trade').length,
    timeSpanMs: endTime - startTime,
    startTime,
    endTime,
    fileName: '(synthetic)',
  };
}
