"use strict";
// ==========================================================
// MERIDIAN ANALYTICS - strategy.js
// Long-term, long-only strategic allocation, built the way large asset managers (BlackRock, Vanguard, Amundi) build
// their model portfolios. The aim is NOT to beat the market but to get the most growth per unit of volatility.
// Pure functions (no DOM, no network, no storage): also runs under Node for the tests.
//
//   1. Risk is estimated from the past: monthly returns over up to 10 years, covariance shrunk towards an average
//      correlation (sample covariances of 40+ funds are noisy; shrinking is what risk models such as Aladdin or
//      Barra do in spirit).
//   2. Expected returns are NOT taken from the past (past averages are far too noisy to optimise on). They come from
//      market equilibrium, the prior of the Black-Litterman model used by BlackRock: the world market portfolio is
//      assumed efficient, so every fund's expected excess return is proportional to its covariance with that portfolio
//      (pi = delta * Sigma * w_market). One input sets the level: the long-term return expected from world equities.
//   3. Portfolios: the global market portfolio (Vanguard/BlackRock default, with an optional home bias), the
//      minimum-variance portfolio, regional risk parity (equal risk contributions), the maximum Sharpe ratio portfolio and
//      a portfolio on the efficient frontier at a target volatility (with PEA cash when the target is below what equities
//      alone can give). Long-only, with caps per line and per family, then simplified to a few lines.
//   4. Rebalancing: drift bands (5 points or 25 % of the target), new money first so that sales (charged at BoursoBank
//      even on the 0 % ETFs) are rarely needed.
// A PEA can only hold equities (no bond ETFs), so the only true volatility reducer inside it is cash at 0 %.
// ==========================================================
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.MeridianStrategy = factory();
})(typeof self !== "undefined" ? self : this, function () {
    // MSCI ACWI on 30/10/2026: United States 64.6 %, Japan 5.1 %, United Kingdom 3.1 %, Canada 3.1 %, Taiwan 3.2 %...
    // Mapped to the four regional blocks a PEA can buy (Canada and Pacific ex Japan, ~5 %, have no PEA ETF and are
    // spread proportionally). Approximate: check msci.com for the current figures.
    const MARKET_BLOCKS = { sp500: 0.679, europe: 0.142, japan: 0.053, em: 0.126 };
    const MARKET_SIMPLE = { world: 0.88, em: 0.12 }; // the same market in two lines: MSCI World + MSCI Emerging Markets
    const ASSUMPTIONS = {
        marketReturn: 0.065, // world equities, per year, in EUR, long term: J.P. Morgan 2027 LTCMA gives 7.5 % in USD (19/10/2026), minus ~1 point of USD/EUR rate gap
        riskFree: 0.02,      // euro short rate, per year (used for the Sharpe ratio)
        cashReturn: 0         // cash left inside a PEA earns nothing
    };
    const CAPS = { core: 0.5, regional: 0.3, country: 0.15, factor: 0.25, sector: 0.1, stock: 0.03 };
    // diversified funds can carry a whole portfolio; single regions are capped near their weight in the world market
    const GROUP_CAPS = { world: 1, acwi: 1, sp500: 0.7, europe: 0.5, japan: 0.25, em: 0.3 };
    const FAMILY_CAPS = { country: 0.3, sector: 0.3, stock: 0.1 }; // total of each family
    const METHODS = {
        market: "Global market (cap-weighted)",
        minvar: "Minimum volatility",
        riskparity: "Regional risk parity",
        maxsharpe: "Best return per unit of risk (max Sharpe)",
        targetvol: "Target volatility (efficient frontier)"
    };
    const METHOD_NOTES = {
        market: "The default of Vanguard and BlackRock index portfolios: hold the world market as it is, weighted by company size. Nobody beats it on average after costs.",
        minvar: "The mix with the lowest past volatility, whatever its expected return, with caps per line and per family so it stays diversified (what MSCI Minimum Volatility indices do).",
        riskparity: "United States, Europe, Japan and emerging markets each bring the same share of the risk (the risk-budgeting idea behind Bridgewater's All Weather and BlackRock's risk-based portfolios).",
        maxsharpe: "The point of the efficient frontier with the highest expected excess return per unit of volatility, using equilibrium returns (Black-Litterman prior).",
        targetvol: "The highest expected return for the volatility you accept. Below the volatility of the calmest equity mix, part of the money stays in cash."
    };
    const DEFAULTS = { method: "market", windowMonths: 120, minMonths: 36, shrink: 0.25, targetVol: 0.12, allowCash: true,
        maxLines: 6, minWeight: 0.04, includeStocks: false, homeBias: 0, simpleMarket: true };
    // Lines bought elsewhere than in this universe, mapped to the group of the same index.
    const ALIASES = { "WPEA.PA": "world", "EWLD.PA": "world", "ESE.PA": "sp500", "PSP5.PA": "sp500", "CSSX5E.MI": "es50", "SXRT.DE": "es50",
        "PAEEM.PA": "em", "PCEU.PA": "europe", "CW8.PA": "world", "PUST.PA": "nasdaq" };
    const NAME_HINTS = [[/acwi|all.?country/i, "acwi"], [/msci world|monde|world/i, "world"], [/s\s*&\s*p\s*500|sp\s*500/i, "sp500"],
        [/nasdaq/i, "nasdaq"], [/euro\s*stoxx\s*50|eurostoxx\s*50/i, "es50"], [/emerg|émerg/i, "em"], [/cac\s*40/i, "cac40"], [/msci europe/i, "europe"], [/topix|japan|japon/i, "japan"]];

    // ---------- small linear algebra ----------
    const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
    const matVec = (M, v) => M.map(row => dot(row, v));
    const quad = (M, v) => dot(v, matVec(M, v));
    function maxEigen(M) { let v = M.map(() => 1), l = 0; for (let k = 0; k < 100; k++) { const w = matVec(M, v); const n = Math.sqrt(dot(w, w)) || 1; l = n / (Math.sqrt(dot(v, v)) || 1); v = w.map(x => x / n); } return l; }
    function jacobiEigen(A) { // symmetric matrix -> {values, vectors (columns)}
        const n = A.length, a = A.map(r => r.slice()), V = A.map((r, i) => r.map((_, j) => (i === j ? 1 : 0)));
        for (let sweep = 0; sweep < 60; sweep++) {
            let off = 0; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += a[i][j] * a[i][j];
            if (off < 1e-22) break;
            for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
                if (Math.abs(a[p][q]) < 1e-15) continue;
                const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]), t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
                const c = 1 / Math.sqrt(t * t + 1), s = t * c;
                for (let k = 0; k < n; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
                for (let k = 0; k < n; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
                for (let k = 0; k < n; k++) { const vkp = V[k][p], vkq = V[k][q]; V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq; }
            }
        }
        return { values: a.map((r, i) => r[i]), vectors: V };
    }
    function nearestPSD(S, floor) { // clip negative eigenvalues (pairwise covariances on different periods can produce some)
        const { values, vectors } = jacobiEigen(S), n = S.length;
        const lam = values.map(x => Math.max(x, floor));
        return S.map((_, i) => S.map((__, j) => { let s = 0; for (let k = 0; k < n; k++) s += vectors[i][k] * lam[k] * vectors[j][k]; return s; }));
    }

    // ---------- 1. monthly returns per group ----------
    function monthEnds(h) { // {d:[dates], p:[prices]} -> Map("YYYY-MM" -> last price of the month)
        const m = new Map(); if (!h || !Array.isArray(h.d)) return m;
        for (let i = 0; i < h.d.length; i++) if (h.p[i] > 0) m.set(h.d[i].slice(0, 7), h.p[i]);
        return m;
    }
    function returnsOf(m) { const keys = [...m.keys()].sort(), out = new Map(); for (let i = 1; i < keys.length; i++) out.set(keys[i], m.get(keys[i]) / m.get(keys[i - 1]) - 1); return out; }
    function groupsOf(universe, includeStocks) {
        const groups = new Map();
        for (const e of universe) {
            if (!e.group || (e.kind === "stock" && !includeStocks)) continue;
            if (!groups.has(e.group)) groups.set(e.group, { key: e.group, label: e.groupLabel || e.group, type: e.blockType || (e.kind === "stock" ? "stock" : "regional"), members: [], preferred: null, proxyMix: null });
            const g = groups.get(e.group); g.members.push(e);
            if (e.preferred || !g.preferred) g.preferred = e.preferred ? e : (g.preferred || e);
            if (e.proxyMix) g.proxyMix = e.proxyMix;
        }
        return [...groups.values()];
    }
    // The group's monthly returns: its preferred line, completed into the past by the other lines of the same index
    // (longest history first) and, for a fund launched recently with a stated proxy mix, by that mix.
    function groupReturns(data, groups) {
        const bySymbol = {}; for (const s of Object.keys(data)) bySymbol[s] = returnsOf(monthEnds(data[s]));
        const out = {}, sources = {};
        const groupOfSymbol = {}; groups.forEach(g => g.members.forEach(m => { groupOfSymbol[m.symbol] = g.key; }));
        // funds completed by a mix come last, so that the mix uses the full (spliced) history of each group
        for (const g of groups.slice().sort((a, b) => (a.proxyMix ? 1 : 0) - (b.proxyMix ? 1 : 0))) {
            const order = [g.preferred, ...g.members.filter(m => m !== g.preferred).sort((a, b) => (bySymbol[b.symbol] ? bySymbol[b.symbol].size : 0) - (bySymbol[a.symbol] ? bySymbol[a.symbol].size : 0))];
            const r = new Map(); const used = [];
            for (const m of order) { const s = bySymbol[m.symbol]; if (!s || !s.size) continue; let added = 0; for (const [k, v] of s) if (!r.has(k)) { r.set(k, v); added++; } if (added) used.push(m.symbol); }
            if (g.proxyMix) {
                const mixes = Object.entries(g.proxyMix).map(([sym, w]) => [out[groupOfSymbol[sym]] || bySymbol[sym], w]).filter(x => x[0] && x[0].size);
                if (mixes.length === Object.keys(g.proxyMix).length) {
                    const months = new Set(); mixes.forEach(([s]) => s.forEach((_, k) => months.add(k)));
                    let added = 0; for (const k of months) if (!r.has(k) && mixes.every(([s]) => s.has(k))) { r.set(k, mixes.reduce((t, [s, w]) => t + w * s.get(k), 0)); added++; }
                    if (added) used.push("mix " + Object.keys(g.proxyMix).join("+"));
                }
            }
            out[g.key] = r; sources[g.key] = used;
        }
        return { returns: out, sources };
    }

    // ---------- 2. risk model ----------
    function riskModel(returns, keys, o) {
        o = Object.assign({}, DEFAULTS, o || {});
        let last = null; for (const k of keys) for (const m of returns[k].keys()) if (!last || m > last) last = m;
        // the window ends at the last month most groups share (a month still in progress for a few lines is ignored)
        const counts = {}; for (const k of keys) for (const m of returns[k].keys()) counts[m] = (counts[m] || 0) + 1;
        const months = Object.keys(counts).sort().filter(m => counts[m] >= keys.length * 0.6);
        const window = months.slice(-o.windowMonths);
        const kept = [], excluded = [];
        for (const k of keys) { const n = window.filter(m => returns[k].has(m)).length; if (n >= o.minMonths) kept.push({ key: k, n }); else excluded.push({ key: k, months: n }); }
        const K = kept.map(x => x.key), n = K.length;
        const series = K.map(k => window.map(m => (returns[k].has(m) ? returns[k].get(m) : null)));
        const means = series.map(s => { const v = s.filter(x => x != null); return v.reduce((a, b) => a + b, 0) / v.length; });
        const S = K.map(() => new Array(n).fill(0));
        for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
            let s = 0, c = 0, mi = 0, mj = 0; const pairs = [];
            for (let t = 0; t < window.length; t++) if (series[i][t] != null && series[j][t] != null) pairs.push(t);
            for (const t of pairs) { mi += series[i][t]; mj += series[j][t]; } mi /= pairs.length || 1; mj /= pairs.length || 1;
            for (const t of pairs) { s += (series[i][t] - mi) * (series[j][t] - mj); c++; }
            S[i][j] = S[j][i] = c > 1 ? (s / (c - 1)) * 12 : 0;
        }
        const vol = S.map((r, i) => Math.sqrt(Math.max(r[i], 1e-12)));
        let rbar = 0, cnt = 0; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) { rbar += S[i][j] / (vol[i] * vol[j]); cnt++; } rbar = cnt ? rbar / cnt : 0;
        let cov = S.map((r, i) => r.map((x, j) => (i === j ? x : (1 - o.shrink) * x + o.shrink * rbar * vol[i] * vol[j])));
        cov = nearestPSD(cov, 1e-8);
        const corr = cov.map((r, i) => r.map((x, j) => x / Math.sqrt(cov[i][i] * cov[j][j])));
        return { keys: K, cov, corr, vol: cov.map((r, i) => Math.sqrt(r[i])), meanMonthly: means, window, from: window[0], to: window[window.length - 1], months: kept, excluded, averageCorrelation: rbar, series };
    }

    // ---------- 3. equilibrium expected returns (Black-Litterman prior) ----------
    function marketWeights(keys) {
        const w = keys.map(k => MARKET_BLOCKS[k] || 0), s = w.reduce((a, b) => a + b, 0);
        if (s > 0) return w.map(x => x / s);
        const alt = keys.map(k => MARKET_SIMPLE[k] || 0), s2 = alt.reduce((a, b) => a + b, 0);
        if (s2 > 0) return alt.map(x => x / s2);
        return null;
    }
    function equilibrium(model, assumptions) {
        const a = Object.assign({}, ASSUMPTIONS, assumptions || {});
        if (!(a.marketReturn > a.riskFree)) throw new Error("The expected return of world equities must be above the short rate (Strategy page settings).");
        const wm = marketWeights(model.keys);
        if (!wm) throw new Error("The world market cannot be built: the S&P 500, MSCI Europe, Japan or Emerging Markets histories are missing.");
        const varM = quad(model.cov, wm), delta = (a.marketReturn - a.riskFree) / varM;
        const pi = matVec(model.cov, wm).map(x => delta * x);
        return { mu: pi.map(x => a.riskFree + x), delta, marketVol: Math.sqrt(varM), marketWeights: wm, assumptions: a };
    }

    // ---------- 4. constrained optimiser ----------
    // Exact Euclidean projection onto { 0 <= w_i <= cap_i, sum w = total, sum over each family F_j of w <= c_j } (families disjoint).
    function project(v, caps, total, families) {
        const clipSum = (idx, t) => { let s = 0; for (const i of idx) { const x = v[i] - t; s += x <= 0 ? 0 : x >= caps[i] ? caps[i] : x; } return s; };
        const inFamily = new Array(v.length).fill(false);
        (families || []).forEach(f => f.idx.forEach(i => { inFamily[i] = true; }));
        const free = v.map((_, i) => i).filter(i => !inFamily[i]);
        let vmax = -Infinity, vmin = Infinity, cmax = 0;
        for (let i = 0; i < v.length; i++) { if (v[i] > vmax) vmax = v[i]; if (v[i] < vmin) vmin = v[i]; if (caps[i] > cmax) cmax = caps[i]; }
        // a family above its cap gets its own threshold tau_f (clipSum(f, tau_f) = cap); its lines use max(t, tau_f)
        const tau = (families || []).map(f => {
            if (clipSum(f.idx, vmin - cmax - 1) <= f.cap) return -Infinity;
            let lo = vmin - cmax - 1, hi = vmax + 1;
            for (let k = 0; k < 60; k++) { const mid = (lo + hi) / 2; if (clipSum(f.idx, mid) > f.cap) lo = mid; else hi = mid; }
            return hi;
        });
        const totalAt = t => clipSum(free, t) + (families || []).reduce((s, f, j) => s + clipSum(f.idx, Math.max(t, tau[j])), 0);
        let lo = vmin - cmax - 1, hi = vmax + 1;
        for (let k = 0; k < 60; k++) { const mid = (lo + hi) / 2; if (totalAt(mid) > total) lo = mid; else hi = mid; }
        const t = (lo + hi) / 2, w = new Array(v.length).fill(0);
        const put = (i, th) => { const x = v[i] - th; w[i] = x <= 0 ? 0 : x >= caps[i] ? caps[i] : x; };
        for (const i of free) put(i, t);
        (families || []).forEach((f, j) => { for (const i of f.idx) put(i, Math.max(t, tau[j])); });
        return w;
    }
    function feasible(caps, families) {
        let s = 0; const used = new Set();
        for (const f of families || []) { s += Math.min(f.cap, f.idx.reduce((a, i) => a + caps[i], 0)); f.idx.forEach(i => used.add(i)); }
        caps.forEach((c, i) => { if (!used.has(i)) s += c; });
        return s >= 1 - 1e-9;
    }
    // maximise mu'w - lambda/2 w'Sw (mu = 0: minimum variance) by accelerated projected gradient
    function optimise(mu, cov, lambda, caps, families, start) {
        const n = cov.length, L = lambda * maxEigen(cov) || 1, step = 1 / L;
        let w = start ? start.slice() : project(new Array(n).fill(1 / n), caps, 1, families), y = w.slice(), t = 1;
        for (let it = 0; it < 1500; it++) {
            const g = matVec(cov, y).map((x, i) => mu[i] - lambda * x);
            const next = project(y.map((x, i) => x + step * g[i]), caps, 1, families);
            const tn = (1 + Math.sqrt(1 + 4 * t * t)) / 2;
            let diff = 0; for (let i = 0; i < n; i++) diff = Math.max(diff, Math.abs(next[i] - w[i]));
            y = next.map((x, i) => x + ((t - 1) / tn) * (x - w[i])); w = next; t = tn;
            if (diff < 1e-9 && it > 20) break;
        }
        return w;
    }
    // equal risk contributions (Spinu 2013): minimise 1/2 y'Sy - sum b_i ln y_i, then w = y / sum y
    function riskParity(cov, budgets) {
        const n = cov.length, b = budgets || new Array(n).fill(1 / n);
        let y = cov.map((r, i) => 1 / Math.sqrt(r[i]));
        for (let sweep = 0; sweep < 500; sweep++) {
            let change = 0;
            for (let i = 0; i < n; i++) {
                let c = 0; for (let j = 0; j < n; j++) if (j !== i) c += cov[i][j] * y[j];
                const a = cov[i][i], yi = (-c + Math.sqrt(c * c + 4 * a * b[i])) / (2 * a);
                change = Math.max(change, Math.abs(yi - y[i]) / y[i]); y[i] = yi;
            }
            if (change < 1e-12) break;
        }
        const s = y.reduce((a, x) => a + x, 0);
        return y.map(x => x / s);
    }

    // ---------- 5. measures of a mix ----------
    function stats(w, mu, cov, assumptions, cash) {
        const a = Object.assign({}, ASSUMPTIONS, assumptions || {}), c = cash || 0;
        const ww = w.map(x => x * (1 - c));
        const variance = quad(cov, ww), vol = Math.sqrt(Math.max(variance, 0));
        const ret = dot(ww, mu) + c * a.cashReturn;
        const mc = matVec(cov, ww), rc = ww.map((x, i) => (variance > 0 ? (x * mc[i]) / variance : 0));
        const wvol = ww.reduce((s, x, i) => s + x * Math.sqrt(cov[i][i]), 0);
        return { ret, vol, sharpe: vol > 0 ? (ret - a.riskFree) / vol : null, riskContributions: rc, diversificationRatio: vol > 0 ? wvol / vol : null, cash: c };
    }
    // a fixed mix, rebalanced every month, replayed on the estimation window (in-sample: an illustration, not a test)
    function replay(model, w, cash) {
        const c = cash || 0, values = [1], dates = [];
        for (let t = 0; t < model.window.length; t++) {
            let r = 0, wsum = 0;
            for (let i = 0; i < w.length; i++) if (w[i] > 0 && model.series[i][t] != null) { r += w[i] * model.series[i][t]; wsum += w[i]; }
            r = wsum > 0 ? (r / wsum) * (1 - c) : 0;
            values.push(values[values.length - 1] * (1 + r)); dates.push(model.window[t]);
        }
        let peak = 1, maxDD = 0; for (const v of values) { peak = Math.max(peak, v); maxDD = Math.min(maxDD, v / peak - 1); }
        let worst12 = null; for (let t = 12; t < values.length; t++) { const x = values[t] / values[t - 12] - 1; if (worst12 == null || x < worst12) worst12 = x; }
        const years = model.window.length / 12;
        return { dates: [model.from + " (start)"].concat(dates), values, cagr: years > 0 ? Math.pow(values[values.length - 1], 1 / years) - 1 : null, maxDrawdown: maxDD, worst12m: worst12 };
    }
    function normCdf(x) { const t = 1 / (1 + 0.3275911 * Math.abs(x)), y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2); return x >= 0 ? (1 + y) / 2 : (1 - y) / 2; }
    // log-normal projection of a value after `years`: 10th / 50th / 90th percentiles and chance of a loss
    function projection(ret, vol, years, capital) {
        const m = Math.log(1 + ret) - vol * vol / 2, s = vol * Math.sqrt(years);
        const at = z => capital * Math.exp(m * years + z * s);
        return { p10: at(-1.2816), p50: at(0), p90: at(1.2816), probLoss: normCdf(-(m * years) / (s || 1e-9)), years };
    }

    // ---------- 6. building a portfolio ----------
    function capsFor(groups, keys, o) {
        const typeOf = k => (groups.find(g => g.key === k) || {}).type || "regional";
        const caps = keys.map(k => (o.caps && o.caps[k] != null ? o.caps[k] : GROUP_CAPS[k] != null ? GROUP_CAPS[k] : CAPS[typeOf(k)] != null ? CAPS[typeOf(k)] : 0.3));
        const families = Object.keys(FAMILY_CAPS).map(f => ({ name: f, cap: FAMILY_CAPS[f], idx: keys.map((k, i) => (typeOf(k) === f ? i : -1)).filter(i => i >= 0) })).filter(f => f.idx.length);
        return { caps, families };
    }
    function solve(method, ctx, active, o) {
        const { model, eq, groups } = ctx, n = model.keys.length;
        const { caps: baseCaps, families } = capsFor(groups, model.keys, o);
        const caps = baseCaps.map((c, i) => (active[i] ? c : 0));
        const fams = families.map(f => ({ cap: f.cap, idx: f.idx.filter(i => active[i]) })).filter(f => f.idx.length);
        if (method === "market") {
            const blocks = o.simpleMarket ? MARKET_SIMPLE : MARKET_BLOCKS;
            const w = model.keys.map(k => blocks[k] || 0);
            const ie = model.keys.indexOf("europe");
            if (o.homeBias > 0 && ie >= 0) { for (let i = 0; i < n; i++) w[i] *= 1 - o.homeBias; w[ie] += o.homeBias; }
            const s = w.reduce((a, b) => a + b, 0);
            if (!(s > 0)) throw new Error("The market blocks (MSCI World and Emerging Markets) have no usable history.");
            return { w: w.map(x => x / s), cash: 0 };
        }
        if (method === "riskparity") {
            const idx = ["sp500", "europe", "japan", "em"].map(k => model.keys.indexOf(k)).filter(i => i >= 0);
            if (idx.length < 2) throw new Error("Risk parity needs at least two of the S&P 500, MSCI Europe, Japan and Emerging Markets histories.");
            const sub = idx.map(i => idx.map(j => model.cov[i][j])), ws = riskParity(sub), w = new Array(n).fill(0);
            idx.forEach((i, k) => { w[i] = ws[k]; });
            return { w, cash: 0 };
        }
        if (!feasible(caps, fams)) throw new Error("The caps per line are too tight for so few lines: allow more lines.");
        const zero = new Array(n).fill(0);
        if (method === "minvar") return { w: optimise(zero, model.cov, 1, caps, fams), cash: 0 };
        // frontier: lambda from very risk-averse to very risk-tolerant
        const minv = optimise(zero, model.cov, 1, caps, fams);
        const points = [{ lambda: Infinity, w: minv }];
        let start = minv;
        for (const lambda of [300, 120, 60, 32, 18, 10, 6, 3.5, 2, 1.1, 0.5]) { start = optimise(eq.mu, model.cov, lambda, caps, fams, start); points.push({ lambda, w: start }); }
        const withStats = points.map(p => Object.assign(p, stats(p.w, eq.mu, model.cov, eq.assumptions)));
        if (method === "maxsharpe") {
            let best = withStats[0]; for (const p of withStats) if (p.sharpe > best.sharpe) best = p;
            // refine between neighbours
            return { w: best.w, cash: 0, frontier: withStats };
        }
        // target volatility
        const target = o.targetVol;
        if (target <= withStats[0].vol) {
            if (!o.allowCash) return { w: withStats[0].w, cash: 0, frontier: withStats, note: "The target is below the volatility of the calmest equity mix: that mix is used." };
            const a = eq.assumptions; let best = withStats[0];
            for (const p of withStats) if ((p.ret - a.cashReturn) / p.vol > (best.ret - a.cashReturn) / best.vol) best = p;
            return { w: best.w, cash: Math.max(0, 1 - target / best.vol), frontier: withStats, note: "Below what equities alone can give: part of the money stays in cash (0 % inside a PEA)." };
        }
        let lo = null, hi = null;
        for (let k = 1; k < withStats.length; k++) if (withStats[k - 1].vol <= target && withStats[k].vol >= target) { lo = withStats[k - 1]; hi = withStats[k]; break; }
        if (!lo) return { w: withStats[withStats.length - 1].w, cash: 0, frontier: withStats, note: "The target is above the riskiest mix allowed by the caps: that mix is used." };
        // bisection on lambda between the two neighbours
        let a = isFinite(lo.lambda) ? lo.lambda : 2000, b = hi.lambda, w = hi.w;
        for (let k = 0; k < 30; k++) { const mid = Math.sqrt(a * b); w = optimise(eq.mu, model.cov, mid, caps, fams, w); const v = Math.sqrt(quad(model.cov, w)); if (v > target) b = mid; else a = mid; if (Math.abs(v - target) < 2e-4) break; }
        return { w, cash: 0, frontier: withStats };
    }
    // keep the solution simple to hold: at most maxLines lines, none below minWeight, then solve again on the lines kept
    function simplify(method, ctx, o, first) {
        const n = ctx.model.keys.length;
        if (method === "market" || method === "riskparity") return first;
        let sol = first, active = new Array(n).fill(true);
        for (let round = 0; round < 6; round++) {
            const order = sol.w.map((x, i) => [x, i]).filter(x => active[x[1]]).sort((p, q) => q[0] - p[0]);
            const keep = new Set(order.filter((x, r) => r < o.maxLines && x[0] >= o.minWeight).map(x => x[1]));
            if (keep.size === order.filter(x => x[0] > 1e-6).length) break;
            const next = active.map((_, i) => keep.has(i));
            try { sol = Object.assign(solve(method, ctx, next, o), { frontier: first.frontier }); active = next; }
            catch (e) { break; } // too few lines for the caps: keep the previous solution
        }
        return sol;
    }

    function build(input) {
        const o = Object.assign({}, DEFAULTS, input.options || {});
        const groups = groupsOf(input.universe, o.includeStocks);
        const { returns, sources } = groupReturns(input.data, groups);
        const keys = groups.map(g => g.key).filter(k => returns[k] && returns[k].size);
        const model = riskModel(returns, keys, o);
        if (model.keys.length < 2) throw new Error("Not enough price history to estimate the risks (load the history first).");
        const eq = equilibrium(model, input.assumptions);
        const ctx = { model, eq, groups };
        const first = solve(o.method, ctx, model.keys.map(() => true), o);
        const sol = simplify(o.method, ctx, o, first);
        const st = stats(sol.w, eq.mu, model.cov, eq.assumptions, sol.cash);
        const lines = model.keys.map((k, i) => {
            const g = groups.find(x => x.key === k);
            return { group: k, label: g.label, type: g.type, symbol: g.preferred.symbol, name: g.preferred.name, weight: sol.w[i] * (1 - sol.cash), expected: eq.mu[i], vol: model.vol[i], risk: st.riskContributions[i] };
        }).filter(l => l.weight > 1e-4).sort((a, b) => b.weight - a.weight);
        const frontier = (sol.frontier || first.frontier || solve("maxsharpe", ctx, model.keys.map(() => true), o).frontier).map(p => ({ vol: p.vol, ret: p.ret }));
        const blocks = model.keys.map((k, i) => ({ group: k, label: groups.find(g => g.key === k).label, vol: model.vol[i], ret: eq.mu[i] }));
        return { method: o.method, options: o, lines, cash: sol.cash, stats: st, note: sol.note || null, frontier, blocks, model: { from: model.from, to: model.to, months: model.window.length, excluded: model.excluded, averageCorrelation: model.averageCorrelation, sources },
            equilibrium: { delta: eq.delta, marketVol: eq.marketVol, assumptions: eq.assumptions },
            history: replay(model, sol.w, sol.cash), _ctx: { model, eq, groups } };
    }
    // the same measures for any mix of groups (e.g. the current portfolio)
    function evaluate(result, weightsByGroup, cash) {
        const { model, eq } = result._ctx;
        const total = Object.values(weightsByGroup).reduce((a, b) => a + b, 0);
        const w = model.keys.map(k => (weightsByGroup[k] || 0) / (total || 1));
        const covered = model.keys.reduce((s, k) => s + (weightsByGroup[k] || 0), 0) / (total || 1);
        return Object.assign(stats(w, eq.mu, model.cov, eq.assumptions, cash || 0), { covered, history: replay(model, w, cash || 0) });
    }

    // ---------- 7. the current portfolio, seen by group ----------
    function groupOfHolding(position, universe) {
        const sym = String(position.symbol || "").toUpperCase(), tic = String(position.ticker || "").toUpperCase();
        const hit = universe.find(e => e.symbol.toUpperCase() === sym || e.symbol.toUpperCase() === tic + ".PA");
        if (hit && hit.group) return hit.group;
        if (ALIASES[sym]) return ALIASES[sym];
        for (const [re, g] of NAME_HINTS) if (re.test(position.name || "")) return g;
        return null;
    }
    function currentByGroup(portfolio, universe) {
        const out = {}, unmatched = []; let total = 0;
        for (const p of portfolio || []) {
            const v = (Number(p.shares) || 0) * (Number(p.priceCents) || Number(p.avgCostCents) || 0) / 100;
            if (!(v > 0)) continue; total += v;
            const g = groupOfHolding(p, universe);
            if (g) out[g] = (out[g] || 0) + v; else unmatched.push({ ticker: p.ticker, name: p.name, value: v });
        }
        return { byGroup: out, unmatched, total };
    }

    // ---------- 8. rebalancing ----------
    // target: [{group, symbol, weight}] (+ cash share); current values by group; prices (EUR) of the target lines;
    // contribution: new money. New money goes first to the lines furthest below target. Sales only if allowed.
    function rebalance(input) {
        const band = input.bandPoints != null ? input.bandPoints : 0.05, rel = input.bandRelative != null ? input.bandRelative : 0.25;
        const target = input.target.filter(t => t.weight > 0), cashW = input.cash || 0;
        const cur = Object.assign({}, input.current || {}), others = input.othersValue || 0; // others: holdings outside the target
        const investedNow = target.reduce((s, t) => s + (cur[t.group] || 0), 0);
        const totalNow = investedNow + others + (input.cashNow || 0), contribution = Math.max(0, input.contribution || 0);
        const totalAfter = totalNow + contribution;
        const rows = target.map(t => {
            const now = cur[t.group] || 0, wNow = totalNow > 0 ? now / totalNow : 0;
            return { group: t.group, symbol: t.symbol, name: t.name, target: t.weight, now, weightNow: wNow, drift: wNow - t.weight, price: (input.prices || {})[t.symbol] || null };
        });
        const outOfBand = rows.filter(r => Math.abs(r.drift) > band || (r.target > 0 && Math.abs(r.drift) / r.target > rel));
        // amounts to buy: "new money first" - lift the lines furthest below target (relative shortfall) to a common level
        const sells = rows.map(r => (input.allowSells ? Math.max(0, r.now - r.target * totalAfter) : 0));
        // lines outside the target (target 0 %): sold entirely when sales are allowed, the money goes to the target lines
        const outside = (input.outside || []).filter(x => x.value > 0).map(x => ({ group: x.group || null, symbol: x.symbol || x.ticker || "", name: x.name || x.ticker || x.group, target: 0, now: x.value,
            weightNow: totalNow > 0 ? x.value / totalNow : 0, drift: totalNow > 0 ? x.value / totalNow : 0, price: x.price || null, shares: x.shares || null, outside: true }));
        const outsideSold = input.allowSells ? outside.reduce((a, x) => a + x.now, 0) : 0;
        const investable = contribution + sells.reduce((a, b) => a + b, 0) + outsideSold;
        const base = rows.map((r, i) => r.now - sells[i]);
        const need = level => rows.reduce((s, r, i) => s + Math.max(0, (1 - level) * r.target * totalAfter - base[i]), 0);
        let amounts;
        if (need(0) <= investable) { // every line reaches its target: the rest follows the target weights
            const rest = investable - need(0), tw = rows.reduce((s, r) => s + r.target, 0) || 1;
            amounts = rows.map((r, i) => Math.max(0, r.target * totalAfter - base[i]) + rest * r.target / tw);
        } else {
            let lo = 0, hi = 1;
            for (let k = 0; k < 60; k++) { const mid = (lo + hi) / 2; if (need(mid) > investable) lo = mid; else hi = mid; }
            amounts = rows.map((r, i) => Math.max(0, (1 - hi) * r.target * totalAfter - base[i]));
        }
        // keep the target share of cash aside
        const keepCash = Math.max(0, cashW * totalAfter - (input.cashNow || 0));
        if (keepCash > 0) { const s = amounts.reduce((a, b) => a + b, 0), cut = Math.min(keepCash, s); amounts = amounts.map(a => (s > 0 ? a * (1 - cut / s) : 0)); }
        // whole shares: round down, then spend what is left on the largest remaining gaps
        let left = amounts.reduce((a, b) => a + b, 0);
        const orders = rows.map((r, i) => {
            if (!(r.price > 0)) return { shares: null, amount: amounts[i] };
            const s = Math.floor(amounts[i] / r.price + 1e-9); left -= s * r.price; return { shares: s, amount: s * r.price };
        });
        for (let guard = 0; guard < 1000; guard++) {
            let best = -1, bestGap = 0;
            rows.forEach((r, i) => { if (!(r.price > 0) || r.price > left + 1e-9) return; const gap = r.target * totalAfter - (r.now + orders[i].amount - sells[i]); if (gap > bestGap) { bestGap = gap; best = i; } });
            if (best < 0) break;
            orders[best].shares++; orders[best].amount += rows[best].price; left -= rows[best].price;
        }
        const after = rows.map((r, i) => r.now + orders[i].amount - sells[i]);
        const sellShares = rows.map((r, i) => (sells[i] > 0 && r.price > 0 ? Math.ceil(sells[i] / r.price - 1e-9) : 0));
        rows.forEach((r, i) => {
            r.buy = orders[i].amount; r.buyShares = orders[i].shares; r.sell = sells[i]; r.sellShares = sellShares[i];
            r.after = after[i]; r.weightAfter = totalAfter > 0 ? after[i] / totalAfter : 0; r.driftAfter = r.weightAfter - r.target;
        });
        for (const x of outside) { x.buy = 0; x.buyShares = 0; x.sell = input.allowSells ? x.now : 0; x.sellShares = input.allowSells ? x.shares : 0; x.after = x.now - x.sell; x.weightAfter = totalAfter > 0 ? x.after / totalAfter : 0; x.driftAfter = x.weightAfter; }
        return { rows, outside, totalNow, totalAfter, contribution, leftover: Math.max(0, left), outOfBand: outOfBand.map(r => r.group), needsRebalance: outOfBand.length > 0, band, relative: rel,
            othersValue: others, othersWeight: totalNow > 0 ? others / totalNow : 0 };
    }

    // ---------- 9. weights for the backtest (only data up to the decision date) ----------
    // The weights are computed per index family; each family is then bought through the line that was actually listed at
    // that date (DCAM did not exist in 2020: CW8 stands in for it). If the method cannot run yet (too little history),
    // the market portfolio is held instead and the date is recorded in `fallbacks`.
    function allocatorFor(method, universe, options, assumptions) {
        const groups = groupsOf(universe, true);
        const fallbacks = [];
        const fn = function (k, aligned, calendar) {
            const cut = calendar[k].slice(0, 7);
            const data = {};
            for (const s of Object.keys(aligned)) {
                const a = aligned[s], d = [], p = [];
                for (let i = 0; i <= k; i++) if (a.px[i] > 0) { d.push(calendar[i]); p.push(a.px[i]); }
                data[s] = { d, p };
            }
            let r, used = method;
            try { r = build({ data, universe, options: Object.assign({}, options, { method }), assumptions }); }
            catch (error) { used = "market"; fallbacks.push(calendar[k]); r = build({ data, universe, options: Object.assign({}, options, { method: "market" }), assumptions }); }
            const tradable = sym => aligned[sym] && aligned[sym].px[k] > 0;
            const picks = [];
            for (const l of r.lines) {
                const g = groups.find(x => x.key === l.group);
                const pool = g ? [g.preferred].concat(g.members.filter(m => m !== g.preferred)) : [];
                const m = tradable(l.symbol) ? { symbol: l.symbol, name: l.name } : pool.find(x => tradable(x.symbol));
                if (m) picks.push({ symbol: m.symbol, name: m.name, weight: l.weight, group: l.group });
            }
            const sum = picks.reduce((t, x) => t + x.weight, 0), invested = 1 - r.cash;
            picks.forEach(x => { x.weight = sum > 0 ? x.weight / sum * invested : 0; });
            return { picks, exposure: sum > 0 ? invested : 0, asOf: cut, method: used };
        };
        fn.fallbacks = fallbacks;
        return fn;
    }

    return { GROUP_CAPS, MARKET_BLOCKS, MARKET_SIMPLE, ASSUMPTIONS, CAPS, FAMILY_CAPS, METHODS, METHOD_NOTES, DEFAULTS, ALIASES,
        monthEnds, returnsOf, groupsOf, groupReturns, riskModel, equilibrium, project, optimise, riskParity, stats, replay, projection,
        build, evaluate, groupOfHolding, currentByGroup, rebalance, allocatorFor, nearestPSD, jacobiEigen, normCdf };
});
