import { logger } from '../utils/logger.js';

const TRENDING_THEMES: Array<{ pattern: RegExp; bonus: number; label: string }> = [
  // Political (consistently high performers on pump.fun)
  { pattern: /trump|maga|potus|donald|melania|barron/i, bonus: 12, label: 'Political-Trump' },
  { pattern: /biden|kamala|harris|democrat/i, bonus: 8, label: 'Political-Dem' },
  { pattern: /election|vote|president|congress/i, bonus: 6, label: 'Political' },

  // Elon / Tech billionaires
  { pattern: /elon|musk|tesla|spacex|doge(?!coin)|starship|neuralink/i, bonus: 10, label: 'Elon' },
  { pattern: /zuck|meta|bezos|amazon/i, bonus: 6, label: 'Tech-billionaire' },

  // AI / Tech hype
  { pattern: /\bai\b|artificial|chatgpt|openai|claude|gemini|neural|robot/i, bonus: 10, label: 'AI' },
  { pattern: /quantum|biotech|nanotech|deepfake/i, bonus: 6, label: 'Tech' },

  // Crypto native memes
  { pattern: /pepe|wojak|chad|degen|wagmi|gm\b|ngmi|hodl|moon|ape/i, bonus: 8, label: 'Crypto-meme' },
  { pattern: /solana|sol\b|bonk|wif\b|jup/i, bonus: 6, label: 'Sol-ecosystem' },

  // Animals (top memecoin category)
  { pattern: /\bcat\b|kitten|kitty|meow|nyan/i, bonus: 8, label: 'Cat' },
  { pattern: /\bdog\b|puppy|shib|doge|woof|bark/i, bonus: 8, label: 'Dog' },
  { pattern: /frog|toad|ribbit/i, bonus: 6, label: 'Frog' },

  // Seasonal / Events (dynamic)
  { pattern: /christmas|xmas|santa|rudolph|snowman|holiday/i, bonus: 8, label: 'Christmas' },
  { pattern: /newyear|2025|2026|2027/i, bonus: 6, label: 'NewYear' },
  { pattern: /halloween|spooky|ghost|zombie/i, bonus: 6, label: 'Halloween' },
  { pattern: /valentine|love|heart/i, bonus: 4, label: 'Valentine' },

  // Pop culture
  { pattern: /anime|manga|naruto|goku|pokemon|pikachu/i, bonus: 6, label: 'Anime' },
  { pattern: /mario|zelda|minecraft|fortnite|gta/i, bonus: 6, label: 'Gaming' },
  { pattern: /baby|mini|little|tiny|smol/i, bonus: 4, label: 'Cute' },

  // Financial memes
  { pattern: /billion|million|rich|money|cash|gold|diamond/i, bonus: 4, label: 'Finance' },
  { pattern: /pump|rocket|lambo|yacht/i, bonus: 4, label: 'Hype' },
];

// Anti-patterns that are almost always rugs
const RUG_PATTERNS: Array<{ pattern: RegExp; penalty: number; label: string }> = [
  { pattern: /safe|guaranteed|x1000|100x|1000x/i, penalty: -15, label: 'Overpromise' },
  { pattern: /free\s*money|airdrop.*claim|presale/i, penalty: -20, label: 'Scam-pattern' },
  { pattern: /elon.*official|trump.*official|verified/i, penalty: -15, label: 'Fake-official' },
];

export interface ThemeResult {
  bonus: number;
  themes: string[];
  penalty: number;
  penaltyReasons: string[];
}

export class ThemeDetector {
  evaluate(name: string, symbol: string): ThemeResult {
    const text = `${name} ${symbol}`;
    const themes: string[] = [];
    let bonus = 0;

    for (const t of TRENDING_THEMES) {
      if (t.pattern.test(text)) {
        bonus += t.bonus;
        themes.push(t.label);
      }
    }

    // Cap bonus at 20 to prevent over-weighting
    bonus = Math.min(20, bonus);

    let penalty = 0;
    const penaltyReasons: string[] = [];
    for (const r of RUG_PATTERNS) {
      if (r.pattern.test(text)) {
        penalty += r.penalty;
        penaltyReasons.push(r.label);
      }
    }

    if (themes.length > 0) {
      logger.debug({ name, themes, bonus }, 'Theme match');
    }

    return { bonus, themes, penalty, penaltyReasons };
  }
}
