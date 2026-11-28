"use strict";
// ==========================================================
// MERIDIAN ANALYTICS - backtest.js
// Replays a long-only, price-based strategy on past prices and measures what it would have given.
// Pure functions (no DOM, no network, no storage): also runs under Node for the tests.
//
// Honesty rules built in:
//   * No look-ahead: the signal of a date only uses prices up to that date's close, and orders are executed at the NEXT trading
//     day's close (you cannot trade at the close you just used to decide). tests/test_backtest.js proves it by cutting the future.
//   * Costs: broker fee + slippage on every buy and every sell.
//   * Prices are dividend-adjusted closes (total return).
//   * Compared with two references: a buy-and-hold of a benchmark ETF, and an equal-weight of the whole universe
//     (this one shows whether the *selection* adds anything beyond simply holding everything).
//   * Survivorship bias: the universe is made of securities chosen TODAY, so it flatters the past. Reported with every result.
// ==========================================================
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.MeridianBacktest = factory();
})(typeof self !== "undefined" ? self : this, function () {
    const DAYS_PER_MONTH = 21, TRADING_DAYS = 252, MAX_STALE_CALENDAR_DAYS = 7;
    const DEFAULTS = {
        strategy: "momentum",        // "momentum" | "lowvol" | "momlowvol" | "equalweight"
        topN: 20, weighting: "equal", maxWeight: 0.25,
        lookbackMonths: 12, skipMonths: 1, volDays: 126,
        rebalance: "monthly",        // "monthly" | "quarterly"
        feeBps: 10, slippageBps: 5,  // per side, on every buy and every sell
        trendFilter: false, trendDays: 200, bearExposure: 0.5, cashRate: 0,
        kinds: "all",                // "all" | "stock" | "etf"
        startDate: null, endDate: null, splitDate: null, initialCapital: 10000
    };
    const STRATEGIES = {
        momentum: "Momentum: buy what rose most over the lookback, ignoring the last month",
        lowvol: "Low volatility: buy the calmest securities (lowest volatility over 6 months)",
        momlowvol: "Momentum + low volatility: best average rank of the two",
        equalweight: "Equal weight of the whole universe (no selection, reference only)"
    };

    const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
    const stdev = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1)); };
    function percentile(sorted, p) { if (!sorted.length) return null; const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }
    const dayNumber = s => Math.floor(Date.parse(s + "T00:00:00Z") / 86400000);

    // ---------- 1. align every security on the benchmark calendar (last known price, but never older than a week) ----------
    function align(data, calendar) {
        const out = {}, cal = calendar.map(dayNumber);
        for (const symbol of Object.keys(data)) {
            const h = data[symbol];
            if (!h || !Array.isArray(h.d) || h.d.length < 2) continue;
            const days = h.d.map(dayNumber), px = new Array(cal.length).fill(null), obs = new Array(cal.length).fill(0);
            let j = -1;
            for (let i = 0; i < cal.length; i++) {
                while (j + 1 < days.length && days[j + 1] <= cal[i]) j++;
                if (j >= 0 && cal[i] - days[j] <= MAX_STALE_CALENDAR_DAYS) { px[i] = h.p[j]; }
                obs[i] = j + 1; // real observations up to this day: the history length
            }
            out[symbol] = { px, obs };
        }
        return out;
    }

    // ---------- 2. signals (use prices up to index k only) ----------
    function momentum(a, k, lookback, skip) {
        const now = a.px[k - skip], then = a.px[k - lookback];
        if (!(now > 0) || !(then > 0) || a.obs[k - lookback] < 1) return null;
        return now / then - 1;
    }
    function volatility(a, k, days) {
        const r = []; let prev = null;
        for (let i = k - days; i <= k; i++) {
            const p = a.px[i];
            if (p > 0 && prev > 0) r.push(Math.log(p / prev));
            prev = p > 0 ? p : prev;
        }
        return r.length >= days * 0.6 ? stdev(r) * Math.sqrt(TRADING_DAYS) : null;
    }
    function rankScores(values) { // values: [{symbol, v}] -> average rank in [0,1] (1 = best)
        const sorted = values.slice().sort((x, y) => x.v - y.v), out = {};
        sorted.forEach((x, i) => { out[x.symbol] = sorted.length > 1 ? i / (sorted.length - 1) : 1; });
        return out;
    }

    function selectAt(k, aligned, universe, o, calendar) {
        if (typeof o.allocator === "function" && o.strategy !== "equalweight") { // a strategic allocation computed with data up to k only
            const a = o.allocator(k, aligned, calendar);
            return { picks: a.picks.map(p => Object.assign({ kind: "etf" }, p)), eligibleCount: a.picks.length, exposure: a.exposure != null ? a.exposure : 1 };
        }
        const lookback = o.lookbackMonths * DAYS_PER_MONTH, skip = o.skipMonths * DAYS_PER_MONTH;
        const need = Math.max(lookback, o.volDays) + 1;
        const eligible = [];
        for (const e of universe) {
            if (o.kinds !== "all" && e.kind !== o.kinds) continue;
            const a = aligned[e.symbol];
            if (!a || k - need < 0 || !(a.px[k] > 0) || a.obs[k - need] < 1) continue;
            const m = momentum(a, k, lookback, skip), v = volatility(a, k, o.volDays);
            if (o.strategy !== "equalweight" && (m == null || v == null)) continue;
            eligible.push({ symbol: e.symbol, name: e.name, kind: e.kind, mom: m, vol: v });
        }
        let ranked;
        if (o.strategy === "equalweight") ranked = eligible;
        else if (o.strategy === "lowvol") ranked = eligible.slice().sort((x, y) => x.vol - y.vol);
        else if (o.strategy === "momlowvol") {
            const rm = rankScores(eligible.map(x => ({ symbol: x.symbol, v: x.mom }))), rv = rankScores(eligible.map(x => ({ symbol: x.symbol, v: -x.vol })));
            ranked = eligible.slice().sort((x, y) => (rm[y.symbol] + rv[y.symbol]) - (rm[x.symbol] + rv[x.symbol]));
        } else ranked = eligible.slice().sort((x, y) => y.mom - x.mom);
        const picked = o.strategy === "equalweight" ? ranked : ranked.slice(0, o.topN);
        // weights
        let w = picked.map(x => (o.weighting === "invvol" && x.vol > 0 ? 1 / x.vol : 1));
        const sum = w.reduce((s, x) => s + x, 0);
        w = w.map(x => x / (sum || 1));
        const cap = Math.max(o.maxWeight, picked.length ? 1 / picked.length : 1); // a cap below 1/N could never be met
        for (let pass = 0; pass < 10; pass++) { // clip, give the excess to the others
            let excess = 0, free = 0;
            w.forEach((x, i) => { if (x > cap) { excess += x - cap; w[i] = cap; } else free += x; });
            if (excess < 1e-12 || free <= 0) break;
            w = w.map(x => (x < cap ? x + excess * x / free : x));
        }
        return { picks: picked.map((x, i) => Object.assign({ weight: w[i] }, x)), eligibleCount: eligible.length };
    }

    // ---------- 3. calendar helpers ----------
    function rebalanceIndexes(calendar, o, first, last) {
        const out = [];
        for (let i = first; i <= last; i++) {
            const here = calendar[i].slice(0, 7), next = i + 1 < calendar.length ? calendar[i + 1].slice(0, 7) : null;
            if (next === here) continue; // not the last trading day of the month
            const month = Number(here.slice(5, 7));
            if (o.rebalance === "quarterly" && month % 3 !== 0) continue;
            if (o.rebalance === "yearly" && month !== 12) continue;
            out.push(i);
        }
        return out;
    }

    // ---------- 4. the simulation ----------
    function run(input) {
        const o = Object.assign({}, DEFAULTS, input.options || {});
        const universe = input.universe, data = input.data, bench = data[input.benchmark];
        if (!bench || bench.d.length < 300) throw new Error("The benchmark " + input.benchmark + " has too little history (need about 1.5 years).");
        const calendar = bench.d.slice();
        const aligned = align(data, calendar);
        const benchA = aligned[input.benchmark];
        const lookback = (o.allocator ? Math.max(o.minHistoryMonths || 36, 1) : o.lookbackMonths) * DAYS_PER_MONTH, firstSignal = Math.max(lookback, o.allocator ? 0 : o.volDays, o.trendFilter ? o.trendDays : 0) + 2;
        let first = firstSignal, last = calendar.length - 2; // the last day cannot be traded (execution is the day after)
        if (o.startDate) { const s = calendar.findIndex(d => d >= o.startDate); if (s < 0) throw new Error("The start date is after the last available price (" + calendar[calendar.length - 1] + ")."); first = Math.max(first, s); }
        if (o.endDate) { for (let i = calendar.length - 1; i >= 0; i--) if (calendar[i] <= o.endDate) { last = Math.min(last, i - 1); break; } }
        if (last <= first + 20) throw new Error("The chosen period is too short for these settings.");
        const rebalances = rebalanceIndexes(calendar, o, first, last);
        if (!rebalances.length) throw new Error("No rebalance date inside the period.");
        const startIdx = rebalances[0] + 1; // first execution day: curves start here
        const feeRate = (o.feeBps + o.slippageBps) / 10000;

        const shares = {}; let cash = o.initialCapital, totalCost = 0, totalTraded = 0, nTrades = 0;
        const values = [], dates = [], exposures = [], log = [];
        let rbPos = 0;
        const dailyCash = Math.pow(1 + o.cashRate, 1 / TRADING_DAYS) - 1;
        const priceNow = (s, i) => { const a = aligned[s]; return a && a.px[i] > 0 ? a.px[i] : null; };
        const valueAt = i => { let v = cash; for (const s of Object.keys(shares)) { const p = priceNow(s, i); if (p) v += shares[s] * p; else v += shares[s] * lastKnown(s, i); } return v; };
        const lastKnown = (s, i) => { const a = aligned[s]; for (let j = i; j >= 0; j--) if (a.px[j] > 0) return a.px[j]; return 0; };

        for (let i = startIdx; i < calendar.length; i++) {
            if (i > startIdx) cash *= 1 + dailyCash;
            // execute the order decided at the previous rebalance date (signal at close of day t, trade at close of t+1)
            while (rbPos < rebalances.length && rebalances[rbPos] + 1 === i) {
                const k = rebalances[rbPos++];
                const sel = selectAt(k, aligned, universe, o, calendar);
                let exposure = sel.exposure != null ? sel.exposure : 1;
                if (o.trendFilter) {
                    const sma = mean(benchA.px.slice(k - o.trendDays + 1, k + 1).filter(x => x > 0));
                    if (benchA.px[k] < sma) exposure *= o.bearExposure;
                }
                const V = valueAt(i), target = {};
                for (const p of sel.picks) target[p.symbol] = V * exposure * p.weight;
                const trades = {};
                for (const s of Object.keys(shares)) trades[s] = (target[s] || 0) - shares[s] * (priceNow(s, i) || lastKnown(s, i));
                for (const s of Object.keys(target)) if (!(s in trades)) trades[s] = target[s];
                let proceeds = 0, buys = 0, cost = 0, traded = 0;
                for (const s of Object.keys(trades)) { if (trades[s] < 0) { const amount = -trades[s], p = priceNow(s, i) || lastKnown(s, i); if (p > 0) { const sold = Math.min(shares[s] || 0, amount / p); shares[s] = (shares[s] || 0) - sold; if (shares[s] < 1e-9) delete shares[s]; const gross = sold * p; proceeds += gross * (1 - feeRate); cost += gross * feeRate; traded += gross; nTrades++; } } else buys += trades[s]; }
                cash += proceeds;
                const scale = buys > 0 ? Math.min(1, cash / (buys * (1 + feeRate))) : 1;
                for (const s of Object.keys(trades)) if (trades[s] > 0) {
                    const p = priceNow(s, i); if (!(p > 0)) continue;
                    const amount = trades[s] * scale;
                    shares[s] = (shares[s] || 0) + amount / p; cash -= amount * (1 + feeRate); cost += amount * feeRate; traded += amount; nTrades++;
                }
                if (cash < 0 && cash > -1e-6) cash = 0;
                totalCost += cost; totalTraded += traded;
                log.push({ date: calendar[k], executedOn: calendar[i], exposure, holdings: sel.picks.map(p => ({ symbol: p.symbol, name: p.name, weight: p.weight })), eligible: sel.eligibleCount, traded, cost });
            }
            const v = valueAt(i);
            dates.push(calendar[i]); values.push(v);
            let invested = 0; for (const s of Object.keys(shares)) invested += shares[s] * (priceNow(s, i) || lastKnown(s, i));
            exposures.push(v > 0 ? invested / v : 0);
        }
        // references over the very same days
        const bIdx0 = startIdx, b0 = benchA.px[bIdx0];
        const benchmarkValues = dates.map((d, n) => o.initialCapital * (benchA.px[bIdx0 + n] || benchA.px[bIdx0 + n - 1] || b0) / b0);
        let equalWeight = null;
        if (o.strategy !== "equalweight") {
            equalWeight = run({ data, universe: input.referenceUniverse || universe, benchmark: input.benchmark, options: Object.assign({}, o, { strategy: "equalweight", allocator: null, trendFilter: false, startDate: calendar[startIdx - 1], splitDate: null, _noRef: true }) });
        }
        const years = (dayNumber(dates[dates.length - 1]) - dayNumber(dates[0])) / 365.25;
        const result = {
            options: o, dates, strategy: values, benchmark: benchmarkValues, equalWeight: equalWeight ? alignCurve(equalWeight, dates) : null,
            rebalances: log, exposures,
            current: selectAt(calendar.length - 1, aligned, universe, o, calendar),
            lastDataDate: calendar[calendar.length - 1],
            cost: { total: totalCost, turnoverPerYear: years > 0 ? totalTraded / mean(values) / years : null, trades: nTrades },
            universeSize: universe.length, withHistory: Object.keys(aligned).length
        };
        result.metrics = { strategy: metrics(dates, values), benchmark: metrics(dates, benchmarkValues), equalWeight: result.equalWeight ? metrics(dates, result.equalWeight) : null };
        result.threeMonths = { strategy: rolling(values, 63), benchmark: rolling(benchmarkValues, 63), beatBenchmark: shareBeating(values, benchmarkValues, 63) };
        if (o.splitDate) {
            const cut = dates.findIndex(d => d >= o.splitDate);
            if (cut > 40 && dates.length - cut > 40) {
                const part = (arr, a, b) => arr.slice(a, b);
                result.split = { date: o.splitDate, before: {}, after: {} };
                for (const key of ["strategy", "benchmark", "equalWeight"]) if (result[key]) {
                    result.split.before[key] = metrics(part(dates, 0, cut), part(result[key], 0, cut));
                    result.split.after[key] = metrics(part(dates, cut), part(result[key], cut));
                }
            }
        }
        return result;
    }
    function alignCurve(ref, dates) { // the equal-weight run starts the same day, but keep it safe
        const map = new Map(ref.dates.map((d, i) => [d, ref.strategy[i]]));
        let last = ref.strategy[0];
        return dates.map(d => { if (map.has(d)) last = map.get(d); return last; });
    }

    // ---------- 5. measures ----------
    function metrics(dates, values) {
        const n = values.length;
        if (n < 20) return null;
        const years = (dayNumber(dates[n - 1]) - dayNumber(dates[0])) / 365.25;
        const r = []; for (let i = 1; i < n; i++) r.push(Math.log(values[i] / values[i - 1]));
        const vol = stdev(r) * Math.sqrt(TRADING_DAYS), total = values[n - 1] / values[0] - 1;
        const cagr = years > 0.25 ? Math.pow(values[n - 1] / values[0], 1 / years) - 1 : null;
        let peak = values[0], maxDD = 0, ddDate = dates[0], peakDate = dates[0], pk = dates[0];
        for (let i = 0; i < n; i++) { if (values[i] > peak) { peak = values[i]; pk = dates[i]; } const dd = values[i] / peak - 1; if (dd < maxDD) { maxDD = dd; ddDate = dates[i]; peakDate = pk; } }
        const monthly = {}; dates.forEach((d, i) => { monthly[d.slice(0, 7)] = values[i]; });
        const m = Object.keys(monthly).sort(), mr = []; for (let i = 1; i < m.length; i++) mr.push(monthly[m[i]] / monthly[m[i - 1]] - 1);
        return { years, total, cagr, vol, sharpe: cagr != null && vol > 0 ? cagr / vol : null, maxDrawdown: maxDD, drawdownFrom: peakDate, drawdownTo: ddDate,
            bestMonth: mr.length ? Math.max(...mr) : null, worstMonth: mr.length ? Math.min(...mr) : null, positiveMonths: mr.length ? mr.filter(x => x > 0).length / mr.length : null, months: mr.length };
    }
    function rolling(values, window) {
        const r = []; for (let i = window; i < values.length; i++) r.push(values[i] / values[i - window] - 1);
        if (r.length < 20) return null;
        const s = r.slice().sort((a, b) => a - b);
        return { windows: r.length, positive: r.filter(x => x > 0).length / r.length, median: percentile(s, 0.5), p10: percentile(s, 0.1), p90: percentile(s, 0.9), worst: s[0], best: s[s.length - 1] };
    }
    function shareBeating(a, b, window) {
        let win = 0, n = 0; for (let i = window; i < a.length; i++) { n++; if (a[i] / a[i - window] > b[i] / b[i - window]) win++; }
        return n ? win / n : null;
    }

    // ---------- 6. sensitivity: does the result survive small changes of the settings? ----------
    function sweep(input, grid) {
        const rows = [];
        for (const topN of grid.topN || [input.options.topN || DEFAULTS.topN]) for (const lookbackMonths of grid.lookbackMonths || [input.options.lookbackMonths || DEFAULTS.lookbackMonths]) {
            try {
                const r = run({ data: input.data, universe: input.universe, benchmark: input.benchmark, options: Object.assign({}, input.options, { topN, lookbackMonths, splitDate: null }) });
                rows.push({ topN, lookbackMonths, cagr: r.metrics.strategy.cagr, maxDrawdown: r.metrics.strategy.maxDrawdown, sharpe: r.metrics.strategy.sharpe, benchCagr: r.metrics.benchmark.cagr });
            } catch (e) { rows.push({ topN, lookbackMonths, error: e.message }); }
        }
        return rows;
    }

    return { DEFAULTS, STRATEGIES, run, sweep, metrics, rolling, align, selectAt, percentile };
});
