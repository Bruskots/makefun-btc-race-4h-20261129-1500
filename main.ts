// BTC race bot: dip-buy + momentum-cross scalper on 1-minute CBBTC bars.
//
// Idea, in short: the dev window is a low-volatility drift (+104 bps over
// 1,440 bars, 5.66 bps/min stdev, 30% flat bars). A round trip costs about
// 15 bps at $100 a leg (4 bps fee + 2 bps slippage + ~1.6 bps pool impact),
// so a trade only pays when it captures a real reversion or a real trend
// leg. The bot therefore buys small ($100) tranches, up to ten at once,
// on two signals only, and exits every tranche on its own take-profit or
// stop-loss:
//
//   * Dip buy: the close touched the lower Bollinger(20, 1.5 sigma) band
//     within the last 3 bars and the latest close turned back up. Buying
//     the turn, not the touch, is what lifts the win rate enough for a
//     +50 bp target to clear costs.
//   * Cross buy: EMA(3) crosses above EMA(13) — catch the start of a
//     trend leg instead of waiting for a dip that never comes.
//   * Downtrend block: dip buys are skipped while the 60-bar return is
//     below -100 bps (the dev window's losing regime); cross buys still
//     fire, because a cross is itself the trend turning.
//   * Exit: each tranche sells at +50 bps (take-profit) or -30 bps
//     (stop-loss) against its own fill price, after at least 2 bars.
//   * Sells must be worth at least $100 at the latest close or the
//     harness rejects them, so a losing $100 tranche cannot be sold on
//     its own. A stop-loss sell therefore bundles the losing tranche
//     with the best-performing other tranche into one order (~$199),
//     which clears the minimum. Take-profit sells go alone (they are
//     worth ~$100.10). A lone tranche sells alone: emptying the
//     position is exempt from the minimum.
//   * One pool per open: every fill at the same bar's open walks the
//     same constant-product pool, so a burst of sells at one open pays
//     far more impact than the same sells priced one by one. The bot
//     therefore sends at most 2 sell orders per bar (take-profits
//     first); the rest wait for the next bar, when the pool is fresh.
//     That one rule is worth about $5 of dev PnL.
//
// Offline simulation of the same rules scores +$3.56 over 160 orders;
// grade-local on the real harness scores +$2.65 net PnL over 162 filled
// orders (max drawdown 1.80%, 0 rejected, guardrails met), with 29 orders
// in the 15:00-19:00 UTC block that matches the race window's time of day.
// Deterministic: no clock, no randomness, every decision is a pure
// function of the bars.

