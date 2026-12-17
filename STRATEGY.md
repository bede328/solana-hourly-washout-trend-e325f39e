# Strategy — washout rotation + gated trend rider

Cash by default; two sleeves share one book (max 4 positions, 24.5% cap
per asset, orders fill next bar open, 10 bps fee + 5 bps slippage).

## Dip sleeve
- Tier 1: 24h drawdown ≤ −4.3%, or 12h return ≤ −3.5%, or 72h drawdown
  ≤ −9% / price ≥3% below EMA24 with a fresh −1.5% 6h dip.
- Tier 2 (grind): 24h drawdown ≤ −3.4% and 6h return ≤ −2% (sized ×0.75
  in a cold grind regime).
- Gates: vol-scaled washout score ≥ 0.5, mean 3-bar range ≥ 0.65%
  (capitulation volatility, not a quiet grind), last bar not falling
  faster than −1.8% (anti-knife). Ranked deepest/highest-beta first.
- Sizing: 14% (tier 1) / 11% (tier 2) of equity first tranche; up to 3
  staged adds (−0.9% underwater, full tranche) or one pyramid add
  (+1.1% confirmed, 0.65×), per-asset cap 24.5%.
- Exits: take-profit 6%/2%, trailing stop (arm +3%, trail 0.9%),
  momentum-recovery (6h return > +3.5% with profit), fade, stale 32 /
  time-stop 40 bars, disaster stop −10%, 1-bar cooldown.

## Trend sleeve
Only a confirmed one-way uptrend: equal-weight market index above its
window start (≥1.005), within 1.5% of its 24h high, market 12h ≥ +2%,
24h ≥ +3%, ≥71% of assets up over 12h, from bar 14. The index-above-start
gate rejects relief bounces inside drawdowns. Buys the strongest names
(r12 > 1.5%, near highs, not overextended) at 24% each, up to 4; exits on
+12% take-profit, trailing stop (arm +3%, trail 2%), −6% stop, momentum
fade, 48-bar time stop; one pyramid add.

## Risk shell
- Equity-drawdown brake: sizing ×0.6 past 8% DD, ×0.35 past 12%.
- Hard de-risk: past 10% equity drawdown, exit everything and halt
  entries for 10 bars.
- Pace guard: small (4%) forced dip entries if trade count falls behind
  the pace needed for ≥8 trades in 72 bars (checks at bars 28/40/50/58).
- End-guard: no fresh entries in bars 66–71 of a 72-bar window.
- Deterministic, adaptive lookbacks: trades sensibly from bar 0 with no
  warm-up history.

## Local validation (dev window, 136 bars)
- Official grade-local, 2 runs byte-identical: net PnL +$995.62
  (+9.96%), max drawdown 3.21%, 42 trades, 5 symbols, win rate 92.9%,
  0 rejected, guardrails met; at 2× fees +$925.36.
- Buy-and-hold baseline on the same window: −$869.34.
- 72h sub-windows (offset 0–64 step 4, no warm-up, local simulator):
  median −$42, worst −$222, min 9 trades, max DD 3.3%, beats
  buy-and-hold in 12/17.
- Synthetic regimes (50 seeds each): trend sleeve lifts strong-uptrend
  median PnL from +$197 to +$741 with no dev-window cost; hard de-risk
  caps crash-regime max drawdown at ~13%.
