import { logger } from './utils/logger.js';
import { BacktestEngine } from './backtest/backtest-engine.js';
import { loadRecording, listRecordings, generateSyntheticData } from './backtest/data-loader.js';
import { formatReport, exportCsv } from './backtest/report.js';
import { writeFileSync, mkdirSync, existsSync } from 'fs';

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'synthetic';

  console.log('=== Pump.fun Bot — Backtest Runner ===\n');

  if (command === 'list') {
    const files = listRecordings();
    if (files.length === 0) {
      console.log('No recordings found in ./data/recordings/');
      console.log('Run the bot with data recording enabled, or use "synthetic" mode.');
    } else {
      console.log('Available recordings:');
      for (const f of files) console.log(`  ${f}`);
    }
    return;
  }

  let dataset;

  if (command === 'synthetic') {
    console.log('Generating synthetic dataset...\n');
    dataset = generateSyntheticData({
      tokenCount: Number(args[1]) || 200,
      avgTradesPerToken: Number(args[2]) || 40,
      winnerRatio: Number(args[3]) || 0.08, // ~8% of tokens are winners
      durationMs: 24 * 60 * 60 * 1000, // 24 hours
    });
  } else if (command === 'replay') {
    const file = args[1];
    if (!file) {
      console.error('Usage: npm run backtest -- replay <file.jsonl>');
      process.exit(1);
    }
    dataset = loadRecording(file);
  } else {
    console.log('Usage:');
    console.log('  npm run backtest                       # run with synthetic data (200 tokens)');
    console.log('  npm run backtest -- synthetic 500 50    # 500 tokens, 50 avg trades');
    console.log('  npm run backtest -- replay <file.jsonl> # replay a recording');
    console.log('  npm run backtest -- list                # list available recordings');
    console.log('');
    console.log('Synthetic args: [tokenCount] [avgTradesPerToken] [winnerRatio]');
    return;
  }

  // Run backtest with multiple configs for comparison
  const configs = [
    { name: 'Default', config: {} },
    { name: 'Aggressive', config: { minSafetyScore: 40, maxPositions: 5, stopLossPercentage: 0.7 } },
    { name: 'Conservative', config: { minSafetyScore: 75, maxPositions: 2, stopLossPercentage: 0.3 } },
  ];

  const results = [];

  for (const { name, config: btConfig } of configs) {
    console.log(`\nRunning backtest: ${name}...`);
    const engine = new BacktestEngine(btConfig);
    const result = await engine.run(dataset);
    results.push({ name, result });

    console.log(formatReport(result));
  }

  // Comparison table
  if (results.length > 1) {
    console.log('\n╔══════════════════════════════════════════════════════════╗');
    console.log('║                  STRATEGY COMPARISON                     ║');
    console.log('╚══════════════════════════════════════════════════════════╝');
    console.log('');
    console.log(
      '  Strategy'.padEnd(20) +
      'Win%'.padStart(8) +
      'ROI%'.padStart(8) +
      'Profit'.padStart(10) +
      'Trades'.padStart(8) +
      'DD%'.padStart(8),
    );
    console.log('  ' + '─'.repeat(60));

    for (const { name, result } of results) {
      const s = result.summary;
      console.log(
        `  ${name.padEnd(18)}` +
        `${(s.winRate * 100).toFixed(1).padStart(7)}%` +
        `${(s.roi * 100).toFixed(1).padStart(7)}%` +
        `${s.totalProfitSOL.toFixed(3).padStart(9)} SOL` +
        `${s.totalPositionsOpened.toString().padStart(7)}` +
        `${s.maxDrawdownPct.toFixed(1).padStart(7)}%`,
      );
    }
    console.log('');
  }

  // Export best result to CSV
  const bestResult = results.sort((a, b) =>
    b.result.summary.totalProfitSOL - a.result.summary.totalProfitSOL
  )[0];

  if (bestResult && bestResult.result.positions.length > 0) {
    const outDir = './data/backtest-results';
    if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const csvPath = `${outDir}/backtest_${timestamp}.csv`;
    writeFileSync(csvPath, exportCsv(bestResult.result));
    console.log(`Best result (${bestResult.name}) exported to: ${csvPath}`);
  }
}

main().catch(err => {
  logger.fatal({ err }, 'Backtest failed');
  process.exit(1);
});
