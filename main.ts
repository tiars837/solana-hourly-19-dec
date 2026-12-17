// Hourly Solana bars bot: cross-sectional momentum with a trend gate.
//
// The harness speaks agent-fun/bars-replay/v1: a hello line, then one batch
// per bar; each reply carries the orders decided on that bar, which fill at
// the next bar's open. This strategy keeps the close history of every symbol
// from the batches it sees, scores each symbol by a blend of its 6-bar and
// 24-bar returns, and holds the strongest few names whose score is positive.
// Weights are capped well under the harness max_weight_bps, rebalancing is
// infrequent (fees are 10 bps plus slippage each way), and a position that
// falls far below its cost is cut. Everything is a pure function of the
// hello/batch/orders stream: no clock, no randomness, no environment.

import { runBars } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between full rebalances
const MAX_NAMES = 4; // strongest symbols held at once
const TARGET_WEIGHT = 0.22; // of equity per name (cap is 0.25)
const MIN_SCORE = 0.015; // 1.5% blended momentum to enter: skip dead-cat bounces
const STOP_LOSS = -0.06; // cut a position 6% under its cost
const DRIFT_BAND = 0.04; // ignore weight drift smaller than 4% of equity
const SLIPPAGE_BPS = 300; // generous: hourly moves can exceed the model slip

const history = new Map<string, number[]>();
let lastRebalanceSeq = -1000;
let filledTrades = 0;

function recordCloses(state: any, batch: any): void {
  for (const bar of batch.bars) {
    const sym = state.hello.symbols.find((s: any) => s.symbol === bar.symbol);
    const scale = sym ? sym.price_scale : 9;
    const close = Number(bar.c) / 10 ** scale;
    if (!history.has(bar.symbol)) history.set(bar.symbol, []);
    history.get(bar.symbol)!.push(close);
  }
}

function ret(closes: number[], lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const past = closes[closes.length - 1 - lookback];
  const now = closes[closes.length - 1];
  if (past <= 0) return null;
  return now / past - 1;
}

function score(closes: number[]): number | null {
  const fast = ret(closes, 6);
  const slow = ret(closes, 24);
  // No entry until a full day of bars exists, and both horizons must agree
  // the trend is up; in a falling tape the bot simply holds cash, which is
  // how it beats buy-and-hold there.
  if (fast === null || slow === null) return null;
  if (fast <= 0 || slow <= 0) return null;
  return 0.5 * fast + 0.5 * slow;
}

function decide(state: any, batch: any): any[] {
  recordCloses(state, batch);
  for (const fill of batch.fills ?? []) if (fill.status === 'filled') filledTrades++;
  if (state.warmingUp) return [];

  const equity = Number(state.equity) / 1e6; // USDC
  if (equity <= 0) return [];
  const orders: any[] = [];

  // Stop-loss pass runs every bar, independent of the rebalance clock.
  const stopped = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    const value = Number(state.value(symbol, pos.qty)) / 1e6;
    const cost = Number(pos.cost) / 1e6;
    if (cost > 0 && value / cost - 1 <= STOP_LOSS) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      stopped.add(symbol);
    }
  }

  const due = batch.seq - lastRebalanceSeq >= REBALANCE_EVERY;
  const firstTrade = lastRebalanceSeq < 0 && batch.seq >= 25;
  if (!due && !firstTrade) return orders;
  lastRebalanceSeq = batch.seq;

  // Rank symbols by blended momentum; keep the strongest positive names.
  const ranked: { symbol: string; score: number }[] = [];
  for (const s of state.hello.symbols) {
    const closes = history.get(s.symbol);
    if (!closes || stopped.has(s.symbol)) continue;
    const sc = score(closes);
    if (sc !== null && sc > MIN_SCORE) ranked.push({ symbol: s.symbol, score: sc });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const targets = new Map<string, number>();
  for (const r of ranked.slice(0, MAX_NAMES)) targets.set(r.symbol, TARGET_WEIGHT * equity);

  // Guardrail insurance: the contest wants at least 8 trades. If the trend
  // gate kept the bot in cash deep into the window, take small positions in
  // the least-weak names instead of failing the minimum outright.
  if (targets.size === 0 && batch.seq >= 48 && filledTrades < 8) {
    const fallback: { symbol: string; score: number }[] = [];
    for (const s of state.hello.symbols) {
      const closes = history.get(s.symbol);
      if (!closes || stopped.has(s.symbol)) continue;
      const slow = ret(closes, 24);
      if (slow !== null) fallback.push({ symbol: s.symbol, score: slow });
    }
    fallback.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    for (const r of fallback.slice(0, MAX_NAMES)) targets.set(r.symbol, 0.05 * equity);
  }

  // Sell whatever is no longer targeted, or is overweight beyond the band.
  for (const [symbol, pos] of state.positions) {
    if (stopped.has(symbol)) continue;
    const value = Number(state.value(symbol, pos.qty)) / 1e6;
    const target = targets.get(symbol) ?? 0;
    if (target === 0) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    } else if (value - target > DRIFT_BAND * equity) {
      const excess = value - target;
      const qty = (pos.qty * BigInt(Math.floor(excess * 1e6))) / BigInt(Math.max(1, Math.floor(value * 1e6)));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }

  // Buy toward targets with the cash on hand. A sell's proceeds never fund
  // a buy in the same reply, so size buys from current cash only, keeping a
  // small buffer for fees.
  let cash = Number(state.cash) / 1e6;
  for (const [symbol, target] of targets) {
    const pos = state.positions.get(symbol);
    const value = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
    const deficit = target - value;
    if (deficit <= DRIFT_BAND * equity) continue;
    const spend = Math.min(deficit, cash * 0.98);
    if (spend < 2) continue; // min notional is 1 USDC; stay clear of it
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cash -= spend;
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state: any, batch: any) {
    return decide(state, batch);
  },
});
