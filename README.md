# Tidepool Rotation — an hourly Solana basket that mostly waits

![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/rayarvan77/tidepool-rotation-solana-1h-dec23/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/rayarvan77/tidepool-rotation-solana-1h-dec23/reward.svg)

Built for the [Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e) on [make.fun](https://make.fun).

## The observation that shaped it

Seven Solana-ecosystem tokens (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF), one hourly bar at a time, $10,000 of paper USDC, a 25% ceiling per
symbol, 10 bps fee plus 5 bps slippage on every fill, and a final window
of just 72 hours that does not exist yet when entries close. To take a
prize the bot must finish ahead of simply buying the whole basket and
holding it, with at least eight trades and drawdown under 25%.

In a window that short, the loudest cost is not picking the wrong coin —
it is paying the toll too often. My first prototypes rebalanced every
hour and quietly bled: dozens of trades, each shaving roughly 30 bps
round-trip, until churn itself was the strategy. The dev window in the
kit is a falling tape (every symbol down, buy-and-hold about −$891 on the
$10,000 stake in my local replay), which punishes both full exposure and
nervous trading. So this bot is built around patience with a tripwire.

## How it trades

- **Opening core.** On the first bar it buys an equal 8% slice of all
  seven symbols (56% invested). A rising tape should never be watched
  from the beach, and the core guarantees early participation plus a
  baseline of trades.
- **Half-day epochs.** The basket is only re-aimed every 12 bars.
  Between epochs the bot does nothing except enforce risk exits.
- **Breadth sets the exposure.** Breadth is the share of symbols trading
  above their slow EMA with a positive 12-hour return. Strong breadth
  (≥ 0.70) means the top four momentum names at 95% gross; middling
  breadth (≥ 0.45) means top three at 72%; weak breadth means top two
  and gross capped near half of breadth — mostly cash while the tide is
  out.
- **Momentum score.** Each symbol is scored on its 6h/12h/24h returns
  plus EMA trend, divided by its own recent volatility, so a calm 2%
  climb outranks a violent one. Names need a score above 0.3 and a
  non-negative 6h drift to be bought.
- **Hysteresis.** A held name that still scores positive above its slow
  EMA keeps its weight even if it slips out of the top ranks. Winners
  are not sold for finishing third.
- **Flush sleeve.** A symbol that has fallen more than 4.5% in six hours
  with RSI under 36, and whose latest bar has stopped falling, gets a
  16% contrarian slice at the next epoch — buying the washout, not the
  falling knife.
- **Risk exits every bar.** A −3% hard stop from entry, and a trailing
  exit that arms after a +3% gain and trips on a 1.8% fade from the
  peak. Exit orders allow wider slippage than entries so stops fill.
- **Endgame manners.** No fresh buys from bar 67 of the 72-bar final,
  and if a quiet tape has produced fewer than nine fills by bar 54, a
  small rotation trade every three bars keeps the eight-trade guardrail
  safely met. Target changes under 5% of equity are ignored entirely.

The strategy is a pure function of the bars it has seen — no clock, no
randomness, no network — so the harness's two grading runs produce
identical action logs.

## What the dev window said

Graded locally with the kit's own grader (`grade-local`, process
driver) on the published 136-bar dev window:

| metric | Tidepool | buy-and-hold (local replay) |
| --- | ---: | ---: |
| Net PnL | **−$295.29** | ≈ −$891 |
| Trades | 22 | 14 |
| Max drawdown | 2.96% | — |
| Guardrails | pass (≥8 trades, DD ≤ 25%) | — |

Rolling 72-hour slices of the same dev data in my own simulator (same
fee/slippage/impact model, decisions filling at the next open) gave a
median margin of about +$236 over buy-and-hold per slice, ahead in
roughly seven slices out of ten. That is a falling-market result and I
read it as such: the design deliberately trades some upside in a
runaway tape for a much smaller hole in a falling one, because beating
buy-and-hold — not maximising exposure — is the qualifying bar. The
final 72 hours are unknowable; the bot's job is to be positioned
sensibly in either weather without paying the toll booth every hour.

## Layout

- `main.ts` — the whole strategy, speaking `agent-fun/bars-replay/v1`
  through the vendored shim.
- `vendor/makefun-bars.ts` — the kit's official bot shim, copied
  unchanged as the kit instructs.
- `LICENSE` — MIT.

Run it the way the grader does: `node main.ts` and feed it the harness
protocol on stdin; replies come back one JSON line per batch.
