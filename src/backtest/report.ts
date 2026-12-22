import type { BacktestResult } from './backtest-engine.js';

export function formatReport(result: BacktestResult): string {
  const s = result.summary;
  const d = result.dataset;

  const lines: string[] = [];

  lines.push('');
  lines.push('╔══════════════════════════════════════════════════════════╗');
  lines.push('║              PUMP.FUN BOT — BACKTEST REPORT             ║');
  lines.push('╚══════════════════════════════════════════════════════════╝');
  lines.push('');

  // Dataset info
  lines.push('─── Dataset ───────────────────────────────────────────────');
  lines.push(`  File:            ${d.fileName}`);
  lines.push(`  Tokens:          ${d.tokenCount}`);
  lines.push(`  Trades:          ${d.tradeCount}`);
  lines.push(`  Time span:       ${formatDuration(d.timeSpanMs)}`);
  lines.push('');

  // Config
  lines.push('─── Configuration ─────────────────────────────────────────');
  lines.push(`  Buy amount:      ${result.config.maxBuyAmountSOL} SOL`);
  lines.push(`  Target:          ${result.config.targetProfitMultiplier}x`);
  lines.push(`  Stop loss:       ${(result.config.stopLossPercentage * 100).toFixed(0)}%`);
  lines.push(`  Max positions:   ${result.config.maxPositions}`);
  lines.push(`  Min safety:      ${result.config.minSafetyScore}`);
  lines.push(`  Timeout:         ${formatDuration(result.config.timeoutMs)}`);
  lines.push('');

  // Performance summary
  lines.push('─── Performance ───────────────────────────────────────────');
  lines.push(`  Tokens analyzed: ${s.totalTokensAnalyzed}`);
  lines.push(`  Buy signals:     ${s.totalBuySignals}`);
  lines.push(`  Positions:       ${s.totalPositionsOpened}`);
  lines.push(`  Wins / Losses:   ${s.wins} / ${s.losses}`);
  lines.push(`  Win rate:        ${(s.winRate * 100).toFixed(1)}%`);
  lines.push('');
  lines.push(`  Total invested:  ${s.totalInvestedSOL.toFixed(4)} SOL`);
  lines.push(`  Total profit:    ${s.totalProfitSOL >= 0 ? '+' : ''}${s.totalProfitSOL.toFixed(4)} SOL`);
  lines.push(`  ROI:             ${(s.roi * 100).toFixed(1)}%`);
  lines.push(`  Avg multiplier:  ${s.avgProfitMultiplier.toFixed(2)}x`);
  lines.push(`  Avg hold time:   ${formatDuration(s.avgHoldTimeMs)}`);
  lines.push(`  Max drawdown:    ${s.maxDrawdownPct.toFixed(1)}%`);
  lines.push('');

  if (s.bestTrade) {
    lines.push(`  Best trade:      ${s.bestTrade.symbol} → ${s.bestTrade.multiplier.toFixed(2)}x`);
  }
  if (s.worstTrade) {
    lines.push(`  Worst trade:     ${s.worstTrade.symbol} → ${s.worstTrade.multiplier.toFixed(2)}x`);
  }
  lines.push('');

  // Exit reasons breakdown
  const exitReasons = new Map<string, number>();
  for (const pos of result.positions) {
    const reason = pos.exitReason ?? 'unknown';
    exitReasons.set(reason, (exitReasons.get(reason) ?? 0) + 1);
  }

  if (exitReasons.size > 0) {
    lines.push('─── Exit Reasons ──────────────────────────────────────────');
    for (const [reason, count] of exitReasons) {
      const pct = result.positions.length > 0
        ? ((count / result.positions.length) * 100).toFixed(1)
        : '0.0';
      lines.push(`  ${reason.padEnd(20)} ${count.toString().padStart(4)} (${pct}%)`);
    }
    lines.push('');
  }

  // Top trades
  const sorted = [...result.positions].sort((a, b) => b.profitMultiplier - a.profitMultiplier);
  const top5 = sorted.slice(0, 5);
  const bottom5 = sorted.slice(-5).reverse();

  if (top5.length > 0) {
    lines.push('─── Top 5 Trades ──────────────────────────────────────────');
    for (const pos of top5) {
      const pnl = pos.solInvested * (pos.profitMultiplier - 1);
      lines.push(
        `  ${pos.symbol.padEnd(12)} ${pos.profitMultiplier.toFixed(2)}x ` +
        `${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)} SOL ` +
        `(peak: ${pos.peakMultiplier.toFixed(2)}x, ${pos.exitReason})`
      );
    }
    lines.push('');
  }

  if (bottom5.length > 0 && result.positions.length > 5) {
    lines.push('─── Bottom 5 Trades ───────────────────────────────────────');
    for (const pos of bottom5) {
      const pnl = pos.solInvested * (pos.profitMultiplier - 1);
      lines.push(
        `  ${pos.symbol.padEnd(12)} ${pos.profitMultiplier.toFixed(2)}x ` +
        `${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)} SOL ` +
        `(peak: ${pos.peakMultiplier.toFixed(2)}x, ${pos.exitReason})`
      );
    }
    lines.push('');
  }

  // Verdict
  lines.push('─── Verdict ───────────────────────────────────────────────');
  if (s.winRate >= 0.5 && s.roi > 0) {
    lines.push('  Strategy is PROFITABLE with current parameters.');
  } else if (s.roi > 0) {
    lines.push('  Strategy is profitable but win rate is low. Consider tightening filters.');
  } else {
    lines.push('  Strategy is NOT profitable. Tune parameters or add more filters.');
  }

  if (s.maxDrawdownPct > 50) {
    lines.push('  WARNING: High drawdown. Reduce position size or add trailing stop.');
  }
  lines.push('');
  lines.push('══════════════════════════════════════════════════════════');

  return lines.join('\n');
}

export function exportCsv(result: BacktestResult): string {
  const headers = [
    'id', 'symbol', 'mint', 'entry_mcap', 'sol_invested',
    'exit_multiplier', 'peak_multiplier', 'pnl_sol',
    'hold_time_sec', 'exit_reason',
  ];

  const rows = result.positions.map(p => {
    const pnl = p.solInvested * (p.profitMultiplier - 1);
    const holdSec = p.exitTimestamp ? (p.exitTimestamp - p.entryTimestamp) / 1000 : 0;
    return [
      p.id, p.symbol, p.mint,
      p.entryMarketCapSOL.toFixed(4), p.solInvested.toFixed(4),
      p.profitMultiplier.toFixed(4), p.peakMultiplier.toFixed(4),
      pnl.toFixed(4), holdSec.toFixed(0), p.exitReason ?? '',
    ].join(',');
  });

  return [headers.join(','), ...rows].join('\n');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m`;
  const days = Math.floor(hr / 24);
  return `${days}d ${hr % 24}h`;
}
