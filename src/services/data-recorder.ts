import { createWriteStream, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { logger } from '../utils/logger.js';
import type { TokenCreationEvent, TradeEvent } from '../types/index.js';

export class DataRecorder {
  private dataDir: string;
  private sessionFile: ReturnType<typeof createWriteStream> | null = null;
  private eventCount = 0;
  private sessionId: string;

  constructor(dataDir = './data/recordings') {
    this.dataDir = dataDir;
    this.sessionId = new Date().toISOString().replace(/[:.]/g, '-');

    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }
  }

  start(): void {
    const filePath = join(this.dataDir, `session_${this.sessionId}.jsonl`);
    this.sessionFile = createWriteStream(filePath, { flags: 'a' });
    this.eventCount = 0;
    logger.info({ file: filePath }, 'Data recorder started');
  }

  recordTokenCreation(event: TokenCreationEvent): void {
    this.writeEvent({ type: 'token_created', data: event, ts: Date.now() });
  }

  recordTrade(event: TradeEvent): void {
    this.writeEvent({ type: 'trade', data: event, ts: Date.now() });
  }

  recordDecision(mint: string, decision: object): void {
    this.writeEvent({ type: 'decision', data: { mint, ...decision }, ts: Date.now() });
  }

  private writeEvent(event: object): void {
    if (!this.sessionFile) return;
    this.sessionFile.write(JSON.stringify(event) + '\n');
    this.eventCount++;
  }

  stop(): void {
    if (this.sessionFile) {
      this.sessionFile.end();
      this.sessionFile = null;
      logger.info({ events: this.eventCount, session: this.sessionId }, 'Data recorder stopped');
    }
  }

  getEventCount(): number {
    return this.eventCount;
  }
}
