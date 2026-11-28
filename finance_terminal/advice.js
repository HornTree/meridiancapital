"use strict";
// ==========================================================
// MERIDIAN ANALYTICS - advice.js
// "What to do with this holding?" Pure functions (no DOM, no network, no storage), also runs under Node for tests.
// It combines three things the app already has and shows every step:
//   1. the Scores engine score for your horizon (technicals, fundamentals, ...),            weight 55 %
//   2. the analyst consensus aggregated by Yahoo Finance (0-100),                            weight 25 %
//   3. the tone of the last 14 days of headlines (keyword count on titles, indicative),     weight 20 %
// then applies safety rules (concentration, results coming, risk headlines, overheated chart).
// It is a decision aid, not advice: it cannot see what is inside the articles, and nothing here is proven to predict prices.
// ==========================================================
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.MeridianAdvice = factory();
})(typeof self !== "undefined" ? self : this, function () {
    const PARAMS = {
        weights: { score: 0.55, analyst: 0.25, news: 0.20 },
        newsDays: 14,          // headlines older than this do not count for the tone
        newsMin: 2,            // at least this many dated headlines, otherwise the tone is ignored
        newsHalfLifeDays: 5,   // recent headlines weigh more
        buyAt: 68, keepAt: 50, watchAt: 38,   // points >= buyAt: buy more; >= keepAt: keep; >= watchAt: watch; below: reduce
        maxWeight: 0.25,       // above this share of the portfolio, no "buy more"
        riskDays: 7,           // a "Risk" headline this recent holds back a purchase
        earningsDays: 7,       // results this close: wait for them before adding
        hotRsi: 75,            // overheated chart: split the purchase
        ratingDays: 30
    };
    const ACTIONS = {
        buy:   { key: "buy",   label: "Buy more", tone: "pos" },
        keep:  { key: "keep",  label: "Keep",     tone: "mid" },
        watch: { key: "watch", label: "Watch closely", tone: "warn" },
        reduce:{ key: "reduce",label: "Consider reducing", tone: "neg" },
        none:  { key: "none",  label: "No verdict", tone: "none" }
    };
    const DAY = 86400000;
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

    // Tone of the recent headlines: weighted share of positive minus negative titles, mapped to 0-100 (50 = balanced).
    function newsTone(news, now) {
        const t0 = now.getTime();
        let pos = 0, neg = 0, total = 0, count = 0, nPos = 0, nNeg = 0, nNeutral = 0;
        for (const n of news || []) {
            const age = (t0 - Date.parse(n.published)) / DAY;
            if (!Number.isFinite(age) || age > PARAMS.newsDays || age < -1) continue;
            const w = Math.pow(0.5, Math.max(0, age) / PARAMS.newsHalfLifeDays);
            count++; total += w;
            if (n.tone === "positive") { pos += w; nPos++; } else if (n.tone === "negative") { neg += w; nNeg++; } else nNeutral++;
        }
        const usable = count >= PARAMS.newsMin;
        return { count, positive: nPos, negative: nNeg, neutral: nNeutral, usable, value: usable && total > 0 ? Math.round(50 + 50 * (pos - neg) / total) : null };
    }

    // holding: { name, score (0-100|null), analyst: { score, upside, total }|null, news: [{published, tone, topic}], events: { nextEarnings, ratingChanges }|null,
    //            weight (share of the portfolio 0-1|null), rsi (|null) }
    function advise(holding, now) {
        now = now || new Date();
        const parts = [], reasons = [], warnings = [];
        const W = PARAMS.weights;
        if (holding.score != null) parts.push({ key: "score", label: "Scores engine", value: holding.score, weight: W.score });
        const an = holding.analyst;
        if (an && an.score != null && an.total > 0) parts.push({ key: "analyst", label: "Analyst consensus", value: an.score, weight: W.analyst });
        const tone = newsTone(holding.news, now);
        if (tone.value != null) parts.push({ key: "news", label: "Recent headlines", value: tone.value, weight: W.news });

        const hasCore = parts.some(p => p.key === "score" || p.key === "analyst");
        if (!hasCore) {
            return { action: ACTIONS.none, points: null, parts, tone, confidence: "none", reasons: ["There is not enough data (no usable score and no analyst consensus) to give a verdict."], warnings };
        }
        const total = parts.reduce((a, p) => a + p.weight, 0);
        const points = Math.round(parts.reduce((a, p) => a + p.value * p.weight / total, 0));
        for (const p of parts) p.share = p.weight / total;

        let key = points >= PARAMS.buyAt ? "buy" : points >= PARAMS.keepAt ? "keep" : points >= PARAMS.watchAt ? "watch" : "reduce";

        // reasons, in plain words
        if (holding.score != null) reasons.push("Scores engine: " + holding.score + "/100 for your horizon (" + (holding.score >= 72 ? "strong" : holding.score >= 58 ? "favourable" : holding.score >= 45 ? "mixed" : "weak") + ").");
        if (parts.some(p => p.key === "analyst")) reasons.push("Analyst consensus: " + an.score + "/100 from " + an.total + " rating(s)" + (an.upside != null ? ", mean target " + (an.upside > 0 ? "+" : "") + an.upside.toFixed(1).replace(".", ",") + " % from the current price" : "") + ".");
        else reasons.push("No analyst consensus for this security (normal for most ETFs): the verdict rests on the other parts.");
        if (tone.value != null) reasons.push("Headlines of the last " + PARAMS.newsDays + " days: " + tone.positive + " positive, " + tone.negative + " negative, " + tone.neutral + " neutral (keyword reading of the titles only).");
        else reasons.push("Fewer than " + PARAMS.newsMin + " dated headlines in the last " + PARAMS.newsDays + " days: the news tone is not used.");

        // safety rules
        const risky = (holding.news || []).filter(n => n.topic === "Risk" && (now.getTime() - Date.parse(n.published)) / DAY <= PARAMS.riskDays);
        if (risky.length) warnings.push(risky.length + " headline(s) about a risk (investigation, lawsuit, profit warning, sharp fall…) in the last " + PARAMS.riskDays + " days. Read them before acting.");
        const ev = holding.events || {};
        let earningsSoon = false;
        if (ev.nextEarnings) {
            const days = (Date.parse(ev.nextEarnings + "T12:00:00Z") - now.getTime()) / DAY;
            if (days >= -0.5 && days <= PARAMS.earningsDays) { earningsSoon = true; warnings.push("Results are due on " + ev.nextEarnings + ": prices often move sharply that day. Waiting for them is reasonable before adding."); }
        }
        const cuts = ((ev.ratingChanges || []).filter(c => (now.getTime() - Date.parse(c.date + "T12:00:00Z")) / DAY <= PARAMS.ratingDays && /down/i.test(c.action || "")));
        if (cuts.length) warnings.push(cuts.length + " broker downgrade(s) in the last " + PARAMS.ratingDays + " days (" + cuts.slice(0, 3).map(c => c.firm).filter(Boolean).join(", ") + ").");

        if (key === "buy") {
            if (holding.weight != null && holding.weight > PARAMS.maxWeight) { key = "keep"; warnings.push("It already weighs " + Math.round(holding.weight * 100) + " % of your portfolio (limit used here: " + Math.round(PARAMS.maxWeight * 100) + " %): adding more would concentrate the risk, so the verdict is capped at Keep."); }
            else if (risky.length || earningsSoon) { key = "keep"; warnings.push("Because of the warning above, the verdict is held at Keep until the situation is clearer."); }
            else if (holding.rsi != null && holding.rsi >= PARAMS.hotRsi) warnings.push("The chart looks overheated (RSI " + Math.round(holding.rsi) + "): if you add, split the purchase over several days.");
        }
        if (key === "keep" && risky.length >= 2 && points < PARAMS.keepAt + 8) { key = "watch"; warnings.push("Several risk headlines and a modest score: moved to Watch closely."); }

        // confidence: how many independent parts, and whether they agree
        const values = parts.map(p => p.value), spread = Math.max(...values) - Math.min(...values);
        const confidence = parts.length >= 3 && spread <= 25 ? "good" : parts.length >= 2 && spread <= 35 ? "fair" : "low";
        if (parts.length >= 2 && spread > 35) warnings.push("The parts disagree (from " + Math.min(...values) + " to " + Math.max(...values) + " out of 100): treat the verdict with caution.");

        return { action: ACTIONS[key], points, parts, tone, confidence, reasons, warnings };
    }

    return { PARAMS, ACTIONS, newsTone, advise };
});
