# BTC Race Bot — dip-buy + momentum-cross scalper

[![make.fun bounty](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Bruskots/makefun-btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Bruskots/makefun-btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

A trading bot for make.fun's **btc-race-4h-20261129-1500** bounty: a 4-hour
live race on 1-minute CBBTC bars, $1,000 starting capital, no leverage, no
shorts. The bot races automatically once the window opens; there is nothing
to run by hand.

## Strategy

The dev window is a low-volatility drift (+104 bps over 1,440 bars, 5.66
bps/min stdev, 30% flat bars), and a round trip costs about 15 bps at $100
a leg (4 bps fee + 2 bps slippage + ~1.6 bps pool impact). So the bot buys
small ($100) tranches, up to ten at once, on two signals only, and exits
every tranche on its own take-profit or stop-loss:

- **Dip buy:** the close touched the lower Bollinger(20, 1.5 sigma) band
  within the last 3 bars and the latest close turned back up. Buying the
  turn, not the touch, is what lifts the win rate enough for a +50 bp
  target to clear costs.
- **Cross buy:** EMA(3) crosses above EMA(13) — catch the start of a
  trend leg instead of waiting for a dip that never comes.
- **Downtrend block:** dip buys are skipped while the 60-bar return is
  below -100 bps (the dev window's losing regime); cross buys still fire,
  because a cross is itself the trend turning.
- **Exit:** each tranche sells at +50 bps (take-profit) or -30 bps
  (stop-loss) against its own fill price, after at least 2 bars.
- **Sell minimum:** a sell must be worth at least $100 at the latest
  close or the harness rejects it, so a losing $100 tranche cannot be
  sold on its own. A stop-loss sell therefore bundles the losing tranche
  with the best-performing other tranche into one order (~$199), which
  clears the minimum. Take-profit sells go alone (~$100.10). A lone
  tranche sells alone: emptying the position is exempt.
- **One pool per open:** every fill at the same bar's open walks the
  same constant-product pool, so a burst of sells at one open pays far
  more impact than the same sells priced one by one. The bot therefore
  sends at most 2 sell orders per bar (take-profits first); the rest wait
  for the next bar, when the pool is fresh. That one rule is worth about
  $5 of dev PnL.

## Dev-window result (grade-local on the real harness)

- **Net PnL +$2.65** over 162 filled orders (max drawdown 1.80%,
  0 rejected, guardrails met)
- 29 orders in the 15:00–19:00 UTC block, the same time of day as the
  race window — comfortably above the 20-trade guardrail there
- Offline simulation of the same rules scores +$3.56 over 160 orders;
  the small gap is the harness's exact integer fill math and a few
  marginal cash-threshold buys, not a logic difference

The bot is deterministic: no clock, no randomness, every decision is a
pure function of the bars it has seen.

## Files

- `main.ts` — the bot (Node 22, runs as `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim,
  byte-identical to the kit SDK
- `LICENSE` — MIT
- `.makefun/owner.json` — payout wallet

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```
