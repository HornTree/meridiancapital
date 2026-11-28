# Meridian Analytics

**A personal, local-first portfolio terminal for long-term, long-only investing on a French PEA.**

Meridian Analytics tracks a portfolio of European ETFs and stocks, builds a strategic allocation with the methods used by large index managers, tells you what to buy to stay on target, backtests those methods without look-ahead bias, and grades the current portfolio out of 100 with scenario forecasts.

The goal is not to beat the market. It is to get **the most growth for the volatility you accept**.

> **Disclaimer.** This is a personal project and a decision aid, not investment advice. Expected returns are long-term model assumptions, not forecasts. Market data comes from Yahoo Finance's public endpoints, which are unofficial and may change or be rate-limited.

<!-- Add screenshots here, e.g. docs/strategy.png, docs/score.png -->

---

## Features

### Portfolio tracking
- Positions, operations (buys, sells, deposits, dividends, fees) and a daily value history.
- One-click price refresh (Yahoo Finance; [Stooq](https://stooq.com) as an optional end-of-day fallback).
- Summary dashboard: market value, unrealised P&L, change since the last snapshot, distance to the target allocation.
- Market Data view with sparklines, plus per-holding news pages (Yahoo Finance and Google News RSS). News is shown for information only.
- Two independent profiles (**Main** and **Demo**), and backup/restore to a checksummed JSON file.

### Strategy: strategic asset allocation
Five long-only methods, built on the 71 PEA-eligible ETFs that BoursoBank lists with 0 % purchase fees:

| Method | Idea |
|---|---|
| Global market (cap-weighted) | Hold the world market as it is (MSCI World 88 % + Emerging 12 %), with an optional home bias. Vanguard's and BlackRock's default. |
| Minimum volatility | The least volatile mix, with caps per line and per family (country, sector, single stock). |
| Regional risk parity | US, Europe, Japan and emerging markets each contribute the same share of risk (equal risk contribution). |
| Max Sharpe | The point of the efficient frontier with the best expected excess return per unit of risk. |
| Target volatility | The best expected return for a chosen volatility. Below what equities alone can give, part of the money stays in cash. |

The page then shows:
- expected return and volatility, worst past fall, a 5-year range and the chance of a loss;
- an interactive efficient-frontier chart that places your current portfolio next to the proposal;
- a side-by-side comparison of the five methods.

### Rebalance
- Compares holdings with the adopted target, looking through equivalent funds (e.g. iShares WPEA counts as MSCI World).
- Flags drift beyond **5 points or 25 % of the target**.
- Computes buy orders in **whole shares**, sending new money to underweight lines first so that sales, which the broker charges, are rarely needed. Selling can be enabled as an option.

### Backtest
- Walk-forward replay of each method: at every rebalance (yearly or quarterly), weights are recomputed using only the prices known at that date.
- Orders execute at the next close, with fees and slippage.
- Compared with MSCI World bought and held, and with an equal-weight split of the four regions.
- Optional out-of-sample split, rolling 3- and 12-month windows, turnover and costs. Funds that did not exist yet are replaced by an older fund tracking the same index.

### Portfolio score (out of 100)
The score has 11 criteria in four families:

| Family | Points | What is measured |
|---|---|---|
| Diversification | 30 | Regional look-through of the funds compared with the world market, weight of single stocks, share of broad index funds |
| Risk for the return | 30 | Sharpe ratio and volatility compared with the world market, worst past drawdown |
| Costs | 15 | Share of the value bought without purchase fees, tiny lines |
| Discipline | 25 | Drift from the target, number of lines, sector bets |

Each criterion shows its value, its points and how to improve it. The forecasts include:
- a Monte Carlo fan chart (2,000 paths, optional monthly contributions);
- four scenarios (central, strong markets, lost years, crash then recovery), scaled by the portfolio's beta;
- a replay of the current mix through real episodes: late-2018 sell-off, Covid crash, 2022, spring-2025 tariff shock.

---

## Methodology

Everything is implemented from scratch in plain JavaScript, with no numerical library (`strategy.js`, `score.js`, `backtest.js`).

- **Risk model.** Monthly total returns (dividends included) over 5 or 10 years. Sample covariance is shrunk 25 % towards a constant-correlation target, then repaired to the nearest positive semi-definite matrix (Jacobi eigen-decomposition).
- **Expected returns.** Market equilibrium, the prior of the Black-Litterman model: π = δ Σ w<sub>mkt</sub>, scaled so that world equities earn a stated long-term return (default 6.5 % a year in EUR). Past average returns are deliberately not used: they are far too noisy to optimise on.
- **Optimiser.** Mean-variance with constraints, solved by accelerated projected gradient (FISTA). It uses an exact Euclidean projection onto the capped simplex with disjoint family caps. Risk parity uses Spinu's convex formulation solved by cyclical coordinate descent. Solutions are pruned to a few lines and re-optimised so they can be held with whole shares.
- **Universe.** ETFs tracking the same index are grouped (e.g. CW8 / DCAM / EWLD for MSCI World). Each group's history is spliced from its longest-lived member, so recently launched share classes can still be used.
- **No look-ahead.** Backtest decisions see only data up to the decision date. A unit test changes future prices and checks that past decisions do not move.

---

## Getting started

**Requirements:** Python 3.8 or later (standard library only, nothing to install) and a modern browser.

```bash
git clone https://github.com/<your-username>/meridian-analytics.git
cd meridian-analytics
python server.py                 # then open http://localhost:8000
python server.py --open-browser  # also opens the browser
```

Then:
1. **Add position** to enter your holdings, then **Refresh prices**.
2. Go to **Investment → Strategy** and click **Load price history**. It downloads about 10 years of daily prices for the universe; this takes a few minutes the first time, after which the data is cached on disk.
3. Build an allocation, click **Use as my target allocation**, then open **Rebalance**.
4. Check **My Data → Portfolio score**.

Your data stays in the browser's `localStorage` for `http://localhost:8000`. Keep the same port, and use **Backup** to move it to another browser or machine.

**Optional:** for the Stooq fallback, create `config.json` containing `{ "stooqApiKey": "YOUR_KEY" }`.

---

## Project structure

```
server.py        Local HTTP server and JSON API (prices, history, news, market data), disk caches, Yahoo throttling
index.html       Single-page interface
app.js           UI logic: views, charts (native SVG), forms
style.css        Dark theme, responsive layout
strategy.js      Allocation engine: risk model, equilibrium returns, optimiser, rebalancing
score.js         Portfolio score and forecasts (Monte Carlo, scenarios, stress tests)
backtest.js      Walk-forward backtest engine
backup.js        Backup/restore format with validation and checksum
allocation.js    Formatting helpers and the legacy allocation engine
advice.js        Legacy verdict engine (kept for its tests)
universe.json    71 PEA ETFs (ISIN, category, index group) + 12 low-volatility satellite stocks
tools/           build_universe.py regenerates universe.json
tests/           Unit tests (Node, Python) and end-to-end tests (Playwright)
```

The pure modules (`strategy.js`, `score.js`, `backtest.js`, `backup.js`) use a UMD wrapper, so the same code runs in the browser and under Node for the tests.

### Local API

| Endpoint | Returns |
|---|---|
| `GET /api/prices?symbols=DCAM.PA,PSP5.PA` | Latest close, date and time of the last trade |
| `GET /api/bt-history?symbol=CW8.PA` | ~10 years of dividend-adjusted daily closes (cached in `backtest_history.json`) |
| `GET /api/market` | Price, day change, 1M/3M performance and sparkline for the universe |
| `GET /api/news?symbol=...`, `GET /api/headlines` | Recent news |
| `GET /api/universe`, `GET /api/status` | Universe and cache status |

---

## Tests

```bash
# unit tests, no network
python tests/test_server.py
node tests/test_strategy.js
node tests/test_score.js
node tests/test_backtest.js
node tests/test_backup.js
node tests/test_allocation.js
node tests/test_advice.js

# end-to-end, needs Node + Playwright and a running server
python server.py &
node tests/e2e.js
node tests/e2e_news.js
node tests/e2e_strategy.js
```

The suites contain more than 250 checks. Among them:
- the optimiser is compared with closed-form solutions;
- the projection is checked to be optimal;
- reverse optimisation must recover the market weights;
- risk parity must give equal risk contributions;
- the Monte Carlo median must match the closed form;
- the backtest must not use future data;
- Yahoo's lagging daily series must be handled.

All HTTP calls are mocked, and the end-to-end tests use synthetic 10-year price histories.

---

## Limitations

- A PEA can only hold equities (no bond ETFs), so cash is the only real volatility reducer inside it. Even the calmest equity mix fell by a third or more in past crises.
- Several PEA share classes only have Yahoo history since 2019, and some sector ETFs only since 2024. Funds with less than 36 months of history are left out of the optimisation.
- The universe was chosen today among funds still listed, so the backtests carry survivorship bias.
- Taxes are ignored, and the backtest allows fractional shares.

---

## License

Choose a license before publishing (for example MIT) and add it as `LICENSE`.