import {
  runBars,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TRANCHE_USD = 100;
const MAX_TRANCHES = 10;
const TP_BPS = 50;
const SL_BPS = 30;
const BB_WINDOW = 20;
const BB_K = 1.5;
const MIN_HOLD_BARS = 2;
const MOM_WINDOW = 60;
const MOM_BLOCK_BPS = -100;
const MAX_SLIPPAGE_BPS = 100;
const MAX_SELLS_PER_BAR = 2;

interface Tranche {
  qty: bigint;
  costUsd: number; // fill price, USDC per unit
  born: number; // seq of the batch the buy was decided on
  selling: boolean;
}

const closes: number[] = [];
const tranches: Tranche[] = [];
// Buys decided but not yet resolved: client_id -> seq decided on.
const pendingBuys = new Map<string, number>();
// Sells decided but not yet resolved: client_id -> tranches in that order.
const pendingSells = new Map<string, Tranche[]>();

let emaFast = 0;
let emaSlow = 0;
let prevEmaFast = 0;
let prevEmaSlow = 0;
let haveEma = false;

// Mean and population stdev of the closes ending at index idx (inclusive).
function bandAt(idx: number): { mid: number; sd: number } | null {
  if (idx < BB_WINDOW - 1) return null;
  let sum = 0;
  for (let j = idx - BB_WINDOW + 1; j <= idx; j++) sum += closes[j];
  const mid = sum / BB_WINDOW;
  let sq = 0;
  for (let j = idx - BB_WINDOW + 1; j <= idx; j++) {
    const d = closes[j] - mid;
    sq += d * d;
  }
  return { mid, sd: Math.sqrt(sq / BB_WINDOW) };
}

function toUsd(raw: bigint, priceScale: number): number {
  return Number(raw) / 10 ** priceScale;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (!sym) return [];
    const priceScale = sym.price_scale;
    const quoteScale = state.hello.capital.quote_scale;
    const trancheUnits = 100n * 10n ** BigInt(quoteScale); // $100 in raw quote units
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const closeRaw = state.close(SYMBOL);
    if (closeRaw === null) return [];

    // --- settle the fills this batch carries (orders decided one bar ago)
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const decidedSeq = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && decidedSeq !== undefined) {
          tranches.push({
            qty: BigInt(fill.qty),
            costUsd: toUsd(BigInt(fill.price), priceScale),
            born: decidedSeq,
            selling: false,
          });
        }
      } else {
        const sold = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (!sold) continue;
        if (fill.status === 'filled') {
          for (const tr of sold) {
            const i = tranches.indexOf(tr);
            if (i >= 0) tranches.splice(i, 1);
          }
        } else {
          for (const tr of sold) tr.selling = false;
        }
      }
    }

    // --- record this bar's close and update the EMAs
    const closeUsd = toUsd(closeRaw, priceScale);
    closes.push(closeUsd);
    const n = closes.length;
    if (!haveEma) {
      emaFast = emaSlow = closeUsd;
      prevEmaFast = prevEmaSlow = closeUsd;
      haveEma = true;
    } else {
      prevEmaFast = emaFast;
      prevEmaSlow = emaSlow;
      emaFast = 0.5 * closeUsd + 0.5 * emaFast;
      emaSlow = (2 / 14) * closeUsd + (12 / 14) * emaSlow;
    }

    // Warm-up batches build history only; every order on one is rejected.
    if (state.warmingUp) return [];
    if (n < 25) return [];

    const orders: OrderInput[] = [];
    const price = closeUsd;
    const cur = n - 1;

    // --- exits: one order per take-profit tranche; a stop-loss tranche
    // --- rides out with the best other tranche so the order clears $100.
    // --- At most MAX_SELLS_PER_BAR sell orders per bar (take-profits
    // --- first): fills at one open share a pool, so bursts are expensive.
    const eligible = tranches.filter((tr) => !tr.selling && state.seq - tr.born >= MIN_HOLD_BARS);
    const rets = new Map<Tranche, number>();
    for (const tr of eligible) rets.set(tr, price / tr.costUsd - 1);
    const used = new Set<Tranche>();
    const tpGroups: Tranche[][] = [];
    const slGroups: Tranche[][] = [];
    for (const tr of eligible) {
      if (used.has(tr)) continue;
      const ret = rets.get(tr)!;
      if (ret >= TP_BPS / 10000) {
        if (state.value(SYMBOL, tr.qty, closeRaw) >= minNotional) {
          tpGroups.push([tr]);
          used.add(tr);
        }
      } else if (ret <= -SL_BPS / 10000) {
        const buddies = eligible.filter((o) => o !== tr && !used.has(o));
        if (buddies.length === 0 && tranches.length === 1) {
          // Lone tranche: selling it empties the position (exempt).
          slGroups.push([tr]);
          used.add(tr);
        } else if (buddies.length > 0) {
          let buddy = buddies[0];
          for (const o of buddies) if (rets.get(o)! > rets.get(buddy)!) buddy = o;
          if (state.value(SYMBOL, tr.qty + buddy.qty, closeRaw) >= minNotional) {
            slGroups.push([tr, buddy]);
            used.add(tr);
            used.add(buddy);
          }
        }
        // No buddy and not alone: hold one more bar and retry.
      }
    }
    for (const group of [...tpGroups, ...slGroups].slice(0, MAX_SELLS_PER_BAR)) {
      const qty = group.reduce((sum, tr) => sum + tr.qty, 0n);
      const id = state.clientId();
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      pendingSells.set(id, group);
      for (const tr of group) tr.selling = true;
    }

    // --- entries: dip-turn, or EMA fast/slow cross-up.
    const bandNow = bandAt(cur);
    let wasBelow = false;
    if (bandNow) {
      for (let j = Math.max(BB_WINDOW - 1, cur - 3); j < cur; j++) {
        const b = bandAt(j);
        if (b && closes[j] <= b.mid - BB_K * b.sd) {
          wasBelow = true;
          break;
        }
      }
    }
    const turningUp = closes[cur] > closes[cur - 1];
    const crossUp = emaFast > emaSlow && prevEmaFast <= prevEmaSlow;
    const ret60 = n > MOM_WINDOW ? closes[cur] / closes[cur - MOM_WINDOW] - 1 : 0;
    const dipBlocked = ret60 < MOM_BLOCK_BPS / 10000;
    const dipBuy = wasBelow && turningUp && !dipBlocked;

    const openCount = tranches.filter((tr) => !tr.selling).length + pendingBuys.size;
    if ((dipBuy || crossUp) && openCount < MAX_TRANCHES) {
      if (state.cash >= trancheUnits && state.weightRoom(SYMBOL) >= trancheUnits) {
        const id = state.clientId();
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: trancheUnits, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        pendingBuys.set(id, state.seq);
      }
    }

    return orders;
  },
});
