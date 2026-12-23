import { BacktestEngine } from './backtest-engine.js';
import { generateSyntheticData } from './data-loader.js';
import { formatReport } from './report.js';

const SOL_PRICE_USD = 190; // approximate current SOL price

async function monthlySim() {
  const investmentUSD = Number(process.argv[2]) || 100;
  const investmentSOL = investmentUSD / SOL_PRICE_USD;

  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║          PUMP.FUN BOT — 1 AYLIK SİMÜLASYON             ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
  console.log(`  Yatırım:         $${investmentUSD} (${investmentSOL.toFixed(4)} SOL)`);
  console.log(`  SOL Fiyatı:      $${SOL_PRICE_USD}`);
  console.log(`  Süre:            30 gün`);
  console.log(`  Hedef:           5x ($${investmentUSD * 5})`);
  console.log('');

  // Pump.fun stats: ~8000 tokens/day, ~1.4% survive meaningfully
  // Bot watches ~200/day due to filtering, runs 18h/day
  const tokensPerDay = 200;
  const daysInMonth = 30;

  // Run scenarios: pessimistic, realistic, optimistic
  const scenarios = [
    {
      name: 'Pessimist (piyasa kotu)',
      winnerRatio: 0.03,  // 3% of tokens go up
      buyAmount: investmentSOL * 0.05, // 5% per trade
      tokensPerDay: 150,
    },
    {
      name: 'Realist',
      winnerRatio: 0.06,  // 6%
      buyAmount: investmentSOL * 0.08, // 8% per trade
      tokensPerDay: 200,
    },
    {
      name: 'Optimist (piyasa iyi)',
      winnerRatio: 0.12,  // 12%
      buyAmount: investmentSOL * 0.10, // 10% per trade
      tokensPerDay: 250,
    },
  ];

  const scenarioResults = [];

  for (const scenario of scenarios) {
    console.log(`\n━━━ ${scenario.name} ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);

    let totalProfitSOL = 0;
    let totalWins = 0;
    let totalLosses = 0;
    let totalTrades = 0;
    let bestDaySOL = -Infinity;
    let worstDaySOL = Infinity;
    const dailyPnL: number[] = [];

    // Simulate each day
    for (let day = 1; day <= daysInMonth; day++) {
      const dataset = generateSyntheticData({
        tokenCount: scenario.tokensPerDay,
        avgTradesPerToken: 40,
        winnerRatio: scenario.winnerRatio,
        durationMs: 18 * 60 * 60 * 1000, // 18 hours active
      });

      const engine = new BacktestEngine({
        maxBuyAmountSOL: scenario.buyAmount,
        targetProfitMultiplier: 5,
        stopLossPercentage: 0.5,
        maxPositions: 3,
        minSafetyScore: 55,
        timeoutMs: 2 * 60 * 60 * 1000,
      });

      const result = await engine.run(dataset);
      const dayProfit = result.summary.totalProfitSOL;

      totalProfitSOL += dayProfit;
      totalWins += result.summary.wins;
      totalLosses += result.summary.losses;
      totalTrades += result.summary.totalPositionsOpened;
      dailyPnL.push(dayProfit);

      if (dayProfit > bestDaySOL) bestDaySOL = dayProfit;
      if (dayProfit < worstDaySOL) worstDaySOL = dayProfit;
    }

    const finalBalanceSOL = investmentSOL + totalProfitSOL;
    const finalBalanceUSD = finalBalanceSOL * SOL_PRICE_USD;
    const roi = totalProfitSOL / investmentSOL;
    const winRate = totalTrades > 0 ? totalWins / totalTrades : 0;

    // Max drawdown from daily cumulative
    let peak = 0;
    let maxDD = 0;
    let cumulative = 0;
    for (const pnl of dailyPnL) {
      cumulative += pnl;
      if (cumulative > peak) peak = cumulative;
      const dd = peak > 0 ? (peak - cumulative) / peak : 0;
      if (dd > maxDD) maxDD = dd;
    }

    // Profit days
    const profitDays = dailyPnL.filter(p => p > 0).length;
    const lossDays = dailyPnL.filter(p => p <= 0).length;

    console.log(`\n  Baslangic:       ${investmentSOL.toFixed(4)} SOL ($${investmentUSD})`);
    console.log(`  Son bakiye:      ${finalBalanceSOL.toFixed(4)} SOL ($${finalBalanceUSD.toFixed(2)})`);
    console.log(`  Kar/Zarar:       ${totalProfitSOL >= 0 ? '+' : ''}${totalProfitSOL.toFixed(4)} SOL ($${(totalProfitSOL * SOL_PRICE_USD).toFixed(2)})`);
    console.log(`  ROI:             ${(roi * 100).toFixed(1)}%`);
    console.log(`  Multiplier:      ${(finalBalanceSOL / investmentSOL).toFixed(2)}x`);
    console.log('');
    console.log(`  Toplam trade:    ${totalTrades}`);
    console.log(`  Win/Loss:        ${totalWins}/${totalLosses}`);
    console.log(`  Win rate:        ${(winRate * 100).toFixed(1)}%`);
    console.log(`  Kar gunu/zarar:  ${profitDays}/${lossDays}`);
    console.log(`  En iyi gun:      ${bestDaySOL >= 0 ? '+' : ''}${bestDaySOL.toFixed(4)} SOL`);
    console.log(`  En kotu gun:     ${worstDaySOL >= 0 ? '+' : ''}${worstDaySOL.toFixed(4)} SOL`);
    console.log(`  Max drawdown:    ${(maxDD * 100).toFixed(1)}%`);

    scenarioResults.push({
      name: scenario.name,
      startUSD: investmentUSD,
      endUSD: finalBalanceUSD,
      roi,
      multiplier: finalBalanceSOL / investmentSOL,
      trades: totalTrades,
      winRate,
      maxDD,
    });
  }

  // Final comparison
  console.log('\n\n╔══════════════════════════════════════════════════════════╗');
  console.log('║               30 GUN SONUCU — KARSILASTIRMA             ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log('');
  console.log(
    '  Senaryo'.padEnd(28) +
    'Baslangic'.padStart(10) +
    'Son'.padStart(10) +
    'ROI'.padStart(8) +
    'x'.padStart(6) +
    'Win%'.padStart(7),
  );
  console.log('  ' + '─'.repeat(67));

  for (const r of scenarioResults) {
    console.log(
      `  ${r.name.padEnd(26)}` +
      `$${r.startUSD.toString().padStart(8)}` +
      `$${r.endUSD.toFixed(0).padStart(8)}` +
      `${(r.roi * 100).toFixed(0).padStart(6)}%` +
      `${r.multiplier.toFixed(1).padStart(5)}x` +
      `${(r.winRate * 100).toFixed(0).padStart(5)}%`,
    );
  }

  console.log('');
  console.log('  ⚠  UYARI: Bu simülasyon sentetik veri ile yapılmıştır.');
  console.log('     Gerçek piyasada sonuçlar çok farklı olabilir.');
  console.log('     Pump.fun tokenların ~%98.6\'sı rug pull\'dur.');
  console.log('     Yatırım tavsiyesi değildir. Risk sermayesi kullanın.');
  console.log('');
}

monthlySim().catch(err => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
