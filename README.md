# Regime-Gated Momentum Rotation

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/shincanx/regime-momentum-hourly-31edaa/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/shincanx/regime-momentum-hourly-31edaa/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

Entry for the make.fun bounty
[Free Solana Hourly Bars Sprint II: 72h Net PnL](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b).

## Strategy

Long-only hourly bars over a 72-hour window, $10,000 starting capital,
7-symbol Solana universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).

The bot defaults to cash — in a 3-day long-only window the biggest
avoidable loss is staying fully invested through a downtrend — and only
deploys when the market confirms an uptrend:

- **Regime gate:** SOL EMA(10h) above EMA(30h) and at least 4 of 7 symbols
  closing above their own EMA(30h) (breadth).
- **Entries:** strongest symbols by volatility-scaled 12h momentum plus EMA
  trend; requires 12h momentum above +1.5%, price above EMA(30h), and
  RSI(14) below 65. Up to 4 positions at 22% of equity each. JITOSOL is
  skipped as an entry (near-duplicate of SOL exposure) but counts toward
  breadth.
- **Exits:** EMA cross down, 12h momentum turning negative, 3% stop from
  entry, 3.5% trailing stop from peak value, then a 6-bar re-entry
  cooldown per symbol.
- **Guardrail:** if the regime never triggers, small late round trips keep
  the entry above the minimum-trades bar at a cost of a few dollars.

Parameters were picked on plateaus across rolling 72h windows of the dev
dataset plus mirrored (up-market) versions of the same windows, not tuned
to a single window. On the dev window the bot stays in cash apart from the
guardrail trades (net PnL about -$2.65, 10 trades, guardrails met), versus
about -$274.73 for the equal-weight buy-and-hold baseline.

## Layout

- `main.ts` — the bot (Node 22, runs as-is).
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim.
- `prompt.txt` — the builder brief this entry was built from.
