"use strict";
// ==========================================================
// MERIDIAN ANALYTICS - allocation.js
// Capital allocation engine. Pure functions: no DOM, no network, no storage.
// It only combines data that already exists in the app:
//   - your positions (portfolio),
//   - the analyses of the Scores page (/api/analysis: horizon scores, signals, fundamentals,
//     technicals, analyst data, volatility),
//   - the securities of universe.json.
// It never invents a missing figure: a security without usable data is excluded and the reason
// is reported. All money is handled in integer cents. It also runs under Node for tests.
// ==========================================================
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.MeridianAllocation = factory();
})(typeof self !== "undefined" ? self : this, function () {
    // ---------- every assumption in one place (shown to the user as "Methodology") ----------
    const PARAMS = {
        // The Scores engine scores three horizons (short: days-3 months, medium: 3 months-1 year, long: 1 year+).
        // Your horizon is mapped onto them with these weights.
        blend: {
            short:  { short: 0.5, medium: 0.5, long: 0 },    // less than 1 year
            medium: { short: 0, medium: 0.25, long: 0.75 },  // 1 to 5 years
            long:   { short: 0, medium: 0, long: 1 }         // more than 5 years
        },
        minBlendWeight: 0.5,   // at least half of the blend must rest on horizon scores with enough data
        minCoverage: 0.5,      // a horizon score needs at least half of its factors (same rule as the Scores page)
        signals: { buy: 72, accumulate: 58, wait: 45 },   // same thresholds as the Scores page
        minScore: 58,          // only "Accumulate" or better can receive new money
        maxVol: { short: 0.40, medium: 0.50, long: 0.60 }, // annualised volatility ceiling per horizon
        reserve: { short: 0.20, medium: 0.10, long: 0.05 }, // share of the new capital kept in cash
        hotRsi: 70, hotShare: 0.30, hotSample: 50, hotExtra: 0.05, // extra cash when the market looks overheated
        stockCaps: [0.10, 0.125, 0.15], // max weight of one stock after investing (relaxed step by step if too few names)
        etfCap: 0.35,          // max weight of one ETF
        sectorCap: 0.30,       // max weight of one sector
        maxPerSector: 2,       // at most 2 stocks per sector among the purchases
        minOrderCents: 10000,  // no order below 100 EUR (fees would weigh too much)
        maxOrders: 8,
        volRef: 0.25, volScaleMin: 0.5, volScaleMax: 1.5, // risk scaling of the target weights
        minScoredAbs: 25, minScoredShare: 0.5, // below this, the ranking is too incomplete to build a plan
        maxQuoteAgeDays: 7,    // quotes older than this: no plan
        staleWarnDays: 4,
        lowWeakBelow: 45,      // existing positions scoring below this are flagged
        // Assumptions behind the three scenarios (a statistical model, not a forecast: every number is shown to the user).
        scenario: {
            cashRate: 0.02,        // yearly return of the cash that stays uninvested
            muBase: 0.05,          // assumed yearly return of a security with a neutral score (50/100)
            scoreTilt: 0.03,       // yearly return added for a score of 100 and removed for a score of 0 (linear around 50)
            corr: { stockStock: 0.55, stockEtf: 0.70, etfEtf: 0.80, sameFamily: 0.95 }, // assumed correlations between holdings
            volFallback: 0.25,     // used when a security has no volatility
            volStress: 1.25,       // sensitivity test: volatility 25 % above last year's
            zValues: { 5: -1.6449, 25: -0.6745, 50: 0, 75: 0.6745, 95: 1.6449 }
        }
    };

    const HORIZONS = {
        short:  { label: "Short term",  span: "less than 1 year" },
        medium: { label: "Medium term", span: "1 to 5 years" },
        long:   { label: "Long term",   span: "more than 5 years" }
    };

    // ---------- the questionnaire: allowed answers, and what each answer changes ----------
    const PREF_DEFAULTS = { riskProfile: "balanced", quality: "accumulate", kindPref: "balanced", dividend: "none", reserve: "standard",
        maxPurchases: 8, entryPace: "auto", excludedSectors: [], targetReturn: 0.05, maxLoss: 0.10, years: null };
    const PREF_CHOICES = {
        riskProfile: ["prudent", "balanced", "dynamic"], quality: ["buy", "accumulate"], kindPref: ["etf", "etfMostly", "balanced", "stockMostly", "stock"],
        dividend: ["none", "some", "strong"], reserve: ["low", "standard", "high"], entryPace: ["auto", "now", "gradual"],
        maxPurchases: [3, 4, 5, 6, 8, 10], targetReturn: [0.03, 0.05, 0.08, 0.10], maxLoss: [0.05, 0.10, 0.20, 0.30]
    };
    const YEAR_RANGE = { short: [0.25, 1], medium: [1, 5], long: [5, 30] };
    const DEFAULT_YEARS = { short: 0.5, medium: 3, long: 7 };
    // What each risk profile changes: scale of the volatility ceiling, single-stock limits, cash added to the base reserve.
    const PROFILES = {
        prudent:  { label: "Prudent",  vol: 0.75, caps: [0.08, 0.10, 0.125], reserveAdd: 0.05 },
        balanced: { label: "Balanced", vol: 1,    caps: null,                reserveAdd: 0 },
        dynamic:  { label: "Dynamic",  vol: 1.25, caps: [0.125, 0.15, 0.175], reserveAdd: -0.03 }
    };
    const RESERVE_MULT = { low: 0.5, standard: 1, high: 2 };
    const KIND_WEIGHT = { etf: { etf: 1.6, stock: 1 }, etfMostly: { etf: 1.6, stock: 1 }, stockMostly: { etf: 1, stock: 1.6 } };
    const DIVIDEND_TILT = { none: { k: 0, cap: 1 }, some: { k: 5, cap: 1.25 }, strong: { k: 12, cap: 1.6 } };

    // Turns whatever was saved or typed into valid answers; anything unknown falls back to the default.
    function normalizePrefs(raw, horizon) {
        const out = Object.assign({}, PREF_DEFAULTS, { excludedSectors: [] }), notes = [];
        const src = raw && typeof raw === "object" ? raw : {};
        for (const key of Object.keys(PREF_CHOICES)) {
            const v = src[key];
            if (v === undefined || v === null) continue;
            if (PREF_CHOICES[key].some(c => c === v || (typeof c === "number" && Number(v) === c))) out[key] = typeof PREF_CHOICES[key][0] === "number" ? Number(v) : v;
            else notes.push("Unknown answer for " + key + ": default used.");
        }
        if (Array.isArray(src.excludedSectors)) out.excludedSectors = [...new Set(src.excludedSectors.filter(x => typeof x === "string" && x.trim() && x.length <= 60).map(x => x.trim()))].slice(0, 20);
        if (src.years !== undefined && src.years !== null && src.years !== "") {
            const y = Number(src.years), range = YEAR_RANGE[horizon];
            if (Number.isFinite(y) && range && y >= range[0] && y <= range[1]) out.years = Math.round(y * 4) / 4;
            else notes.push("The exact holding period is outside the " + (HORIZONS[horizon] ? HORIZONS[horizon].label.toLowerCase() : "chosen") + " range: the default was used.");
        }
        return { prefs: out, notes };
    }

    // Parameters actually used for one plan = the fixed PARAMS, adjusted by the answers. Each change is also described in words.
    function effectiveParams(prefs, horizon) {
        const P = Object.assign({}, PARAMS), effects = [];
        const profile = PROFILES[prefs.riskProfile];
        if (profile.vol !== 1) {
            P.maxVol = {};
            for (const k of Object.keys(PARAMS.maxVol)) P.maxVol[k] = Math.min(1, Math.round(PARAMS.maxVol[k] * profile.vol * 100) / 100);
            effects.push(profile.label + " profile: volatility ceiling " + (profile.vol < 1 ? "lowered" : "raised") + " to " + Math.round(P.maxVol[horizon] * 100 || 0) + " % for this horizon.");
        }
        if (profile.caps) { P.stockCaps = profile.caps; effects.push(profile.label + " profile: a single stock may weigh at most " + (profile.caps[0] * 100).toFixed(1).replace(".", ",") + " % (relaxed stepwise only if too few names fit)."); }
        P.reserveAdjust = [];
        if (profile.reserveAdd) { P.reserveAdjust.push({ label: profile.label + " profile", rate: profile.reserveAdd }); effects.push(profile.label + " profile: " + (profile.reserveAdd > 0 ? "+" : "−") + Math.abs(profile.reserveAdd * 100) + " points of cash reserve."); }
        const mult = RESERVE_MULT[prefs.reserve];
        if (mult !== 1 && PARAMS.reserve[horizon] != null) {
            const delta = (PARAMS.reserve[horizon] + profile.reserveAdd) * (mult - 1);
            P.reserveAdjust.push({ label: "Cash preference: " + prefs.reserve, rate: delta });
            effects.push("Cash preference “" + prefs.reserve + "”: reserve " + (mult < 1 ? "halved" : "doubled") + " (" + (delta >= 0 ? "+" : "−") + (Math.abs(delta) * 100).toFixed(1).replace(".", ",") + " points).");
        }
        if (prefs.quality === "buy") { P.minScore = PARAMS.signals.buy; effects.push("Only strong signals: score of at least " + PARAMS.signals.buy + " (Buy) instead of " + PARAMS.minScore + "."); }
        P.maxOrders = prefs.maxPurchases;
        if (prefs.maxPurchases !== PARAMS.maxOrders) effects.push("At most " + prefs.maxPurchases + " purchases.");
        P.kindOnly = prefs.kindPref === "etf" ? "etf" : prefs.kindPref === "stock" ? "stock" : null;
        P.kindWeight = Object.assign({ etf: 1, stock: 1 }, KIND_WEIGHT[prefs.kindPref] || {});
        if (prefs.kindPref === "etf") { P.kindOnly = "etf"; effects.push("ETFs only: no individual stock is proposed."); }
        else if (prefs.kindPref === "stock") effects.push("Individual stocks only: no ETF is proposed.");
        else if (prefs.kindPref === "etfMostly") effects.push("ETFs preferred: their weight is multiplied by 1,6 against stocks of equal score.");
        else if (prefs.kindPref === "stockMostly") effects.push("Stocks preferred: their weight is multiplied by 1,6 against ETFs of equal score.");
        P.dividendK = DIVIDEND_TILT[prefs.dividend].k;
        P.dividendCap = DIVIDEND_TILT[prefs.dividend].cap;
        if (P.dividendK) effects.push("Dividend preference “" + prefs.dividend + "”: weight × (1 + " + P.dividendK + " × yield), capped at ×" + String(P.dividendCap).replace(".", ",") + ". Securities with no yield data are not boosted.");
        P.excludedSectors = prefs.excludedSectors;
        if (prefs.excludedSectors.length) effects.push("Sectors excluded: " + prefs.excludedSectors.join(", ") + " (this also removes sector ETFs on that theme). Positions you already hold are not touched.");
        if (prefs.entryPace === "now") effects.push("Entry: each purchase in a single step, today.");
        else if (prefs.entryPace === "gradual") effects.push("Entry: each purchase spread over up to four monthly steps.");
        return { P, effects };
    }
    const ENGINE_HORIZONS = ["short", "medium", "long"];

    const eurFmt = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
    const eur = cents => eurFmt.format(cents / 100);
    const pc = (ratio, digits) => (ratio == null ? "n/a" : (ratio * 100).toFixed(digits == null ? 1 : digits).replace(".", ",") + " %");
    const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
    const median = list => { const s = [...list].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

    function signalOf(score) {
        if (score == null) return "Not enough data";
        if (score >= PARAMS.signals.buy) return "Buy";
        if (score >= PARAMS.signals.accumulate) return "Accumulate";
        if (score >= PARAMS.signals.wait) return "Wait";
        return "Avoid";
    }

    // ---------- 1. blend the three horizon scores for the user's horizon ----------
    function blend(analysis, horizon) {
        const weights = PARAMS.blend[horizon];
        let total = 0, used = 0, scoreSum = 0, covSum = 0;
        const parts = [];
        for (const key of ENGINE_HORIZONS) {
            const w = weights[key];
            if (!w) continue;
            total += w;
            const h = analysis.horizons && analysis.horizons[key];
            if (h && h.score != null && h.coverage >= PARAMS.minCoverage) {
                used += w; scoreSum += w * h.score; covSum += w * h.coverage;
                parts.push({ key, weight: w, score: h.score, coverage: h.coverage });
            }
        }
        if (!used || used / total < PARAMS.minBlendWeight) return null;
        return { score: Math.round(scoreSum / used * 10) / 10, coverage: covSum / used, parts };
    }

    // ---------- 2. what an ETF is exposed to, read from its NAME only ----------
    // Holdings are not available in the app, so overlap is a name-based heuristic and is labelled as such.
    const ETF_RULES = [ // first match wins: [pattern, family, sector theme (Yahoo sector names) or null]
        [/banks|insurance/i, "Financial sector", "Financial Services"],
        [/healthcare/i, "Healthcare sector", "Healthcare"],
        [/technology/i, "Technology sector", "Technology"],
        [/utilities/i, "Utilities sector", "Utilities"],
        [/telecommunications/i, "Telecom sector", "Communication Services"],
        [/consumer discretionary|luxury/i, "Consumer discretionary sector", "Consumer Cyclical"],
        [/consumer staples/i, "Consumer staples sector", "Consumer Defensive"],
        [/industrials/i, "Industrials sector", "Industrials"],
        [/basic resources|basic materials/i, "Materials sector", "Basic Materials"],
        [/real estate/i, "Real estate sector", "Real Estate"],
        [/water/i, "Water theme", "Utilities"],
        [/strategic autonomy/i, "European strategic autonomy", null],
        [/nasdaq/i, "US Nasdaq-100", null],
        [/russell/i, "US small caps", null],
        [/s&p 500/i, "US S&P 500", null],
        [/msci usa|s&p us/i, "US equities", null],
        [/world|acwi/i, "World equities", null],
        [/india/i, "India", null],
        [/china/i, "China", null],
        [/emerging|asia/i, "Emerging markets and Asia", null],
        [/japan|topix/i, "Japan", null],
        [/cac/i, "France (CAC 40)", null],
        [/dax/i, "Germany", null],
        [/mib|italy/i, "Italy", null],
        [/ibex/i, "Spain", null],
        [/greece/i, "Greece", null],
        [/euro stoxx 50/i, "Eurozone large caps", null],
        [/emu|eurozone/i, "Eurozone equities", null],
        [/europe/i, "Europe equities", null]
    ];
    // Pairs of exposures that largely hold the same companies (symmetric). Same family always overlaps.
    const OVERLAPS = [
        ["World equities", "US S&P 500"], ["World equities", "US equities"], ["World equities", "US Nasdaq-100"],
        ["US S&P 500", "US Nasdaq-100"], ["US S&P 500", "US equities"], ["US equities", "US Nasdaq-100"],
        ["France (CAC 40)", "Eurozone large caps"], ["France (CAC 40)", "Eurozone equities"], ["France (CAC 40)", "Europe equities"],
        ["Eurozone large caps", "Eurozone equities"], ["Eurozone equities", "Europe equities"], ["Eurozone large caps", "Europe equities"],
        ["Emerging markets and Asia", "China"], ["Emerging markets and Asia", "India"]
    ];
    function etfExposure(name) {
        const hit = ETF_RULES.find(r => r[0].test(name || ""));
        return hit ? { family: hit[1], theme: hit[2] } : { family: null, theme: null };
    }
    function overlap(a, b) {
        if (!a || !b) return false;
        return a === b || OVERLAPS.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
    }

    // ---------- 3. evaluate one security ----------
    function priceCentsOf(analysis) {
        return analysis && Number.isFinite(analysis.price) && analysis.price > 0 ? Math.round(analysis.price * 100) : null;
    }
    const volOf = a => (a.risk && Number.isFinite(a.risk.vol) ? a.risk.vol : a.performance && Number.isFinite(a.performance.vol) ? a.performance.vol : null);

    // Returns the security with everything the plan needs, or { excluded: reason }.
    function evaluate(entry, analysis, horizon) {
        const base = { symbol: entry.symbol, name: entry.name || entry.symbol, kind: entry.kind === "etf" ? "etf" : "stock" };
        if (!analysis) return Object.assign(base, { excluded: "no analysis loaded" });
        if (analysis.error || !analysis.horizons) return Object.assign(base, { excluded: "analysis unavailable" });
        if (analysis.currency && analysis.currency !== "EUR") return Object.assign(base, { excluded: "not quoted in EUR (" + analysis.currency + ")" });
        const priceCents = priceCentsOf(analysis);
        if (!priceCents) return Object.assign(base, { excluded: "no price" });
        const b = blend(analysis, horizon);
        if (!b) return Object.assign(base, { excluded: "not enough data to score this horizon" });
        const exposure = base.kind === "etf" ? etfExposure(base.name) : { family: null, theme: null };
        const perf = analysis.performance || {};
        return Object.assign(base, {
            analysis, priceCents, blend: b, signal: signalOf(b.score), vol: volOf(analysis),
            rsi: Number.isFinite(perf.rsi) ? perf.rsi : null, sma50: Number.isFinite(perf.sma50) ? perf.sma50 : null, sma200: Number.isFinite(perf.sma200) ? perf.sma200 : null,
            sector: base.kind === "etf" ? exposure.theme : (analysis.sector || null),
            family: exposure.family, asOf: analysis.asOf || null, stale: !!analysis.stale
        });
    }

    function factors(item) {
        const strong = [], weak = [];
        for (const p of item.blend.parts) {
            const comps = (item.analysis.horizons[p.key] || {}).components || [];
            for (const c of comps) {
                const row = { name: c.name, score: c.score, weight: c.weight * p.weight, detail: c.detail, horizon: p.key };
                if (c.score >= 65) strong.push(row); else if (c.score < 40) weak.push(row);
            }
        }
        const top = (rows, rank) => { const seen = new Set(); return rows.sort((x, y) => rank(y) - rank(x)).filter(r => !seen.has(r.name) && seen.add(r.name)).slice(0, 3); };
        return { strong: top(strong, r => r.score * r.weight), weak: top(weak, r => (100 - r.score) * r.weight) };
    }

    // ---------- 4. market temperature (share of securities that look overheated) ----------
    function temperature(evaluated) {
        const rsis = evaluated.filter(e => !e.excluded && e.rsi != null).map(e => e.rsi);
        if (rsis.length < PARAMS.hotSample) return { sample: rsis.length, share: null, hot: false };
        const share = rsis.filter(r => r >= PARAMS.hotRsi).length / rsis.length;
        return { sample: rsis.length, share, hot: share >= PARAMS.hotShare };
    }

    // ---------- 5. proportional allocation under caps (water-filling) ----------
    // items: [{ id, raw, room, group }]  room = max cents this item may receive; groupRooms: Map(group -> max cents).
    // Money is spread in proportion to `raw`; an item that would exceed its cap is fixed at the cap and the
    // surplus flows to the others. Returns Map(id -> cents) and the cents that could not be placed.
    function waterFill(items, budget, groupRooms) {
        const alloc = new Map();
        let remaining = budget, active = items.map(i => Object.assign({}, i));
        const fixed = new Map(); // group -> cents already fixed at their cap
        for (let guard = 0; guard < 200 && active.length && remaining > 0.5; guard++) {
            const total = active.reduce((s, i) => s + i.raw, 0);
            if (total <= 0) break;
            const prop = new Map(active.map(i => [i.id, remaining * i.raw / total]));
            const over = active.filter(i => prop.get(i.id) > i.room + 1e-9);
            if (over.length) {
                for (const i of over) { alloc.set(i.id, i.room); remaining -= i.room; if (i.group) fixed.set(i.group, (fixed.get(i.group) || 0) + i.room); }
                active = active.filter(i => !over.includes(i));
                continue;
            }
            let tightened = false;
            const groups = new Map();
            for (const i of active) if (i.group) groups.set(i.group, (groups.get(i.group) || []).concat(i));
            for (const [group, members] of groups) {
                const room = (groupRooms.has(group) ? groupRooms.get(group) : Infinity) - (fixed.get(group) || 0);
                if (members.reduce((s, i) => s + prop.get(i.id), 0) > room + 1e-9) {
                    const rawSum = members.reduce((s, i) => s + i.raw, 0);
                    for (const i of members) i.room = Math.min(i.room, Math.max(0, room) * i.raw / rawSum); // fixed in the next round
                    tightened = true;
                }
            }
            if (tightened) continue;
            for (const i of active) { alloc.set(i.id, prop.get(i.id)); remaining -= prop.get(i.id); }
            active = [];
        }
        return { alloc, unplaced: Math.max(0, remaining) };
    }

    // ---------- 6. entry strategy from the technical indicators already in the analysis ----------
    function entryPlan(item, shares, horizon, pace) {
        const price = item.priceCents;
        const stretched = (item.rsi != null && item.rsi >= PARAMS.hotRsi) || (item.sma50 && price / (item.sma50 * 100) - 1 > 0.10);
        const weak = item.rsi != null && item.rsi <= 35 && item.sma50 && price < item.sma50 * 100;
        const pullback = item.sma50 && item.sma50 * 100 < price ? Math.round(item.sma50 * 100) : Math.round(price * 0.97);
        let style, steps;
        if (pace === "now") {
            style = "Single purchase today, as you asked." + (stretched ? " The price looks stretched, so this entry carries more short-term risk than a staggered one." : "");
            steps = [["Today", null]];
        } else if (pace === "gradual") {
            style = "Gradual entry, as you asked: up to four equal purchases about four weeks apart, which averages the entry price.";
            steps = [["Today", null], ["In about 4 weeks", null], ["In about 8 weeks", null], ["In about 12 weeks", null]];
        } else if (stretched) {
            style = "Stretched: the price is far above its trend or RSI is high. Buy in three steps and prefer a pullback.";
            steps = [["Today (smaller first step)", null], ["On a pullback to about " + eur(pullback) + " (its 50-day average), or in about 4 weeks if that does not happen", pullback], ["In about 8 weeks", null]];
        } else if (weak) {
            style = "Weak trend: the price is below its 50-day average and RSI is low. Start small and add only when the trend turns.";
            const above = Math.round(item.sma50 * 100);
            steps = [["Today (starter position)", null], ["When the price closes back above its 50-day average (about " + eur(above) + ")", above]];
        } else if (item.kind === "etf" && horizon === "long") {
            style = "Diversified ETF for a long horizon: spread the purchase over three months to average the entry price.";
            steps = [["Today", null], ["In about 4 weeks", null], ["In about 8 weeks", null]];
        } else {
            style = "Neutral setup: split the purchase in two to reduce the risk of a bad entry day.";
            steps = [["Today", null], ["In about 3 to 4 weeks", null]];
        }
        const n = Math.min(steps.length, Math.max(1, shares));
        steps = steps.slice(0, n);
        const base = Math.floor(shares / n), extra = shares - base * n;
        const tranches = steps.map(([when, trigger], k) => {
            const s = base + (k < extra ? 1 : 0);
            return { step: k + 1, when, triggerCents: trigger, shares: s, estCents: s * price };
        });
        return { style, tranches };
    }

    // ---------- 6b. three scenarios with their probabilities ----------
    // Model: the end value V of the money invested follows a lognormal law (ln V ~ N(m, s^2)) built from the volatility of each
    // holding, assumed correlations and an assumed yearly return. It is a statistical estimate, not a forecast.
    function normCdf(x) { // Abramowitz-Stegun 7.1.26, absolute error below 1.5e-7
        const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
        const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
        return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
    }
    const SC = PARAMS.scenario;

    // lossCum < 0 and targetCum > 0 are cumulative returns that split the outcomes into three buckets.
    function distribution(mu, sigma, years, lossCum, targetCum) {
        const m = (mu - sigma * sigma / 2) * years, s = sigma * Math.sqrt(years);
        const loBound = 1 + lossCum, hiBound = 1 + targetCum;
        let pPes, pPos, meanOf;
        if (s < 1e-9) { // nothing risky: a single outcome
            const v = Math.exp(m);
            pPes = v <= loBound ? 1 : 0; pPos = v >= hiBound ? 1 : 0;
            meanOf = (a, b, p) => (p > 0 ? v : null);
        } else {
            const cdf = x => normCdf((Math.log(x) - m) / s);
            pPes = cdf(loBound); pPos = 1 - cdf(hiBound);
            const top = Math.exp(m + s * s / 2);
            const part = (a, b) => top * ((b === Infinity ? 1 : normCdf((Math.log(b) - m - s * s) / s)) - (a === 0 ? 0 : normCdf((Math.log(a) - m - s * s) / s)));
            meanOf = (a, b, p) => (p > 1e-9 ? part(a, b) / p : null);
        }
        const pNeu = Math.max(0, 1 - pPes - pPos);
        const bucket = (a, b, p) => meanOf(a, b, p);
        return {
            m, s, probs: { positive: pPos, neutral: pNeu, pessimistic: pPes },
            means: { positive: bucket(hiBound, Infinity, pPos), neutral: bucket(loBound, hiBound, pNeu), pessimistic: bucket(0, loBound, pPes) },
            pLoss: s < 1e-9 ? (Math.exp(m) < 1 ? 1 : 0) : normCdf((0 - m) / s),
            at: z => Math.exp(m + s * z)
        };
    }

    // Evolution over time of the three scenarios, as multiples of the amount invested (1 = what you put in).
    // Each curve is the average path of the outcomes that end in that scenario: given the final value X = ln V_T,
    // ln V_t is a Brownian bridge, so E[V_t | X] = exp(a X + sigma^2 t (T - t) / (2T)) with a = t / T, and averaging over the
    // part of the bell curve that belongs to the scenario gives a closed form (truncated normal). At t = T it equals the
    // "average outcome" shown on the scenario card. The band is the unconditional 5th-95th percentile range at each date.
    function pathSeries(mu, sigma, years, lossCum, targetCum, steps) {
        const n = steps || 24, m = (mu - sigma * sigma / 2) * years, s = sigma * Math.sqrt(years);
        const lo = Math.log(1 + lossCum), hi = Math.log(1 + targetCum);
        const out = { times: [], curves: { positive: [], neutral: [], pessimistic: [] }, band: { p5: [], p50: [], p95: [] }, target: [], loss: [] };
        const dist = distribution(mu, sigma, years, lossCum, targetCum);
        const limits = { positive: [hi, Infinity], neutral: [lo, hi], pessimistic: [-Infinity, lo] };
        for (let i = 0; i <= n; i++) {
            const t = years * i / n, a = t / years;
            out.times.push(t);
            out.target.push(Math.pow(1 + targetCum, a));
            out.loss.push(Math.pow(1 + lossCum, a));
            const mt = (mu - sigma * sigma / 2) * t, st = sigma * Math.sqrt(t);
            out.band.p5.push(Math.exp(mt - 1.645 * st)); out.band.p50.push(Math.exp(mt)); out.band.p95.push(Math.exp(mt + 1.645 * st));
            for (const k of Object.keys(limits)) {
                const p = dist.probs[k];
                if (!(p > 1e-9)) { out.curves[k].push(null); continue; }
                if (s < 1e-9) { out.curves[k].push(Math.exp(mu * t)); continue; }
                const [l, u] = limits[k];
                const cdfAt = x => (x === Infinity ? 1 : x === -Infinity ? 0 : normCdf((x - m - a * s * s) / s));
                const part = Math.exp(a * m + a * a * s * s / 2) * (cdfAt(u) - cdfAt(l));
                out.curves[k].push(Math.exp(sigma * sigma * t * (years - t) / (2 * years)) * part / p);
            }
        }
        return out;
    }

    // Rounds probabilities to whole percents that add up to exactly 100 (largest remainder).
    function roundTo100(probs) {
        const keys = Object.keys(probs), floors = keys.map(k => Math.floor(probs[k] * 100)), left = 100 - floors.reduce((a, b) => a + b, 0);
        const order = keys.map((k, i) => ({ k, i, frac: probs[k] * 100 - floors[i] })).sort((a, b) => b.frac - a.frac);
        const out = {};
        keys.forEach((k, i) => { out[k] = floors[i]; });
        for (let j = 0; j < left; j++) out[order[j % keys.length].k]++;
        return out;
    }

    function scenarios(plan, prefs, years) {
        const C = plan.capitalCents, buys = plan.purchases;
        if (!buys.length || !(C > 0)) return null;
        const volMissing = buys.filter(b => b.vol == null).length;
        const corr = (a, b) => {
            if (a === b) return 1;
            if (a.family && b.family && overlap(a.family, b.family)) return SC.corr.sameFamily;
            if (a.kind === "etf" && b.kind === "etf") return SC.corr.etfEtf;
            return a.kind === "etf" || b.kind === "etf" ? SC.corr.stockEtf : SC.corr.stockStock;
        };
        const w = buys.map(b => b.costCents / C), wCash = plan.cash.cents / C;
        const sig = buys.map(b => (b.vol == null ? SC.volFallback : b.vol));
        const muOf = (b, base) => base + SC.scoreTilt * Math.max(-1, Math.min(1, (b.score - 50) / 50));
        const sigmaOf = k => {
            let v = 0;
            for (let i = 0; i < buys.length; i++) for (let j = 0; j < buys.length; j++) v += w[i] * w[j] * sig[i] * sig[j] * k * k * corr(buys[i], buys[j]);
            return Math.sqrt(v);
        };
        const muPortfolio = base => buys.reduce((acc, b, i) => acc + w[i] * muOf(b, base), 0) + wCash * SC.cashRate;
        const targetCum = Math.pow(1 + prefs.targetReturn, years) - 1, lossCum = -prefs.maxLoss;

        const mu = muPortfolio(SC.muBase), sigma = sigmaOf(1);
        const d = distribution(mu, sigma, years, lossCum, targetCum);
        const pct = roundTo100(d.probs);
        const exposed = buys.map((b, i) => ({ symbol: b.symbol, name: b.name, weight: w[i], vol: sig[i], risk: w[i] * sig[i] })).sort((a, b) => b.risk - a.risk).slice(0, 3);
        const label = k => ({ positive: "Positive", neutral: "Neutral", pessimistic: "Pessimistic" })[k];
        const years1 = String(years).replace(".", ",");
        const define = {
            positive: "The money ends at least " + pc(targetCum, 1) + " above what you put in (" + pc(prefs.targetReturn, 0) + " a year over " + years1 + " year(s)).",
            neutral: "The money ends between a loss of " + pc(-lossCum, 0) + " and a gain of " + pc(targetCum, 1) + ".",
            pessimistic: "The money ends more than " + pc(-lossCum, 0) + " below what you put in."
        };
        const items = ["positive", "neutral", "pessimistic"].map(k => ({
            key: k, label: label(k), prob: d.probs[k], pct: pct[k], definition: define[k],
            meanReturn: d.means[k] == null ? null : d.means[k] - 1, meanValueCents: d.means[k] == null ? null : Math.round(C * d.means[k])
        }));
        const percentiles = Object.keys(SC.zValues).map(pz => ({ p: Number(pz), returnPct: d.at(SC.zValues[pz]) - 1, valueCents: Math.round(C * d.at(SC.zValues[pz])) }));
        const sens = (labelText, muArg, k) => { const x = distribution(muArg, sigmaOf(k), years, lossCum, targetCum); return { label: labelText, pct: roundTo100(x.probs), pLoss: x.pLoss }; };
        return {
            years, targetAnnual: prefs.targetReturn, targetCum, maxLoss: prefs.maxLoss, lossCum,
            mu, sigma, sigmaT: d.s, weightInvested: 1 - wCash, weightCash: wCash, volMissing,
            items, percentiles, pLoss: d.pLoss, exposed, paths: pathSeries(mu, sigma, years, lossCum, targetCum, 24),
            sensitivity: [
                sens("No return premium: every security earns only the cash rate (" + pc(SC.cashRate, 0) + " a year)", muPortfolio(SC.cashRate), 1),
                sens("Volatility " + Math.round((SC.volStress - 1) * 100) + " % higher than over the last year", mu, SC.volStress)
            ]
        };
    }

    // ---------- 7. the plan ----------
    // input: { capitalCents, horizon, positions, analyses, universe, ledgerCashCents?, now? }
    //   positions: [{ symbol, ticker, name, shares, avgCostCents, priceCents|null }]
    //   analyses:  { symbol: analysis }      universe: [{ symbol, name, kind }]
    function buildPlan(input) {
        const now = input.now || new Date();
        const horizon = input.horizon;
        const problems = [];
        const normalized = normalizePrefs(input.prefs, horizon), prefs = normalized.prefs;
        const effective = effectiveParams(prefs, horizon), P = effective.P;
        const years = prefs.years != null ? prefs.years : DEFAULT_YEARS[horizon];
        for (const note of normalized.notes) problems.push({ level: "info", text: note });
        const plan = { status: "ok", problems, horizon, horizonInfo: HORIZONS[horizon], capitalCents: input.capitalCents, params: P, prefs, prefEffects: effective.effects, years, purchases: [], holdings: [], execution: [], scenarios: null };
        const stop = (text, status) => { problems.unshift({ level: "error", text }); plan.status = status || "insufficient"; return plan; };

        if (!HORIZONS[horizon]) return stop("Choose an investment horizon.");
        if (!Number.isFinite(input.capitalCents) || input.capitalCents <= 0) return stop("Enter the amount of capital you want to invest (more than 0).");
        if (!Array.isArray(input.universe) || input.universe.length === 0) return stop("universe.json is empty or could not be read, so there is nothing to choose from.");

        const universe = input.universe, analyses = input.analyses || {};
        const evaluated = universe.map(e => evaluate(e, analyses[e.symbol], horizon));
        const scored = evaluated.filter(e => !e.excluded);
        const reasons = {};
        for (const e of evaluated) if (e.excluded) reasons[e.excluded] = (reasons[e.excluded] || 0) + 1;

        const asOfTimes = scored.map(e => e.asOf && Date.parse(e.asOf)).filter(Number.isFinite);
        plan.data = {
            universeSize: universe.length, scored: scored.length, excludedReasons: reasons,
            scoredShare: scored.length / universe.length, staleCount: scored.filter(e => e.stale).length,
            asOfOldest: asOfTimes.length ? new Date(Math.min(...asOfTimes)).toISOString() : null,
            asOfNewest: asOfTimes.length ? new Date(Math.max(...asOfTimes)).toISOString() : null,
            temperature: temperature(evaluated), signals: { Buy: 0, Accumulate: 0, Wait: 0, Avoid: 0 }
        };
        for (const e of scored) plan.data.signals[e.signal]++;

        if (scored.length < Math.max(P.minScoredAbs, Math.ceil(P.minScoredShare * universe.length))) {
            return stop("Only " + scored.length + " of " + universe.length + " securities have usable scores. At least " +
                Math.max(P.minScoredAbs, Math.ceil(P.minScoredShare * universe.length)) +
                " are needed for a reliable plan. Load the Scores page (or press “Refresh scores”) and try again.");
        }
        if (plan.data.asOfNewest && (now - Date.parse(plan.data.asOfNewest)) / 864e5 > P.maxQuoteAgeDays) {
            return stop("The newest quote behind the scores is older than " + P.maxQuoteAgeDays + " days. Refresh the scores before building a plan.");
        }
        if (!asOfTimes.length) problems.push({ level: "warning", text: "The scores carry no quote time, so the age of the prices cannot be checked. Refresh the scores before relying on this plan." });
        if (plan.data.staleCount > 0) problems.push({ level: "warning", text: plan.data.staleCount + " score(s) come from saved data because Yahoo did not answer the last request." });
        if (scored.length < 0.9 * universe.length) problems.push({ level: "warning", text: "The ranking is incomplete (" + scored.length + " of " + universe.length + " securities scored): a better candidate may be missing." });

        // ----- portfolio today -----
        const bySymbol = new Map(evaluated.map(e => [e.symbol, e]));
        const held = (input.positions || []).map(p => {
            const ev = bySymbol.get(p.symbol) || null;
            const analysis = analyses[p.symbol] && !analyses[p.symbol].error ? analyses[p.symbol] : null;
            // Same price source as the new purchases (the scores data) when available; otherwise your last refreshed price.
            const analysisUnit = analysis ? priceCentsOf(analysis) : null;
            const unit = analysisUnit != null ? analysisUnit : (p.priceCents != null ? p.priceCents : null);
            const kind = ev ? ev.kind : (analysis && analysis.kind === "etf" ? "etf" : "stock");
            const exposure = kind === "etf" ? etfExposure(p.name) : { family: null, theme: null };
            return {
                symbol: p.symbol, ticker: p.ticker, name: p.name, shares: p.shares, avgCostCents: p.avgCostCents, unitCents: unit, kind,
                valueCents: unit == null ? null : Math.round(p.shares * unit), priceSource: analysisUnit != null ? "scores" : (unit != null ? "portfolio" : null),
                ev, inUniverse: !!ev, analysis,
                sector: ev ? ev.sector : (kind === "etf" ? exposure.theme : (analysis && analysis.sector) || null),
                family: ev ? ev.family : exposure.family
            };
        });
        const priced = held.filter(h => h.valueCents != null);
        const V = priced.reduce((s, h) => s + h.valueCents, 0);
        const C = Math.round(input.capitalCents);
        const T = V + C;   // portfolio + new capital (cash included): the base of every weight below
        const unpriced = held.filter(h => h.valueCents == null);
        if (unpriced.length) problems.push({ level: "warning", text: unpriced.map(h => h.ticker).join(", ") + ": no price available, so " + (unpriced.length > 1 ? "these positions are" : "this position is") + " left out of the weights." });
        const nonEur = held.filter(h => h.analysis && h.analysis.currency && h.analysis.currency !== "EUR");
        if (nonEur.length) problems.push({ level: "warning", text: nonEur.map(h => h.ticker).join(", ") + " is not quoted in EUR: its value is shown as reported and may be wrong." });

        // exposures by sector and by ETF family (current)
        const sectorNow = new Map(), valueOf = new Map(priced.map(h => [h.symbol, h.valueCents]));
        for (const h of priced) if (h.sector) sectorNow.set(h.sector, (sectorNow.get(h.sector) || 0) + h.valueCents);
        const heldEtfFamilies = held.filter(h => h.kind === "etf" && h.family).map(h => ({ symbol: h.symbol, family: h.family }));

        // ----- candidate funnel -----
        const funnel = { scored: scored.length, eur: scored.length, score: 0, prefs: 0, vol: 0, overlap: 0, room: 0, picked: 0, affordable: 0 };
        const above = scored.filter(e => e.blend.score >= P.minScore);
        funnel.score = above.length;
        const wanted = above.filter(e => (P.kindOnly ? e.kind === P.kindOnly : true) && !(e.sector && P.excludedSectors.includes(e.sector)));
        funnel.prefs = wanted.length;
        const calm = wanted.filter(e => e.vol == null || e.vol <= P.maxVol[horizon]);
        funnel.vol = calm.length;
        const noOverlap = calm.filter(e => e.kind !== "etf" || !e.family || !heldEtfFamilies.some(h => h.symbol !== e.symbol && overlap(h.family, e.family)));
        funnel.overlap = noOverlap.length;

        const volScale = e => clamp(P.volRef / Math.max(e.vol == null ? P.volRef : e.vol, 0.10), P.volScaleMin, P.volScaleMax);
        const dividendWeight = e => {
            const y = e.analysis && e.analysis.fundamentals ? e.analysis.fundamentals.dividendYield : null;
            if (!P.dividendK || !Number.isFinite(y) || y <= 0) return 1;
            return Math.min(P.dividendCap, 1 + P.dividendK * Math.min(y, 0.08));
        };
        const rawOf = e => (e.blend.score - 50) * volScale(e) * P.kindWeight[e.kind] * dividendWeight(e);   // points above neutral, scaled by risk and by your preferences
        const reserveParts = [{ label: "Base reserve for a " + HORIZONS[horizon].label.toLowerCase() + " horizon", rate: PARAMS.reserve[horizon] }].concat(P.reserveAdjust);
        if (plan.data.temperature.hot) reserveParts.push({ label: Math.round(plan.data.temperature.share * 100) + " % of securities have RSI ≥ " + P.hotRsi + " (market looks overheated)", rate: P.hotExtra });
        const reserveSum = reserveParts.reduce((s, p) => s + p.rate, 0);
        if (reserveSum < 0.02) reserveParts.push({ label: "Minimum reserve of 2 %", rate: 0.02 - reserveSum });
        const reserveRate = reserveParts.reduce((s, p) => s + p.rate, 0);
        const reserveCents = Math.round(C * reserveRate);
        const investable = C - reserveCents;
        plan.reserve = { rate: reserveRate, parts: reserveParts, cents: reserveCents, investableCents: investable };

        let chosen = null, capUsed = P.stockCaps[0];
        for (const stockCap of P.stockCaps) {
            capUsed = stockCap;
            const capOf = e => Math.floor((e.kind === "etf" ? P.etfCap : stockCap) * T);
            const sectorRoom = new Map();
            const sectorLimit = Math.floor(P.sectorCap * T);
            for (const e of scored) if (e.sector && !sectorRoom.has(e.sector)) sectorRoom.set(e.sector, Math.max(0, sectorLimit - (sectorNow.get(e.sector) || 0)));

            // pick the best candidates, with diversification rules
            const picked = [], perSector = new Map();
            let roomBlocked = 0;
            for (const e of [...noOverlap].sort((a, b) => rawOf(b) - rawOf(a))) {
                if (picked.length >= Math.max(1, Math.min(P.maxOrders, Math.floor(investable / P.minOrderCents)))) break;
                const room = capOf(e) - (valueOf.get(e.symbol) || 0);
                if (room < P.minOrderCents || (e.sector && sectorRoom.get(e.sector) < P.minOrderCents)) { roomBlocked++; continue; }
                if (e.kind === "etf" && e.family && picked.some(p => p.kind === "etf" && overlap(p.family, e.family))) continue; // one ETF per exposure
                if (e.kind === "stock" && e.sector && (perSector.get(e.sector) || 0) >= P.maxPerSector) continue;
                picked.push(Object.assign({}, e, { room, raw: rawOf(e) }));
                if (e.kind === "stock" && e.sector) perSector.set(e.sector, (perSector.get(e.sector) || 0) + 1);
            }
            funnel.room = noOverlap.length - roomBlocked;
            funnel.picked = picked.length;

            // allocate; drop what cannot be bought as at least one whole share and one minimum order
            let pool = picked, result = null;
            for (let round = 0; round < 12 && pool.length; round++) {
                const items = pool.map(e => ({ id: e.symbol, raw: e.raw, room: e.room, group: e.sector }));
                result = waterFill(items, investable, sectorRoom);
                const tooSmall = pool.filter(e => result.alloc.get(e.symbol) < Math.max(P.minOrderCents, e.priceCents));
                if (!tooSmall.length) break;
                const worst = tooSmall.reduce((w, e) => (result.alloc.get(e.symbol) < result.alloc.get(w.symbol) ? e : w));
                pool = pool.filter(e => e !== worst);
                result = null;
            }
            chosen = { pool, result, sectorRoom };
            const placed = result ? [...result.alloc.values()].reduce((s, v) => s + v, 0) : 0;
            if (placed >= 0.98 * investable) break; // the caps are wide enough: keep this step
        }
        plan.capUsed = capUsed;
        plan.funnel = funnel;

        // ----- whole shares, then use the leftover on extra shares where the caps allow -----
        const pool = chosen.pool;
        const bought = new Map();   // symbol -> shares
        let spent = 0, targetTotal = 0;
        if (chosen.result) {
            for (const e of pool) {
                const target = chosen.result.alloc.get(e.symbol);
                targetTotal += target;
                const shares = Math.floor(target / e.priceCents);
                bought.set(e.symbol, shares);
                spent += shares * e.priceCents;
            }
            const groupSpent = g => pool.filter(e => e.sector === g).reduce((s, e) => s + bought.get(e.symbol) * e.priceCents, 0);
            const dropped = new Set();
            const topUp = () => {
                for (let guard = 0; guard < 500; guard++) {
                    const options = pool.filter(e => {
                        const cost = e.priceCents, sh = bought.get(e.symbol);
                        return !dropped.has(e.symbol) && spent + cost <= investable && (sh + 1) * cost <= e.room && (!e.sector || groupSpent(e.sector) + cost <= chosen.sectorRoom.get(e.sector));
                    });
                    if (!options.length) break;
                    const best = options.reduce((b, e) => ((chosen.result.alloc.get(e.symbol) - bought.get(e.symbol) * e.priceCents) / e.priceCents > (chosen.result.alloc.get(b.symbol) - bought.get(b.symbol) * b.priceCents) / b.priceCents ? e : b));
                    bought.set(best.symbol, bought.get(best.symbol) + 1);
                    spent += best.priceCents;
                }
            };
            // Use the leftover on extra whole shares, then give up any order that stays under the minimum
            // (its money returns to cash) and use that money for the others. Repeats until stable.
            for (let round = 0; round < 6; round++) {
                topUp();
                const tiny = pool.filter(e => bought.get(e.symbol) > 0 && bought.get(e.symbol) * e.priceCents < P.minOrderCents);
                if (!tiny.length) break;
                for (const e of tiny) { spent -= bought.get(e.symbol) * e.priceCents; bought.set(e.symbol, 0); dropped.add(e.symbol); }
            }
        }
        funnel.affordable = [...bought.values()].filter(s => s > 0).length;

        // ----- purchases -----
        const T2 = T;
        for (const e of pool) {
            const shares = bought.get(e.symbol) || 0;
            if (shares < 1) continue;
            const cost = shares * e.priceCents, existing = valueOf.get(e.symbol) || 0, f = factors(e), a = e.analysis;
            const entry = entryPlan(e, shares, horizon, prefs.entryPace);
            const rationale = [
                "Blended " + HORIZONS[horizon].label.toLowerCase() + " score " + e.blend.score + "/100 (" + e.signal + "), based on " + Math.round(e.blend.coverage * 100) + " % of the score factors.",
                ...f.strong.map(r => r.name + ": " + r.detail)
            ];
            if (a.analyst && a.targetMean != null && a.upside != null) rationale.push("Analysts: " + a.analyst.label + " (" + a.analyst.total + " ratings), mean target " + eur(Math.round(a.targetMean * 100)) + " (" + pc(a.upside) + " versus the price).");
            const risks = [];
            if (e.vol != null) risks.push("Annualised volatility " + pc(e.vol, 0) + " (" + ((a.risk && a.risk.level) || "n/a") + " risk): the value can move a lot in a few weeks.");
            const dd = a.performance && a.performance.maxDrawdown;
            if (dd != null && dd <= -0.20) risks.push("It fell " + pc(-dd, 0) + " from its peak at some point during the last year.");
            if (e.rsi != null && e.rsi >= P.hotRsi) risks.push("RSI " + Math.round(e.rsi) + ": the price looks stretched in the short term.");
            if (a.valuation === "Expensive") risks.push("Valuation looks expensive on its P/E.");
            if (e.kind === "stock" && !a.analyst) risks.push("No analyst coverage: less external validation.");
            if (a.confidence && a.confidence.level === "Low") risks.push("Low confidence in the analysis (thin data).");
            if (e.stale) risks.push("The analysis comes from saved data (Yahoo did not answer the last refresh).");
            for (const r of f.weak) risks.push("Weak factor, " + r.name + ": " + r.detail);
            const weightAfter = (existing + cost) / T2;
            const cap = e.kind === "etf" ? P.etfCap : capUsed;
            risks.push("It will weigh " + pc(weightAfter) + " of the portfolio (limit " + pc(cap, 1) + ").");
            if (e.kind === "etf" && e.family) risks.push("Exposure read from the fund's name: " + e.family + ". Holdings are not available here, so overlap with other funds is estimated from names only.");
            const catalysts = [];
            if (a.targetMean != null && a.upside != null && a.upside > 0) catalysts.push("Mean analyst target " + eur(Math.round(a.targetMean * 100)) + " implies " + pc(a.upside) + " upside" + (a.probability != null ? "; the statistical model gives a " + pc(a.probability, 0) + " chance to finish above it in 12 months (an estimate, not a forecast)." : "."));
            const perf = a.performance || {};
            if (perf.sma50 && perf.sma200 && e.priceCents / 100 > perf.sma50 && perf.sma50 > perf.sma200) catalysts.push("Uptrend: price above its 50-day and 200-day averages.");
            if (a.fundamentals && a.fundamentals.dividendYield > 0.02) catalysts.push("Dividend yield " + pc(a.fundamentals.dividendYield) + ".");
            if (e.kind === "etf") catalysts.push("Diversified exposure: the case rests on the trend, risk and diversification scores (ETFs have no analyst targets).");
            plan.purchases.push({
                symbol: e.symbol, name: e.name, kind: e.kind, sector: e.sector, family: e.family, isNew: existing === 0,
                score: e.blend.score, signal: e.signal, coverage: e.blend.coverage, parts: e.blend.parts,
                priceCents: e.priceCents, asOf: e.asOf, shares, costCents: cost, targetCents: Math.round(chosen.result.alloc.get(e.symbol)),
                pctOfCapital: cost / C, existingCents: existing, weightAfter, weightBefore: V > 0 ? existing / V : 0,
                vol: e.vol, rawWeight: e.raw, entry, rationale, risks, catalysts
            });
        }
        plan.purchases.sort((x, y) => y.costCents - x.costCents);

        // ----- cash -----
        const cashCents = C - spent;
        const constraintLeft = Math.max(0, investable - Math.round(targetTotal));
        plan.cash = {
            cents: cashCents, pct: cashCents / C, investedCents: spent,
            breakdown: [
                { label: "Strategic reserve", cents: reserveCents, why: reserveParts.map((p, k) => (k === 0 || p.rate >= 0 ? (k === 0 ? "" : "plus ") : "minus ") + p.label + " (" + pc(Math.abs(p.rate), 1) + ")").join(", ") + "." },
                { label: "Not placeable under the limits", cents: constraintLeft, why: "Position, sector and minimum-order limits left no suitable room for this part (too few attractive securities, or caps reached)." },
                { label: "Whole-share rounding", cents: Math.max(0, cashCents - reserveCents - constraintLeft), why: "Shares can only be bought whole, so the remainder of each order stays in cash." }
            ]
        };

        // ----- existing holdings: keep / reinforce / reduce -----
        const buyMap = new Map(plan.purchases.map(p => [p.symbol, p]));
        for (const h of held) {
            const out = { symbol: h.symbol, ticker: h.ticker, name: h.name, kind: h.kind, shares: h.shares, valueCents: h.valueCents, priceSource: h.priceSource,
                weightBefore: h.valueCents != null && V > 0 ? h.valueCents / V : null, sector: h.sector, family: h.family };
            const buy = buyMap.get(h.symbol);
            const cap = h.kind === "etf" ? P.etfCap : capUsed;
            const score = h.ev ? h.ev.blend.score : null;
            out.score = score; out.signal = h.ev ? h.ev.signal : null;
            out.weightAfter = h.valueCents != null ? (h.valueCents + (buy ? buy.costCents : 0)) / T : null;
            const f = h.ev ? factors(h.ev) : { strong: [], weak: [] };
            if (h.valueCents == null) { out.action = "Keep"; out.reason = "No price available, so the position cannot be assessed."; }
            else if (buy) { out.action = "Reinforce"; out.reason = "Still attractive (" + score + "/100, " + h.ev.signal + ") and below its weight limit: " + buy.shares + " more share(s) in the plan."; }
            else if (out.weightAfter > cap + 0.02 && h.unitCents) {
                const excess = h.valueCents - Math.floor(cap * T);
                const sell = Math.min(h.shares, Math.ceil(excess / h.unitCents));
                out.action = "Reduce";
                out.reduce = { shares: sell, estCents: sell * h.unitCents, toWeight: (h.valueCents - sell * h.unitCents) / T };
                out.reason = "It will weigh " + pc(out.weightAfter) + " of the portfolio, above the " + pc(cap, 1) + " limit. Selling about " + sell + " share(s) (" + eur(sell * h.unitCents) + ") would bring it to the limit. This is not included in the plan above.";
            } else if (!h.inUniverse) { out.action = "Keep"; out.reason = "Not in universe.json, so it has no score: it cannot be assessed here."; }
            else if (!h.ev) { out.action = "Keep"; out.reason = "No usable score for this horizon (" + ((evaluated.find(e => e.symbol === h.symbol) || {}).excluded || "not enough data") + "): no recommendation."; }
            else if (score < P.lowWeakBelow) {
                out.action = "Reduce"; out.reduce = null;
                out.reason = "Weak score for this horizon (" + score + "/100, " + h.ev.signal + ")." + (f.weak.length ? " Weakest factors: " + f.weak.map(r => r.name).join(", ") + "." : "") + " Consider reducing or reviewing it. The amount depends on your situation, so none is suggested.";
            } else if (score >= P.minScore) { out.action = "Keep"; out.reason = "Attractive (" + score + "/100, " + h.ev.signal + ") but nothing was added: " + (h.ev.vol != null && h.ev.vol > P.maxVol[horizon] ? "its volatility is above the " + pc(P.maxVol[horizon], 0) + " ceiling for this horizon." : "position, sector or overlap limits, or other securities ranked higher.") ; }
            else { out.action = "Keep"; out.reason = "Neutral (" + score + "/100, " + h.ev.signal + "): no reason to add or to sell."; }
            plan.holdings.push(out);
        }
        plan.holdings.sort((a, b) => (b.valueCents || 0) - (a.valueCents || 0));

        // ----- diagnostics of the existing portfolio -----
        const risks = [];
        const top = [...priced].sort((a, b) => b.valueCents - a.valueCents);
        if (V > 0) {
            for (const h of top) {
                const w = h.valueCents / V, cap = h.kind === "etf" ? P.etfCap : P.stockCaps[0];
                if (w > cap) risks.push({ level: "warning", text: h.ticker + " is " + pc(w) + " of your portfolio (guideline: " + pc(cap, 0) + " per " + (h.kind === "etf" ? "ETF" : "stock") + ")." });
            }
            const hhi = priced.reduce((s, h) => s + (h.valueCents / V) ** 2, 0);
            plan.portfolio = { effectivePositions: 1 / hhi };
            if (priced.length > 1 && 1 / hhi < 5) risks.push({ level: "warning", text: "Low diversification: your portfolio behaves like about " + (1 / hhi).toFixed(1).replace(".", ",") + " equal positions." });
            if (priced.length === 1) risks.push({ level: "warning", text: "Your whole portfolio is a single position." });
            for (const [sector, value] of sectorNow) if (value / V > P.sectorCap) risks.push({ level: "warning", text: "Sector concentration: " + sector + " is " + pc(value / V) + " of your portfolio (guideline: " + pc(P.sectorCap, 0) + ")." });
            const etfs = held.filter(h => h.kind === "etf" && h.family);
            for (let i = 0; i < etfs.length; i++) for (let j = i + 1; j < etfs.length; j++) {
                if (overlap(etfs[i].family, etfs[j].family)) risks.push({ level: "warning", text: "ETF overlap: " + etfs[i].ticker + " (" + etfs[i].family + ") and " + etfs[j].ticker + " (" + etfs[j].family + ") largely hold the same companies. Estimated from the fund names." });
            }
            const direct = held.filter(h => h.kind === "stock" && /\.PA$|^[A-Z0-9]+$/.test(h.symbol) && /\.PA$/.test(h.symbol));
            const euEtf = etfs.filter(h => ["France (CAC 40)", "Eurozone large caps", "Eurozone equities", "Europe equities"].includes(h.family));
            if (direct.length && euEtf.length) risks.push({ level: "info", text: "You hold French stocks directly and also " + euEtf.map(h => h.ticker).join(", ") + ": these funds may hold some of the same companies (name-based estimate)." });
            const weakHeld = plan.holdings.filter(h => h.score != null && h.score < P.lowWeakBelow);
            if (weakHeld.length) risks.push({ level: "warning", text: weakHeld.map(h => h.ticker + " (" + h.score + "/100)").join(", ") + " score below " + P.lowWeakBelow + " for this horizon." });
            const hotHeld = held.filter(h => h.ev && h.ev.rsi != null && h.ev.rsi >= P.hotRsi);
            if (hotHeld.length) risks.push({ level: "info", text: hotHeld.map(h => h.ticker).join(", ") + " look short-term stretched (RSI ≥ " + P.hotRsi + ")." });
            const unscored = held.filter(h => !h.ev);
            const unscoredValue = unscored.reduce((s, h) => s + (h.valueCents || 0), 0);
            if (unscored.length) risks.push({ level: unscoredValue / V > 0.2 ? "warning" : "info", text: unscored.map(h => h.ticker).join(", ") + " (" + pc(unscoredValue / V, 0) + " of the portfolio) could not be scored for this horizon." });
        }
        plan.portfolio = Object.assign(plan.portfolio || {}, {
            valueCents: V, positions: held.length, pricedPositions: priced.length, totalAfterCents: T, ledgerCashCents: input.ledgerCashCents == null ? null : input.ledgerCashCents,
            sectors: [...sectorNow].map(([sector, cents]) => ({ sector, cents, weight: V > 0 ? cents / V : 0 })).sort((a, b) => b.cents - a.cents), risks
        });

        // ----- execution plan -----
        const rows = [];
        for (const p of plan.purchases) for (const t of p.entry.tranches) rows.push({ step: t.step, when: t.when, symbol: p.symbol, name: p.name, shares: t.shares, estCents: t.estCents, unitCents: p.priceCents, triggerCents: t.triggerCents });
        plan.execution = rows.sort((a, b) => a.step - b.step || b.estCents - a.estCents);

        plan.totals = { spentCents: spent, cashCents, orders: plan.purchases.length, afterCents: T };
        plan.scenarios = scenarios(plan, prefs, years);
        if (plan.purchases.length === 0) {
            plan.status = "nothing";
            problems.push({ level: "info", text: "No security passes all the filters for this capital and horizon (score ≥ " + P.minScore + ", volatility ceiling, position limits, minimum order " + eur(P.minOrderCents) + "). Keeping the capital in cash is the result of this analysis, not an error." });
        }
        return plan;
    }

    return { PARAMS, HORIZONS, PREF_DEFAULTS, PREF_CHOICES, YEAR_RANGE, DEFAULT_YEARS, PROFILES, normalizePrefs, effectiveParams, normCdf, distribution, pathSeries, roundTo100, scenarios,
        buildPlan, blend, signalOf, etfExposure, overlap, waterFill, entryPlan, evaluate, eur, pc };
});
