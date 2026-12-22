const POSITIVE_WORDS = new Set([
  'moon', 'mooning', 'pump', 'pumping', 'bullish', 'gem', 'lfg',
  'rocket', 'fire', 'buy', 'buying', 'long', 'calls', 'alpha',
  'send', 'sending', 'bags', 'early', 'x100', 'x50', 'x10', 'x5',
  '100x', '50x', '10x', '5x', 'huge', 'massive', 'insane', 'based',
  'airdrop', 'launch', 'launching', 'safu', 'safe', 'legit',
  'diamond', 'hodl', 'hold', 'accumulate', 'load', 'loaded',
]);

const NEGATIVE_WORDS = new Set([
  'rug', 'rugged', 'scam', 'dump', 'dumping', 'sell', 'selling',
  'short', 'bearish', 'dead', 'rip', 'avoid', 'fake', 'fraud',
  'honeypot', 'exit', 'crash', 'crashing', 'ponzi', 'hack',
  'hacked', 'stolen', 'drain', 'drained', 'warning', 'careful',
  'shitcoin', 'jeet', 'jeeted', 'paper', 'paperhands', 'dev sold',
]);

const CAUTION_PATTERNS = [
  /dev (sold|dumped|rugged)/i,
  /rug\s*pull/i,
  /honey\s*pot/i,
  /not?\s*(safe|legit|safu)/i,
  /don'?t\s+buy/i,
  /stay\s+away/i,
];

export type Sentiment = 'positive' | 'neutral' | 'negative';

export function analyzeSentiment(text: string): { sentiment: Sentiment; confidence: number } {
  const lower = text.toLowerCase();
  const words = lower.split(/\s+/);

  let positiveScore = 0;
  let negativeScore = 0;

  for (const word of words) {
    const cleaned = word.replace(/[^a-z0-9]/g, '');
    if (POSITIVE_WORDS.has(cleaned)) positiveScore++;
    if (NEGATIVE_WORDS.has(cleaned)) negativeScore++;
  }

  // Check caution patterns (stronger negative signal)
  for (const pattern of CAUTION_PATTERNS) {
    if (pattern.test(lower)) negativeScore += 3;
  }

  const total = positiveScore + negativeScore;
  if (total === 0) return { sentiment: 'neutral', confidence: 0.3 };

  const ratio = positiveScore / total;

  if (ratio > 0.65) {
    return { sentiment: 'positive', confidence: Math.min(0.95, 0.5 + ratio * 0.4) };
  }
  if (ratio < 0.35) {
    return { sentiment: 'negative', confidence: Math.min(0.95, 0.5 + (1 - ratio) * 0.4) };
  }

  return { sentiment: 'neutral', confidence: 0.4 };
}

export function batchSentiment(texts: string[]): {
  positive: number;
  neutral: number;
  negative: number;
  dominant: Sentiment;
  avgConfidence: number;
} {
  const counts = { positive: 0, neutral: 0, negative: 0 };
  let totalConfidence = 0;

  for (const text of texts) {
    const result = analyzeSentiment(text);
    counts[result.sentiment]++;
    totalConfidence += result.confidence;
  }

  const entries = Object.entries(counts) as [Sentiment, number][];
  const dominant = entries.sort((a, b) => b[1] - a[1])[0][0];

  return {
    ...counts,
    dominant,
    avgConfidence: texts.length > 0 ? totalConfidence / texts.length : 0,
  };
}
