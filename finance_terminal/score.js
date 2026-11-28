"use strict";
// ==========================================================
// MERIDIAN ANALYTICS - score.js
// Grades the current portfolio out of 100 against long-term, long-only principles (diversification, risk per unit of
// return, costs, discipline) and projects it under several scenarios. Pure functions: runs in the browser and under Node.
// The grade is a checklist of good practice, not a prediction of performance.
// ==========================================================
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory(require("./strategy.js"));
    else root.MeridianScore = factory(root.MeridianStrategy);
})(typeof self !== "undefined" ? self : this, function (ST) {
    // Approximate regional make-up of each family (MSCI ACWI on 30/10/2026: US 64.6 %, Japan 5.1 %, emerging ~12 %...).
    const REGIONS = { us: "United States", europe: "Europe", japan: "Japan", em: "Emerging markets", other: "Canada, Australia and others" };
    const WORLD_MARKET = { us: 0.646, europe: 0.145, japan: 0.051, em: 0.12, other: 0.038 };
    const LOOK = {
        world: { us: 0.73, europe: 0.165, japan: 0.058, other: 0.047 }, acwi: WORLD_MARKET,
        sp500: { us: 1 }, sp500h: { us: 1 }, usaesg: { us: 1 }, nasdaq: { us: 1 }, russell: { us: 1 }, usvalue: { us: 1 }, ustech: { us: 1 }, usind: { us: 1 }, usstaples: { us: 1 },
        japan: { japan: 1 }, japanh: { japan: 1 }, em: { em: 1 }, emasia: { em: 1 }, latam: { em: 1 }, emea: { em: 1 }, india: { em: 1 }, china: { em: 1 },
        asiapac: { em: 0.75, other: 0.25 }, water: { us: 0.55, europe: 0.35, other: 0.1 }, luxury: { europe: 0.6, us: 0.3, other: 0.1 }
    };
    const BROAD = new Set(["world", "acwi", "sp500", "sp500h", "usaesg", "europe", "japan", "japanh", "em", "emu", "es50", "asiapac", "emasia"]);
    const SECTOR = new Set(["ustech", "usind", "usstaples", "banks", "health", "resources", "industrials", "tech", "utilities", "insurance", "telecom", "consdisc", "staples", "materials", "realestate", "water", "autonomy", "luxury"]);
    const IDIO_VOL = 0.2;   // a single stock's own risk on top of its market (about 20 % a year for a large European company)
    const regionsOf = g => LOOK[g] || { europe: 1 }; // every other family of the universe is European
    const lin = (x, good, bad) => Math.max(0, Math.min(1, (x - bad) / (good - bad))); // 1 at `good`, 0 at `bad`
    const GRADES = [[85, "A", "Excellent"], [70, "B", "Good"], [55, "C", "Fair"], [40, "D", "Weak"], [0, "E", "Poor"]];

    // positions -> lines with value, family and nature
    function lines(portfolio, universe) {
        const out = [];
        for (const p of portfolio || []) {
            const value = (Number(p.shares) || 0) * (Number(p.priceCents) || Number(p.avgCostCents) || 0) / 100;
            if (!(value > 0)) continue;
            const sym = String(p.symbol || "").toUpperCase();
            const u = universe.find(e => e.symbol.toUpperCase() === sym || e.symbol.toUpperCase() === String(p.ticker || "").toUpperCase() + ".PA");
            const group = ST.groupOfHolding(p, universe);
            const isStock = (u && u.kind === "stock") || (!group && !/ETF|UCITS|MSCI|S&P|STOXX|INDEX|AMUNDI|ISHARES|LYXOR|XTRACKERS/i.test(p.name || ""));
            out.push({ ticker: p.ticker, name: p.name || p.ticker, symbol: sym, value, group: isStock && !(u && u.kind === "stock") ? null : group, stock: isStock, zeroFee: !!(u && u.zeroFee) });
        }
        const total = out.reduce((s, l) => s + l.value, 0);
        out.forEach(l => { l.weight = total > 0 ? l.value / total : 0; });
        return { lines: out.sort((a, b) => b.value - a.value), total };
    }

    // risk model of the portfolio: families from the model, stocks outside it = their home market + their own risk
    function riskOf(result, ls) {
        const { model, eq } = result._ctx, keys = model.keys, n = keys.length;
        const w = new Array(n).fill(0); let idio = 0, uncovered = 0;
        for (const l of ls.lines) {
            let i = l.group ? keys.indexOf(l.group) : -1;
            if (i < 0 && l.stock) { i = keys.indexOf(/\.PA$/.test(l.symbol) && keys.includes("cac40") ? "cac40" : "europe"); idio += (l.weight * IDIO_VOL) ** 2; }
            if (i < 0) { uncovered += l.weight; continue; }
            w[i] += l.weight;
        }
        const s = w.reduce((a, b) => a + b, 0) || 1, wn = w.map(x => x / s);
        const cov = model.cov, mv = cov.map(r => r.reduce((t, x, j) => t + x * wn[j], 0));
        const variance = wn.reduce((t, x, i) => t + x * mv[i], 0) + idio / (s * s);
        const vol = Math.sqrt(variance), ret = wn.reduce((t, x, i) => t + x * eq.mu[i], 0);
        const wm = eq.marketWeights, covPM = wm.reduce((t, x, i) => t + x * mv[i], 0), varM = eq.marketVol ** 2;
        const beta = covPM / varM, rf = eq.assumptions.riskFree;
        const market = { ret: eq.assumptions.marketReturn, vol: eq.marketVol, sharpe: (eq.assumptions.marketReturn - rf) / eq.marketVol };
        const hist = ST.replay(model, wn, 0), mHist = ST.replay(model, wm, 0);
        return { weights: wn, ret, vol, beta, sharpe: (ret - rf) / vol, market, history: hist, marketHistory: mHist, uncovered, idioVol: Math.sqrt(idio) };
    }

    // the grade: 4 families of criteria, 100 points
    function assess(input) {
        const universe = input.universe, ls = lines(input.portfolio, universe);
        if (!(ls.total > 0)) throw new Error("No position with a price: add your positions first.");
        const result = input.result || ST.build({ data: input.data, universe, options: { method: "market", includeStocks: true }, assumptions: input.assumptions });
        const risk = riskOf(result, ls);
        // regional look-through
        const reg = { us: 0, europe: 0, japan: 0, em: 0, other: 0 };
        for (const l of ls.lines) { const mix = l.stock || !l.group ? (/\.(PA|DE|AS|MI|MC|BR|HE|LS|VI|IR)$/.test(l.symbol) || !l.symbol ? { europe: 1 } : { us: 1 }) : regionsOf(l.group); for (const k in mix) reg[k] += l.weight * mix[k]; }
        const activeShare = Object.keys(reg).reduce((t, k) => t + Math.abs(reg[k] - WORLD_MARKET[k]), 0) / 2;
        const stocks = ls.lines.filter(l => l.stock), stockShare = stocks.reduce((t, l) => t + l.weight, 0), maxStock = stocks.reduce((m, l) => Math.max(m, l.weight), 0);
        const broadShare = ls.lines.filter(l => !l.stock && BROAD.has(l.group)).reduce((t, l) => t + l.weight, 0);
        const sectorShare = ls.lines.filter(l => !l.stock && SECTOR.has(l.group)).reduce((t, l) => t + l.weight, 0);
        const zeroShare = ls.lines.filter(l => l.zeroFee).reduce((t, l) => t + l.weight, 0);
        const small = ls.lines.filter(l => l.weight < 0.02);
        const singleWorld = ls.lines.length === 1 && ["world", "acwi"].includes(ls.lines[0].group);
        let drift = null;
        if (input.target && input.target.lines) {
            const byGroup = {}; ls.lines.forEach(l => { if (l.group) byGroup[l.group] = (byGroup[l.group] || 0) + l.weight; });
            const tg = {}; input.target.lines.forEach(t => { tg[t.group] = t.weight * (1 - (input.target.cash || 0)); });
            drift = 0; new Set(Object.keys(byGroup).concat(Object.keys(tg))).forEach(g => { drift = Math.max(drift, Math.abs((byGroup[g] || 0) - (tg[g] || 0))); });
            drift = Math.max(drift, stockShare > 0 && !Object.keys(tg).some(g => g.startsWith("stk_")) ? stockShare : 0);
        }
        const pc = x => (x * 100).toFixed(1).replace(".", ",") + " %";
        const C = (id, label, max, ratio, observed, tip) => ({ id, label, max, points: Number.isFinite(ratio) ? Math.round(max * ratio * 10) / 10 : 0, observed, tip });
        const families = [
            { id: "diversification", label: "Diversification", criteria: [
                C("regions", "Spread across the world like the world market", 12, lin(activeShare, 0.05, 0.6), "Gap with the world market: " + pc(activeShare) + " of the portfolio is placed differently",
                    activeShare > 0.15 ? "Move towards the world market: " + Object.keys(reg).filter(k => WORLD_MARKET[k] - reg[k] > 0.04).map(k => REGIONS[k] + " under-weighted (" + pc(reg[k]) + " vs " + pc(WORLD_MARKET[k]) + ")").concat(Object.keys(reg).filter(k => reg[k] - WORLD_MARKET[k] > 0.04).map(k => REGIONS[k] + " over-weighted (" + pc(reg[k]) + " vs " + pc(WORLD_MARKET[k]) + ")")).join(", ") + "." : "Close to the world market."),
                C("stocks", "No big bet on single companies", 10, (lin(maxStock, 0.03, 0.2) + lin(stockShare, 0.1, 0.4)) / 2, stocks.length ? stocks.length + (stocks.length > 1 ? " stocks, " : " stock, ") + pc(stockShare) + " in total, largest " + pc(maxStock) : "No single stock",
                    stockShare > 0.1 || maxStock > 0.03 ? "Keep single stocks under about 3 % each and 10 % in total, or replace them with a broad ETF." : "Fine."),
                C("broad", "Built on broad index funds", 8, lin(broadShare, 0.7, 0.2), pc(broadShare) + " in broad funds (world, regions)", broadShare < 0.7 ? "Make broad funds (MSCI World, ACWI, S&P 500, Europe, Emerging) the core: 70 % or more." : "Fine.")] },
            { id: "risk", label: "Risk for the return", criteria: [
                C("sharpe", "Expected return per unit of risk vs the world market", 15, lin(risk.sharpe / risk.market.sharpe, 1, 0.6), "Ratio " + (risk.sharpe).toFixed(2).replace(".", ",") + " vs " + risk.market.sharpe.toFixed(2).replace(".", ",") + " for the world market",
                    risk.sharpe < risk.market.sharpe * 0.97 ? "Concentrated bets add risk the market does not pay for: diversify towards the world market." : "As efficient as the world market."),
                C("vol", "Volatility no higher than the world market's", 10, lin(risk.vol / risk.market.vol, 1, 1.4), "Expected " + pc(risk.vol) + " a year vs " + pc(risk.market.vol),
                    risk.vol > risk.market.vol * 1.03 ? "Reduce what moves more than the market: single stocks, sectors, small caps, emerging markets above their market weight." : "Fine."),
                C("drawdown", "Worst past fall no deeper than the market's", 5, lin(risk.history.maxDrawdown - risk.marketHistory.maxDrawdown, 0, -0.15), "Worst fall " + pc(risk.history.maxDrawdown) + " vs " + pc(risk.marketHistory.maxDrawdown) + " (current weights replayed)",
                    risk.history.maxDrawdown < risk.marketHistory.maxDrawdown - 0.03 ? "This mix fell more than the market in past crises." : "Fine.")] },
            { id: "costs", label: "Costs", criteria: [
                C("zerofee", "Bought without purchase fees (Amundi ETFs at 0 % at BoursoBank)", 10, Math.min(1, zeroShare / 0.8), pc(zeroShare) + " of the value in 0 % lines", zeroShare < 0.8 ? "New money into the 0 % equivalents (e.g. DCAM instead of WPEA, MSE instead of an Italian-listed Euro Stoxx 50)." : "Fine."),
                C("small", "No tiny lines", 5, Math.max(0, 1 - small.length * 0.3), small.length ? small.length + " line(s) under 2 % of the portfolio: " + small.map(l => l.ticker).join(", ") : "None", small.length ? "Tiny lines cost a fee each time and change nothing: merge them." : "Fine.")] },
            { id: "discipline", label: "Discipline", criteria: [
                C("target", "Follows a target allocation", 15, drift == null ? 0.33 : lin(drift, 0.02, 0.15), drift == null ? "No target adopted" : "Largest gap with the target: " + pc(drift),
                    drift == null ? "Choose a target on the Strategy page and adopt it." : drift > 0.05 ? "Use new money to close the gaps (Rebalance page)." : "Fine."),
                C("lines", "A number of lines you can follow", 5, singleWorld || (ls.lines.length >= 2 && ls.lines.length <= 8) ? 1 : ls.lines.length <= 12 ? 0.6 : 0.2, ls.lines.length + " line(s)", ls.lines.length > 8 ? "Above 8 lines, extra lines rarely add diversification: simplify." : "Fine."),
                C("sectors", "Few sector or theme bets", 5, lin(sectorShare, 0.15, 0.5), pc(sectorShare) + " in sector or theme funds", sectorShare > 0.15 ? "Sector and theme funds are bets: keep them small." : "Fine.")] }
        ];
        families.forEach(f => { f.points = Math.round(f.criteria.reduce((t, c) => t + c.points, 0) * 10) / 10; f.max = f.criteria.reduce((t, c) => t + c.max, 0); });
        const total = Math.round(families.reduce((t, f) => t + f.points, 0));
        const grade = GRADES.find(g => total >= g[0]);
        const tips = [].concat(...families.map(f => f.criteria.filter(c => c.points < c.max * 0.8).map(c => ({ gain: c.max - c.points, text: c.tip })))).sort((a, b) => b.gain - a.gain).slice(0, 4);
        return { score: total, grade: grade[1], gradeLabel: grade[2], families, tips, regions: reg, worldMarket: WORLD_MARKET, risk, lines: ls.lines, total: ls.total,
            model: { from: result.model.from, to: result.model.to, months: result.model.months }, result };
    }

    // ---------- forecasts ----------
    function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
    const gauss = r => { let u = 0; while (!u) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); };
    // Monte Carlo of monthly log-normal returns (+ monthly contributions): percentiles month by month
    function fan(o) {
        const months = Math.round(o.years * 12), N = o.paths || 2000, r = rng(o.seed || 42);
        const mu = Math.log(1 + o.ret) / 12 - o.vol * o.vol / 24, sd = o.vol / Math.sqrt(12);
        const at = []; for (let t = 0; t <= months; t++) at.push(new Float64Array(N));
        for (let k = 0; k < N; k++) { let v = o.capital; at[0][k] = v; for (let t = 1; t <= months; t++) { v = v * Math.exp(mu + sd * gauss(r)) + (o.monthly || 0); at[t][k] = v; } }
        const q = (arr, p) => { const s = Array.from(arr).sort((a, b) => a - b); return s[Math.min(N - 1, Math.floor(p * N))]; };
        const out = { months, p10: [], p25: [], p50: [], p75: [], p90: [], invested: [] };
        for (let t = 0; t <= months; t++) { const s = Array.from(at[t]).sort((a, b) => a - b); const g = p => s[Math.min(N - 1, Math.floor(p * N))]; out.p10.push(g(0.1)); out.p25.push(g(0.25)); out.p50.push(g(0.5)); out.p75.push(g(0.75)); out.p90.push(g(0.9)); out.invested.push(o.capital + (o.monthly || 0) * t); }
        const last = at[months], inv = out.invested[months];
        out.probLoss = Array.from(last).filter(v => v < inv).length / N;
        out.probDouble = Array.from(last).filter(v => v >= 2 * inv).length / N;
        out.q = q;
        return out;
    }
    // yearly rate that turns the money put in (capital now + a contribution at the end of every month) into `final`
    function irr(capital, monthly, months, final) {
        const fv = r => { const m = Math.pow(1 + r, 1 / 12); let v = capital; for (let t = 1; t <= months; t++) v = v * m + monthly; return v; };
        let lo = -0.99, hi = 1; if (fv(lo) > final || fv(hi) < final) return null;
        for (let k = 0; k < 80; k++) { const mid = (lo + hi) / 2; if (fv(mid) < final) lo = mid; else hi = mid; }
        return (lo + hi) / 2;
    }
    // deterministic paths: what the portfolio would do if world equities did X (CAPM: portfolio = rate + beta x market excess)
    function scenarios(o) {
        const rf = o.riskFree, beta = o.beta, months = Math.round(o.years * 12);
        const port = m => rf + beta * (m - rf);
        const path = monthlyReturn => { const v = [o.capital]; for (let t = 1; t <= months; t++) v.push(v[t - 1] * (1 + monthlyReturn(t)) + (o.monthly || 0)); return v; };
        const monthly = annual => Math.pow(1 + annual, 1 / 12) - 1;
        const list = [
            { id: "central", label: "Central: world equities earn their long-term " + (o.marketReturn * 100).toFixed(1).replace(".", ",") + " % a year", annualMarket: o.marketReturn, values: path(() => monthly(o.ret)) },
            { id: "strong", label: "Strong markets: world equities +10 % a year (like the 2010s)", annualMarket: 0.1, values: path(() => monthly(port(0.1))) },
            { id: "flat", label: "Lost years: world equities 0 % a year", annualMarket: 0, values: path(() => monthly(port(0))) },
            { id: "crash", label: "Crash in year 1 (world equities −35 %), then the central rate", annualMarket: null,
                values: path(t => (t <= 12 ? monthly(Math.max(-0.95, beta * -0.35)) : monthly(o.ret))) }
        ];
        const inv = o.capital + (o.monthly || 0) * months;
        list.forEach(s => { s.final = s.values[months]; s.gain = s.final - inv; s.annualised = irr(o.capital, o.monthly || 0, months, s.final); });
        return { list, invested: inv };
    }
    // real past episodes replayed on today's weights (monthly closes: intra-month lows are missed)
    const EPISODES = [
        { label: "End-2018 sell-off", from: "2018-10", to: "2018-12" },
        { label: "Covid crash", from: "2020-02", to: "2020-03" },
        { label: "Covid rebound", from: "2020-04", to: "2020-12" },
        { label: "2022: inflation and rate hikes", from: "2022-01", to: "2022-09" },
        { label: "Spring 2025: tariff shock", from: "2025-02", to: "2025-04" }];
    function stress(assessment) {
        const { model, eq } = assessment.result._ctx, w = assessment.risk.weights, wm = eq.marketWeights;
        const worldIdx = model.keys.indexOf("world");
        return EPISODES.map(e => {
            const idx = model.window.map((m, t) => (m >= e.from && m <= e.to ? t : -1)).filter(t => t >= 0);
            if (!idx.length) return null;
            const grow = weights => idx.reduce((v, t) => { let r = 0, s = 0; weights.forEach((x, i) => { if (x > 0 && model.series[i][t] != null) { r += x * model.series[i][t]; s += x; } }); return v * (1 + (s ? r / s : 0)); }, 1) - 1;
            return { label: e.label, from: e.from, to: e.to, portfolio: grow(w), market: grow(wm), world: worldIdx >= 0 ? grow(model.keys.map((_, i) => (i === worldIdx ? 1 : 0))) : null };
        }).filter(Boolean);
    }
    function forecast(assessment, o) {
        const r = assessment.risk, a = assessment.result._ctx.eq.assumptions;
        const base = { capital: o.capital != null ? o.capital : assessment.total, monthly: o.monthly || 0, years: o.years || 5, ret: r.ret, vol: r.vol };
        return { fan: fan(Object.assign({ seed: o.seed }, base)), scenarios: scenarios(Object.assign({}, base, { beta: r.beta, riskFree: a.riskFree, marketReturn: a.marketReturn, idioVol: r.idioVol })), stress: stress(assessment), years: base.years, capital: base.capital, monthly: base.monthly };
    }

    return { REGIONS, WORLD_MARKET, LOOK, GRADES, EPISODES, lines, assess, forecast, fan, scenarios, stress, irr };
});
