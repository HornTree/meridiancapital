"use strict";

// ==========================================================
// MERIDIAN ANALYTICS (Finance Terminal) - app.js
// Sections: config, helpers, storage, calculations, market data,
//           charts, rendering, dialog, operations ledger, navigation
// ==========================================================

// ---------- PROFILES ----------
// Two separate sets of personal data live in the same browser: "main" (your real data, original key names,
// untouched) and "demo" (same keys + ".demo"). The active profile is remembered in PROFILE_KEY; switching reloads the page.
// Market caches (scores, market data) are public data and are shared by both profiles.
const PROFILE_KEY = "financeTerminal.profile";
const PROFILE = (() => { try { return localStorage.getItem(PROFILE_KEY) === "demo" ? "demo" : "main"; } catch (error) { return "main"; } })();
const pk = key => (PROFILE === "demo" ? key + ".demo" : key);

// ---------- CONFIG ----------
const STORE_KEY = pk("financeTerminal.v2");
const HISTORY_KEY = pk("financeTerminal.history");
const TX_KEY = pk("financeTerminal.tx.v1");        // operations ledger (buys, sells, dividends, fees, deposits, withdrawals)
const REL_KEY = pk("financeTerminal.lastRefresh"); // client date-time of the last successful price refresh
const NEWS_TTL_MS = 10 * 60 * 1000; // news are reloaded at most every 10 minutes
const NEWS_RETRY_MS = 30 * 1000;    // after an error, wait 30 s before retrying automatically
const STALE_DAYS = 4; // price older than this = "Stale" (covers weekends)
const MSG_OK = "Prices successfully updated!";
const MSG_ERR = "There is an error";

// Demo positions (prices are placeholders, flagged "Demo").
// All money is stored in integer cents to avoid floating-point drift.
const DEMO = [
    { ticker: "ELIS", name: "Elis", shares: 5, avgCostCents: 2252, priceCents: 2310, source: "demo" },
    { ticker: "BNP", name: "BNP Paribas", shares: 2, avgCostCents: 7000, priceCents: 7250, source: "demo" },
    { ticker: "SU", name: "Schneider Electric", shares: 1, avgCostCents: 23000, priceCents: 23500, source: "demo" }
];

// ---------- HELPERS ----------
const $ = id => document.getElementById(id);

const moneyFmt = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const pctFmt = new Intl.NumberFormat("fr-FR", { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "exceptZero" });
const sharesFmt = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 4 });
const dateFmt = new Intl.DateTimeFormat("fr-FR");
// Quote times are displayed in the Paris time zone: that is where Euronext trades.
const parisDateTimeFmt = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Paris" });
const fmtDateTime = value => { const d = value instanceof Date ? value : new Date(value); return isNaN(d) ? "—" : parisDateTimeFmt.format(d); };

const money = cents => (cents == null ? "—" : moneyFmt.format(cents / 100));
const pct = ratio => (ratio == null ? "—" : pctFmt.format(ratio));
const fmtDay = day => dateFmt.format(new Date(day + "T12:00:00"));
const signClass = cents => (cents ? (cents > 0 ? "positive" : "negative") : "");

// Accepts "22,52" and "22.52". Returns NaN for anything else.
function parseDecimal(text) {
    const clean = String(text).trim().replace(/\s/g, "").replace(",", ".");
    return /^\d*\.?\d+$/.test(clean) ? Number(clean) : NaN;
}

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function svgEl(name, attrs, text) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const key in attrs) node.setAttribute(key, attrs[key]);
    if (text !== undefined) node.textContent = text;
    return node;
}

// ---------- STORAGE ----------
// Returns a clean asset object, or null if the data is invalid.
function normalize(a) {
    const ticker = String(a.ticker || "").trim().toUpperCase().replace(/\.PA$/, "");
    const shares = Number(a.shares);
    const cost = Number(a.avgCostCents);
    if (!ticker || !(shares > 0) || !Number.isFinite(cost) || cost < 0) return null;
    const price = a.priceCents == null ? null : Number(a.priceCents);
    return {
        id: a.id || Date.now().toString(36) + Math.random().toString(36).slice(2),
        ticker,
        name: String(a.name || ticker).trim(),
        shares,
        avgCostCents: Math.round(cost),
        priceCents: Number.isFinite(price) && price > 0 ? Math.round(price) : null,
        priceDate: a.priceDate || null,
        priceAsOf: a.priceAsOf || null, // exact date-time of the last quote behind priceCents (ISO, UTC)
        symbol: a.symbol || null, // resolved Yahoo symbol (e.g. CSX5.AS), if different from TICKER.PA
        source: a.source === "demo" || a.source === "yahoo" ? a.source : null
    };
}

function readJson(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch (error) { return null; }
}

function loadAssets() {
    const saved = readJson(STORE_KEY);
    return Array.isArray(saved) ? saved.map(normalize).filter(Boolean) : DEMO.map(normalize);
}

function loadHistory() {
    const saved = readJson(HISTORY_KEY);
    return Array.isArray(saved) ? saved.filter(h => h && /^\d{4}-\d{2}-\d{2}$/.test(h.day) && Array.isArray(h.positions)) : [];
}

function save(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
        setStatus(MSG_ERR, "error", "Could not save data in this browser.");
    }
}

let assets = loadAssets();
let snapshots = loadHistory(); // snapshots: { day, valueCents, costCents, positions: [{ticker, name, shares, priceCents}] }
let refreshing = false;
let editingId = null;

// ---------- CALCULATIONS ----------
// Market value = shares x latest price. Cost basis = shares x average cost.
const positionValue = a => (a.priceCents == null ? null : Math.round(a.shares * a.priceCents));
const positionCost = a => Math.round(a.shares * a.avgCostCents);

function positionPnl(a) {
    const value = positionValue(a);
    if (value === null) return { pnl: null, ret: null };
    const cost = positionCost(a);
    return { pnl: value - cost, ret: cost > 0 ? (value - cost) / cost : null };
}

// Totals only count positions that have a price, so P&L is never distorted.
function summarize(list) {
    let value = 0, pricedCost = 0, allCost = 0, missing = 0, demo = 0;
    for (const a of list) {
        allCost += positionCost(a);
        if (a.priceCents == null) { missing++; continue; }
        if (a.source === "demo") demo++;
        value += positionValue(a);
        pricedCost += positionCost(a);
    }
    const pnl = value - pricedCost;
    return { value, allCost, pnl, ret: pricedCost > 0 ? pnl / pricedCost : null, missing, demo };
}

// Data state of one price: [cssClass, badge text, tooltip].
// "Delayed" = market open but the quote is much older than the usual ~15 min Yahoo lag.
function priceStatus(a) {
    if (a.priceCents == null) return ["none", "No price", "No price loaded yet: press “Refresh prices”."];
    if (a.source === "demo") return ["demo", "Demo", "Placeholder price for the demo portfolio (not a real quote)."];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a.priceDate || "")) return ["none", "No price", "The date of this quote is unknown: press “Refresh prices”."];
    const ageDays = (Date.now() - new Date(a.priceDate + "T12:00:00").getTime()) / 864e5;
    if (ageDays > STALE_DAYS) return ["stale", "Stale", "Last quote is from " + fmtDay(a.priceDate) + ", more than " + STALE_DAYS + " days ago: the feed may be broken for this ticker."];
    const asOf = a.priceAsOf ? new Date(a.priceAsOf) : null;
    const ageMin = asOf ? (Date.now() - asOf.getTime()) / 60000 : null;
    if (asOf && marketOpen() && ageMin > 30) return ["delayed", "Delayed", "Market is open, but the last Yahoo quote dates from " + fmtDateTime(asOf) + " (Paris): " + Math.round(ageMin) + " min old instead of ~15. The feed looks stuck: try Refresh again."];
    if (asOf && marketOpen()) return ["ok", "Intraday", "Quote measured " + fmtDateTime(asOf) + " (Paris time). Euronext quotes on Yahoo are delayed about 15 minutes: this is not a real-time price."];
    return ["ok", "Close", "Last close, quoted " + (asOf ? fmtDateTime(asOf) : fmtDay(a.priceDate)) + " (Paris time; market closed)."];
}

// Price change between the last two saved snapshots, for the current holdings
// (price effect only: new positions and trades do not distort it).
function lastChange() {
    if (snapshots.length < 2) return null;
    const cur = snapshots[snapshots.length - 1], prev = snapshots[snapshots.length - 2];
    let delta = 0, base = 0;
    for (const p of cur.positions) {
        const q = prev.positions.find(x => x.ticker === p.ticker);
        if (!q) continue;
        delta += Math.round(p.shares * (p.priceCents - q.priceCents));
        base += Math.round(p.shares * q.priceCents);
    }
    return { delta, ratio: base > 0 ? delta / base : null, from: prev.day };
}

// ---------- OPERATIONS LEDGER (calculations) ----------
const roundShares = v => Math.round(v * 1e4) / 1e4;
const txTickerNormalize = text => String(text || "").trim().toUpperCase().replace(/\.PA$/, "");

// Cash effect of one operation, in cents (always positive: the sign comes from the type).
function txCash(t) {
    const fee = t.feeCents || 0;
    if (t.type === "buy") return Math.round(t.shares * t.priceCents) + fee;
    if (t.type === "sell") return Math.round(t.shares * t.priceCents) - fee;
    return t.amountCents || 0;
}

// Aggregates of the ledger: deposits, withdrawals, dividends, fees (standalone + embedded),
// realized P&L from sells, cash balance and net deposits (basis of the global performance).
function txTotals() {
    const t = { deposits: 0, withdrawals: 0, dividends: 0, fees: 0, buys: 0, sells: 0, realized: 0, feesAll: 0 };
    for (const x of txs) {
        if (x.type === "deposit") t.deposits += x.amountCents;
        else if (x.type === "withdraw") t.withdrawals += x.amountCents;
        else if (x.type === "dividend") t.dividends += x.amountCents;
        else if (x.type === "fee") t.fees += x.amountCents;
        else if (x.type === "buy") { t.buys += txCash(x); t.feesAll += x.feeCents || 0; }
        else if (x.type === "sell") { t.sells += txCash(x); t.feesAll += x.feeCents || 0; t.realized += x.realizedCents || 0; }
    }
    t.cash = t.deposits - t.withdrawals + t.dividends - t.fees - t.buys + t.sells;
    t.netDeposits = t.deposits - t.withdrawals;
    return t;
}

// ---------- MARKET DATA (Yahoo Finance via server.py) ----------
// Browsers cannot call Yahoo directly, so server.py fetches the prices.
// "CSX5" -> "CSX5.PA" by default; "CSX5.AS" is used as typed; a resolved symbol wins.
const yahooSymbol = a => a.symbol || (a.ticker.includes(".") ? a.ticker : a.ticker + ".PA");

function recordSnapshot() {
    const s = summarize(assets);
    const day = assets.map(a => a.priceDate).sort().pop();
    const snapshot = {
        day,
        savedAt: new Date().toISOString(),
        valueCents: s.value,
        costCents: s.allCost,
        positions: assets.map(a => ({ ticker: a.ticker, name: a.name, shares: a.shares, priceCents: a.priceCents }))
    };
    // One snapshot per price date: a second refresh on the same day replaces it.
    snapshots = snapshots.filter(h => h.day !== day).concat(snapshot).sort((x, y) => x.day.localeCompare(y.day));
    save(HISTORY_KEY, snapshots);
}

async function refreshPrices() {
    if (refreshing) return;
    if (assets.length === 0) { setStatus("Add a position first.", "info"); return; }

    refreshing = true;
    const button = $("refresh-button");
    button.disabled = true;
    button.textContent = "Updating…";

    const errors = [];
    let data = null;
    try {
        const response = await fetch("/api/prices?symbols=" + encodeURIComponent(assets.map(yahooSymbol).join(",")));
        if (!response.ok) throw new Error("server error " + response.status);
        data = await response.json();
    } catch (error) {
        errors.push("Cannot reach server.py. Run “python server.py” and open http://localhost:8000");
    }

    if (data) {
        for (const a of assets) {
            const symbol = yahooSymbol(a);
            const q = (data.quotes || {})[symbol];
            if (!q || !(q.price > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(q.date)) {
                errors.push(a.ticker + ": " + ((data.errors || {})[symbol] || "no price returned"));
            } else if (q.currency !== "EUR") {
                errors.push(a.ticker + ": currency is " + q.currency + ", only EUR is supported");
            } else {
                // A failed symbol keeps its previous price; it never writes zero.
                Object.assign(a, { priceCents: Math.round(q.price * 100), priceDate: q.date, priceAsOf: q.asOf || null, source: "yahoo", symbol: q.symbol || symbol });
            }
        }
    }

    save(STORE_KEY, assets);
    try { localStorage.setItem(REL_KEY, new Date().toISOString()); } catch (error) { /* storage unavailable */ }
    if (errors.length === 0) recordSnapshot(); // snapshots only grows on a fully successful refresh
    render();
    if (errors.length === 0) setStatus(MSG_OK, "ok", "Snapshot saved in the history.");
    else setStatus(MSG_ERR, "error", errors.join(" | "));

    button.disabled = false;
    button.textContent = refreshLabel();
    refreshing = false;
}

function setStatus(message, kind, detail) {
    $("status").hidden = false;
    $("status").className = "status " + kind;
    $("status-msg").textContent = message;
    $("status-detail").textContent = detail || "";
}

// ---------- CHARTS (native SVG) ----------
const PIE_COLORS = ["#5aa2ff", "#2fcf94", "#f2b84b", "#ff6b6b", "#b48cff", "#4fd1d9", "#ff9f5a", "#9aa7bf"];

function renderPie() {
    const groups = new Map();
    for (const a of assets) {
        const value = positionValue(a);
        if (value !== null) groups.set(a.name, (groups.get(a.name) || 0) + value);
    }
    const slices = [...groups].sort((x, y) => y[1] - x[1]);
    const total = slices.reduce((sum, s) => sum + s[1], 0);
    const svg = $("pie"), legend = $("legend");
    svg.replaceChildren();
    legend.replaceChildren();
    svg.hidden = total <= 0;
    $("pie-empty").hidden = total > 0;
    if (total <= 0) return;

    // Each slice is a circle whose stroke fills the pie; circumference = 100.
    let offset = 0;
    slices.forEach(([label, value], i) => {
        const share = value / total * 100;
        const color = PIE_COLORS[i % PIE_COLORS.length];
        svg.append(svgEl("circle", {
            cx: 32, cy: 32, r: 15.9155, fill: "none", stroke: color, "stroke-width": 31.831,
            "stroke-dasharray": share + " " + (100 - share), "stroke-dashoffset": -offset, transform: "rotate(-90 32 32)"
        }));
        offset += share;
        const item = el("li");
        const swatch = el("span", undefined, "swatch");
        swatch.style.background = color;
        item.append(swatch, el("span", label), el("span", pct(share / 100), "num"), el("span", money(value), "num"));
        legend.append(item);
    });
}

// Line chart: x = date (YYYY-MM-DD), y = cents. Every saved point is drawn.
function lineChart(points) {
    const W = 640, H = 220, L = 70, R = 14, T = 12, B = 26;
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img" });
    const time = day => new Date(day + "T12:00:00").getTime();
    const ys = points.map(p => p.y);
    let min = Math.min(...ys), max = Math.max(...ys);
    if (min === max) { const pad = Math.max(Math.abs(max) * 0.01, 1); min -= pad; max += pad; }
    const t0 = time(points[0].x), t1 = time(points[points.length - 1].x);
    const X = p => L + (t1 === t0 ? (W - L - R) / 2 : (time(p.x) - t0) / (t1 - t0) * (W - L - R));
    const Y = v => T + (max - v) / (max - min) * (H - T - B);

    for (const v of [min, (min + max) / 2, max]) {
        svg.append(svgEl("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: "gl" }));
        svg.append(svgEl("text", { x: L - 6, y: Y(v) + 3, "text-anchor": "end", class: "tx" }, money(Math.round(v))));
    }
    svg.append(svgEl("text", { x: L, y: H - 6, class: "tx" }, fmtDay(points[0].x)));
    if (points.length > 1) {
        svg.append(svgEl("text", { x: W - R, y: H - 6, "text-anchor": "end", class: "tx" }, fmtDay(points[points.length - 1].x)));
        svg.append(svgEl("polyline", { points: points.map(p => X(p) + "," + Y(p.y)).join(" "), class: "ln" }));
    }
    for (const p of points) {
        const dot = svgEl("circle", { cx: X(p), cy: Y(p.y), r: 3.5, class: "dot" });
        dot.append(svgEl("title", {}, fmtDay(p.x) + ": " + money(p.y)));
        svg.append(dot);
    }
    return svg;
}

function renderEvolution() {
    const total = $("chart-total"), grid = $("charts"), body = $("history");
    total.replaceChildren(); grid.replaceChildren(); body.replaceChildren();

    if (snapshots.length === 0) {
        total.append(el("p", "No history yet. It is saved each time prices refresh successfully.", "muted"));
        $("evo-note").textContent = "";
        return;
    }
    $("evo-note").textContent = snapshots.length < 2
        ? "Only one point so far: a new point is added each time prices refresh on a new price date."
        : snapshots.length + " saved points. The value reflects the holdings you had at each date.";

    const totalChart = lineChart(snapshots.map(h => ({ x: h.day, y: h.valueCents })));
    totalChart.setAttribute("aria-label", "Portfolio market value over time");
    total.append(totalChart);

    for (const a of assets) {
        const points = snapshots
            .map(h => ({ x: h.day, p: h.positions.find(p => p.ticker === a.ticker) }))
            .filter(e => e.p && e.p.priceCents > 0)
            .map(e => ({ x: e.x, y: e.p.priceCents }));
        if (points.length === 0) continue;
        const panel = el("div", undefined, "panel");
        const change = points.length > 1 ? (points[points.length - 1].y - points[0].y) / points[0].y : null;
        const title = el("h2", a.name + " (" + a.ticker + ")");
        const badge = el("span", pct(change), signClass(change));
        title.append(badge);
        const chart = lineChart(points);
        chart.setAttribute("aria-label", "Price of " + a.name + " over time");
        panel.append(title, chart);
        grid.append(panel);
    }

    for (const h of [...snapshots].reverse()) {
        const pnl = h.valueCents - h.costCents;
        const row = el("tr");
        row.append(el("td", fmtDay(h.day)), el("td", money(h.valueCents), "num"), el("td", money(h.costCents), "num"),
            el("td", money(pnl), "num " + signClass(pnl)), el("td", pct(h.costCents > 0 ? pnl / h.costCents : null), "num " + signClass(pnl)));
        body.append(row);
    }
}

// ---------- RENDER ----------
function setSigned(id, cents, text) {
    const node = $(id);
    node.textContent = text;
    node.className = "kpi num " + signClass(cents);
}

function renderTable() {
    const tbody = $("holdings");
    tbody.replaceChildren();
    for (const a of assets) {
        const { pnl, ret } = positionPnl(a);
        const [statusClass, statusText, statusTip] = priceStatus(a);
        const sign = signClass(pnl);
        const row = el("tr");
        row.append(
            el("td", a.name, "name"), el("td", a.ticker),
            el("td", sharesFmt.format(a.shares), "num"), el("td", money(a.avgCostCents), "num"),
            el("td", money(a.priceCents), "num"), el("td", money(positionValue(a)), "num"),
            el("td", money(pnl), "num " + sign), el("td", pct(ret), "num " + sign)
        );
        // Last quote: date AND time of the measurement behind the price (Paris time).
        const quoteCell = el("td", a.priceAsOf ? fmtDateTime(a.priceAsOf) : (a.priceDate ? fmtDay(a.priceDate) : "—"));
        quoteCell.title = statusTip;
        row.append(quoteCell);
        const dataCell = el("td");
        const badge = el("span", statusText, "badge " + statusClass);
        badge.title = statusTip;
        dataCell.append(badge);
        row.append(dataCell);

        const actions = el("td", undefined, "row-actions");
        const edit = el("button", "Edit", "btn small");
        edit.setAttribute("aria-label", "Edit " + a.ticker);
        edit.addEventListener("click", () => openDialog(a));
        const del = el("button", "Delete", "btn small danger");
        del.setAttribute("aria-label", "Delete " + a.ticker);
        del.addEventListener("click", () => {
            if (!confirm("Delete " + a.ticker + " from your portfolio?")) return;
            assets = assets.filter(x => x.id !== a.id);
            save(STORE_KEY, assets);
            render();
        });
        actions.append(edit, del);
        row.append(actions);
        tbody.append(row);
    }
    $("empty").hidden = assets.length > 0;
}

function renderSummary() {
    const s = summarize(assets);
    const hasPrices = assets.length > s.missing;
    $("kpi-value").textContent = hasPrices ? money(s.value) : "—";
    $("kpi-cost").textContent = assets.length ? money(s.allCost) : "—";
    setSigned("kpi-pnl", s.pnl, hasPrices ? money(s.pnl) : "—");
    setSigned("kpi-ret", s.pnl, pct(s.ret));

    const change = lastChange();
    $("kpi-change-label").textContent = change ? "Change since " + fmtDay(change.from) : "Change since last update";
    setSigned("kpi-change", change && change.delta, change ? money(change.delta) + " (" + pct(change.ratio) + ")" : "—");

    const notes = [];
    if (s.demo) notes.push(s.demo + " position(s) use demo prices.");
    if (s.missing) notes.push(s.missing + " position(s) have no price and are excluded from value and P&L.");
    if (!change) notes.push("The change appears after two refreshes on different price dates.");
    $("kpi-note").textContent = notes.join(" ");
    renderPie();
}

// Global portfolio performance: market value + cash − net deposits, driven by the
// operations ledger (deposits, withdrawals, dividends, fees, realized P&L from sells).
function renderGlobal() {
    const t = txTotals(), s = summarize(assets);
    const gain = s.value + t.cash - t.netDeposits;
    const ret = t.netDeposits > 0 ? gain / t.netDeposits : null;
    setSigned("kpi-realized", t.realized, txs.length ? money(t.realized) : "—");
    setSigned("kpi-dividends", t.dividends, txs.length ? money(t.dividends) : "—");
    setSigned("kpi-fees", -(t.fees + t.feesAll), txs.length ? money(-(t.fees + t.feesAll)) : "—");
    setSigned("kpi-cash", t.cash, txs.length ? money(t.cash) : "—");
    setSigned("kpi-global", gain, txs.length ? money(gain) : "—");
    setSigned("kpi-global-ret", ret == null ? 0 : ret, ret == null ? "—" : pct(ret));
    $("kpi-global-base").textContent = t.netDeposits > 0 ? "of net deposits " + money(t.netDeposits) : "needs recorded deposits";
    const notes = [];
    if (!txs.length) notes.push("No operation recorded yet: log your deposits, buys and sells in the Operations view to activate the global performance.");
    else {
        if (s.missing) notes.push(s.missing + " position(s) without a price count as 0 € in the global gain: refresh prices.");
        if (s.demo) notes.push("Demo positions have no recorded operation: the global figures treat them as free, yet their demo value still counts in the gain.");
        if (t.netDeposits <= 0) notes.push("Record your deposits (and withdrawals) to get the global performance in %.");
    }
    $("global-note").textContent = notes.join(" ");
}

// Data reliability panel: per-position quote freshness (date-time, delayed, stale, missing).
const STATUS_ORDER = { none: 0, stale: 1, delayed: 2, demo: 3, ok: 4 };
function renderReliability() {
    const body = $("rel-body");
    body.replaceChildren();
    const counts = { ok: 0, delayed: 0, stale: 0, demo: 0, none: 0 };
    const rows = assets.map(a => { const st = priceStatus(a); counts[st[0]]++; return { a, st }; })
        .sort((x, y) => (STATUS_ORDER[x.st[0]] - STATUS_ORDER[y.st[0]]) || x.a.name.localeCompare(y.a.name));
    for (const { a, st } of rows) {
        const when = a.priceAsOf ? fmtDateTime(a.priceAsOf) : (a.priceDate ? fmtDay(a.priceDate) + " (close)" : "—");
        const row = el("tr");
        const nameCell = el("td", undefined, "name");
        nameCell.append(el("span", a.name), el("small", " " + a.ticker, "muted"));
        const whenCell = el("td", when);
        whenCell.title = st[2];
        const badgeCell = el("td");
        const badge = el("span", st[1], "badge " + st[0]);
        badge.title = st[2];
        badgeCell.append(badge);
        row.append(nameCell, el("td", money(a.priceCents), "num"), whenCell, badgeCell);
        body.append(row);
    }
    const bits = [];
    if (counts.ok + counts.delayed + counts.stale) bits.push((counts.ok + counts.delayed + counts.stale) + " priced");
    if (counts.delayed) bits.push(counts.delayed + " delayed");
    if (counts.stale) bits.push(counts.stale + " stale");
    if (counts.demo) bits.push(counts.demo + " demo");
    if (counts.none) bits.push(counts.none + " without price");
    $("rel-summary").textContent = assets.length ? bits.join(" · ") + "." : "No position yet: add one, then press “Refresh prices”.";
    let at = null;
    try { at = localStorage.getItem(REL_KEY); } catch (error) { /* storage unavailable */ }
    $("rel-refresh").textContent = at ? "Last refresh: " + fmtDateTime(at) + " (Paris)" : "Not refreshed in this browser yet";
}

function render() {
    renderTable();
    renderSummary();
    renderGlobal();
    renderReliability();
    renderOperations();
    renderEvolution();
    renderNewsViews();
    renderTargetSummary();
    if (currentView === "rebalance") renderRebalance();
    if (currentView === "news") loadAllNews(false); // a position was added or edited while on the News page
}

// ---------- ADD / EDIT DIALOG ----------
const EXCHANGE_KEY = pk("financeTerminal.lastExchange");
const exchangeKnown = suffix => [...$("f-exchange").options].some(o => o.value === suffix);
const exchangeName = suffix => {
    const option = [...$("f-exchange").options].find(o => o.value === suffix);
    return option ? option.textContent : suffix;
};

// The suffix (.PA, .AS, ...) is added automatically from "Listed on".
// If a suffix is typed anyway (CSX5.AS), it is moved to the dropdown.
function syncTickerField() {
    const field = $("f-ticker");
    const typed = field.value.trim().toUpperCase().match(/^(.+)(\.[A-Z]{1,3})$/);
    if (typed && exchangeKnown(typed[2])) {
        field.value = typed[1];
        $("f-exchange").value = typed[2];
    }
    updateSymbolPreview();
}

function updateSymbolPreview() {
    const base = $("f-ticker").value.trim().toUpperCase();
    const suffix = $("f-exchange").value;
    $("f-symbol").replaceChildren();
    if (!base) { $("f-symbol").textContent = "Pick the exchange where this ticker is listed: the suffix is added for you."; return; }
    $("f-symbol").append("Yahoo symbol: ", el("strong", base + suffix), " · " + exchangeName(suffix));
}

$("f-ticker").addEventListener("input", syncTickerField);
$("f-exchange").addEventListener("change", updateSymbolPreview);

function openDialog(asset) {
    editingId = asset ? asset.id : null;
    $("dialog-title").textContent = asset ? "Edit position" : "Add position";
    let base = asset ? asset.ticker : "";
    let exchange = readJson(EXCHANGE_KEY) || ".PA"; // new positions start on the last exchange used
    if (asset) exchange = ".PA";
    const m = base.match(/^(.+)(\.[A-Z]{1,3})$/);
    if (m && exchangeKnown(m[2])) { base = m[1]; exchange = m[2]; }
    $("f-ticker").value = base;
    $("f-exchange").value = exchangeKnown(exchange) ? exchange : ".PA";
    updateSymbolPreview();
    $("f-name").value = asset ? asset.name : "";
    $("f-shares").value = asset ? String(asset.shares).replace(".", ",") : "";
    $("f-cost").value = asset ? (asset.avgCostCents / 100).toFixed(2).replace(".", ",") : "";
    $("f-error").textContent = "";
    $("dialog").showModal();
    $("f-ticker").focus();
}

$("form").addEventListener("submit", event => {
    event.preventDefault();
    // The exchange comes from the "Listed on" dropdown (a typed suffix was already moved there).
    // Paris tickers are stored without suffix (as before); others keep it (CSX5.AS).
    syncTickerField();
    const base = $("f-ticker").value.trim().toUpperCase();
    const suffix = $("f-exchange").value;
    const ticker = suffix === ".PA" ? base : base + suffix;
    const name = $("f-name").value.trim() || ticker;
    const shares = parseDecimal($("f-shares").value);
    const cost = parseDecimal($("f-cost").value);
    const fail = message => { $("f-error").textContent = message; };

    if (!/^[A-Z0-9\-]{1,10}$/.test(base)) return fail("Enter a valid ticker without suffix, for example ELIS or CSX5.");
    if (!(shares > 0) || shares > 1e9) return fail("Shares must be a number greater than 0.");
    if (!Number.isFinite(cost) || cost > 1e7) return fail("Enter a valid average price (0 or more).");
    if (assets.some(a => a.ticker === ticker && a.id !== editingId)) {
        return fail(ticker + " is already in your portfolio. Edit it instead.");
    }

    const avgCostCents = Math.round(cost * 100);
    const existing = assets.find(a => a.id === editingId);
    if (existing) {
        // A new ticker invalidates the old price.
        if (existing.ticker !== ticker) Object.assign(existing, { priceCents: null, priceDate: null, source: null, symbol: null });
        Object.assign(existing, { ticker, name, shares, avgCostCents });
    } else {
        assets.push(normalize({ ticker, name, shares, avgCostCents }));
    }

    save(STORE_KEY, assets);
    save(EXCHANGE_KEY, suffix);
    render();
    $("dialog").close();
    if (!existing) setStatus("Position added.", "info", "Select “Refresh prices” to load its latest daily close.");
});

$("cancel-button").addEventListener("click", () => $("dialog").close());
$("add-button").addEventListener("click", () => openDialog(null));
$("refresh-button").addEventListener("click", runRefresh);

// ---------- OPERATIONS LEDGER (buys, sells, dividends, fees, deposits, withdrawals) ----------
const TX_TYPES = {
    buy:      { label: "Buy",        sign: -1, asset: true,  trade: true,  fee: true,  amount: false },
    sell:     { label: "Sell",       sign: 1,  asset: true,  trade: true,  fee: true,  amount: false },
    dividend: { label: "Dividend",   sign: 1,  asset: true,  trade: false, fee: false, amount: true },
    fee:      { label: "Fee",        sign: -1, asset: false, trade: false, fee: false, amount: true },
    deposit:  { label: "Deposit",    sign: 1,  asset: false, trade: false, fee: false, amount: true },
    withdraw: { label: "Withdrawal", sign: -1, asset: false, trade: false, fee: false, amount: true }
};
const TX_TONE = { buy: "negative", sell: "positive", dividend: "positive", fee: "negative", deposit: "positive", withdraw: "negative" };

let txs = (() => { const saved = readJson(TX_KEY); return Array.isArray(saved) ? saved.filter(t => t && TX_TYPES[t.type] && /^\d{4}-\d{2}-\d{2}$/.test(t.day || "")) : []; })();

// Buys/sells move the matching position (average-cost method, buy fee included in the basis).
// posBefore/posAfter snapshots in each operation allow a clean revert on delete.
function applyTx(tx) {
    if (tx.type === "buy") {
        let a = assets.find(x => x.ticker === tx.ticker);
        tx.posBefore = a ? { shares: a.shares, avgCostCents: a.avgCostCents } : null;
        if (!a) {
            a = normalize({ ticker: tx.ticker, name: tx.name || tx.ticker, shares: 0, avgCostCents: 0 });
            assets.push(a);
            tx.created = true;
        }
        const total = txCash(tx); // gross amount incl. fee: it all joins the cost basis
        const shares = roundShares(a.shares + tx.shares);
        const cost = Math.round(a.avgCostCents * a.shares) + total;
        a.shares = shares;
        a.avgCostCents = shares > 0 ? Math.round(cost / shares) : 0;
        tx.posAfter = { shares: a.shares, avgCostCents: a.avgCostCents };
    } else if (tx.type === "sell") {
        const a = assets.find(x => x.ticker === tx.ticker);
        tx.avgCostCents = a.avgCostCents; // basis used, kept for the revert
        tx.realizedCents = Math.round(tx.shares * tx.priceCents) - (tx.feeCents || 0) - Math.round(tx.shares * a.avgCostCents);
        tx.posBefore = { shares: a.shares, avgCostCents: a.avgCostCents };
        const rest = roundShares(a.shares - tx.shares);
        if (rest <= 0) { tx.posAfter = null; assets = assets.filter(x => x.id !== a.id); } // sold out: position removed, history kept
        else { a.shares = rest; tx.posAfter = { shares: a.shares, avgCostCents: a.avgCostCents }; }
    }
    // Dividends, fees, deposits and withdrawals only touch the cash balance.
}

// Undo a buy/sell. Returns null on success, or an explanation when the position was
// edited manually in the meantime (the operation is still deleted, nothing is corrupted).
function revertTx(tx) {
    if (tx.type !== "buy" && tx.type !== "sell") return null;
    const a = assets.find(x => x.ticker === tx.ticker);
    if (tx.posAfter === null) { // the sell had emptied the position
        if (a) return tx.ticker + " changed since this sale: the position was left untouched, check its shares.";
        assets.push(normalize({ ticker: tx.ticker, name: tx.name || tx.ticker, shares: tx.posBefore.shares, avgCostCents: tx.posBefore.avgCostCents }));
        return null;
    }
    if (!a) return tx.ticker + " no longer exists: nothing was reverted, check your position.";
    const same = Math.abs(a.shares - tx.posAfter.shares) < 1e-6 && a.avgCostCents === tx.posAfter.avgCostCents;
    if (!same) return tx.ticker + " was edited after this operation: its shares and average cost were left unchanged.";
    if (tx.posBefore) { a.shares = tx.posBefore.shares; a.avgCostCents = tx.posBefore.avgCostCents; }
    else assets = assets.filter(x => x.id !== a.id); // the buy had created the position
    return null;
}

function deleteTx(tx) {
    const info = TX_TYPES[tx.type];
    let msg = "Delete this " + info.label.toLowerCase() + " of " + fmtDay(tx.day) + (tx.ticker ? " (" + tx.ticker + ")" : "") + "?";
    if (tx.type === "buy" || tx.type === "sell") msg += " The matching position change will be reverted (shares and average cost restored).";
    if (!confirm(msg)) return;
    const warn = revertTx(tx);
    txs = txs.filter(x => x.id !== tx.id);
    save(TX_KEY, txs);
    save(STORE_KEY, assets);
    render();
    setStatus("Operation deleted.", "info", warn || ((tx.type === "buy" || tx.type === "sell") ? "Position reverted to its state before the operation." : ""));
}

function renderOperations() {
    const body = $("tx-body");
    body.replaceChildren();
    const filter = $("tx-filter").value, search = $("tx-search").value.trim().toUpperCase();
    const list = [...txs].sort((x, y) => (y.day || "").localeCompare(x.day || "") || String(y.id || "").localeCompare(String(x.id || "")))
        .filter(t => (filter === "all" || t.type === filter)
            && (!search || (t.ticker || "").includes(search) || (t.name || "").toUpperCase().includes(search)));
    for (const t of list) {
        const info = TX_TYPES[t.type];
        const row = el("tr");
        const typeCell = el("td");
        typeCell.append(el("span", info.label, "badge " + (info.sign > 0 ? "ok" : "none")));
        const secCell = el("td");
        if (t.ticker) secCell.append(el("span", t.name || t.ticker, "name"), el("small", " " + t.ticker, "muted"));
        else secCell.append(el("span", "—"));
        if (t.realizedCents != null) {
            const pnl = el("small", " · P&L " + money(t.realizedCents), signClass(t.realizedCents) || "muted");
            secCell.append(pnl);
        }
        const cashCell = el("td", (info.sign > 0 ? "+ " : "− ") + money(txCash(t)), "num " + TX_TONE[t.type]);
        const actions = el("td", undefined, "row-actions");
        const del = el("button", "Delete", "btn small danger");
        del.setAttribute("aria-label", "Delete operation of " + t.day);
        del.addEventListener("click", () => deleteTx(t));
        actions.append(del);
        row.append(
            el("td", fmtDay(t.day)), typeCell, secCell,
            el("td", t.shares ? sharesFmt.format(t.shares) : "—", "num"),
            el("td", t.priceCents ? money(t.priceCents) : "—", "num"),
            el("td", t.feeCents ? money(t.feeCents) : "—", "num"),
            cashCell, el("td", t.note || "—"), actions
        );
        body.append(row);
    }
    $("tx-empty").hidden = list.length > 0;
    const t = txTotals();
    const chips = $("tx-chips");
    chips.replaceChildren();
    chips.append(
        statCard("Deposits", money(t.deposits), "positive"),
        statCard("Withdrawals", money(t.withdrawals), "negative"),
        statCard("Dividends (net)", money(t.dividends), "positive"),
        statCard("Fees", money(t.fees + t.feesAll), "negative"),
        statCard("Realized P&L", money(t.realized), t.realized >= 0 ? "positive" : "negative"),
        statCard("Cash balance", money(t.cash), t.cash >= 0 ? "positive" : "negative"));
}

// ----- add-operation dialog: fields shown/hidden by type, live total preview -----
const TX_FIELDS = TX_TYPES;

function fillTickerList() {
    const list = $("t-tickers");
    list.replaceChildren();
    for (const a of assets) {
        const option = document.createElement("option");
        option.value = a.ticker;
        option.label = a.name;
        list.append(option);
    }
}

function updateTxFields() {
    const f = TX_TYPES[$("t-type").value];
    $("t-asset-fields").hidden = !f.asset;
    $("t-trade-fields").hidden = !f.trade;
    $("t-fee-field").hidden = !f.fee;
    $("t-amount-field").hidden = !f.amount;
    updateTxPreview();
}

function updateTxPreview() {
    const type = $("t-type").value, f = TX_TYPES[type];
    const lines = [];
    if (f.trade) {
        const shares = parseDecimal($("t-shares").value), price = parseDecimal($("t-price").value);
        const feeCents = Math.round((parseDecimal($("t-fee").value) || 0) * 100);
        if (shares > 0 && price > 0) {
            const gross = Math.round(shares * price * 100);
            const a = assets.find(x => x.ticker === txTickerNormalize($("t-ticker").value));
            if (type === "buy") {
                const total = gross + feeCents;
                lines.push("Total debited: " + money(total) + " (" + sharesFmt.format(shares) + " × " + money(gross) + " + fee " + money(feeCents) + ")");
                const afterShares = roundShares((a ? a.shares : 0) + shares);
                const afterCost = Math.round((a ? a.avgCostCents * a.shares : 0) + total);
                if (afterShares > 0) lines.push("Average cost after: " + money(Math.round(afterCost / afterShares)) + " · " + afterShares + " share(s) of " + (a ? a.name : $("t-ticker").value.toUpperCase()));
            } else {
                const net = gross - feeCents;
                lines.push("Total credited: " + money(net) + " (" + sharesFmt.format(shares) + " × " + money(gross) + " − fee " + money(feeCents) + ")");
                if (a) lines.push("Estimated realized P&L: " + money(net - Math.round(shares * a.avgCostCents)) + " (average cost " + money(a.avgCostCents) + ")");
            }
        }
    }
    if (f.amount) {
        const amount = parseDecimal($("t-amount").value);
        if (amount > 0) lines.push((f.sign > 0 ? "Cash in: " : "Cash out: ") + money(Math.round(amount * 100)));
    }
    $("t-preview").textContent = lines.join(" · ");
}

function openTxDialog() {
    $("tx-form").reset();
    $("t-type").value = "buy";
    const d = new Date();
    $("t-day").value = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    fillTickerList();
    updateTxFields();
    $("t-error").textContent = "";
    $("tx-dialog").showModal();
    $("t-ticker").focus();
}

$("t-type").addEventListener("change", updateTxFields);
["t-shares", "t-price", "t-fee", "t-amount", "t-ticker"].forEach(id => $(id).addEventListener("input", updateTxPreview));
$("t-cancel").addEventListener("click", () => $("tx-dialog").close());
$("tx-add").addEventListener("click", openTxDialog);
$("tx-filter").addEventListener("change", renderOperations);
$("tx-search").addEventListener("input", renderOperations);

$("tx-form").addEventListener("submit", event => {
    event.preventDefault();
    const fail = message => { $("t-error").textContent = message; };
    const type = $("t-type").value, info = TX_TYPES[type];
    const day = $("t-day").value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return fail("Pick a date.");
    const tx = { id: Date.now().toString(36) + Math.random().toString(36).slice(2), type, day, note: $("t-note").value.trim() || null };
    if (info.asset) {
        const ticker = txTickerNormalize($("t-ticker").value);
        if (!/^[A-Z0-9\-]{1,10}(\.[A-Z]{1,3})?$/.test(ticker)) return fail("Enter a valid ticker, for example BNP or CSX5.AS.");
        tx.ticker = ticker;
        const existing = assets.find(x => x.ticker === ticker);
        tx.name = $("t-name").value.trim() || (existing ? existing.name : ticker);
    }
    if (info.trade) {
        const shares = parseDecimal($("t-shares").value), price = parseDecimal($("t-price").value);
        const fee = parseDecimal($("t-fee").value) || 0;
        if (!(shares > 0) || shares > 1e9) return fail("Shares must be a number greater than 0.");
        if (!(price > 0)) return fail("Unit price must be greater than 0.");
        if (!(fee >= 0)) return fail("Fee must be 0 or more.");
        const a = assets.find(x => x.ticker === tx.ticker);
        if (type === "sell") {
            if (!a) return fail("You do not hold " + tx.ticker + ": a sell needs an existing position (add it first or use “Add position”).");
            if (shares > a.shares + 1e-9) return fail("You hold only " + sharesFmt.format(a.shares) + " share(s) of " + tx.ticker + ".");
        }
        tx.shares = roundShares(shares);
        tx.priceCents = Math.round(price * 100);
        tx.feeCents = Math.round(fee * 100);
    }
    if (info.amount) {
        const amount = parseDecimal($("t-amount").value);
        if (!(amount > 0)) return fail("Enter the amount received or paid.");
        tx.amountCents = Math.round(amount * 100);
    }
    applyTx(tx);
    txs.push(tx);
    save(TX_KEY, txs);
    save(STORE_KEY, assets);
    render();
    $("tx-dialog").close();
    if (type === "buy") setStatus("Buy recorded.", "ok", "Position updated (average-cost method). Press “Refresh prices” for a live quote.");
    else if (type === "sell") setStatus("Sell recorded.", "ok", "Realized P&L: " + money(tx.realizedCents || 0) + (tx.posAfter === null ? " · position sold out and removed from holdings (history kept)." : ""));
    else setStatus(info.label + " recorded.", "ok", type === "dividend" || type === "fee" || type === "deposit" || type === "withdraw" ? "Cash balance and global performance updated." : "");
});

// ---------- NEWS & ANALYST CONSENSUS (server.py) ----------
const newsState = new Map(); // ticker -> { status: "loading" | "ok" | "error", data, error, at }
let currentView = "summary";
let currentArg = null;

const NEWS_DATE = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });
const safeUrl = url => (/^https?:\/\//i.test(url) ? url : null);

function ago(iso) {
    const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
    if (minutes < 60) return minutes + " min ago";
    if (minutes < 1440) return Math.round(minutes / 60) + " h ago";
    return Math.round(minutes / 1440) + " d ago";
}

const scoreTone = score => (score >= 60 ? "pos" : score >= 40 ? "mid" : "neg");

function newsItem(item) {
    const li = el("li");
    const href = safeUrl(item.link);
    const title = href ? el("a", item.title) : el("span", item.title);
    if (href) { title.href = href; title.target = "_blank"; title.rel = "noopener noreferrer"; }
    if (item.topic && item.topic !== "General") li.append(el("span", item.topic, "chip chip-" + item.topic.toLowerCase()));
    li.append(title, el("span", item.publisher + " · " + ago(item.published), "news-meta"));
    li.querySelector(".news-meta").title = NEWS_DATE.format(new Date(item.published));
    return li;
}

async function loadNews(asset, force) {
    const current = newsState.get(asset.ticker);
    if (!force && current) {
        const age = Date.now() - (current.at || 0);
        if (current.status === "loading") return;
        if (current.status === "ok" && age < NEWS_TTL_MS) return;
        if (current.status === "error" && age < NEWS_RETRY_MS) return;
    }
    newsState.set(asset.ticker, { status: "loading", data: current && current.data, at: Date.now() });
    renderNewsViews();
    try {
        const url = "/api/news?symbol=" + encodeURIComponent(yahooSymbol(asset)) + "&name=" + encodeURIComponent(asset.name) + (force ? "&fresh=1" : "");
        const response = await fetch(url);
        if (!response.ok) throw new Error("server error " + response.status);
        newsState.set(asset.ticker, { status: "ok", data: await response.json(), at: Date.now() });
    } catch (error) {
        newsState.set(asset.ticker, { status: "error", error: "Cannot reach server.py. Run “python server.py” and open http://localhost:8000", at: Date.now() });
    }
    renderNewsViews();
}

async function loadAllNews(force) {
    const queue = [...assets];
    const worker = async () => { while (queue.length) { const a = queue.shift(); await Promise.all([loadNews(a, force), loadHoldingAnalysis(a, force)]); } };
    const button = $("news-refresh");
    button.disabled = true;
    await Promise.all([worker(), worker()]); // two assets at a time
    button.disabled = false;
}

function stateMessage(state) {
    if (!state || state.status === "loading") return el("p", "Loading news…", "muted");
    if (state.status === "error") return el("p", state.error, "form-error");
    return null;
}

function renderNewsGrid() {
    const grid = $("news-grid");
    grid.replaceChildren();
    $("news-empty").hidden = assets.length > 0;
    for (const a of assets) {
        const state = newsState.get(a.ticker);
        const data = state && state.data;
        const card = el("div", undefined, "panel news-card");

        const head = el("div", undefined, "news-head");
        const title = el("h2");
        const link = el("a", a.name, "asset-link");
        link.href = "#news/" + encodeURIComponent(a.ticker);
        title.append(link, " ", el("small", a.ticker));
        const analyst = data && data.analyst;
        const pill = analyst
            ? el("span", analyst.score + "/100 · " + analyst.label, "score-pill " + scoreTone(analyst.score))
            : el("span", state && state.status === "ok" ? "No analyst rating" : "…", "score-pill none");
        head.append(title, pill);
        card.append(head);
        const evLine = data && data.events && eventsLine(data.events);
        if (evLine) card.append(evLine);

        const message = stateMessage(state);
        if (message && !(data && data.news)) card.append(message);
        else if (data) {
            if (data.news.length === 0) card.append(el("p", "No recent news found.", "muted"));
            else {
                const list = el("ul", undefined, "news-list");
                data.news.slice(0, 4).forEach(item => list.append(newsItem(item)));
                card.append(list);
                const more = el("a", "See all news and analyst details →", "more-link");
                more.href = link.href;
                card.append(more);
            }
        }
        grid.append(card);
    }
}

function ratingsBlock(analyst) {
    const names = [["strongBuy", "Strong buy"], ["buy", "Buy"], ["hold", "Hold"], ["sell", "Sell"], ["strongSell", "Strong sell"]];
    const list = el("ul", undefined, "ratings");
    const max = Math.max(1, ...names.map(([key]) => analyst.counts[key]));
    for (const [key, label] of names) {
        const li = el("li");
        const bar = el("span", undefined, "bar");
        const fill = el("b");
        fill.style.width = (analyst.counts[key] / max * 100) + "%";
        bar.append(fill);
        li.append(el("span", label), bar, el("span", String(analyst.counts[key]), "num"));
        list.append(li);
    }
    return list;
}

function renderNewsDetail() {
    const box = $("news-detail-body");
    box.replaceChildren();
    const asset = assets.find(a => a.ticker === currentArg);
    if (!asset) return;
    const state = newsState.get(asset.ticker);
    const data = state && state.data;

    const left = el("div", undefined, "panel");
    left.append(el("h2", "Analyst consensus"));
    const analyst = data && data.analyst;
    if (analyst) {
        const big = el("p", String(analyst.score), "score-big " + scoreTone(analyst.score));
        big.append(el("small", " / 100 · " + analyst.label));
        const gauge = el("div", undefined, "gauge");
        const marker = el("i");
        marker.style.left = analyst.score + "%";
        gauge.append(marker);
        const scale = el("div", undefined, "gauge-scale");
        scale.append(el("span", "Sell"), el("span", "Hold"), el("span", "Buy"));
        left.append(big, gauge, scale, ratingsBlock(analyst));

        const facts = el("dl", undefined, "facts");
        const add = (label, value) => { if (value != null) { facts.append(el("dt", label), el("dd", value)); } };
        add("Analyst ratings", String(analyst.total));
        add("Mean target price", analyst.targetMean != null ? moneyFmt.format(analyst.targetMean) : null);
        if (analyst.targetLow != null && analyst.targetHigh != null) add("Target range", moneyFmt.format(analyst.targetLow) + " – " + moneyFmt.format(analyst.targetHigh));
        add("Upside to mean target", analyst.upside != null ? (analyst.upside > 0 ? "+" : "") + analyst.upside.toFixed(1).replace(".", ",") + " %" : null);
        left.append(facts);
        if (analyst.currentPrice != null) left.append(el("p", "Current price used for the upside: " + moneyFmt.format(analyst.currentPrice) + ", snapshot loaded " + (data ? data.fetchedAt : "—") + " (server time).", "muted note"));
        left.append(el("p", "Score = average of the analyst ratings (strong buy 100, buy 75, hold 50, sell 25, strong sell 0), as aggregated by Yahoo Finance. It cannot be limited to the top funds and banks. Not investment advice.", "muted note"));
    } else if (state && state.status === "ok") {
        left.append(el("p", "No analyst consensus available. ETFs and funds are usually not rated by brokers, and some listings have no coverage.", "muted"));
    } else {
        left.append(stateMessage(state) || el("p", "Loading…", "muted"));
    }

    if (data && data.events) left.append(eventsBlock(data.events));

    const right = el("div", undefined, "panel");
    const head = el("div", undefined, "topbar compact");
    head.append(el("h2", "Most important news"));
    const refresh = el("button", "Refresh", "btn small");
    refresh.disabled = state && state.status === "loading";
    refresh.addEventListener("click", () => loadNews(asset, true));
    head.append(refresh);
    right.append(head);
    if (data && data.news.length) {
        const list = el("ul", undefined, "news-list");
        data.news.forEach(item => list.append(newsItem(item)));
        right.append(list);
    } else if (data) right.append(el("p", "No recent news found.", "muted"));
    else right.append(stateMessage(state) || el("p", "Loading…", "muted"));
    if (data && data.errors && data.errors.length) right.append(el("p", "Some sources failed: " + data.errors.join(" | "), "muted note"));
    if (data) right.append(el("p", "From the last " + (data.maxAgeDays || 60) + " days, ranked by recency, source and topic. Updated " + data.fetchedAt + ".", "muted note"));

    const grid = el("div", undefined, "detail-grid");
    grid.append(left, right);
    box.append(grid); // v16: no buy/sell verdict - decisions come from the target allocation (Rebalance page)
}

function renderNewsViews() {
    if (currentView === "news") { renderNewsFeed(); renderNewsGrid(); }
    else if (currentView === "news-detail") {
        if (!assets.some(a => a.ticker === currentArg)) { location.hash = "news"; return; } // asset deleted
        renderNewsDetail();
    }
}

$("news-refresh").addEventListener("click", () => { loadAllNews(true); loadMarketNews(true); });

// ---------- NEWS PAGE: verdict per holding, latest headlines, market headlines, ideas (advice.js decides, this block displays) ----------
const AD = MeridianAdvice;
const analysisState = new Map(); // ticker -> { at, data } : Scores-engine analysis of each holding (the server caches it too)
const ANALYSIS_TTL_MS = 30 * 60 * 1000;
const marketNews = { status: "idle", data: null, at: 0 };
const NEWS_HORIZONS = { short: "under 1 year", medium: "1 to 5 years", long: "over 5 years" };

async function loadHoldingAnalysis(asset, force) {
    const cur = analysisState.get(asset.ticker);
    if (!force && cur && Date.now() - cur.at < ANALYSIS_TTL_MS) return;
    const data = await fetchAnalysis({ symbol: yahooSymbol(asset), name: asset.name, kind: "" }, force);
    analysisState.set(asset.ticker, { at: Date.now(), data });
    renderNewsViews();
}

async function loadMarketNews(force) {
    if (marketNews.status === "loading" || (!force && marketNews.data && Date.now() - marketNews.at < NEWS_TTL_MS)) return;
    marketNews.status = "loading";
    renderMarketNews();
    try {
        const response = await fetch("/api/headlines" + (force ? "?fresh=1" : ""));
        if (!response.ok) throw new Error("server error " + response.status);
        marketNews.data = await response.json();
        marketNews.status = "ok";
    } catch (error) {
        marketNews.status = "error";
    }
    marketNews.at = Date.now();
    renderMarketNews();
}

const horizonNow = () => { const s = $("news-horizon"); return s && NEWS_HORIZONS[s.value] ? s.value : "medium"; };

// Everything advice.js needs for one holding, taken from data already loaded in the app.
function adviceFor(asset) {
    const state = newsState.get(asset.ticker), data = state && state.data;
    const saved = analysisState.get(asset.ticker), fromRanking = reco.items[yahooSymbol(asset)];
    const analysis = [saved && saved.data, fromRanking].find(x => x && !x.error && x.horizons) || null;
    let score = null, rsi = null;
    if (analysis) {
        const b = AL.blend(analysis, horizonNow());
        if (b) score = Math.round(b.score);
        const r = analysis.performance && analysis.performance.rsi;
        if (Number.isFinite(r)) rsi = r;
    }
    const sum = summarize(assets), value = positionValue(asset);
    const ready = !!data && !!analysis; // wait for both sources before showing a verdict
    const result = AD.advise({
        score, analyst: data && data.analyst, news: data ? data.news : [], events: data && data.events,
        weight: value != null && sum.value > 0 ? value / sum.value : null, rsi
    });
    return { result, ready, loading: (state && state.status === "loading") || !saved, error: state && state.status === "error" };
}

function verdictChip(result) {
    const chip = el("span", result.action.label, "badge verdict verdict-" + result.action.key);
    if (result.points != null) chip.title = result.points + " / 100";
    return chip;
}
const CONF_TEXT = { good: "Good", fair: "Fair", low: "Low", none: "—" };

function renderNewsAdvice() {
    const box = $("news-advice");
    box.replaceChildren();
    if (!assets.length) return;
    const sum = summarize(assets);
    const rows = assets.map(a => {
        const ad = adviceFor(a), r = ad.result, state = newsState.get(a.ticker), news = state && state.data ? state.data.news : [];
        const link = el("a", a.name, "asset-link"); link.href = "#news/" + encodeURIComponent(a.ticker);
        const nameCell = el("span"); nameCell.append(link, " ", el("small", a.ticker, "muted"));
        const value = positionValue(a), pnl = positionPnl(a);
        const t = r.tone || { positive: 0, negative: 0 };
        const tone = state && state.data ? (r.tone && r.tone.count ? "▲ " + t.positive + "  ▼ " + t.negative : "—") : "…";
        const point = !ad.ready && ad.loading ? "Loading…" : (r.warnings[0] || r.reasons[0] || "");
        const cells = [
            nameCell,
            [value != null && sum.value > 0 ? Math.round(value / sum.value * 100) + " %" : "—", "num"],
            [pnl.ret == null ? "—" : signedPc(pnl.ret, 1), "num " + (pnl.ret == null ? "" : pnl.ret >= 0 ? "positive" : "negative")],
            [r.parts.find(p => p.key === "score") ? String(r.parts.find(p => p.key === "score").value) : (ad.loading ? "…" : "—"), "num"],
            [r.parts.find(p => p.key === "analyst") ? r.parts.find(p => p.key === "analyst").value + "" : (state && state.status === "ok" ? "—" : "…"), "num"],
            [tone, "num"],
            [!ad.ready && ad.loading && r.points == null ? el("span", "…", "muted") : verdictChip(r), ""],
            [CONF_TEXT[r.confidence] || "—", ""],
            [point, "news-point"]
        ];
        return cells;
    });
    box.append(alTable(["Holding", ["Weight", "num"], ["Gain/loss", "num"], ["Score", "num"], ["Analysts", "num"], ["Headlines (14 d)", "num"], "Verdict", "Confidence", "Main point"], rows));
    box.append(el("p", "Horizon used: " + NEWS_HORIZONS[horizonNow()] + ". Score and analysts are out of 100. Click a holding for the full reasoning. Not investment advice.", "muted note"));
}

// ----- the feed -----
function feedItems() {
    const seen = new Map();
    for (const a of assets) {
        const state = newsState.get(a.ticker);
        if (!state || !state.data) continue;
        for (const n of state.data.news || []) {
            const key = n.link || n.title;
            const holding = { ticker: a.ticker, name: a.name };
            if (seen.has(key)) seen.get(key).holdings.push(holding);
            else seen.set(key, Object.assign({}, n, { holdings: [holding] }));
        }
    }
    return [...seen.values()].sort((x, y) => Date.parse(y.published) - Date.parse(x.published));
}

function feedRow(item, withHoldings) {
    const li = el("li", undefined, "feed-row");
    const ageMs = Date.now() - Date.parse(item.published);
    const meta = el("span", undefined, "feed-meta");
    meta.append(el("b", ago(item.published)), ageMs < 3 * 3600000 ? el("em", "New", "new-pill") : document.createTextNode(""));
    meta.title = NEWS_DATE.format(new Date(item.published));
    const href = safeUrl(item.link);
    const title = href ? el("a", item.title) : el("span", item.title);
    if (href) { title.href = href; title.target = "_blank"; title.rel = "noopener noreferrer"; }
    const tags = el("span", undefined, "feed-tags");
    if (withHoldings) for (const h of item.holdings.slice(0, 3)) { const t = el("a", h.ticker, "chip chip-holding"); t.href = "#news/" + encodeURIComponent(h.ticker); tags.append(t); }
    if (item.topic && item.topic !== "General") tags.append(el("span", item.topic, "chip chip-" + item.topic.toLowerCase()));
    if (item.tone === "positive" || item.tone === "negative") { const t = el("span", item.tone === "positive" ? "▲ positive" : "▼ negative", "chip tone-" + item.tone); t.title = "Indicative: keyword reading of the title"; tags.append(t); }
    const body = el("span", undefined, "feed-body");
    body.append(title, el("span", item.publisher, "news-meta"));
    li.append(meta, body, tags);
    return li;
}

function renderNewsFeed() {
    const list = $("news-feed");
    const select = $("nf-holding"), keep = select.value;
    const wanted = ["", ...assets.map(a => a.ticker)];
    if ([...select.options].map(o => o.value).join("|") !== wanted.join("|")) {
        select.replaceChildren(new Option("All holdings", ""), ...assets.map(a => new Option(a.name, a.ticker)));
        select.value = wanted.includes(keep) ? keep : "";
    }
    const days = Number($("nf-period").value), topic = $("nf-topic").value, tone = $("nf-tone").value, holding = select.value;
    const items = feedItems().filter(n => (Date.now() - Date.parse(n.published)) / 86400000 <= days
        && (!topic || (n.topic || "General") === topic) && (!tone || n.tone === tone) && (!holding || n.holdings.some(h => h.ticker === holding)));
    list.replaceChildren();
    const loading = assets.some(a => { const s = newsState.get(a.ticker); return !s || s.status === "loading"; });
    $("news-feed-count").textContent = items.length + " headline(s)" + (loading ? " · loading…" : "");
    if (!items.length) list.append(el("li", loading ? "Loading headlines…" : (assets.length ? "No headline matches these filters. Try a longer period." : "Add a position to follow its news."), "muted"));
    items.slice(0, 80).forEach(n => list.append(feedRow(n, true)));
}

function renderMarketNews() {
    const list = $("news-market");
    list.replaceChildren();
    if (marketNews.status === "loading" && !marketNews.data) { list.append(el("li", "Loading…", "muted")); return; }
    if (marketNews.status === "error" && !marketNews.data) { list.append(el("li", "Cannot load the market headlines (the server could not reach the news sources).", "muted")); return; }
    const data = marketNews.data;
    if (!data) return;
    $("news-market-at").textContent = "Updated " + data.fetchedAt;
    if (!data.news.length) list.append(el("li", "No market headline found." + (data.errors.length ? " Some sources failed: " + data.errors.join(" | ") : ""), "muted"));
    data.news.slice(0, 15).forEach(n => list.append(feedRow(n, false)));
}

function renderNewsIdeas() {
    const box = $("news-ideas");
    box.replaceChildren();
    const owned = new Set(assets.flatMap(a => [yahooSymbol(a), a.ticker]));
    const rows = Object.values(reco.items).filter(i => i && !i.error && i.horizons && !owned.has(i.symbol) && !owned.has(String(i.symbol).replace(/\.PA$/, "")) && (!i.currency || i.currency === "EUR"))
        .map(i => ({ i, b: AL.blend(i, horizonNow()) })).filter(x => x.b && x.b.score >= 72).sort((x, y) => y.b.score - x.b.score).slice(0, 6);
    if (!Object.keys(reco.items).length) {
        const p = el("p", "The ranking is not loaded yet. Open ", "muted"); const l = el("a", "Scores"); l.href = "#reco"; p.append(l, " once to load it.");
        box.append(p); return;
    }
    if (!rows.length) { box.append(el("p", "No security outside your portfolio reaches a strong score (72 or more) on this horizon right now.", "muted")); return; }
    const link = (i) => { const a = el("a", i.name || i.symbol, "asset-link"); a.href = "#reco/" + encodeURIComponent(i.symbol); return a; };
    box.append(alTable(["Security", "Type", ["Score", "num"], "Signal", ["Price", "num"]],
        rows.map(({ i, b }) => [link(i), i.kind === "etf" ? "ETF" : "Stock", [String(Math.round(b.score)), "num"], el("span", AL.signalOf(b.score), "badge " + (SIGNAL_BADGE[AL.signalOf(b.score)] || "")), [i.price != null ? moneyFmt.format(i.price) : "—", "num"]])));
    box.append(el("p", "To decide how much to buy, use Capital Allocation. A high score is not a guarantee.", "muted note"));
}

// ----- the verdict box on a holding's page -----
function adviceDetail(asset) {
    const ad = adviceFor(asset), r = ad.result;
    const panel = el("div", undefined, "panel advice-panel");
    const head = el("div", undefined, "topbar compact");
    const title = el("div"); title.append(el("h2", "What to do (horizon: " + NEWS_HORIZONS[horizonNow()] + ")"));
    head.append(title, ad.loading && !r.parts.length ? el("span", "Loading…", "muted") : verdictChip(r));
    panel.append(head);
    if (r.points != null) {
        panel.append(el("p", r.points + " / 100 · confidence: " + CONF_TEXT[r.confidence].toLowerCase(), "advice-points"));
        const parts = el("div", undefined, "advice-parts");
        for (const p of r.parts) {
            const row = el("div", undefined, "advice-part");
            const bar = el("span", undefined, "bar"), fill = el("b"); fill.style.width = p.value + "%"; bar.append(fill);
            row.append(el("span", p.label + " (" + Math.round(p.share * 100) + " %)"), bar, el("span", String(p.value), "num"));
            parts.append(row);
        }
        panel.append(parts);
    }
    const ul = el("ul", undefined, "advice-list");
    r.reasons.forEach(t => ul.append(el("li", t)));
    panel.append(ul);
    if (r.warnings.length) {
        const w = el("ul", undefined, "advice-list advice-warn");
        r.warnings.forEach(t => w.append(el("li", t)));
        panel.append(el("h3", "Points of attention", "sc-sub"), w);
    }
    panel.append(el("p", "Decision aid based on the Scores engine, the analyst consensus and a keyword reading of headline titles. It does not know your tax situation or goals, and the scores have no proven power to predict prices. Not investment advice.", "muted note"));
    return panel;
}

if ($("news-horizon")) $("news-horizon").addEventListener("change", () => { renderNewsViews(); });
for (const id of ["nf-holding", "nf-period", "nf-topic", "nf-tone"]) $(id).addEventListener("change", renderNewsFeed);


// ---------- RECOMMENDATIONS (server.py: ranking, target price, score 0-100) ----------
const RECO_KEY = "financeTerminal.reco2"; // v2: scores by investment horizon
const RECO_TTL_MS = 30 * 60 * 1000; // the ranking is reloaded at most every 30 minutes
let reco = (() => { const saved = readJson(RECO_KEY); return saved && saved.items ? saved : { at: 0, items: {} }; })();
let recoBusy = false;

const decFmt = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 });
const n2 = v => (v == null ? null : decFmt.format(v));
const pct0 = ratio => (ratio == null ? "—" : Math.round(ratio * 100) + " %");
const eurPrice = v => (v == null ? "—" : moneyFmt.format(v));
const bigMoney = v => (v == null ? null : new Intl.NumberFormat("fr-FR", { notation: "compact", style: "currency", currency: "EUR" }).format(v));
const RECO_NOTE = "Not investment advice.";

// Investment horizons: the server scores every security three times, with different evidence for each.
const HORIZONS = [
    { key: "short", label: "Short term", span: "a few days to 3 months" },
    { key: "medium", label: "Medium term", span: "3 months to 1 year" },
    { key: "long", label: "Long term", span: "more than 1 year" }
];
const SIGNAL_BADGE = { Buy: "ok", Accumulate: "ok", Wait: "stale", Avoid: "neg", "Not enough data": "none" };
const hzInfo = key => HORIZONS.find(h => h.key === key);
const selectedHorizon = () => $("reco-horizon").value;
const hzData = (i, key) => (i.error ? null : key === "best" ? i.best : i.horizons && i.horizons[key]) || null;
// Score usable for ranking: needs at least half of the factors, otherwise null (sorted last).
const hzScore = (i, key) => { const h = hzData(i, key); return h && h.score != null && h.coverage >= 0.5 ? h.score : null; };
function hzBadge(key) {
    const info = hzInfo(key), badge = el("span", info.label, "badge hz hz-" + key);
    badge.title = info.label + ": " + info.span;
    return badge;
}

async function fetchAnalysis(entry, fresh) {
    try {
        const response = await fetch("/api/analysis?symbol=" + encodeURIComponent(entry.symbol) + "&name=" + encodeURIComponent(entry.name || "") + "&kind=" + encodeURIComponent(entry.kind || "") + (fresh ? "&fresh=1" : ""));
        return await response.json();
    } catch (error) {
        return { symbol: entry.symbol, name: entry.name, error: "request failed" };
    }
}

async function loadReco(force) {
    if (recoBusy || (!force && Date.now() - reco.at < RECO_TTL_MS)) return;
    recoBusy = true;
    $("reco-refresh").disabled = true;
    const progress = $("reco-progress");
    try {
        const response = await fetch("/api/universe");
        const universe = await response.json();
        if (!response.ok || !Array.isArray(universe)) throw new Error(universe.error || "universe");
        const queue = [...universe];
        let done = 0, failed = 0, firstError = "";
        progress.textContent = "Loading 0/" + universe.length + "…";
        const worker = async () => {
            while (queue.length) {
                const entry = queue.shift();
                const result = await fetchAnalysis(entry, force);
                const old = reco.items[entry.symbol];
                if (result.error && old && !old.error && old.horizons) {
                    // Yahoo did not answer: keep the last good analysis instead of replacing it with an error.
                    reco.items[entry.symbol] = Object.assign({}, old, { stale: true, staleReason: result.error });
                } else reco.items[entry.symbol] = result;
                if (result.error) { failed++; firstError = firstError || result.error; }
                progress.textContent = "Loading " + (++done) + "/" + universe.length + "…";
                if (currentView === "reco") renderReco();
            }
        };
        await Promise.all(Array.from({ length: 6 }, worker)); // server.py caps Yahoo at 4 requests at a time and answers cached analyses instantly
        const keep = new Set(universe.map(u => u.symbol));
        for (const key of Object.keys(reco.items)) if (!keep.has(key)) delete reco.items[key];
        // The 30-minute cache only starts when most of the answers are good: a failed run must be retried.
        if (failed <= universe.length * 0.2) reco.at = Date.now();
        save(RECO_KEY, reco);
        const stale = Object.values(reco.items).filter(i => i.stale && !i.error).length;
        progress.textContent = "Updated " + new Date().toLocaleString("fr-FR") + " · " + (universe.length - failed) + "/" + universe.length + " securities analysed"
            + (stale ? " · " + stale + " from saved data (Yahoo did not answer)" : "")
            + (failed ? " · " + failed + " without data (" + firstError + "). Yahoo may be limiting requests: wait a few minutes and press Refresh again." : ".");
    } catch (error) {
        progress.textContent = "Cannot load the ranking (" + (error && error.message ? error.message : "no answer") + "). Run “python server.py” and open http://localhost:8000";
    }
    recoBusy = false;
    $("reco-refresh").disabled = false;
    if (currentView === "reco") renderReco();
}

// Best score first on the chosen horizon; securities without enough data go last.
const recoOrder = key => (a, b) => cmpValues(hzScore(a, key), hzScore(b, key), -1);

function cmpValues(x, y, dir) {
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(y) : x - y) * dir;
}

// Click a column header to sort a table; click again to reverse.
const sortState = { reco: null, market: { key: "changePct", dir: -1 } };
function markSort(tableName) {
    const st = sortState[tableName];
    document.querySelectorAll('table[data-table="' + tableName + '"] th[data-sort]').forEach(th => {
        if (st && th.dataset.sort === st.key) th.setAttribute("aria-sort", st.dir > 0 ? "ascending" : "descending");
        else th.removeAttribute("aria-sort");
    });
}
document.querySelectorAll("th[data-sort]").forEach(th => {
    th.tabIndex = 0;
    const apply = () => {
        const name = th.closest("table").dataset.table, st = sortState[name];
        sortState[name] = st && st.key === th.dataset.sort
            ? { key: st.key, dir: -st.dir }
            : { key: th.dataset.sort, dir: ["name", "kind"].includes(th.dataset.sort) ? 1 : -1 };
        if (name === "reco") renderReco(); else renderMarket();
    };
    th.addEventListener("click", apply);
    th.addEventListener("keydown", event => { if (event.key === "Enter") apply(); });
});

// Small trend line used in tables.
function sparkline(values) {
    const up = values && values.length > 1 && values[values.length - 1] >= values[0];
    const svg = svgEl("svg", { viewBox: "0 0 80 24", class: "spark " + (up ? "up" : "down"), role: "img", "aria-label": "Price trend" });
    if (!values || values.length < 2) return svg;
    const min = Math.min(...values), span = Math.max(...values) - min || 1;
    const points = values.map((v, k) => (k / (values.length - 1) * 78 + 1).toFixed(1) + "," + (22 - (v - min) / span * 20).toFixed(1));
    svg.append(svgEl("polyline", { points: points.join(" ") }));
    return svg;
}

// Position of the price between its 52-week low and high.
function rangeBar(price, low, high) {
    const wrap = el("span", undefined, "rng");
    if (low == null || high == null || !(high > low)) return wrap;
    const mark = el("i");
    mark.style.left = Math.max(0, Math.min(1, (price - low) / (high - low))) * 100 + "%";
    wrap.title = "52 weeks: " + eurPrice(low) + " – " + eurPrice(high);
    wrap.append(mark);
    return wrap;
}

const RECO_VALUE = {
    name: i => i.name, kind: i => i.kind, price: i => i.price, targetMean: i => i.targetMean, upside: i => i.upside,
    probability: i => i.probability, confidence: i => i.confidence && i.confidence.score, risk: i => i.risk && i.risk.vol,
    best: i => hzScore(i, "best"), signal: i => hzScore(i, selectedHorizon()),
    short: i => hzScore(i, "short"), medium: i => hzScore(i, "medium"), long: i => hzScore(i, "long"),
    consensus: i => i.analyst && i.analyst.score
};
const LEVEL_BADGE = { High: "ok", Medium: "stale", Low: "none" };
const RISK_BADGE = { Low: "ok", Medium: "stale", High: "neg" };

// Plain-language reading of an analysis, for readers who know only the basics.
function plainSummary(i) {
    const lines = [], a = i.analyst, f = i.fundamentals || {}, p = i.performance || {};
    if (i.price != null) lines.push("Current price: " + eurPrice(i.price) + (i.asOf ? ", measured on " + fmtDateTime(i.asOf) + " (Paris time, delayed about 15 minutes when the market is open)" : "") + ".");
    if (i.best && hzScore(i, "best") != null) {
        const info = hzInfo(i.best.key);
        lines.push("Best fit: " + info.label.toLowerCase() + " (" + info.span + "), score " + i.best.score + "/100, signal: " + i.best.signal.toLowerCase() + ". "
            + HORIZONS.map(h => h.label + ": " + i.horizons[h.key].signal.toLowerCase()).join(" · ") + ".");
    }
    if (i.stale) lines.push("These figures are from the last saved analysis (" + i.fetchedAt + "): Yahoo Finance did not answer just now.");
    if (a && a.total) lines.push(Math.round((a.counts.strongBuy + a.counts.buy) / a.total * 100) + " % of the " + a.total + " analysts who follow it recommend buying (consensus: " + a.label.toLowerCase() + ").");
    if (i.targetMean != null) lines.push("Their average target price is " + eurPrice(i.targetMean) + ", about " + Math.abs(Math.round(i.upside * 100)) + " % " + (i.upside >= 0 ? "above" : "below") + " today's price.");
    const pe = f.forwardPE || f.trailingPE;
    if (i.valuation && pe) lines.push("The price is " + n2(pe) + " times the yearly profit per share (P/E): " + ({ Cheap: "relatively cheap", Fair: "fairly priced", Expensive: "relatively expensive" })[i.valuation] + " by a general rule of thumb (it varies by sector).");
    if (i.risk) lines.push("Over the past year its price swung about " + Math.round(i.risk.vol * 100) + " % up or down: " + i.risk.level.toLowerCase() + " risk. Its worst fall from a peak was " + Math.round(-p.maxDrawdown * 100) + " %.");
    if (p.ret6m != null) lines.push("The price is " + (p.ret6m >= 0 ? "up " : "down ") + Math.abs(Math.round(p.ret6m * 100)) + " % over six months.");
    if (i.kind === "etf") lines.push("This is an ETF: a basket of many companies, which spreads risk. ETFs have no analyst targets or P/E, so the score relies only on trend and risk and is less complete.");
    if (i.confidence) lines.push("Confidence in this analysis: " + i.confidence.level.toLowerCase() + " (" + i.confidence.score + "/100). " + ({ High: "Plenty of consistent data supports it.", Medium: "Some data is missing or analysts disagree.", Low: "There is little data: treat it with caution." })[i.confidence.level]);
    return lines;
}

// Short reading of what drives a horizon score: its strongest and weakest factors.
function whyText(i, key) {
    const list = (i.horizons[key].components || []).filter(c => c.weight >= 8);
    const strong = [...list].sort((a, b) => b.score - a.score).filter(c => c.score >= 60).slice(0, 2).map(c => c.name.toLowerCase());
    const weak = [...list].sort((a, b) => a.score - b.score).filter(c => c.score < 40).slice(0, 1).map(c => c.name.toLowerCase());
    return (strong.length ? "Strong: " + strong.join(", ") + ". " : "") + (weak.length ? "Weak: " + weak.join(", ") + "." : "");
}

function pickCard(i, key, rank) {
    const h = i.horizons[key];
    const card = el("div", undefined, "pick");
    const head = el("div", undefined, "pick-head");
    const link = el("a", i.name, "asset-link");
    link.href = "#reco/" + encodeURIComponent(i.symbol);
    head.append(el("span", "#" + rank, "rank"), link, el("span", String(h.score), "score-pill " + scoreTone(h.score)));
    const badges = el("div", undefined, "pick-badges");
    badges.append(hzBadge(key), el("span", h.signal, "badge " + SIGNAL_BADGE[h.signal]), el("span", i.kind === "etf" ? "ETF" : "Stock", "badge none"));
    card.append(head, badges, factList([
        ["Price", eurPrice(i.price)],
        ["Analyst target", i.targetMean != null ? eurPrice(i.targetMean) + " (" + pct(i.upside) + ")" : null],
        ["Confidence", i.confidence.level], ["Risk", i.risk.level]
    ]));
    const why = whyText(i, key);
    if (why) card.append(el("p", why, "muted note"));
    if (i.asOf) card.append(el("p", "Quote measured " + fmtDateTime(i.asOf) + " (Paris, delayed ≈15 min during market hours)", "muted note"));
    if (i.stale) card.append(el("p", "Saved data from " + i.fetchedAt, "muted note"));
    return card;
}

function renderTopPicks(all, sel, kind) {
    const box = $("reco-top");
    box.replaceChildren();
    const ok = all.filter(i => !i.error && i.horizons && (kind === "all" || i.kind === kind));
    const groups = sel === "best" ? HORIZONS : HORIZONS.filter(h => h.key === sel);
    for (const hz of groups) {
        const list = ok.filter(i => hzScore(i, hz.key) != null && ["Buy", "Accumulate"].includes(i.horizons[hz.key].signal))
            .sort(recoOrder(hz.key)).slice(0, sel === "best" ? 3 : 6);
        const group = el("div", undefined, "pick-group");
        group.append(el("h3", "Best for " + hz.label.toLowerCase() + " · " + hz.span));
        if (list.length) {
            const cards = el("div", undefined, "picks");
            list.forEach((i, k) => cards.append(pickCard(i, hz.key, k + 1)));
            group.append(cards);
        } else group.append(el("p", recoBusy ? "Analysing…" : ok.length ? "No clear buy signal on this horizon right now: waiting is also a position." : "No data yet.", "muted note"));
        box.append(group);
    }
}

function scorePill(i, key) {
    const h = hzData(i, key), score = hzScore(i, key);
    const pill = el("span", score == null ? "—" : String(score), "score-pill " + (score == null ? "none" : scoreTone(score)));
    if (h) pill.title = HORIZONS.find(x => x.key === (key === "best" ? i.best.key : key)).label + ": " + h.signal;
    return pill;
}

function renderReco() {
    const body = $("reco-body");
    body.replaceChildren();
    const kind = $("reco-kind").value, sel = selectedHorizon();
    const all = Object.values(reco.items).filter(i => i && (i.error || i.horizons));
    renderTopPicks(all, sel, kind);
    const st = sortState.reco;
    const items = all.filter(i => kind === "all" || i.kind === kind || (i.error && kind === "all"))
        .sort((a, b) => (st ? cmpValues(RECO_VALUE[st.key](a), RECO_VALUE[st.key](b), st.dir) : recoOrder(sel)(a, b)));
    $("reco-empty").hidden = items.length > 0 || recoBusy;
    let rank = 0;
    for (const i of items) {
        const row = el("tr");
        const nameCell = el("td", undefined, "name");
        const link = el("a", i.name, "asset-link");
        link.href = "#reco/" + encodeURIComponent(i.symbol);
        nameCell.append(link, el("small", " " + i.symbol, "muted"));
        if (i.stale && !i.error) { const note = el("small", " · saved", "muted"); note.title = "Yahoo did not answer: last saved analysis (" + i.fetchedAt + "). " + (i.staleReason || ""); nameCell.append(note); }
        if (i.error) {
            const msg = el("td", "No data: " + i.error, "muted");
            msg.colSpan = 14;
            row.append(el("td", "—"), nameCell, msg);
        } else {
            const limited = hzScore(i, sel) == null;
            const conf = el("span", i.confidence.level, "badge " + LEVEL_BADGE[i.confidence.level]);
            conf.title = i.confidence.reasons.map(r => (r.ok ? "✓ " : "! ") + r.text).join("\n");
            const trend = el("td");
            trend.append(sparkline((i.series || []).map(p => p[1])));
            const bestCell = el("td"), signalCell = el("td"), confCell = el("td"), riskCell = el("td");
            if (hzScore(i, "best") != null) bestCell.append(hzBadge(i.best.key)); else bestCell.textContent = "—";
            const shown = hzData(i, sel);
            signalCell.append(el("span", shown.signal, "badge " + SIGNAL_BADGE[shown.signal]));
            confCell.append(conf);
            riskCell.append(el("span", i.risk.level, "badge " + RISK_BADGE[i.risk.level]));
            const priceCell = el("td", eurPrice(i.price), "num");
            if (i.asOf) priceCell.title = "Measured " + fmtDateTime(i.asOf) + " (Paris time) · Yahoo quote, delayed ≈15 min during market hours";
            const scoreCells = HORIZONS.map(hz => { const c = el("td", undefined, "num"); c.append(scorePill(i, hz.key)); return c; });
            row.append(el("td", st ? String(items.indexOf(i) + 1) : limited ? "—" : String(++rank), "num"), nameCell,
                el("td", i.kind === "etf" ? "ETF" : "Stock"), bestCell, signalCell, priceCell, el("td", eurPrice(i.targetMean), "num"),
                el("td", pct(i.upside), "num " + signClass(i.upside)), el("td", pct0(i.probability), "num"),
                confCell, riskCell, ...scoreCells, trend, el("td", i.analyst ? i.analyst.label : "—"));
        }
        body.append(row);
    }
    markSort("reco");
}

function factList(rows) {
    const dl = el("dl", undefined, "facts");
    for (const [label, value] of rows) if (value != null && value !== "—") dl.append(el("dt", label), el("dd", value));
    return dl;
}

function targetBar(i) {
    const marks = [[i.targetLow, "Low", "end"], [i.price, "Today", "now"], [i.targetMean, "Average target", "mean"], [i.targetHigh, "High", "end"]].filter(m => m[0] != null);
    const lo = Math.min(...marks.map(m => m[0])) * 0.97, hi = Math.max(...marks.map(m => m[0])) * 1.03;
    const at = v => (v - lo) / (hi - lo) * 100;
    const track = el("div", undefined, "tbar");
    if (i.targetLow != null && i.targetHigh != null) {
        const range = el("span", undefined, "tbar-range");
        range.style.left = at(i.targetLow) + "%";
        range.style.width = at(i.targetHigh) - at(i.targetLow) + "%";
        track.append(range);
    }
    for (const [value, label, tone] of marks) {
        const mark = el("i", undefined, "tmark " + tone);
        mark.style.left = at(value) + "%";
        mark.title = label + ": " + eurPrice(value);
        track.append(mark);
    }
    const legend = el("p", marks.map(m => m[1] + " " + eurPrice(m[0])).join(" · "), "muted note");
    const wrap = el("div");
    wrap.append(track, legend);
    return wrap;
}

const GLOSSARY = [
    ["Investment horizon", "How long you plan to hold: short term (a few days to 3 months), medium term (3 months to 1 year), long term (more than 1 year). The same security can be a good buy on one horizon and a poor one on another."],
    ["Signal", "Buy (score 72+), Accumulate (58–71: buy gradually), Wait (45–57) or Avoid (below 45) for one horizon. It summarises the score and is not advice."],
    ["Score (0–100)", "A grade built from different evidence for each horizon: trend and momentum (short), analyst targets and growth (medium), quality, dividend and stability (long). Higher is better on paper. It is not a promise."],
    ["RSI", "Relative Strength Index, from 0 to 100. Between 45 and 65 the move is healthy; above 70 the price may be stretched, below 30 it is oversold."],
    ["MACD", "A momentum indicator comparing two moving averages. Positive means upward momentum is building."],
    ["Analyst consensus", "The average opinion of the banks and brokers that follow the company: buy, hold or sell."],
    ["Target price", "The price analysts expect the share to reach in about 12 months. It is an opinion and is often wrong."],
    ["Upside", "How far the target price is above (or below) today's price."],
    ["Model probability", "A statistical estimate of the chance that the price ends above the target in 12 months, based on how much the price moved last year. It is not a forecast."],
    ["Confidence", "How much reliable data backs this analysis (number of analysts, whether they agree, data available, price history). It is not confidence that the price will rise."],
    ["Risk / volatility", "How strongly the price swings over a year. 20 % means it typically moves about 20 % up or down."],
    ["Drawdown", "The biggest fall from a peak to a low during the last year."],
    ["P/E", "Price divided by yearly profit per share. A low P/E can mean cheap, or that the market expects problems."],
    ["ETF", "A fund that holds many shares at once and trades like a share. It spreads risk and usually has low fees."]
];

function componentsTable(components) {
    const table = el("table");
    const head = el("tr");
    ["Factor", "Score", "Weight", "Basis"].forEach(t => head.append(el("th", t)));
    table.append(head);
    const totalWeight = components.reduce((sum, c) => sum + c.weight, 0) || 1;
    for (const c of components) {
        const row = el("tr");
        const cell = el("td", undefined, "cbar-cell");
        const bar = el("span", undefined, "cbar " + scoreTone(c.score));
        const fill = el("b");
        fill.style.width = c.score + "%";
        bar.append(fill);
        cell.append(bar, el("span", String(Math.round(c.score))));
        row.append(el("td", c.name), cell, el("td", Math.round(c.weight / totalWeight * 100) + " %", "num"), el("td", c.detail, "muted"));
        table.append(row);
    }
    const wrap = el("div", undefined, "table-wrap");
    wrap.append(table);
    return wrap;
}

function horizonPanel(i) {
    const panel = el("div", undefined, "panel");
    panel.append(el("h2", "Recommendation by investment horizon"));
    const grid = el("div", undefined, "hz-grid");
    for (const hz of HORIZONS) {
        const h = i.horizons[hz.key];
        const card = el("div", undefined, "hz-card" + (i.best && i.best.key === hz.key && hzScore(i, "best") != null ? " best" : ""));
        const head = el("div", undefined, "pick-badges");
        head.append(hzBadge(hz.key), el("span", h.signal, "badge " + SIGNAL_BADGE[h.signal]));
        const big = el("p", h.score == null ? "—" : String(h.score), "score-big " + (h.score == null ? "" : scoreTone(h.score)));
        big.append(el("small", " / 100 · data " + Math.round(h.coverage * 100) + " %"));
        card.append(head, el("p", "Holding period: " + hz.span, "muted note"), big, componentsTable(h.components));
        grid.append(card);
    }
    panel.append(grid, el("p", "Each horizon weighs different evidence: short term looks at price trend, momentum, RSI and MACD; medium term at analyst targets, growth, valuation and trend; long term at quality, valuation, dividend and stability. The outlined card is the horizon where this security scores highest. " + RECO_NOTE, "muted note"));
    return panel;
}

function renderRecoDetail() {
    const box = $("reco-detail-body");
    box.replaceChildren();
    const i = reco.items[currentArg];
    if (!i) { box.append(el("p", "Loading analysis…", "muted")); return; }
    if (i.error) { box.append(el("p", "No data for " + i.symbol + ": " + i.error, "muted")); return; }

    const words = el("div", undefined, "panel");
    const list = el("ul", undefined, "plain-list");
    plainSummary(i).forEach(line => list.append(el("li", line)));
    words.append(el("h2", "In plain words"), list, el("p", RECO_NOTE + " This summary is generated from the figures below.", "muted note"));
    box.append(words);
    box.append(horizonPanel(i));

    const left = el("div", undefined, "panel");
    left.append(el("h2", "Best-horizon score" + (i.best ? " · " + hzInfo(i.best.key).label.toLowerCase() : "")));
    const big = el("p", String(i.score), "score-big " + scoreTone(i.score));
    big.append(el("small", " / 100 · data coverage " + Math.round(i.coverage * 100) + " %"));
    const gauge = el("div", undefined, "gauge");
    const marker = el("i");
    marker.style.left = i.score + "%";
    gauge.append(marker);
    left.append(big, gauge);
    left.append(el("p", "The breakdown of each horizon is shown in the panel above. Factors without data (for example analysts or P/E for ETFs) are left out and the other weights are rescaled, so a low coverage makes the score less reliable. " + RECO_NOTE, "muted note"));

    const conf = el("div", undefined, "panel");
    const confBig = el("p", String(i.confidence.score), "score-big " + scoreTone(i.confidence.score));
    confBig.append(el("small", " / 100 · " + i.confidence.level + " confidence in this analysis"));
    const reasons = el("ul", undefined, "reasons");
    i.confidence.reasons.forEach(r => reasons.append(el("li", (r.ok ? "✓ " : "! ") + r.text, r.ok ? "ok" : "warn")));
    conf.append(el("h2", "Confidence"), confBig, reasons, el("p", "Confidence measures how solid the data behind the score is. It does not say the price will rise.", "muted note"));

    const price = el("div", undefined, "panel");
    price.append(el("h2", "Price and forecast"));
    // Current price with the exact measurement time: the quote must never look real-time.
    const measured = el("p", undefined, "measured-note");
    measured.append("Current price: ", el("strong", eurPrice(i.price) + (i.currency && i.currency !== "EUR" ? " " + i.currency : "")));
    if (i.asOf) measured.append(el("span", " · measured " + fmtDateTime(i.asOf) + " (Paris time)"));
    price.append(measured, el("p", "Yahoo quote, delayed about 15 minutes when the market is open — this is not a real-time price. Analysis loaded " + (i.fetchedAt || "?") + " (server time).", "muted note"));
    price.append(factList([
        ["Current price" + (i.asOf ? " (as of " + fmtDateTime(i.asOf) + ", Paris)" : ""), eurPrice(i.price)],
        ["Analyst mean target (about 12 months)", i.targetMean != null ? eurPrice(i.targetMean) : null],
        ["Upside to mean target", i.upside != null ? pct(i.upside) : null],
        ["Model probability of finishing above target in 12 months", i.probability != null ? pct0(i.probability) : null],
        ["Sector", i.sector], ["Industry", i.industry]
    ]));
    if (i.targetMean == null) price.append(el("p", "No analyst target price is published for this security, so no forecast or probability can be shown.", "muted note"));
    else price.append(targetBar(i), el("p", "The forecast is the average of the analysts' targets, not a guarantee. The probability comes from a statistical model (random walk, no drift, last year's volatility): an estimate, not a prediction. " + RECO_NOTE, "muted note"));

    const chart = el("div", undefined, "panel");
    chart.append(el("h2", "Price over the last year"));
    const points = (i.series || []).map(p => ({ x: p[0], y: Math.round(p[1] * 100) }));
    if (points.length > 1) {
        const svg = lineChart(points);
        svg.setAttribute("aria-label", "Price of " + i.name + " over the last year");
        chart.append(svg);
    }
    const p = i.performance;
    chart.append(el("p", "52-week range", "muted note"), rangeBar(i.price, p.low52, p.high52));

    const consensus = el("div", undefined, "panel");
    consensus.append(el("h2", "Analyst consensus"));
    if (i.analyst) consensus.append(el("p", i.analyst.score + " / 100 · " + i.analyst.label + " · " + i.analyst.total + " ratings", "muted"), ratingsBlock(i.analyst));
    else consensus.append(el("p", "No analyst consensus available (ETFs and some listings are not covered).", "muted"));

    const f = i.fundamentals;
    const ratios = el("div", undefined, "panel");
    ratios.append(el("h2", "Fundamentals"), factList([
        ["Forward P/E", n2(f.forwardPE)], ["Trailing P/E", n2(f.trailingPE)], ["PEG ratio", n2(f.pegRatio)], ["Price / book", n2(f.priceToBook)],
        ["Dividend yield", f.dividendYield != null ? pct(f.dividendYield) : null], ["Market cap", bigMoney(f.marketCap)],
        ["Revenue growth", f.revenueGrowth != null ? pct(f.revenueGrowth) : null], ["Earnings growth", f.earningsGrowth != null ? pct(f.earningsGrowth) : null],
        ["Profit margin", f.profitMargins != null ? pct(f.profitMargins) : null], ["Return on equity", f.returnOnEquity != null ? pct(f.returnOnEquity) : null],
        ["Debt / equity", n2(f.debtToEquity)], ["Beta", n2(f.beta)]
    ]));
    const perf = el("div", undefined, "panel");
    perf.append(el("h2", "Price performance and risk"), factList([
        ["6-month return", pct(p.ret6m)], ["1-year return", pct(p.ret1y)], ["Annualized volatility", pct0(p.vol)],
        ["Worst drawdown (1 year)", pct(p.maxDrawdown)], ["52-week high", eurPrice(p.high52)], ["52-week low", eurPrice(p.low52)]
    ]), el("p", "Sources: Yahoo Finance (prices delayed about 15 minutes, aggregated analyst ratings and targets, fundamentals), updated " + i.fetchedAt + ". " + (i.priceSource && !/^Yahoo/.test(i.priceSource) ? "Prices and history for this security come from " + i.priceSource + " because Yahoo did not answer: no intraday time is available. " : "") + (i.errors.length ? "Some data failed: " + i.errors.join(" | ") : ""), "muted note"));

    const stack = el("div", undefined, "stack");
    stack.append(price, chart, consensus, ratios, perf);
    const leftStack = el("div", undefined, "stack");
    leftStack.append(left, conf);
    const grid = el("div", undefined, "detail-grid");
    grid.append(leftStack, stack);
    box.append(grid);

    const gloss = el("details", undefined, "panel gloss");
    gloss.append(el("summary", "What do these words mean?"));
    const dl = el("dl", undefined, "facts");
    GLOSSARY.forEach(([term, text]) => dl.append(el("dt", term), el("dd", text)));
    gloss.append(dl);
    box.append(gloss);
}

async function loadOneReco(symbol, fresh) {
    const entry = { symbol, name: "" };
    reco.items[symbol] = await fetchAnalysis(entry, fresh);
    if (currentView === "reco-detail" && currentArg === symbol) renderRecoDetail();
}

$("reco-refresh").addEventListener("click", () => loadReco(true));
$("reco-kind").addEventListener("change", renderReco);
$("reco-horizon").addEventListener("change", renderReco);

// ---------- MARKET (server.py /api/market: every security of universe.json) ----------
const MARKET_KEY = "financeTerminal.market";
let market = (() => { const saved = readJson(MARKET_KEY); return saved && Array.isArray(saved.rows) ? saved : { at: 0, rows: [], errors: {} }; })();
let marketKind = "stock";
let marketBusy = false;
const volumeFmt = new Intl.NumberFormat("fr-FR", { notation: "compact" });

async function loadMarket(force) {
    if (marketBusy) return;
    if (!force && market.rows.length && Date.now() - market.at < 5 * 60 * 1000) return;
    marketBusy = true;
    $("market-progress").textContent = "Loading prices…";
    try {
        const response = await fetch("/api/market" + (force ? "?fresh=1" : ""));
        const data = await response.json();
        if (!response.ok || !Array.isArray(data.rows)) throw new Error(data.error || "market");
        const previous = Object.fromEntries(market.rows.map(r => [r.symbol, r.price]));
        market = {
            at: Date.now(), fetchedAt: data.fetchedAt, errors: data.errors || {},
            rows: data.rows.map(r => ({
                ...r,
                sinceRefresh: previous[r.symbol] > 0 ? r.price / previous[r.symbol] - 1 : null, // vs your previous refresh
                rangePos: r.high52 > r.low52 ? (r.price - r.low52) / (r.high52 - r.low52) : null
            }))
        };
        save(MARKET_KEY, market);
    } catch (error) {
        $("market-progress").textContent = "Cannot load the market. Run “python server.py” and open http://localhost:8000";
        marketBusy = false;
        return;
    }
    marketBusy = false;
    renderMarket();
}

function statCard(label, value, tone) {
    const card = el("div", undefined, "stat");
    card.append(el("p", label, "muted"), el("p", value, "stat-value " + (tone || "")));
    return card;
}

function renderMarket() {
    const body = $("market-body");
    body.replaceChildren();
    document.querySelectorAll("[data-mk]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.mk === marketKind)));
    const st = sortState.market;
    const rows = market.rows.filter(r => r.kind === marketKind).sort((a, b) => cmpValues(a[st.key], b[st.key], st.dir));

    const stats = $("market-stats");
    stats.replaceChildren();
    if (rows.length) {
        const byDay = [...rows].sort((a, b) => b.changePct - a.changePct);
        const average = rows.reduce((s, r) => s + r.changePct, 0) / rows.length;
        stats.append(
            statCard("Rising / falling", rows.filter(r => r.changePct > 0).length + " / " + rows.filter(r => r.changePct < 0).length),
            statCard("Average change", pct(average), signClass(average)),
            statCard("Best of the day", byDay[0].name + " " + pct(byDay[0].changePct), "positive"),
            statCard("Worst of the day", byDay[byDay.length - 1].name + " " + pct(byDay[byDay.length - 1].changePct), "negative"));
    }

    for (const r of rows) {
        const row = el("tr");
        const nameCell = el("td", undefined, "name");
        const link = el("a", r.name, "asset-link");
        link.href = "#reco/" + encodeURIComponent(r.symbol);
        nameCell.append(link, el("small", " " + r.symbol, "muted"));
        const rangeCell = el("td");
        rangeCell.append(rangeBar(r.price, r.low52, r.high52));
        const trend = el("td");
        trend.append(sparkline(r.spark));
        row.append(nameCell, el("td", eurPrice(r.price), "num"),
            el("td", pct(r.changePct), "num " + signClass(r.changePct)),
            el("td", pct(r.sinceRefresh), "num " + signClass(r.sinceRefresh)),
            el("td", pct(r.ret1m), "num " + signClass(r.ret1m)), el("td", pct(r.ret3m), "num " + signClass(r.ret3m)),
            rangeCell, el("td", r.volume ? volumeFmt.format(r.volume) : "—", "num"), trend);
        body.append(row);
    }
    $("market-empty").hidden = rows.length > 0 || marketBusy;
    const failed = Object.keys(market.errors || {});
    $("market-progress").textContent = market.fetchedAt
        ? "Updated " + market.fetchedAt + " · " + rows.length + " securities" + (failed.length ? " · no data for: " + failed.join(", ") : "")
        : "";
    markSort("market");
}

document.querySelectorAll("[data-mk]").forEach(b => b.addEventListener("click", () => { marketKind = b.dataset.mk; renderMarket(); }));

// ---------- TOP BAR: contextual refresh, auto-refresh, market clock ----------
const REFRESH_LABELS = { news: "Refresh news", "news-detail": "Refresh news", reco: "Refresh scores", "reco-detail": "Refresh analysis", market: "Refresh market data", score: "Load price history", strategy: "Load price history", rebalance: "Load price history", backtest: "Load price history" };
function refreshLabel() { return REFRESH_LABELS[currentView] || "Refresh prices"; }

function refreshCurrent() {
    if (currentView === "news-detail") { const asset = assets.find(a => a.ticker === currentArg); return asset && loadNews(asset, true); }
    if (currentView === "reco-detail") return loadOneReco(currentArg, true);
    if (currentView === "news") return Promise.all([loadAllNews(true), loadMarketNews(true)]);
    if (currentView === "reco") return loadReco(true);
    if (currentView === "market") return loadMarket(true);
    if (currentView === "backtest" || currentView === "strategy" || currentView === "rebalance" || currentView === "score") return loadBtHistory(false);
    return refreshPrices();
}

async function runRefresh() {
    const button = $("refresh-button");
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Updating…";
    try { await refreshCurrent(); } finally {
        button.disabled = false;
        button.textContent = refreshLabel();
        $("last-update").textContent = "Updated " + new Date().toLocaleTimeString("fr-FR");
    }
}

document.addEventListener("keydown", event => {
    if (event.key.toLowerCase() === "r" && !event.ctrlKey && !event.metaKey && !event.altKey
        && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && !document.querySelector("dialog[open]")) runRefresh();
});

const AUTO_KEY = pk("financeTerminal.auto");
let autoTimer = null;
function setAuto(minutes) {
    clearInterval(autoTimer);
    autoTimer = minutes > 0 ? setInterval(() => {
        if (document.visibilityState === "visible" && ["summary", "portfolio", "operations", "evolution", "market"].includes(currentView)) runRefresh();
    }, minutes * 60000) : null;
}
try { $("auto-refresh").value = localStorage.getItem(AUTO_KEY) || "0"; } catch (error) { /* storage unavailable */ }
setAuto(Number($("auto-refresh").value));
$("auto-refresh").addEventListener("change", () => {
    try { localStorage.setItem(AUTO_KEY, $("auto-refresh").value); } catch (error) { /* storage unavailable */ }
    setAuto(Number($("auto-refresh").value));
});

// Euronext Paris trades Monday to Friday, 09:00-17:30 Paris time (public holidays are not handled).
// Shared with priceStatus(): a "Delayed" badge only makes sense while the market is open.
function marketOpen() {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false })
        .formatToParts(new Date()).map(p => [p.type, p.value]));
    const minutes = Number(parts.hour) % 24 * 60 + Number(parts.minute);
    const weekend = parts.weekday === "Sat" || parts.weekday === "Sun";
    return !weekend && minutes >= 540 && minutes < 1050;
}
function updateClock() {
    const open = marketOpen();
    $("market-chip").textContent = "Euronext Paris · " + (open ? "Open" : "Closed");
    $("market-chip").className = "chip-status " + (open ? "open" : "closed");
}
setInterval(updateClock, 30000);
updateClock();

// ---------- NEWS EXTRAS: key dates and rating changes ----------
function eventsLine(ev) {
    const bits = [];
    if (ev.nextEarnings) bits.push("Next results: " + fmtDay(ev.nextEarnings));
    if (ev.exDividend) bits.push("Ex-dividend: " + fmtDay(ev.exDividend));
    return bits.length ? el("p", bits.join(" · "), "muted note events-line") : null;
}

function eventsBlock(ev) {
    const box = el("div", undefined, "events");
    box.append(el("h2", "Key dates and rating changes"), factList([
        ["Next results", ev.nextEarnings ? fmtDay(ev.nextEarnings) : null], ["Ex-dividend date", ev.exDividend ? fmtDay(ev.exDividend) : null],
        ["Dividend payment", ev.dividendDate ? fmtDay(ev.dividendDate) : null],
        ["Dividend per share", ev.dividendRate != null ? eurPrice(ev.dividendRate) : null],
        ["Dividend yield", ev.dividendYield != null ? pct(ev.dividendYield) : null]
    ]));
    if (ev.ratingChanges && ev.ratingChanges.length) {
        const list = el("ul", undefined, "news-list");
        for (const c of ev.ratingChanges) {
            const li = el("li");
            li.append(el("span", (c.firm || "Broker") + ": " + [c.from, c.to].filter(Boolean).join(" → ") + (c.action ? " (" + c.action + ")" : "")),
                el("span", fmtDay(c.date), "news-meta"));
            list.append(li);
        }
        box.append(el("h3", "Recent rating changes"), list);
    } else box.append(el("p", "No broker rating change in the last 2 months.", "muted note"));
    return box;
}

// ---------- BACKUP & RESTORE (backup.js decides what is valid; this block reads and writes storage) ----------
const ALLOC_KEY = pk("financeTerminal.allocation");          // capital + horizon typed in Capital Allocation
const LASTBACKUP_KEY = pk("financeTerminal.lastBackup");     // device-local note: when a backup was last downloaded (never exported)
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const exchangeValues = () => [...$("f-exchange").options].map(o => o.value);
const pad2 = n => String(n).padStart(2, "0");
const localStamp = () => { const d = new Date(); return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + "-" + pad2(d.getHours()) + pad2(d.getMinutes()); };

function currentSettings() {
    const settings = {};
    const exchange = readJson(EXCHANGE_KEY);
    if (typeof exchange === "string") settings.lastExchange = exchange;
    try { const auto = localStorage.getItem(AUTO_KEY); if (auto !== null) settings.autoRefresh = auto; } catch (error) { /* storage unavailable */ }
    const allocation = readJson(ALLOC_KEY);
    if (allocation && typeof allocation === "object") settings.allocation = allocation;
    const target = readJson(TARGET_KEY);
    if (target && typeof target === "object") settings.target = target;
    return settings;
}
const localData = () => ({ assets, txs, snapshots, settings: currentSettings() });

function downloadText(text, filename) {
    const blob = new Blob([text], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

function updateBackupLast() {
    let at = null;
    try { at = localStorage.getItem(LASTBACKUP_KEY); } catch (error) { /* storage unavailable */ }
    $("backup-last").textContent = at ? "Last backup downloaded from this browser: " + fmtDateTime(at) : "No backup downloaded from this browser yet.";
}

async function exportBackup(prefix) {
    try {
        const text = await MeridianBackup.serialize({ portfolio: assets, transactions: txs, history: snapshots, settings: currentSettings() });
        downloadText(text, (prefix || "meridian-backup") + "-" + localStamp() + ".json");
        try { localStorage.setItem(LASTBACKUP_KEY, new Date().toISOString()); } catch (error) { /* storage unavailable */ }
        updateBackupLast();
        setStatus("Backup downloaded.", "ok", assets.length + " position(s), " + txs.length + " operation(s), " + snapshots.length + " history day(s). Keep the file somewhere safe.");
        return true;
    } catch (error) {
        setStatus(MSG_ERR, "error", "Could not create the backup: " + (error && error.message ? error.message : "unknown error"));
        return false;
    }
}

let pendingImport = null; // { parsed, name }

function openBackupDialog() {
    pendingImport = null;
    $("backup-file").value = "";
    $("backup-report").replaceChildren();
    $("backup-report").hidden = true;
    updateBackupLast();
    $("backup-dialog").showModal();
}

function bkList(items) {
    const ul = el("ul", undefined, "bk-list");
    for (const [text, cls] of items) ul.append(el("li", text, cls));
    return ul;
}

function bkFatal(messages) {
    const box = $("backup-report");
    box.replaceChildren();
    box.hidden = false;
    box.append(el("p", "This file cannot be restored. Nothing was changed.", "form-error"), bkList(messages.map(m => [m, "err"])));
}

async function onBackupFile() {
    pendingImport = null;
    const file = $("backup-file").files[0];
    const box = $("backup-report");
    box.replaceChildren();
    box.hidden = !file;
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) return bkFatal(["The file is too large to be a Meridian backup."]);
    let text;
    try { text = await file.text(); } catch (error) { return bkFatal(["The file could not be read."]); }
    let parsed;
    try { parsed = await MeridianBackup.parse(text, { txTypes: TX_TYPES, exchanges: exchangeValues(), newId }); } catch (error) { return bkFatal(["The file could not be checked: " + (error && error.message ? error.message : "unknown error")]); }
    if (!parsed.ok) return bkFatal(parsed.fatal);
    pendingImport = { parsed, name: file.name };
    renderImportReview();
}

const asList = (values, max) => (values.length > (max || 8) ? values.slice(0, max || 8).join(", ") + " and " + (values.length - (max || 8)) + " more" : values.join(", "));

function renderImportReview() {
    const box = $("backup-report");
    box.replaceChildren();
    box.hidden = false;
    const { parsed, name } = pendingImport;
    const c = parsed.info.counts;
    const head = el("p");
    head.append(el("strong", name), " contains " + c.portfolio + " position(s), " + c.transactions + " operation(s) and " + c.history + " history day(s).");
    const meta = [];
    if (parsed.info.exportedAt) meta.push(["Exported " + fmtDateTime(parsed.info.exportedAt) + (parsed.info.legacy ? "" : " · format version " + parsed.info.version), ""]);
    if (parsed.info.integrity === "verified") meta.push(["Integrity check passed: the file is unchanged since it was exported.", "ok"]);
    for (const note of parsed.notes) meta.push([note, "warn"]);
    const dropped = parsed.dropped.portfolio + parsed.dropped.transactions + parsed.dropped.history;
    if (dropped) meta.push([dropped + " invalid or duplicate record(s) in the file will be ignored (details below).", "warn"]);
    box.append(head, bkList(meta));
    if (parsed.issues.length) {
        const details = el("details");
        details.append(el("summary", "Ignored records (" + parsed.issues.length + (dropped > parsed.issues.length ? " shown" : "") + ")"), bkList(parsed.issues.map(t => [t, "warn"])));
        box.append(details);
    }
    if (c.portfolio + c.transactions + c.history === 0) {
        box.append(el("p", "The backup contains no usable data: there is nothing to restore.", "form-error"));
        return;
    }

    const pristine = MeridianBackup.isPristine(localData());
    const preview = el("div");
    const warnBox = el("div");
    const safetyRow = el("label", undefined, "bk-check"), safety = el("input");
    safety.type = "checkbox"; safety.checked = true;
    safetyRow.append(safety, el("span", "Download a safety copy of my current data first (recommended)."));
    const confirmRow = el("label", undefined, "bk-check"), confirmBox = el("input");
    confirmBox.type = "checkbox";
    confirmRow.append(confirmBox, el("span", "I understand that my current data will be overwritten."));
    const apply = el("button", "Restore backup", "btn primary");
    apply.type = "button";

    let mode = "merge";
    if (pristine) {
        box.append(el("p", "Your current data is only the demo portfolio, so nothing of yours will be overwritten.", "muted note"));
    } else {
        const choices = el("div", undefined, "bk-mode");
        for (const [value, title, text] of [
            ["merge", "Merge (recommended)", "Adds what is missing. Nothing you already have is deleted or modified; duplicate operations are skipped and history days you already have are kept."],
            ["replace", "Replace everything", "Your portfolio, operations and history become exactly those of the backup. Whatever exists only here is lost."]
        ]) {
            const label = el("label"), radio = el("input");
            radio.type = "radio"; radio.name = "bk-mode"; radio.value = value; radio.checked = value === "merge";
            radio.addEventListener("change", () => { mode = value; refresh(); });
            const body = el("span");
            body.append(el("strong", title), el("small", text));
            label.append(radio, body);
            choices.append(label);
        }
        box.append(choices);
    }
    box.append(preview, warnBox, apply);

    function refresh() {
        const { report, mode: effective } = MeridianBackup.plan(localData(), parsed.data, mode);
        preview.replaceChildren();
        warnBox.replaceChildren();
        const lines = [];
        const a = report.assets, tx = report.tx, h = report.history;
        lines.push([(effective === "replace" ? "Positions in the backup: " : "Positions added: ") + (a.added.length ? asList(a.added) : "none") + (effective === "merge" ? " · already identical: " + a.same : ""), ""]);
        if (a.demoReplaced && a.demoReplaced.length) lines.push(["Demo placeholder(s) replaced by your real position: " + a.demoReplaced.join(", "), ""]);
        for (const k of a.conflicts || []) lines.push([k.ticker + ": you hold " + sharesFmt.format(k.local.shares) + " at " + money(k.local.avgCostCents) + ", the backup says " + sharesFmt.format(k.backup.shares) + " at " + money(k.backup.avgCostCents) + ". Your version is kept.", "warn"]);
        lines.push([(effective === "replace" ? "Operations in the backup: " : "Operations added: ") + tx.added + (effective === "merge" ? " · duplicates skipped: " + tx.duplicates : ""), ""]);
        for (const k of tx.conflicts || []) lines.push(["An operation (" + k.type + ", " + k.day + (k.ticker ? ", " + k.ticker : "") + ") exists here with different content. Your version is kept.", "warn"]);
        lines.push([(effective === "replace" ? "History days in the backup: " : "History days added: ") + h.added + (effective === "merge" ? " · already present (kept): " + h.present : ""), ""]);
        if (report.settings.length) lines.push(["Settings restored: " + report.settings.join(", "), ""]);
        if (effective === "merge") lines.push(["Merged positions are not recalculated from operations: your existing positions stay exactly as they are.", "ok"]);
        preview.append(el("h3", "What will happen"), bkList(lines));

        if (report.overwrites) {
            const lost = report.lost;
            const parts = [];
            if (lost.assets.length) parts.push("position(s) " + asList(lost.assets) + " (not in the backup)");
            if (lost.changedAssets.length) parts.push("the shares or average cost of " + asList(lost.changedAssets));
            if (lost.txs) parts.push(lost.txs + " operation(s) that exist only here");
            if (lost.snapshots) parts.push(lost.snapshots + " history day(s) that exist only here");
            const warn = el("div", undefined, "bk-warn");
            warn.append(el("strong", "This will overwrite your current data. "), parts.length ? "You will lose or change: " + parts.join("; ") + "." : "Your current data already matches the backup.");
            warnBox.append(warn, safetyRow, confirmRow);
            apply.textContent = "Replace my data with this backup";
            apply.disabled = !confirmBox.checked;
        } else {
            apply.textContent = effective === "replace" ? "Restore backup" : "Merge into my data";
            apply.disabled = false;
        }
    }
    confirmBox.addEventListener("change", () => { apply.disabled = !confirmBox.checked; });
    apply.addEventListener("click", async () => {
        apply.disabled = true;
        const outcome = await applyImport(mode, safety.checked);
        if (!outcome.ok) { apply.disabled = false; box.prepend(el("p", outcome.error, "form-error")); }
    });
    refresh();
}

// Writes the planned result. Either everything is stored or the previous values are put back.
async function applyImport(mode, safetyCopy) {
    const incoming = pendingImport.parsed.data;
    const { result, report, mode: effective } = MeridianBackup.plan(localData(), incoming, mode);
    if (report.overwrites && safetyCopy && !(await exportBackup("meridian-before-restore"))) {
        return { ok: false, error: "The safety copy could not be created, so nothing was changed." };
    }
    const newAssets = result.assets.map(normalize).filter(Boolean);
    if (newAssets.length !== result.assets.length) return { ok: false, error: "Some positions are invalid. Nothing was changed." };
    const keys = [STORE_KEY, HISTORY_KEY, TX_KEY, EXCHANGE_KEY, AUTO_KEY, ALLOC_KEY, TARGET_KEY];
    let before;
    try { before = Object.fromEntries(keys.map(k => [k, localStorage.getItem(k)])); } catch (error) { return { ok: false, error: "This browser's storage is not available. Nothing was changed." }; }
    try {
        localStorage.setItem(STORE_KEY, JSON.stringify(newAssets));
        localStorage.setItem(TX_KEY, JSON.stringify(result.txs));
        localStorage.setItem(HISTORY_KEY, JSON.stringify(result.snapshots));
        const s = result.settings;
        if (s.lastExchange) localStorage.setItem(EXCHANGE_KEY, JSON.stringify(s.lastExchange));
        if (s.autoRefresh !== undefined) localStorage.setItem(AUTO_KEY, s.autoRefresh);
        if (s.allocation) localStorage.setItem(ALLOC_KEY, JSON.stringify(s.allocation));
        if (s.target) localStorage.setItem(TARGET_KEY, JSON.stringify(s.target));
    } catch (error) {
        try { for (const k of keys) { if (before[k] === null) localStorage.removeItem(k); else localStorage.setItem(k, before[k]); } } catch (restoreError) { /* nothing more can be done */ }
        return { ok: false, error: "The browser could not store the data (storage full?). Your previous data was put back." };
    }
    assets = newAssets;
    txs = result.txs;
    snapshots = result.snapshots;
    if (result.settings.autoRefresh !== undefined) { $("auto-refresh").value = result.settings.autoRefresh; setAuto(Number(result.settings.autoRefresh)); }
    loadAllocationInputs();
    alloc.plan = null;
    render();
    renderAllocation();
    const detail = effective === "replace"
        ? "Data replaced by the backup: " + newAssets.length + " position(s), " + result.txs.length + " operation(s), " + result.snapshots.length + " history day(s)."
        : "Added " + report.assets.added.length + " position(s), " + report.tx.added + " operation(s), " + report.history.added + " history day(s); skipped " + report.tx.duplicates + " duplicate operation(s).";
    setStatus("Backup restored.", "ok", detail + " Select “Refresh prices” to update the quotes.");
    $("backup-dialog").close();
    return { ok: true };
}

$("backup-button").addEventListener("click", openBackupDialog);

// ---------- PROFILE SWITCH ----------
(function setupProfiles() {
    const select = $("profile-select");
    select.value = PROFILE;
    select.addEventListener("change", () => {
        try { localStorage.setItem(PROFILE_KEY, select.value); } catch (error) { setStatus(MSG_ERR, "error", "Could not switch profile: browser storage is not available."); return; }
        location.reload();
    });
    $("demo-banner").hidden = PROFILE !== "demo";
    document.title = PROFILE === "demo" ? "Meridian Analytics · DEMO" : "Meridian Analytics";
    $("demo-back").addEventListener("click", () => { select.value = "main"; select.dispatchEvent(new Event("change")); });
    $("demo-reset").addEventListener("click", () => {
        if (PROFILE !== "demo") return;
        if (!confirm("Reset the demo profile? Its positions, operations and history are erased. Your main profile is not touched.")) return;
        try {
            for (const k of Object.keys(localStorage)) if (k.startsWith("financeTerminal.") && k.endsWith(".demo")) localStorage.removeItem(k);
        } catch (error) { setStatus(MSG_ERR, "error", "Could not reset the demo profile."); return; }
        location.reload();
    });
})();
$("backup-close").addEventListener("click", () => $("backup-dialog").close());
$("backup-dialog").addEventListener("close", () => { pendingImport = null; });
$("backup-export").addEventListener("click", () => exportBackup());
$("backup-file").addEventListener("change", onBackupFile);
$("export-button").addEventListener("click", () => exportBackup());

// ---------- CAPITAL ALLOCATION (allocation.js builds the plan; this block loads data and displays it) ----------
const AL = MeridianAllocation;
const alloc = { plan: null, busy: false, builtAt: null, sig: null, scoresAt: null };
const portfolioSig = () => JSON.stringify(assets.filter(a => a.source !== "demo").map(a => [a.ticker, a.shares, a.avgCostCents]));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ----- the questionnaire (every answer is validated and applied by allocation.js: normalizePrefs / effectiveParams) -----
const YAHOO_SECTORS = ["Technology", "Financial Services", "Healthcare", "Industrials", "Consumer Cyclical", "Consumer Defensive", "Energy", "Basic Materials", "Utilities", "Real Estate", "Communication Services"];
const opt = (value, label, desc) => ({ value: String(value), label, desc });
const QUESTION_GROUPS = [
    { title: "1 · Your goals", questions: [
        { id: "targetReturn", title: "Which yearly return would satisfy you?", help: "It decides what counts as a positive scenario.", options: [
            opt(0.03, "About 3 % a year", "Protect my capital first"), opt(0.05, "About 5 % a year", "Steady growth"),
            opt(0.08, "About 8 % a year", "Ambitious"), opt(0.10, "About 10 % a year", "Very ambitious: expect big swings")] },
        { id: "maxLoss", title: "At the end of the period, what loss would really worry you?", help: "It decides what counts as a pessimistic scenario.", options: [
            opt(0.05, "More than 5 % below what I invested", "Very low tolerance"), opt(0.10, "More than 10 % below", "Low to moderate tolerance"),
            opt(0.20, "More than 20 % below", "I can live with a bad year"), opt(0.30, "More than 30 % below", "High tolerance")] }
    ] },
    { title: "2 · Your comfort with risk", questions: [
        { id: "riskProfile", title: "How would you describe yourself as an investor?", options: [
            opt("prudent", "Prudent", "Less volatile securities only, smaller single-stock weights, more cash"),
            opt("balanced", "Balanced", "The standard settings"),
            opt("dynamic", "Dynamic", "Accepts more volatile securities, larger weights, less cash")] },
        { id: "reserve", title: "How much cash do you want to keep aside?", options: [
            opt("low", "Less than usual", "Half of the standard reserve"),
            opt("standard", "Standard", "5 % to 20 % of the capital, depending on the horizon"),
            opt("high", "More than usual", "Twice the standard reserve, to stay flexible")] },
        { id: "maxPurchases", title: "At most how many different purchases?", help: "Fewer purchases are easier to follow; more of them spread the risk.", options:
            [3, 4, 5, 6, 8, 10].map(n => opt(n, n + " purchases", "")) }
    ] },
    { title: "3 · Your preferences", questions: [
        { id: "kindPref", title: "ETFs or individual stocks?", options: [
            opt("etf", "ETFs only", "Diversified funds, no single-company risk"), opt("etfMostly", "Mostly ETFs", ""), opt("balanced", "No preference", ""),
            opt("stockMostly", "Mostly stocks", ""), opt("stock", "Stocks only", "No fund is proposed")] },
        { id: "quality", title: "How selective should Meridian be?", options: [
            opt("accumulate", "Buy and Accumulate signals", "Score of at least 58"), opt("buy", "Strong signals only", "Score of at least 72: fewer candidates")] },
        { id: "dividend", title: "Do you want dividends?", options: [
            opt("none", "Not important", ""), opt("some", "A plus", "Favour securities that pay a dividend"), opt("strong", "Important", "Favour higher yields (no yield data, no boost)")] },
        { id: "entryPace", title: "How do you want to enter the market?", options: [
            opt("auto", "Let Meridian decide", "Based on each chart (trend, RSI)"), opt("now", "All at once, today", ""), opt("gradual", "Gradually", "Up to four purchases about a month apart")] },
        { id: "excludedSectors", type: "sectors", title: "Is there a sector you do not want?", help: "Tick the sectors to leave out. ETFs on that theme are left out too. Positions you already own are not touched." }
    ] }
];

function choiceInput(type, name, value, label, desc) {
    const lab = el("label", undefined, "q-opt"), input = document.createElement("input");
    input.type = type; input.name = name; input.value = value;
    const body = el("span");
    body.append(el("strong", label));
    if (desc) body.append(el("small", desc));
    lab.append(input, body);
    return lab;
}

function buildQuestions() {
    const host = $("alloc-questions");
    host.replaceChildren();
    for (const group of QUESTION_GROUPS) {
        const section = el("div", undefined, "q-group");
        section.append(el("h3", group.title));
        for (const q of group.questions) {
            const set = el("fieldset", undefined, "q");
            set.append(el("legend", q.title));
            if (q.help) set.append(el("p", q.help, "muted note"));
            const wrap = el("div", undefined, "q-options" + (q.type === "sectors" ? " q-sectors" : ""));
            if (q.type === "sectors") YAHOO_SECTORS.forEach(s => wrap.append(choiceInput("checkbox", "pref-excludedSectors", s, s, "")));
            else q.options.forEach(o => wrap.append(choiceInput("radio", "pref-" + q.id, o.value, o.label, o.desc)));
            set.append(wrap);
            section.append(set);
        }
        host.append(section);
    }
}

function readPrefs() {
    const prefs = {};
    for (const group of QUESTION_GROUPS) for (const q of group.questions) {
        if (q.type === "sectors") continue;
        const checked = document.querySelector('input[name="pref-' + q.id + '"]:checked');
        if (checked) prefs[q.id] = checked.value;
    }
    prefs.excludedSectors = [...document.querySelectorAll('input[name="pref-excludedSectors"]:checked')].map(i => i.value);
    const years = parseDecimal($("alloc-years").value);
    prefs.years = Number.isFinite(years) ? years : null;
    return prefs;
}

function applyPrefs(raw, horizon) {
    const prefs = AL.normalizePrefs(raw, horizon).prefs;
    for (const group of QUESTION_GROUPS) for (const q of group.questions) {
        if (q.type === "sectors") continue;
        const radio = document.querySelector('input[name="pref-' + q.id + '"][value="' + String(prefs[q.id]) + '"]');
        if (radio) radio.checked = true;
    }
    document.querySelectorAll('input[name="pref-excludedSectors"]').forEach(i => { i.checked = prefs.excludedSectors.includes(i.value); });
    $("alloc-years").value = prefs.years != null ? String(prefs.years).replace(".", ",") : "";
}

const yearsText = n => String(n).replace(".", ",");
function updateYearsHint() {
    const horizon = $("alloc-horizon").value, range = AL.YEAR_RANGE[horizon];
    $("alloc-years-hint").textContent = range ? "Between " + yearsText(range[0]) + " and " + yearsText(range[1]) + " years. Empty: " + yearsText(AL.DEFAULT_YEARS[horizon]) + " years." : "";
}

function loadAllocationInputs() {
    const saved = readJson(ALLOC_KEY);
    const horizon = saved && AL.HORIZONS[saved.horizon] ? saved.horizon : $("alloc-horizon").value;
    if (saved && typeof saved === "object") {
        if (saved.capital != null) $("alloc-capital").value = String(saved.capital).replace(".", ",");
        if (AL.HORIZONS[saved.horizon]) $("alloc-horizon").value = saved.horizon;
    }
    applyPrefs(saved && saved.prefs, horizon);
    updateYearsHint();
}
buildQuestions();
loadAllocationInputs();
$("alloc-horizon").addEventListener("change", updateYearsHint);
$("alloc-reset").addEventListener("click", () => { applyPrefs({}, $("alloc-horizon").value); updateYearsHint(); });

async function fetchUniverse() {
    const response = await fetch("/api/universe");
    const data = await response.json();
    if (!response.ok || !Array.isArray(data)) throw new Error(data && data.error ? data.error : "universe");
    return data;
}

// Reuses the analyses of the Scores page (cached 30 minutes): no second scoring engine, no extra requests when fresh.
async function ensureScores() {
    const status = $("alloc-status");
    const tick = setInterval(() => { status.textContent = "Loading the scores… " + $("reco-progress").textContent; }, 400);
    try {
        status.textContent = "Loading the scores…";
        while (recoBusy) await sleep(400);
        await loadReco(false);
        while (recoBusy) await sleep(400);
    } finally { clearInterval(tick); status.textContent = ""; }
}

async function runAllocation() {
    if (alloc.busy) return;
    const error = $("alloc-error");
    error.textContent = "";
    const capital = parseDecimal($("alloc-capital").value);
    if (!(capital > 0) || capital > 1e8) { error.textContent = "Enter the capital as a number greater than 0, for example 5000 or 2500,50."; return; }
    const horizon = $("alloc-horizon").value;
    if (!AL.HORIZONS[horizon]) { error.textContent = "Choose an investment horizon."; return; }
    if ($("alloc-years").value.trim() && !Number.isFinite(parseDecimal($("alloc-years").value))) { error.textContent = "Enter the holding period in years as a number, for example 3 or 2,5, or leave it empty."; return; }
    const prefs = readPrefs();
    save(ALLOC_KEY, { capital, horizon, prefs });
    alloc.busy = true;
    $("alloc-run").disabled = true;
    try {
        await ensureScores();
        const universe = await fetchUniverse();
        const positions = assets.filter(a => a.source !== "demo").map(a => ({ symbol: yahooSymbol(a), ticker: a.ticker, name: a.name, shares: a.shares, avgCostCents: a.avgCostCents, priceCents: a.priceCents }));
        const plan = AL.buildPlan({ capitalCents: Math.round(capital * 100), horizon, positions, analyses: reco.items, universe, ledgerCashCents: txTotals().cash, prefs, now: new Date() });
        plan.demoIgnored = assets.length - positions.length;
        alloc.plan = plan;
        alloc.builtAt = new Date();
        alloc.sig = portfolioSig();
        alloc.scoresAt = reco.at;
        $("alloc-q").open = false; // the answers stay one click away; the result comes first
    } catch (failure) {
        alloc.plan = null;
        error.textContent = "Cannot build the plan: " + (failure && failure.message && failure.message !== "universe" ? failure.message : "the server did not answer") + ". Run “python server.py” and open http://localhost:8000";
    }
    alloc.busy = false;
    $("alloc-run").disabled = false;
    renderAllocation();
}
$("alloc-form").addEventListener("submit", event => { event.preventDefault(); runAllocation(); });

// ----- display helpers -----
function cellOf(value, tag) {
    const c = el(tag || "td");
    let cls = "";
    if (Array.isArray(value)) { cls = value[1]; value = value[0]; }
    if (value instanceof Node) c.append(value); else c.textContent = value == null ? "—" : String(value);
    if (cls) c.className = cls;
    return c;
}
function alTable(heads, rows) {
    const wrap = el("div", undefined, "table-wrap"), table = el("table"), thead = el("thead"), headRow = el("tr"), body = el("tbody");
    heads.forEach(h => headRow.append(cellOf(h, "th")));
    thead.append(headRow);
    for (const row of rows) {
        const tr = el("tr");
        if (row.span) { const td = el("td"); td.colSpan = heads.length; td.append(row.node); tr.append(td); }
        else { (row.cells || row).forEach(v => tr.append(cellOf(v))); if (row.cls) tr.className = row.cls; }
        body.append(tr);
    }
    table.append(thead, body);
    wrap.append(table);
    return wrap;
}
function alPanel(title, ...nodes) {
    const panel = el("div", undefined, "panel");
    if (title) panel.append(el("h2", title));
    panel.append(...nodes);
    return panel;
}
function alNotes(list) {
    const ul = el("ul", undefined, "al-notes");
    list.forEach(n => ul.append(el("li", typeof n === "string" ? n : n.text, typeof n === "string" ? "" : n.level)));
    return ul;
}
function alBanner(level, title, text) {
    const b = el("div", undefined, "al-banner " + level);
    b.append(el("strong", title));
    if (text) b.append(el("span", text, "muted"));
    return b;
}
function secLink(symbol, name) {
    const a = el("a", name, "asset-link");
    a.href = "#reco/" + encodeURIComponent(symbol);
    const wrap = el("span");
    wrap.append(a, el("br"), el("small", symbol, "muted"));
    return wrap;
}
const signalBadge = signal => el("span", signal, "badge " + (SIGNAL_BADGE[signal] || "none"));
const kindLabel = kind => (kind === "etf" ? "ETF" : "Stock");

const signedPc = (r, d) => (r >= 0 ? "+" : "−") + AL.pc(Math.abs(r), d == null ? 1 : d);

// Evolution of the three scenarios: average path of each scenario, the 5th-95th percentile band, the target and the loss limit.
function scenarioChart(sc, C) {
    const P = sc.paths, W = 760, H = 300, L = 78, R = 16, T = 14, B = 34, n = P.times.length - 1;
    const wrap = el("div", undefined, "sc-chart");
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart sc-svg", role: "img", "aria-label": "Evolution of the three scenarios over " + yearsText(sc.years) + " year(s)" });
    const all = [].concat(P.band.p5, P.band.p95, P.target, P.loss, ...Object.values(P.curves).map(c => c.filter(v => v != null)));
    let lo = Math.min(...all, 1), hi = Math.max(...all, 1);
    const pad = (hi - lo) * 0.05; lo -= pad; hi += pad;
    const X = t => L + t / sc.years * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    const eur = v => AL.eur(Math.round(C * v));
    for (let i = 0; i <= 4; i++) {
        const v = lo + (hi - lo) * i / 4;
        svg.append(svgEl("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: "gl" }));
        svg.append(svgEl("text", { x: L - 6, y: Y(v) + 3, "text-anchor": "end", class: "tx" }, eur(v)));
    }
    const ticks = Math.min(Math.max(1, Math.round(sc.years * 4)), 8);
    for (let i = 0; i <= ticks; i++) {
        const t = sc.years * i / ticks;
        svg.append(svgEl("text", { x: X(t), y: H - 12, "text-anchor": i === 0 ? "start" : i === ticks ? "end" : "middle", class: "tx" }, i === 0 ? "Today" : (Math.round(t * 10) / 10 + "").replace(".", ",") + " y"));
    }
    const path = (arr, close) => arr.map((v, i) => (i ? "L" : "M") + X(P.times[i]).toFixed(1) + " " + Y(v).toFixed(1)).join(" ");
    const band = path(P.band.p95) + " " + P.band.p5.map((v, i) => "L" + X(P.times[n - i]).toFixed(1) + " " + Y(P.band.p5[n - i]).toFixed(1)).join(" ") + " Z";
    svg.append(svgEl("path", { d: band, class: "sc-band" }));
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: Y(1), y2: Y(1), class: "sc-base" }));
    svg.append(svgEl("path", { d: path(P.target), class: "sc-line-target" }));
    svg.append(svgEl("path", { d: path(P.loss), class: "sc-line-loss" }));
    for (const k of ["pessimistic", "neutral", "positive"]) {
        if (P.curves[k].some(v => v == null)) continue;
        svg.append(svgEl("path", { d: path(P.curves[k]), class: "sc-curve sc-c-" + k }));
        svg.append(svgEl("circle", { cx: X(sc.years), cy: Y(P.curves[k][n]), r: 4, class: "sc-end sc-c-" + k }));
    }
    const cross = svgEl("line", { y1: T, y2: H - B, class: "sc-cross", visibility: "hidden" });
    svg.append(cross);
    const readout = el("p", "Move the pointer over the chart to read the values at a given date.", "muted small sc-readout");
    const labels = { positive: "Positive", neutral: "Neutral", pessimistic: "Pessimistic" };
    svg.addEventListener("pointermove", ev => {
        const box = svg.getBoundingClientRect();
        const x = (ev.clientX - box.left) / box.width * W;
        const i = Math.max(0, Math.min(n, Math.round((x - L) / (W - L - R) * n)));
        cross.setAttribute("x1", X(P.times[i])); cross.setAttribute("x2", X(P.times[i])); cross.setAttribute("visibility", "visible");
        const parts = ["Positive", "Neutral", "Pessimistic"].map(label => { const k = label.toLowerCase(); const v = P.curves[k][i]; return v == null ? null : label + " " + eur(v); }).filter(Boolean);
        readout.textContent = (i === 0 ? "Today" : "After " + (Math.round(P.times[i] * 100) / 100 + "").replace(".", ",") + " year(s)") + ": " + parts.join(" · ") + " · 9 out of 10 outcomes between " + eur(P.band.p5[i]) + " and " + eur(P.band.p95[i]) + ".";
    });
    svg.addEventListener("pointerleave", () => cross.setAttribute("visibility", "hidden"));
    const legend = el("ul", undefined, "sc-legend");
    const item = (cls, text) => { const li = el("li"); li.append(el("i", undefined, cls), text); legend.append(li); };
    for (const k of ["positive", "neutral", "pessimistic"]) item("sw sc-c-" + k, labels[k] + " scenario (average path)");
    item("sw sw-band", "9 outcomes out of 10 fall in this band");
    item("sw sw-target", "Your target (" + AL.pc(sc.targetAnnual, 0) + " a year)");
    item("sw sw-loss", "Your loss limit (" + AL.pc(sc.maxLoss, 0) + ")");
    item("sw sw-base", "Amount invested");
    wrap.append(svg, readout, legend);
    return wrap;
}

function scenariosPanel(p) {
    const A = AL, sc = p.scenarios, C = p.capitalCents;
    const bar = el("div", undefined, "sc-bar");
    for (const it of sc.items) { const seg = el("b", it.pct >= 8 ? it.label + " " + it.pct + " %" : "", "sc-" + it.key); seg.style.width = it.pct + "%"; seg.title = it.label + ": " + it.pct + " %"; bar.append(seg); }
    const grid = el("div", undefined, "sc-grid");
    for (const it of sc.items) {
        const card = el("div", undefined, "sc-card sc-" + it.key);
        card.append(el("h3", it.label + " scenario"), el("p", it.pct + " %", "big"), el("p", "chance (about " + it.pct + " in 100)", "muted"), el("p", it.definition));
        if (it.meanReturn != null) card.append(el("p", "Average outcome in this case: " + signedPc(it.meanReturn) + " (about " + A.eur(it.meanValueCents) + " from " + A.eur(C) + ")", "avg"));
        else card.append(el("p", "Practically no chance in this model.", "muted"));
        grid.append(card);
    }
    const at = k => sc.percentiles.find(x => x.p === k);
    const facts = el("ul", undefined, "sc-facts");
    const fact = text => facts.append(el("li", text));
    fact("Over " + yearsText(sc.years) + " year(s), 9 times out of 10 the " + A.eur(C) + " end between " + signedPc(at(5).returnPct, 0) + " (" + A.eur(at(5).valueCents) + ") and " + signedPc(at(95).returnPct, 0) + " (" + A.eur(at(95).valueCents) + "). The middle outcome is " + signedPc(at(50).returnPct, 0) + " (" + A.eur(at(50).valueCents) + ").");
    fact("Chance of ending below what you put in: " + A.pc(sc.pLoss, 0) + ".");
    fact("Model inputs: assumed return of the portfolio " + A.pc(sc.mu, 1) + " a year, estimated volatility " + A.pc(sc.sigma, 1) + " a year, " + A.pc(sc.weightInvested, 0) + " invested and " + A.pc(sc.weightCash, 0) + " in cash (cash earns " + A.pc(p.params.scenario.cashRate, 0) + ").");
    if (sc.exposed.length) fact("Positions that weigh most on the risk: " + sc.exposed.map(x => x.name + " (" + A.pc(x.weight, 0) + " of the capital, volatility " + A.pc(x.vol, 0) + ")").join("; ") + ".");
    if (sc.volMissing) fact(sc.volMissing + " position(s) have no volatility figure: " + A.pc(p.params.scenario.volFallback, 0) + " was assumed for them.");
    const sens = alTable(["How sure is this? Same scenarios under other assumptions", ["Positive", "num"], ["Neutral", "num"], ["Pessimistic", "num"], ["Ends below what you put in", "num"]],
        [["The model as described above", [sc.items[0].pct + " %", "num"], [sc.items[1].pct + " %", "num"], [sc.items[2].pct + " %", "num"], [A.pc(sc.pLoss, 0), "num"]]]
            .concat(sc.sensitivity.map(s => [s.label, [s.pct.positive + " %", "num"], [s.pct.neutral + " %", "num"], [s.pct.pessimistic + " %", "num"], [A.pc(s.pLoss, 0), "num"]])));
    return alPanel("Three scenarios for the money you invest",
        el("p", "Starting from " + A.eur(C) + " (purchases and retained cash) and holding for " + yearsText(sc.years) + " year(s). Your answers define the scenarios: positive = gain of at least " + A.pc(sc.targetAnnual, 0) + " a year (" + signedPc(sc.targetCum) + " in total), pessimistic = loss of more than " + A.pc(sc.maxLoss, 0) + ", neutral = in between. The three chances add up to 100 %.", "muted"),
        bar, grid, el("h3", "How the money could evolve over " + yearsText(sc.years) + " year(s)", "sc-sub"), scenarioChart(sc, C),
        el("p", "Each coloured line is the average path of all the outcomes that end in that scenario (a smooth line, not a forecast of one real year: a real portfolio zigzags). Mathematically it is built from the same model as the percentages.", "muted note"),
        facts, el("div", undefined, "spacer"), sens,
        el("p", "These chances come from a statistical model, not from a forecast: it assumes each security keeps the volatility it showed over the last year, that outcomes follow a bell-shaped law, that the correlations and returns listed in the methodology hold, and it ignores fees and taxes. Real markets can fall further than this model allows, so read the pessimistic scenario as a moderate setback, not as the worst case. The scores themselves have no proven power to predict returns: compare with the “no return premium” line above.", "muted note"));
}

function answerLabel(q, prefs) {
    if (q.type === "sectors") return prefs.excludedSectors.length ? prefs.excludedSectors.join(", ") : "None";
    const o = q.options.find(x => x.value === String(prefs[q.id]));
    return o ? o.label : String(prefs[q.id]);
}

function answersPanel(p) {
    const grid = el("div", undefined, "answers-grid");
    for (const group of QUESTION_GROUPS) for (const q of group.questions) {
        const cell = el("div");
        cell.append(el("span", q.title), document.createTextNode(answerLabel(q, p.prefs)));
        grid.append(cell);
    }
    const periodCell = el("div");
    periodCell.append(el("span", "Holding period used"), document.createTextNode(yearsText(p.years) + " year(s)" + (p.prefs.years == null ? " (default for this horizon)" : "")));
    grid.append(periodCell);
    return alPanel("Your answers and what they changed", grid,
        p.prefEffects.length ? alNotes(p.prefEffects) : el("p", "Your answers match the standard settings, so they did not change the calculation (they still define the scenarios).", "muted"),
        el("p", "To change an answer, open “Your preferences” above the result, then build the plan again.", "muted note"));
}

function purchaseDetail(x, horizon) {
    const P = AL.PARAMS;
    const d = el("details", undefined, "al-detail");
    d.open = true;
    d.append(el("summary", x.name + ": rationale, catalysts, risks and entry plan"));
    const cols = el("div", undefined, "cols");
    const col = (title, items) => { const c = el("div"); const ul = el("ul"); items.forEach(t => ul.append(el("li", t))); c.append(el("h4", title), ul); return c; };
    const factor = Math.max(P.volScaleMin, Math.min(P.volScaleMax, P.volRef / Math.max(x.vol == null ? P.volRef : x.vol, 0.10)));
    cols.append(
        col("Why it is proposed", x.rationale),
        col("Catalysts", x.catalysts.length ? x.catalysts : ["No specific catalyst appears in the available data."]),
        col("Main risks", x.risks),
        col("How the amount was set", [
            "Score " + x.score + " − 50 (neutral) = " + (x.score - 50).toFixed(1) + " points above neutral.",
            x.vol != null ? "Risk factor = " + AL.pc(P.volRef, 0) + " ÷ volatility " + AL.pc(x.vol, 0) + " = " + factor.toFixed(2).replace(".", ",") + " (kept between " + P.volScaleMin + " and " + P.volScaleMax + ")." : "Volatility unknown: risk factor 1.",
            "Raw weight = " + x.rawWeight.toFixed(1).replace(".", ",") + ". The investable amount is split in proportion to raw weights, within the position and sector limits.",
            "Target " + AL.eur(x.targetCents) + " → " + x.shares + " whole share(s) × " + AL.eur(x.priceCents) + " = " + AL.eur(x.costCents) + "."
        ]),
        col("Entry strategy", [x.entry.style].concat(x.entry.tranches.map(t => "Step " + t.step + " · " + t.when + ": " + t.shares + " share(s), about " + AL.eur(t.estCents) + ".")))
    );
    d.append(cols);
    return d;
}

function renderAllocation() {
    const box = $("alloc-result");
    box.replaceChildren();
    const p = alloc.plan;
    if (!p) return;
    const A = AL;

    if (alloc.sig !== null && alloc.sig !== portfolioSig()) box.append(alBanner("warning", "Your portfolio changed after this plan was built.", "Build the plan again so it matches your current positions."));
    const built = alloc.builtAt ? "Plan built " + alloc.builtAt.toLocaleString("fr-FR") + " from scores loaded " + (alloc.scoresAt ? new Date(alloc.scoresAt).toLocaleString("fr-FR") : "earlier") + ". " : "";

    if (p.status === "insufficient") {
        box.append(alBanner("error", "No plan can be proposed", p.problems[0] ? p.problems[0].text : "Not enough data."));
        if (p.problems.length > 1) box.append(alPanel("Other notes", alNotes(p.problems.slice(1))));
        if (p.data) box.append(dataPanel(p, built));
        box.append(methodologyPanel(p));
        return;
    }
    if (p.status === "nothing") box.append(alBanner("info", "No purchase is proposed for this capital and horizon", "Keeping the capital in cash is the outcome of the analysis, not an error. Reasons are listed under “Data and limits”."));

    // ----- key figures -----
    const stats = el("div", undefined, "stats");
    stats.append(
        statCard("Capital to invest", A.eur(p.capitalCents)),
        statCard("Proposed purchases (" + A.pc(p.totals.spentCents / p.capitalCents) + ")", A.eur(p.totals.spentCents), "positive"),
        statCard("Cash retained (" + A.pc(p.cash.pct) + ")", A.eur(p.cash.cents)),
        statCard("Orders", String(p.totals.orders)),
        statCard("Horizon", p.horizonInfo.label + " · " + p.horizonInfo.span),
        statCard("Portfolio + new capital", A.eur(p.totals.afterCents))
    );
    box.append(stats);

    // ----- the three scenarios -----
    if (p.scenarios) box.append(scenariosPanel(p));

    // ----- purchases -----
    if (p.purchases.length) {
        const rows = [];
        p.purchases.forEach((x, i) => {
            rows.push([[String(i + 1), "num"], secLink(x.symbol, x.name), kindLabel(x.kind), [String(x.score), "num"], signalBadge(x.signal), [A.eur(x.priceCents), "num nowrap"], [String(x.shares), "num"],
                [A.eur(x.costCents), "num nowrap"], [A.pc(x.pctOfCapital), "num"], [A.pc(x.weightAfter), "num"], x.isNew ? "New" : "Reinforce"]);
            rows.push({ span: true, node: purchaseDetail(x, p.horizon) });
        });
        rows.push({ cls: "total-row", cells: ["", ["Total", "nowrap"], "", "", "", "", [String(p.purchases.reduce((s, x) => s + x.shares, 0)), "num"], [A.eur(p.totals.spentCents), "num nowrap"], [A.pc(p.totals.spentCents / p.capitalCents), "num"], "", ""] });
        box.append(alPanel("Proposed purchases",
            alTable([["#", "num"], "Security", "Type", ["Score", "num"], "Signal", ["Price", "num"], ["Shares", "num"], ["Amount", "num"], ["% of capital", "num"], ["Weight after", "num"], "Position"], rows),
            el("p", "Score = blend of the Scores-page horizon scores for your horizon. Prices come from the scores data (Yahoo, delayed about 15 minutes, not real-time). Weight after = share of (portfolio + new capital).", "muted note")));
    }

    // ----- existing positions -----
    const holdRows = p.holdings.map(h => [secLink(h.symbol, h.name), el("span", h.action, "badge act-" + h.action), [h.valueCents != null ? A.eur(h.valueCents) : "—", "num nowrap"],
        [h.weightBefore != null ? A.pc(h.weightBefore) : "—", "num"], [h.weightAfter != null ? A.pc(h.weightAfter) : "—", "num"], [h.score != null ? String(h.score) : "—", "num"], h.signal ? signalBadge(h.signal) : "—", h.reason]);
    box.append(alPanel("Your existing positions: keep, reinforce or reduce",
        p.holdings.length ? alTable(["Security", "Action", ["Value", "num"], ["Weight now", "num"], ["Weight after", "num"], ["Score", "num"], "Signal", "Why"], holdRows) : el("p", "You have no real position yet" + (p.demoIgnored ? " (demo positions are ignored)" : "") + ", so the whole proposal is new money.", "muted"),
        el("p", "“Reduce” suggestions are not part of the purchases above and are never executed. Positions are valued at the scores-data price when available, otherwise at your last refreshed price.", "muted note")));

    // ----- cash -----
    const bar = el("div", undefined, "cash-bar");
    const inv = el("b", undefined, "invested"), cs = el("b", undefined, "cash");
    inv.style.width = (p.totals.spentCents / p.capitalCents * 100) + "%";
    cs.style.width = (p.cash.cents / p.capitalCents * 100) + "%";
    bar.append(inv, cs);
    const cashRows = p.cash.breakdown.filter(b => b.cents > 0).map(b => [b.label, [A.eur(b.cents), "num nowrap"], [A.pc(b.cents / p.capitalCents), "num"], b.why]);
    box.append(alPanel("Cash to retain",
        el("p", A.eur(p.cash.cents) + " (" + A.pc(p.cash.pct) + " of the new capital) stays in cash.", "measured-note"),
        bar, cashRows.length ? alTable(["Part", ["Amount", "num"], ["% of capital", "num"], "Why"], cashRows) : el("p", "Everything is invested.", "muted"),
        el("p", "Blue = invested, grey = cash." + (p.portfolio.ledgerCashCents ? " Your recorded cash balance in Operations (" + A.eur(p.portfolio.ledgerCashCents) + ") is separate: the capital above is treated as additional." : ""), "muted note")));

    // ----- execution -----
    if (p.execution.length) {
        const rows = [];
        const steps = [...new Set(p.execution.map(r => r.step))];
        for (const step of steps) {
            const group = p.execution.filter(r => r.step === step);
            for (const r of group) rows.push([["Step " + step, "nowrap"], r.when, secLink(r.symbol, r.name), [String(r.shares), "num"], [A.eur(r.estCents), "num nowrap"], [A.eur(r.unitCents), "num nowrap"], r.triggerCents ? "Price around " + A.eur(r.triggerCents) : "—"]);
            rows.push({ cls: "total-row", cells: ["", ["Step " + step + " total", "nowrap"], "", [String(group.reduce((s, r) => s + r.shares, 0)), "num"], [A.eur(group.reduce((s, r) => s + r.estCents, 0)), "num nowrap"], "", ""] });
        }
        const open = el("a", "Operations");
        open.href = "#operations";
        const note = el("p", undefined, "muted note");
        note.append("Meridian places no order. Enter each order yourself at your broker after checking the live price, then record it in ", open, " so your positions and cash stay accurate. Amounts are estimates at the reference price and exclude broker fees. The PEA contribution ceiling and each security's PEA eligibility are not checked here.");
        box.append(alPanel("Execution plan", alTable(["Step", "When", "Security", ["Shares", "num"], ["Est. amount", "num"], ["Reference price", "num"], "Trigger"], rows), note));
    }

    // ----- portfolio diagnostics -----
    const pf = p.portfolio;
    const pfNodes = [];
    if (pf.pricedPositions) {
        const sub = el("div", undefined, "stats");
        sub.append(statCard("Portfolio value", A.eur(pf.valueCents)), statCard("Positions", String(pf.positions)), statCard("Effective positions", pf.effectivePositions ? pf.effectivePositions.toFixed(1).replace(".", ",") : "—"));
        pfNodes.push(sub);
        if (pf.sectors.length) pfNodes.push(alTable(["Sector (Yahoo, or fund name)", ["Value", "num"], ["Weight", "num"]], pf.sectors.map(s => [s.sector, [A.eur(s.cents), "num nowrap"], [A.pc(s.weight), "num"]])));
        pfNodes.push(pf.risks.length ? alNotes(pf.risks) : el("p", "No concentration, overlap or weak-score issue detected in your current portfolio.", "muted"));
    } else pfNodes.push(el("p", "No priced position to analyse.", "muted"));
    pfNodes.push(el("p", "Effective positions = 1 ÷ sum of squared weights: how many equal-sized positions your portfolio behaves like. ETF overlap is estimated from fund names only, because fund holdings are not available.", "muted note"));
    box.append(alPanel("Your portfolio today: risks and diversification", ...pfNodes));

    box.append(answersPanel(p));
    box.append(dataPanel(p, built));
    box.append(methodologyPanel(p));
}

function dataPanel(p, built) {
    const A = AL, d = p.data;
    const nodes = [];
    nodes.push(el("p", built + d.scored + " of " + d.universeSize + " securities of universe.json have usable scores" + (d.asOfOldest ? "; their quotes were measured between " + fmtDateTime(d.asOfOldest) + " and " + fmtDateTime(d.asOfNewest) + " (Paris time)." : "."), "muted"));
    nodes.push(el("p", "Yahoo quotes are delayed about 15 minutes during market hours and are the last close otherwise: they are not real-time prices. Check the live price at your broker before ordering.", "muted note"));
    const reasons = Object.entries(d.excludedReasons);
    if (reasons.length) nodes.push(alNotes(reasons.map(([reason, n]) => n + " security(ies) left out: " + reason + ".")));
    if (p.problems.length) nodes.push(alNotes(p.problems));
    if (p.funnel) {
        const f = p.funnel, P = p.params;
        nodes.push(el("h3", "From the whole universe to the orders"));
        nodes.push(alTable(["Filter", ["Securities left", "num"]], [
            ["Usable score for your horizon", [String(f.scored), "num"]],
            ["Score ≥ " + P.minScore + (P.minScore >= P.signals.buy ? " (Buy)" : " (Accumulate or Buy)"), [String(f.score), "num"]],
            ["Match your answers (type of security, excluded sectors)", [String(f.prefs == null ? f.score : f.prefs), "num"]],
            ["Volatility ≤ " + A.pc(P.maxVol[p.horizon], 0), [String(f.vol), "num"]],
            ["No overlap with an ETF you already hold", [String(f.overlap), "num"]],
            ["Room under the position and sector limits", [String(f.room), "num"]],
            ["Selected (diversification rules)", [String(f.picked), "num"]],
            ["Affordable: at least 1 whole share and " + A.eur(P.minOrderCents), [String(f.affordable), "num"]]
        ]));
        const sg = d.signals;
        nodes.push(el("p", "Signals across the scored universe for your horizon: Buy " + sg.Buy + ", Accumulate " + sg.Accumulate + ", Wait " + sg.Wait + ", Avoid " + sg.Avoid + "." + (d.temperature.share != null ? " " + Math.round(d.temperature.share * 100) + " % of securities have RSI ≥ " + P.hotRsi + "." : ""), "muted note"));
    }
    return alPanel("Data and limits", ...nodes);
}

function methodologyPanel(p) {
    const A = AL, P = A.PARAMS;
    const wrap = el("details", undefined, "panel method");
    wrap.append(el("summary", "Methodology: how every number is calculated"));
    const add = (title, ...nodes) => { wrap.append(el("h3", title), ...nodes); };
    const list = items => { const ul = el("ul"); items.forEach(t => ul.append(el("li", t))); return ul; };
    const h = key => A.HORIZONS[key].label + " (" + A.HORIZONS[key].span + ")";

    add("1. Data", el("p", "Only securities listed in universe.json are considered; none is added. Scores, signals, fundamentals (P/E, growth, margins, debt), technical indicators (trend, momentum, RSI, MACD, volatility) and analyst data come from the same engine as the Scores page (Yahoo Finance via server.py). A security without enough data for your horizon is left out and the reason is shown; nothing is estimated or invented. If too little of the universe is scored, or the quotes are older than " + P.maxQuoteAgeDays + " days, no plan is produced."));
    add("2. Your horizon and the Scores page",
        el("p", "The Scores page scores every security for three horizons. Your horizon is mapped onto them with fixed weights:"),
        alTable(["Your horizon", ["Short score", "num"], ["Medium score", "num"], ["Long score", "num"]], Object.keys(P.blend).map(k => [h(k), ...["short", "medium", "long"].map(e => [A.pc(P.blend[k][e], 0), "num"])])),
        el("p", "A horizon score is used only if at least " + A.pc(P.minCoverage, 0) + " of its factors have data. Signals use the Scores thresholds: Buy ≥ " + P.signals.buy + ", Accumulate ≥ " + P.signals.accumulate + ", Wait ≥ " + P.signals.wait + ", otherwise Avoid."));
    add("3. Which securities can receive money", list([
        "Quoted in EUR, with a price and a blended score of at least " + P.minScore + " (Accumulate or better).",
        "Annualised volatility at most (standard settings; your risk profile moves them, see section 8) " + A.pc(P.maxVol.short, 0) + " (short), " + A.pc(P.maxVol.medium, 0) + " (medium) or " + A.pc(P.maxVol.long, 0) + " (long).",
        "At most " + P.maxPerSector + " stocks per sector and one ETF per exposure; an ETF whose exposure overlaps an ETF you already hold is skipped.",
        "At most " + P.maxOrders + " orders, each at least " + A.eur(P.minOrderCents) + " and at least one whole share."
    ]));
    add("4. How much each one receives", list([
        "Raw weight = (blended score − 50) × risk factor, where risk factor = " + A.pc(P.volRef, 0) + " ÷ volatility, kept between " + P.volScaleMin + " and " + P.volScaleMax + ". Higher score and lower volatility give more money.",
        "The investable amount is shared in proportion to raw weights. A security that would exceed a limit is fixed at the limit and the surplus goes to the others.",
        "Limits are measured on (current portfolio + new capital): a stock at most " + A.pc(P.stockCaps[0], 1) + " (relaxed to " + A.pc(P.stockCaps[1], 1) + " then " + A.pc(P.stockCaps[2], 1) + " only if the limit leaves more than 2 % of the investable amount unplaced), an ETF at most " + A.pc(P.etfCap, 0) + ", a sector at most " + A.pc(P.sectorCap, 0) + " (your existing exposure counts). This plan used " + A.pc(p.capUsed || P.stockCaps[0], 1) + " for stocks.",
        "Amounts are rounded down to whole shares; leftover money buys extra shares where the limits allow, otherwise it stays in cash. Orders that end below the minimum are dropped and their money returns to cash."
    ]));
    add("5. Cash", el("p", "Cash retained = strategic reserve + money that cannot be placed under the limits + rounding. The reserve is " + A.pc(P.reserve.short, 0) + " (short), " + A.pc(P.reserve.medium, 0) + " (medium) or " + A.pc(P.reserve.long, 0) + " (long) of the new capital, plus " + A.pc(P.hotExtra, 0) + " when at least " + A.pc(P.hotShare, 0) + " of the scored securities have RSI ≥ " + P.hotRsi + " (an overheated market)."));
    add("6. Entry strategy", list([
        "Stretched (RSI ≥ " + P.hotRsi + " or price more than 10 % above its 50-day average): three steps, with the second at a pullback to the 50-day average.",
        "Weak trend (RSI ≤ 35 and price below its 50-day average): a starter position, then the rest once the price closes back above that average.",
        "ETF on a long horizon: three equal steps about four weeks apart. Otherwise two steps three to four weeks apart.",
        "Steps never exceed the number of shares bought."
    ]));
    add("7. Keep, reinforce or reduce", list([
        "Reinforce: the position receives money in this plan.",
        "Reduce: its weight after the plan would exceed its limit by more than 2 points (the amount to sell to reach the limit is shown), or its blended score is below " + P.lowWeakBelow + " (no amount is suggested).",
        "Keep: everything else, including securities outside universe.json, which have no score."
    ]));
    const S = P.scenario;
    add("8. Your answers",
        el("p", "Each answer is turned into a parameter. Nothing else changes, and answers left on their default change nothing."),
        alTable(["Answer", "What it changes"], [
            ["Risk profile", "Prudent: volatility ceiling × 0,75, single stock at most " + A.pc(A.PROFILES.prudent.caps[0], 1) + ", +5 points of cash. Dynamic: ceiling × 1,25, single stock at most " + A.pc(A.PROFILES.dynamic.caps[0], 1) + ", −3 points of cash. Balanced: the standard settings."],
            ["Cash", "Less: half of the reserve. More: twice the reserve."],
            ["Number of purchases", "Ceiling on the number of orders (standard: " + P.maxOrders + ")."],
            ["ETFs or stocks", "Only ETFs / only stocks, or a weight × 1,6 for the preferred type."],
            ["Selectivity", "Strong signals only: score ≥ " + P.signals.buy + " instead of " + P.minScore + "."],
            ["Dividends", "Weight × (1 + k × yield), k = 5 (a plus, capped at ×1,25) or 12 (important, capped at ×1,6), yield capped at 8 %."],
            ["Entry", "All at once: one step today. Gradually: up to four steps about a month apart. Otherwise the chart-based entry of section 6."],
            ["Excluded sectors", "These sectors (and ETFs on that theme) are never proposed. Positions you hold are not touched."],
            ["Target return, tolerated loss, holding period", "They do not change the purchases: they define the three scenarios of section 9."]
        ]));
    add("9. The three scenarios",
        el("p", "Let V be the value of the invested capital at the end, as a multiple of what you put in. The model assumes that ln V follows a normal law with mean (μ − σ²/2) × T and standard deviation σ × √T, where T is the holding period."),
        list([
            "σ, the volatility of the portfolio, is computed from the weight and the last-year volatility of each purchase and from assumed correlations: " + A.pc(S.corr.stockStock, 0) + " between two stocks, " + A.pc(S.corr.stockEtf, 0) + " between a stock and an ETF, " + A.pc(S.corr.etfEtf, 0) + " between two ETFs and " + A.pc(S.corr.sameFamily, 0) + " between ETFs with the same exposure. Cash has no volatility.",
            "μ, the assumed yearly return, is " + A.pc(S.muBase, 0) + " for a security with a neutral score (50), plus or minus up to " + A.pc(S.scoreTilt, 0) + " depending on its score (linear: a score of 100 adds " + A.pc(S.scoreTilt, 0) + ", a score of 0 removes it), and " + A.pc(S.cashRate, 0) + " for cash. These are round-number assumptions, not forecasts, and the link between scores and returns is not proven. The table “How sure is this?” shows the result when the securities earn only the cash rate.",
            "Positive = V ≥ (1 + target)^T. Pessimistic = V ≤ 1 − tolerated loss. Neutral = everything in between. The three probabilities come from the normal law and are rounded to whole percents that add up to 100.",
            "“Average outcome in this case” is the mean of V inside each of the three zones (closed-form lognormal formula). The range “9 times out of 10” is the 5th to the 95th percentile."
        ]));
    add("10. Limits of this analysis", list([
        "Exposure and overlap of ETFs are read from their names, because fund holdings are not available; sectors of stocks come from Yahoo.",
        "Scores describe the past and current data; analyst targets and the model probability on each analysis page are estimates, not forecasts.",
        "Broker fees, taxes, the PEA contribution ceiling and each security's PEA eligibility are not taken into account.",
        "The scenario model understates crashes (real returns have fatter tails than a normal law), uses one year of volatility, assumed correlations and assumed returns, and ignores fees and taxes. Its percentages are estimates, not guarantees.",
        "This is a screening and sizing tool, not personalised investment advice. Decisions and orders remain yours."
    ]));
    return wrap;
}

async function refreshAllocation() {
    await loadReco(true);
    if (alloc.plan) await runAllocation();
}

// ---------- NAVIGATION ----------
// Hash routes: #summary, #portfolio, #operations, #evolution, #news, #news/<ticker>, #reco, #reco/<symbol>.

// ---------- PRICE HISTORY (shared by Strategy, Rebalance and Backtest) ----------
const BT = MeridianBacktest;
const ST = MeridianStrategy;
const BT_KEY = pk("financeTerminal.backtest");
const ST_KEY = pk("financeTerminal.strategy");
const TARGET_KEY = pk("financeTerminal.target");
const BT_FIELDS = ["bt-strategy", "bt-target", "bt-lines", "bt-rebalance", "bt-benchmark", "bt-fee", "bt-slip", "bt-start", "bt-split", "bt-capital"];
const ST_FIELDS = ["st-method", "st-target", "st-homebias", "st-lines", "st-capital", "st-mret", "st-rf", "st-window"];
const BT_DEFAULTS = { "bt-strategy": "market", "bt-target": "12", "bt-lines": "6", "bt-rebalance": "yearly", "bt-benchmark": "CW8.PA", "bt-fee": "10", "bt-slip": "5", "bt-start": "", "bt-split": "", "bt-capital": "10000" };
const btState = { data: {}, universe: null, loading: false, failed: {} };

const readJSON = key => { try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (error) { return null; } };
const writeJSON = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch (error) { /* settings are a convenience */ } };
function saveFields(key, ids, checks) {
    const s = {}; ids.forEach(id => { s[id] = $(id).value; }); (checks || []).forEach(id => { s[id] = $(id).checked; });
    writeJSON(key, s);
}
function loadFields(key, ids, checks) {
    const s = readJSON(key);
    if (!s || typeof s !== "object") return;
    ids.forEach(id => { if (typeof s[id] === "string" && [...($(id).options || [])].every(o => true)) $(id).value = s[id]; });
    (checks || []).forEach(id => { if (typeof s[id] === "boolean") $(id).checked = s[id]; });
    ids.forEach(id => { if ($(id).tagName === "SELECT" && $(id).selectedIndex < 0) $(id).selectedIndex = 0; }); // an option that no longer exists
}
const btNum = (id, fallback) => { const raw = String($(id).value).replace(",", ".").trim(); if (raw === "") return fallback; const v = Number(raw); return Number.isFinite(v) ? v : NaN; };
const clampNum = (v, a, b) => Math.max(a, Math.min(b, v));

async function btUniverse() {
    if (btState.universe) return btState.universe;
    btState.universe = await fetchUniverse();
    return btState.universe;
}

async function loadBtHistory(force) {
    if (btState.loading) return;
    btState.loading = true;
    const status = $("bt-load-status"), bar = $("bt-progress-bar"), text = $("bt-progress-text"), box = $("bt-progress");
    $("bt-load").disabled = true; box.hidden = false; status.textContent = ""; btState.failed = {};
    try {
        const universe = await btUniverse();
        const symbols = [...new Set(universe.map(u => u.symbol).concat([$("bt-benchmark").value, "CW8.PA"]))];
        const queue = symbols.filter(s => force || !btState.data[s]);
        let done = 0; const total = queue.length;
        text.textContent = total ? "0 / " + total : "";
        const worker = async () => {
            while (queue.length) {
                const symbol = queue.shift();
                try {
                    const response = await fetch("/api/bt-history?symbol=" + encodeURIComponent(symbol) + (force ? "&fresh=1" : ""));
                    const data = await response.json();
                    if (!response.ok || data.error) throw new Error(data.error || "server error " + response.status);
                    if (!Array.isArray(data.d) || !Array.isArray(data.p) || data.d.length < 2) throw new Error("no price history");
                    btState.data[symbol] = { d: data.d, p: data.p, adjusted: data.adjusted, fetchedAt: data.fetchedAt, stale: !!data.stale };
                } catch (error) { btState.failed[symbol] = error.message || "failed"; }
                done++; bar.style.width = (total ? done / total * 100 : 100) + "%"; text.textContent = done + " / " + total;
            }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
    } catch (error) {
        status.textContent = "Cannot load the history: " + (error && error.message ? error.message : "the server did not answer") + ". Run “python server.py” and open http://localhost:8000";
    } finally {
        btState.loading = false; $("bt-load").disabled = false; box.hidden = true;
        btRefreshStatus();
        if (currentView === "rebalance") renderRebalance();
    }
}

function historyReady() {
    const universe = btState.universe || [];
    const have = universe.filter(u => btState.data[u.symbol]).length;
    return universe.length > 0 && have >= Math.max(10, universe.length * 0.5);
}
function btRefreshStatus() {
    const universe = btState.universe || [];
    const have = universe.filter(u => btState.data[u.symbol]).length, failed = Object.keys(btState.failed);
    const bench = $("bt-benchmark").value, benchOk = !!btState.data[bench];
    const status = $("bt-load-status");
    if (btState.universe) {
        const dates = Object.values(btState.data).map(h => h.d[h.d.length - 1]).sort();
        const adj = Object.values(btState.data).filter(h => !h.adjusted).length;
        status.textContent = have + " of " + universe.length + " securities loaded" + (dates.length ? " · latest price " + fmtDay(dates[dates.length - 1]) : "")
            + (failed.length ? " · failed: " + failed.slice(0, 8).join(", ") + (failed.length > 8 ? "…" : "") + " (they are simply left out)" : "")
            + (adj ? " · " + adj + " without dividend adjustment" : "")
            + (have && !benchOk ? " · the benchmark " + bench + " is missing for the backtest." : "");
    }
    const ready = historyReady();
    $("bt-run").disabled = !(benchOk && ready); $("bt-compare").disabled = !(benchOk && ready);
    $("st-run").disabled = !ready; $("st-compare").disabled = !ready; $("sc-run").disabled = !ready;
}

// On opening a page, take what is already on the server's disk (no Yahoo call), so a second visit needs no download.
async function btPreload() {
    try {
        const queue = (btState.universe || []).map(u => u.symbol).concat(["CW8.PA", "CACC.PA"]).filter((s, i, arr) => arr.indexOf(s) === i && !btState.data[s]);
        const worker = async () => {
            while (queue.length) {
                const symbol = queue.shift();
                try {
                    const response = await fetch("/api/bt-history?cacheonly=1&symbol=" + encodeURIComponent(symbol));
                    if (!response.ok) continue;
                    const data = await response.json();
                    if (!Array.isArray(data.d) || !Array.isArray(data.p) || data.d.length < 2) continue;
                    btState.data[symbol] = { d: data.d, p: data.p, adjusted: data.adjusted, fetchedAt: data.fetchedAt, stale: !!data.old };
                } catch (error) { /* not cached: the Load button will fetch it */ }
            }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
    } finally { btRefreshStatus(); if (currentView === "rebalance") renderRebalance(); }
}

const btEur = v => AL.eur(Math.round(v * 100));
const eur0Fmt = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const eur0 = v => eur0Fmt.format(Math.round(v));
const btPc = (v, d) => (v == null || !Number.isFinite(v) ? "—" : AL.pc(v, d == null ? 1 : d));
const btSigned = v => (v == null || !Number.isFinite(v) ? "—" : signedPc(v, 1));
const btNumFmt = (v, d) => (v == null || !Number.isFinite(v) ? "—" : v.toFixed(d == null ? 2 : d).replace(".", ","));
const lastPrice = symbol => { const h = btState.data[symbol]; return h && h.p.length ? { price: h.p[h.p.length - 1], date: h.d[h.d.length - 1] } : null; };
const portfolioValue = () => assets.reduce((s, a) => s + (Number(a.shares) || 0) * (Number(a.priceCents) || Number(a.avgCostCents) || 0) / 100, 0);
const FAMILY_NAMES = { core: "Core", regional: "Region", country: "Country", factor: "Style", sector: "Sector / theme", stock: "Stock" };

// ---------- STRATEGY PAGE (strategy.js does the maths) ----------
const stState = { result: null, current: null };

function stReadOptions() {
    const method = $("st-method").value;
    return {
        options: { method, targetVol: btNum("st-target", 12) / 100, homeBias: btNum("st-homebias", 0) / 100, maxLines: Number($("st-lines").value),
            windowMonths: Number($("st-window").value), allowCash: $("st-cash").checked, includeStocks: $("st-stocks").checked },
        assumptions: { marketReturn: btNum("st-mret", 6.5) / 100, riskFree: btNum("st-rf", 2) / 100, cashReturn: 0 },
        capital: btNum("st-capital", null)
    };
}
function stValidate(x) {
    const o = x.options, a = x.assumptions;
    if (!(o.targetVol >= 0.02 && o.targetVol <= 0.4)) return "The target volatility must be between 2 and 40 % per year.";
    if (!(o.homeBias >= 0 && o.homeBias <= 0.5)) return "The extra weight on Europe must be between 0 and 50 %.";
    if (!(a.marketReturn >= 0 && a.marketReturn <= 0.15)) return "The expected return of world equities must be between 0 and 15 % per year.";
    if (!(a.riskFree >= -0.01 && a.riskFree <= 0.1)) return "The euro short rate must be between −1 and 10 % per year.";
    if (!(a.marketReturn > a.riskFree)) return "World equities must be expected to earn more than the short rate.";
    if (x.capital !== null && !(x.capital >= 100)) return "The amount must be at least 100 EUR (or empty).";
    return "";
}
function stSyncFields() {
    const m = $("st-method").value;
    document.querySelectorAll("[data-st]").forEach(n => { n.hidden = !n.dataset.st.split(" ").includes(m); });
    $("st-method-note").textContent = ST.METHOD_NOTES[m] || "";
}
function stInput() { return { data: btState.data, universe: (btState.universe || []).filter(u => btState.data[u.symbol]) }; }

function stFrontierChart(r, current) {
    const W = 760, H = 340, L = 56, R = 18, T = 26, B = 40;
    const pts = r.frontier.filter(p => p.vol > 0), core = r.blocks.filter(b => ["world", "sp500", "europe", "japan", "em"].includes(b.group));
    const chosen = { vol: r.stats.vol, ret: r.stats.ret };
    const cashPt = r.cash > 0 ? [{ vol: 0, ret: r.equilibrium.assumptions.cashReturn }] : [];
    const all = pts.concat(r.blocks, [chosen], current ? [current] : [], cashPt).filter(p => p.vol <= 0.45);
    const vols = all.map(p => p.vol), rets = all.map(p => p.ret);
    const minV = cashPt.length ? 0 : Math.max(0, Math.min(...vols) - 0.02), maxV = Math.max(...vols) + 0.015;
    const minR = Math.min(...rets) - 0.004, maxR = Math.max(...rets) + 0.004;
    const X = v => L + (Math.min(Math.max(v, minV), maxV) - minV) / (maxV - minV) * (W - L - R), Y = v => T + (maxR - v) / (maxR - minR) * (H - T - B);
    const wrap = el("div", undefined, "sc-chart st-chart");
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart sc-svg", role: "img", "aria-label": "Efficient frontier: expected return against expected volatility" });
    for (let i = 0; i <= 4; i++) { const v = minR + (maxR - minR) * i / 4; svg.append(svgEl("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: "gl" })); svg.append(svgEl("text", { x: L - 6, y: Y(v) + 3, "text-anchor": "end", class: "tx" }, AL.pc(v, 1))); }
    for (let i = 0; i <= 4; i++) { const v = minV + (maxV - minV) * i / 4; svg.append(svgEl("text", { x: X(v), y: H - 22, "text-anchor": "middle", class: "tx" }, AL.pc(v, 0))); }
    svg.append(svgEl("text", { x: (W + L) / 2, y: H - 6, "text-anchor": "middle", class: "tx" }, "Expected volatility per year →"));
    svg.append(svgEl("text", { x: 4, y: 12, class: "tx" }, "Expected return per year ↑"));
    for (const b of r.blocks) { const c = svgEl("circle", { cx: X(b.vol), cy: Y(b.ret), r: core.includes(b) ? 4.5 : 2.5, class: core.includes(b) ? "st-dot core" : "st-dot" }); c.append(svgEl("title", {}, b.label + ": " + AL.pc(b.ret, 1) + " expected, volatility " + AL.pc(b.vol, 1))); svg.append(c); }
    const placed = []; // labels of the core blocks, moved down when they would overlap
    core.slice().sort((a, b) => Y(a.ret) - Y(b.ret)).forEach(b => {
        let x = X(b.vol) + 7, y = Y(b.ret) - 6;
        while (placed.some(p => Math.abs(p.y - y) < 12 && Math.abs(p.x - x) < 110)) y += 12;
        placed.push({ x, y });
        svg.append(svgEl("text", { x: Math.min(x, W - R - 100), y, class: "tx st-lab" }, b.label.replace(/ \(.*\)/, "")));
    });
    if (pts.length > 1) svg.append(svgEl("path", { d: pts.map((p, i) => (i ? "L" : "M") + X(p.vol).toFixed(1) + " " + Y(p.ret).toFixed(1)).join(" "), class: "st-frontier" }));
    if (cashPt.length) svg.append(svgEl("path", { d: "M" + X(0) + " " + Y(cashPt[0].ret) + " L" + X(chosen.vol / (1 - r.cash)) + " " + Y((chosen.ret - r.cash * cashPt[0].ret) / (1 - r.cash)), class: "st-cashline" }));
    if (current) { const d = svgEl("rect", { x: X(current.vol) - 6, y: Y(current.ret) - 6, width: 12, height: 12, class: "st-current", transform: `rotate(45 ${X(current.vol)} ${Y(current.ret)})` }); d.append(svgEl("title", {}, "Your portfolio today: " + AL.pc(current.ret, 1) + ", volatility " + AL.pc(current.vol, 1))); svg.append(d); }
    const c = svgEl("circle", { cx: X(chosen.vol), cy: Y(chosen.ret), r: 8, class: "st-chosen" }); c.append(svgEl("title", {}, "Proposed allocation: " + AL.pc(chosen.ret, 1) + ", volatility " + AL.pc(chosen.vol, 1))); svg.append(c);
    wrap.append(svg);
    const legend = el("ul", undefined, "sc-legend");
    const item = (cls, text) => { const li = el("li"); li.append(el("i", undefined, "sw " + cls), text); legend.append(li); };
    item("st-sw-frontier", "Efficient frontier (best expected return for each volatility, with the caps)"); item("st-sw-chosen", "Proposed allocation"); if (current) item("st-sw-current", "Your portfolio today"); item("st-sw-dot", "Each ETF family (hover for details)");
    if (cashPt.length) item("st-sw-cash", "Mixing with cash");
    wrap.append(legend);
    return wrap;
}

function stCards(r, capital) {
    const s = r.stats, h = r.history, p = ST.projection(s.ret, s.vol, 5, capital || 10000);
    const box = el("div", undefined, "kpis st-kpis");
    const card = (label, value, sub) => { const d = el("div", undefined, "panel"); d.append(el("p", label, "muted"), el("p", value, "kpi num")); if (sub) d.append(el("p", sub, "muted small")); box.append(d); };
    card("Expected return", btPc(s.ret) + " / year", "model assumption, not a forecast");
    card("Expected volatility", btPc(s.vol) + " / year", "World equities ≈ " + btPc(r.equilibrium.marketVol));
    card("Return ÷ risk", btNumFmt(s.sharpe), "Sharpe ratio, above the short rate");
    card("Worst fall, last " + Math.round(r.model.months / 12) + " years", btPc(h.maxDrawdown, 0), "these weights, replayed");
    card("In 5 years, for " + eur0(capital || 10000), eur0(p.p10) + " – " + eur0(p.p90), "8 chances in 10 · median " + eur0(p.p50));
    card("Chance of a loss after 5 years", btPc(p.probLoss, 0), "normal-law approximation");
    return box;
}

function stResultNodes(r, capital) {
    const nodes = [], cur = stState.current;
    const panel = el("div", undefined, "panel");
    panel.append(el("h2", "Proposed allocation: " + ST.METHODS[r.method]), el("p", ST.METHOD_NOTES[r.method], "muted"));
    if (r.note) panel.append(el("p", r.note, "advice-note"));
    panel.append(stCards(r, capital));
    const rows = r.lines.map(l => [el("span", l.name + " (" + l.symbol.replace(".PA", "") + ")"), FAMILY_NAMES[l.type] || l.type, [btPc(l.weight, 1), "num"], [btEur(l.weight * capital), "num"], [btPc(l.expected, 1), "num"], [btPc(l.vol, 0), "num"], [btPc(l.risk * (1 - r.cash), 0), "num"]]);
    if (r.cash > 0) rows.push(["Cash kept in the PEA (0 %)", "Cash", [btPc(r.cash, 1), "num"], [btEur(r.cash * capital), "num"], [btPc(0, 1), "num"], [btPc(0, 0), "num"], [btPc(0, 0), "num"]]);
    panel.append(alTable(["Line", "Family", ["Weight", "num"], ["Amount", "num"], ["Expected return", "num"], ["Volatility", "num"], ["Share of the risk", "num"]], rows));
    const actions = el("div", undefined, "alloc-actions");
    const adopt = el("button", "Use as my target allocation", "btn primary"); adopt.type = "button"; adopt.id = "st-adopt";
    adopt.addEventListener("click", () => {
        writeJSON(TARGET_KEY, { method: r.method, label: ST.METHODS[r.method], adoptedOn: new Date().toISOString().slice(0, 10), cash: r.cash,
            lines: r.lines.map(l => ({ group: l.group, symbol: l.symbol, name: l.name, weight: l.weight / (1 - r.cash || 1) })),
            expected: { ret: r.stats.ret, vol: r.stats.vol }, options: r.options });
        adopt.textContent = "Saved as your target ✓"; renderTargetSummary();
    });
    const go = el("a", "Go to Rebalance", "btn"); go.href = "#rebalance";
    actions.append(adopt, go); panel.append(actions);
    nodes.push(panel);

    const p2 = el("div", undefined, "panel");
    p2.append(el("h3", "Where it sits among all possible mixes", "sc-sub"), stFrontierChart(r, cur && cur.covered > 0.5 ? cur : null));
    p2.append(el("p", "Expected returns come from market equilibrium (the prior of the Black-Litterman model): each family is expected to earn the short rate plus a premium proportional to its risk shared with the world market, scaled so that world equities earn " + btPc(r.equilibrium.assumptions.marketReturn) + " a year. Nothing here comes from past performance, which is far too noisy to build on.", "muted note"));
    nodes.push(p2);

    const p3 = el("div", undefined, "panel");
    p3.append(el("h3", "Compared with your portfolio today", "sc-sub"));
    if (cur && cur.total > 0) {
        const line = (label, a, b) => [label, [a, "num"], [b, "num"]];
        p3.append(alTable(["", ["Today", "num"], ["Proposed", "num"]], [
            line("Expected return per year", btPc(cur.ret), btPc(r.stats.ret)), line("Expected volatility per year", btPc(cur.vol), btPc(r.stats.vol)),
            line("Return ÷ risk (Sharpe)", btNumFmt(cur.sharpe), btNumFmt(r.stats.sharpe)), line("Worst fall over the period", btPc(cur.history.maxDrawdown, 0), btPc(r.history.maxDrawdown, 0)),
            line("Worst 12 months", btSigned(cur.history.worst12m), btSigned(r.history.worst12m)), line("Diversification (1 = none)", btNumFmt(cur.diversificationRatio), btNumFmt(r.stats.diversificationRatio))]));
        if (cur.unmatched.length) p3.append(el("p", "Not included in “Today” (" + btPc(1 - cur.covered, 0) + " of the portfolio): " + cur.unmatched.map(u => u.name || u.ticker).join(", ") + ". Individual stocks outside the satellite list have no long history here.", "muted note"));
    } else p3.append(el("p", "Add your positions (with prices) to compare them with the proposal.", "muted"));
    nodes.push(p3);

    const p4 = el("div", undefined, "panel bt-warnings");
    p4.append(el("h3", "How it is built and its limits", "sc-sub"));
    const ul = el("ul", undefined, "advice-list advice-warn");
    ["Risks (volatilities, correlations) are measured on monthly returns from " + r.model.from + " to " + r.model.to + " (" + r.model.months + " months), shrunk by 25 % towards the average correlation to reduce estimation noise. Funds launched recently are completed by older funds following the same index (or, for MSCI ACWI, by MSCI World 88 % + Emerging 12 %).",
        "A PEA can only hold equities: there are no bond ETFs to dampen falls. Even the calmest mix fell by a third or more in past crises (2008, March 2020). Below about 10 % of volatility, only cash really reduces risk.",
        "The expected returns are long-term assumptions (10 years and more), not forecasts for the next months. Over 5 years, results spread widely around them.",
        "Weights are capped (single region, country 15 %, sector 10 %, stock 3 %) and limited to a few lines to stay simple to hold with whole shares.",
        "This is a decision aid, not personalised investment advice: it ignores your other savings, your taxes and your goals."].forEach(t => ul.append(el("li", t)));
    if (r.model.excluded.length) ul.append(el("li", "Left out for lack of history (fewer than 36 months): " + r.model.excluded.map(x => x.key).join(", ") + "."));
    p4.append(ul);
    nodes.push(p4);
    return nodes;
}

function stCurrent(result) {
    const c = ST.currentByGroup(assets, btState.universe || []);
    if (!(c.total > 0)) return null;
    const ev = ST.evaluate(result, c.byGroup);
    const coveredValue = Object.values(c.byGroup).reduce((a, b) => a + b, 0);
    return Object.assign(ev, { total: c.total, unmatched: c.unmatched, covered: ev.covered * coveredValue / c.total });
}

function runStrategy() {
    const error = $("st-error"), out = $("st-result");
    error.textContent = "";
    const x = stReadOptions(), problem = stValidate(x);
    if (problem) { error.textContent = problem; return; }
    saveFields(ST_KEY, ST_FIELDS, ["st-cash", "st-stocks"]);
    const capital = x.capital || Math.round(portfolioValue()) || 10000;
    $("st-run").disabled = true; out.replaceChildren(el("p", "Computing…", "muted note"));
    setTimeout(() => {
        try {
            const r = ST.build(Object.assign(stInput(), { options: x.options, assumptions: x.assumptions }));
            stState.result = r; stState.current = stCurrent(r);
            out.replaceChildren(...stResultNodes(r, capital));
        } catch (failure) {
            out.replaceChildren();
            error.textContent = "Cannot build the allocation: " + (failure && failure.message ? failure.message : "unknown error");
        } finally { btRefreshStatus(); }
    }, 30);
}

function compareStrategies() {
    const error = $("st-error"), out = $("st-result");
    error.textContent = "";
    const x = stReadOptions(), problem = stValidate(x);
    if (problem) { error.textContent = problem; return; }
    $("st-compare").disabled = true; out.replaceChildren(el("p", "Computing the five methods…", "muted note"));
    setTimeout(() => {
        try {
            const rows = Object.keys(ST.METHODS).map(method => {
                const r = ST.build(Object.assign(stInput(), { options: Object.assign({}, x.options, { method }), assumptions: x.assumptions }));
                return [ST.METHODS[method], [btPc(r.stats.ret), "num"], [btPc(r.stats.vol), "num"], [btNumFmt(r.stats.sharpe), "num"], [btPc(r.history.maxDrawdown, 0), "num"], [btPc(r.cash, 0), "num"], r.lines.map(l => l.symbol.replace(".PA", "") + " " + Math.round(l.weight * 100) + " %").join(" · ")];
            });
            const panel = el("div", undefined, "panel");
            panel.append(el("h2", "The five methods side by side"), alTable(["Method", ["Expected return", "num"], ["Volatility", "num"], ["Return ÷ risk", "num"], ["Worst fall (replayed)", "num"], ["Cash", "num"], "Lines"], rows));
            panel.append(el("p", "Same risk model and assumptions for all. Expected returns are equilibrium assumptions, so differences between methods mostly come from risk. To see how each one behaved out of sample, use the Backtest page.", "muted note"));
            out.replaceChildren(panel);
        } catch (failure) {
            out.replaceChildren();
            error.textContent = "Cannot compare: " + (failure && failure.message ? failure.message : "unknown error");
        } finally { btRefreshStatus(); }
    }, 30);
}

function renderStrategy() { stSyncFields(); btRefreshStatus(); }

// ---------- TARGET (saved by Strategy, used by Rebalance and the Summary) ----------
function loadTarget() {
    const t = readJSON(TARGET_KEY);
    return t && Array.isArray(t.lines) && t.lines.length ? t : null;
}
function targetRows(target, universe) {
    const c = ST.currentByGroup(assets, universe);
    const targetGroups = new Set(target.lines.map(l => l.group));
    const outside = [];
    for (const a of assets) {
        const price = (Number(a.priceCents) || Number(a.avgCostCents) || 0) / 100, value = (Number(a.shares) || 0) * price;
        if (!(value > 0)) continue;
        const g = ST.groupOfHolding(a, universe);
        if (!g || !targetGroups.has(g)) outside.push({ group: g, symbol: a.symbol || a.ticker, ticker: a.ticker, name: a.name || a.ticker, value, shares: Number(a.shares) || 0, price });
    }
    const others = outside.reduce((s, x) => s + x.value, 0);
    return { c, others, outside };
}
function renderTargetSummary() {
    const box = $("target-summary"); if (!box) return;
    const t = loadTarget();
    if (!t) { box.replaceChildren(el("p", "No target allocation yet. Build one on the Strategy page and press “Use as my target allocation”.", "muted")); return; }
    const universe = btState.universe;
    const head = el("p", undefined, "muted");
    head.append(el("strong", t.label), " · adopted on " + fmtDay(t.adoptedOn) + " · expected " + btPc(t.expected.ret) + " a year for a volatility of " + btPc(t.expected.vol) + ".");
    if (!universe) { box.replaceChildren(head); btUniverse().then(renderTargetSummary).catch(() => {}); return; }
    const { c, others } = targetRows(t, universe);
    const plan = ST.rebalance({ target: t.lines.map(l => Object.assign({}, l, { weight: l.weight * (1 - (t.cash || 0)) })), cash: t.cash || 0, current: c.byGroup, othersValue: others, contribution: 0 });
    const worst = plan.rows.reduce((m, r) => (Math.abs(r.drift) > Math.abs(m.drift) ? r : m), plan.rows[0]);
    const next = new Date(t.adoptedOn + "T12:00:00"); next.setFullYear(next.getFullYear() + 1);
    const state = el("p", plan.needsRebalance ? "Out of its bands: largest gap " + (worst.name || worst.group) + " " + (worst.drift >= 0 ? "+" : "−") + btNumFmt(Math.abs(worst.drift) * 100, 1) + " points. Put new money into the lines below target (Rebalance page)."
        : "Within its bands (largest gap " + btNumFmt(Math.abs(worst.drift) * 100, 1) + " points). Next review: " + fmtDay(next.toISOString().slice(0, 10)) + ".", plan.needsRebalance ? "advice-note" : "muted");
    box.replaceChildren(head, state);
}

// ---------- REBALANCE PAGE ----------
function renderRebalance() {
    const t = loadTarget(), info = $("rb-target");
    $("rb-run").disabled = !t;
    if (!t) { info.replaceChildren(el("p", "No target yet: build an allocation on the Strategy page and press “Use as my target allocation”.", "muted")); $("rb-result").replaceChildren(); return; }
    info.replaceChildren(el("p", "Target: " + t.label + " (adopted on " + fmtDay(t.adoptedOn) + ") · " + t.lines.map(l => l.symbol.replace(".PA", "") + " " + btPc(l.weight * (1 - (t.cash || 0)), 0)).join(" · ") + (t.cash ? " · cash " + btPc(t.cash, 0) : ""), "muted"));
    if (btState.universe) runRebalance(true);
}
function runRebalance(quiet) {
    const t = loadTarget(), error = $("rb-error"), out = $("rb-result");
    error.textContent = "";
    if (!t) return;
    const contribution = btNum("rb-contrib", 0), band = btNum("rb-band", 5) / 100, rel = btNum("rb-rel", 25) / 100;
    if (!(contribution >= 0 && contribution <= 1e7)) { if (!quiet) error.textContent = "The new money must be between 0 and 10,000,000 EUR."; return; }
    if (!(band > 0 && band <= 0.5) || !(rel > 0 && rel <= 1)) { if (!quiet) error.textContent = "Bands: between 0 and 50 points, and between 0 and 100 % of the target."; return; }
    const universe = btState.universe || [];
    const { c, others, outside } = targetRows(t, universe);
    const prices = {}, priceDates = {};
    for (const l of t.lines) {
        const held = assets.find(a => (a.symbol || "").toUpperCase() === l.symbol.toUpperCase() && a.priceCents > 0);
        const hist = lastPrice(l.symbol);
        if (held) { prices[l.symbol] = held.priceCents / 100; priceDates[l.symbol] = held.priceDate || ""; }
        else if (hist) { prices[l.symbol] = hist.price; priceDates[l.symbol] = hist.date; }
    }
    const plan = ST.rebalance({ target: t.lines.map(l => Object.assign({}, l, { weight: l.weight * (1 - (t.cash || 0)) })), cash: t.cash || 0, current: c.byGroup, othersValue: others, outside,
        contribution, prices, allowSells: $("rb-sells").checked, bandPoints: band, bandRelative: rel });
    const nodes = [], panel = el("div", undefined, "panel");
    panel.append(el("h2", plan.needsRebalance ? "Out of the bands: rebalancing is due" : "Within the bands"));
    panel.append(el("p", plan.needsRebalance ? "At least one line is more than " + btNumFmt(band * 100, 0) + " points (or " + btPc(rel, 0) + " of its target) away. " + (contribution > 0 ? "The orders below use the new money first." : "Add new money above to correct it without selling, or allow sales.")
        : contribution > 0 ? "Nothing urgent: the new money is spread so as to keep the portfolio on target." : "Nothing to do until the next yearly review, unless you add money.", "muted"));
    const rows = plan.rows.map(r => [el("span", (r.name || r.group) + " (" + r.symbol.replace(".PA", "") + ")"), [btPc(r.target, 1), "num"], [btPc(r.weightNow, 1), "num"],
        [(r.drift >= 0 ? "+" : "−") + btNumFmt(Math.abs(r.drift) * 100, 1), "num " + (plan.outOfBand.includes(r.group) ? "neg" : "")],
        [r.buy > 0 ? (r.buyShares != null ? r.buyShares + " × " + btEur(r.price) + " = " + btEur(r.buy) : btEur(r.buy)) : "—", "num"],
        [r.sell > 0 ? (r.sellShares ? "about " + r.sellShares + " shares (" + btEur(r.sell) + ")" : btEur(r.sell)) : "—", "num"], [btPc(r.weightAfter, 1), "num"]]);
    for (const x of plan.outside) rows.push({ cls: "rb-outside", cells: [el("span", x.name + " (outside the target)"), [btPc(0, 0), "num"], [btPc(x.weightNow, 1), "num"], ["+" + btNumFmt(x.weightNow * 100, 1), "num"], ["—", "num"],
        [x.sell > 0 ? "all " + x.shares + " shares (" + btEur(x.sell) + ")" : "—", "num"], [btPc(x.weightAfter, 1), "num"]] });
    panel.append(alTable(["Line", ["Target", "num"], ["Today", "num"], ["Gap (points)", "num"], ["Buy", "num"], ["Sell", "num"], ["After", "num"]], rows));
    const missing = plan.rows.filter(r => !(r.price > 0)).map(r => r.symbol);
    const notes = [];
    if (missing.length) notes.push("No price yet for " + missing.join(", ") + ": load the price history (above) to get a number of shares.");
    const usedDates = Object.values(priceDates).filter(Boolean).sort();
    if (usedDates.length) notes.push("Prices used: your last quotes, or the last close of the history (" + fmtDay(usedDates[0]) + "). Check the live price before ordering; order with a limit.");
    if (plan.leftover > 0.5) notes.push(btEur(plan.leftover) + " of the new money is left over (less than one share).");
    if (t.cash > 0) notes.push("Your target keeps " + btPc(t.cash, 0) + " in cash: that part is not invested.");
    notes.forEach(n => panel.append(el("p", n, "muted note")));
    nodes.push(panel);
    if (plan.othersWeight > 0.005) {
        const p2 = el("div", undefined, "panel");
        const list = outside.map(x => x.name + (x.group ? " [" + x.group + "]" : "") + " " + btEur(x.value));
        p2.append(el("h3", "Outside the target: " + btPc(plan.othersWeight, 0) + " of the portfolio", "sc-sub"), el("p", list.join(" · "), "muted"),
            el("p", "These lines count in the total but have no target. Keep them as a satellite (at most 10 to 15 % of the portfolio is the usual limit), or sell them and buy the target lines; in a PEA a sale is not taxed, only charged by the broker.", "muted note"));
        nodes.push(p2);
    }
    const p3 = el("div", undefined, "panel");
    p3.append(el("h3", "Rules to stick to", "sc-sub"));
    const ul = el("ul", undefined, "advice-list");
    ["Look once a year (or when you add money). Act only on lines outside the bands: more frequent rebalancing mostly adds fees.",
        "New money first: it costs nothing extra at BoursoBank on the 0 % ETFs, whereas a sale is charged.",
        "Do not change the target after a fall or a rise: the target is changed only when your situation or your horizon changes.",
        "Invest regularly (for example every month): it spreads the entry price and keeps the habit."].forEach(x => ul.append(el("li", x)));
    p3.append(ul); nodes.push(p3);
    out.replaceChildren(...nodes);
}

// ---------- BACKTEST PAGE (walk-forward test of the allocation methods) ----------
function btReadOptions() {
    const method = $("bt-strategy").value;
    return {
        strategy: method, rebalance: $("bt-rebalance").value, feeBps: btNum("bt-fee", 10), slippageBps: btNum("bt-slip", 5),
        initialCapital: btNum("bt-capital", 10000), startDate: $("bt-start").value || null, splitDate: $("bt-split").value || null,
        targetVol: btNum("bt-target", 12) / 100, maxLines: Number($("bt-lines").value), minHistoryMonths: 36
    };
}
function btValidate(o) {
    if (!(o.feeBps >= 0 && o.feeBps <= 500) || !(o.slippageBps >= 0 && o.slippageBps <= 500)) return "Fees and slippage must be between 0 and 500 basis points.";
    if (!(o.initialCapital >= 100)) return "The starting capital must be at least 100 EUR.";
    if (!(o.targetVol >= 0.02 && o.targetVol <= 0.4)) return "The target volatility must be between 2 and 40 % per year.";
    if (o.startDate && o.splitDate && o.splitDate <= o.startDate) return "The out-of-sample date must come after the start date.";
    return "";
}
// a percentage saved by the Strategy form ("6,5") -> 0.065; missing or empty -> the default
function savedPct(v, d) { if (v == null || String(v).trim() === "") return d; const x = Number(String(v).replace(",", ".")); return Number.isFinite(x) ? x / 100 : d; }
function stAssumptions() { const s = readJSON(ST_KEY) || {}; const a = { marketReturn: savedPct(s["st-mret"], 0.065), riskFree: savedPct(s["st-rf"], 0.02), cashReturn: 0 }; return a.marketReturn > a.riskFree ? a : { marketReturn: 0.065, riskFree: 0.02, cashReturn: 0 }; }
function btAssumptions() { return stAssumptions(); }
function btRun(options) {
    const universe = (btState.universe || []).filter(u => btState.data[u.symbol]);
    const reference = universe.filter(u => u.preferred && ["sp500", "europe", "japan", "em"].includes(u.group));
    const allocator = ST.allocatorFor(options.strategy, universe, { targetVol: options.targetVol, maxLines: options.maxLines }, btAssumptions());
    const result = BT.run({ data: btState.data, universe, referenceUniverse: reference, benchmark: $("bt-benchmark").value, options: Object.assign({}, options, { allocator }) });
    result.fallbacks = allocator.fallbacks.slice();
    return result;
}

function btCurves(r) {
    const W = 780, H = 320, L = 78, R = 16, T = 14, B = 34, n = r.dates.length;
    const wrap = el("div", undefined, "sc-chart bt-chart");
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart sc-svg", role: "img", "aria-label": "Value of the method, of the benchmark and of the four regions in equal parts over time" });
    const series = [["strategy", r.strategy, "bt-c-strategy"], ["benchmark", r.benchmark, "bt-c-bench"]].concat(r.equalWeight ? [["equal", r.equalWeight, "bt-c-equal"]] : []);
    const all = [].concat(...series.map(s => s[1]));
    let lo = Math.min(...all), hi = Math.max(...all); const pad = (hi - lo) * 0.05; lo -= pad; hi += pad;
    const X = i => L + i / (n - 1) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    for (let i = 0; i <= 4; i++) { const v = lo + (hi - lo) * i / 4; svg.append(svgEl("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: "gl" })); svg.append(svgEl("text", { x: L - 6, y: Y(v) + 3, "text-anchor": "end", class: "tx" }, btEur(v))); }
    const years = []; r.dates.forEach((d, i) => { if (i === 0 || d.slice(0, 4) !== r.dates[i - 1].slice(0, 4)) years.push([i, d.slice(0, 4)]); });
    const step = Math.ceil(years.length / 8);
    years.forEach(([i, y], k) => { if (k % step === 0) svg.append(svgEl("text", { x: X(i), y: H - 12, "text-anchor": "middle", class: "tx" }, y)); });
    if (r.split) { const cut = r.dates.findIndex(d => d >= r.split.date); if (cut > 0) { svg.append(svgEl("rect", { x: X(cut), y: T, width: W - R - X(cut), height: H - T - B, class: "bt-oos" })); svg.append(svgEl("text", { x: X(cut) + 6, y: T + 12, class: "tx" }, "out of sample")); } }
    for (const [, vals, cls] of series) svg.append(svgEl("path", { d: vals.map((v, i) => (i ? "L" : "M") + X(i).toFixed(1) + " " + Y(v).toFixed(1)).join(" "), class: "bt-line " + cls }));
    const cross = svgEl("line", { y1: T, y2: H - B, class: "sc-cross", visibility: "hidden" }); svg.append(cross);
    const readout = el("p", "Move the pointer over the chart to read the values at a given date.", "muted small sc-readout");
    svg.addEventListener("pointermove", ev => {
        const box = svg.getBoundingClientRect(), x = (ev.clientX - box.left) / box.width * W;
        const i = clampNum(Math.round((x - L) / (W - L - R) * (n - 1)), 0, n - 1);
        cross.setAttribute("x1", X(i)); cross.setAttribute("x2", X(i)); cross.setAttribute("visibility", "visible");
        readout.textContent = fmtDay(r.dates[i]) + ": method " + btEur(r.strategy[i]) + " · benchmark " + btEur(r.benchmark[i]) + (r.equalWeight ? " · four regions " + btEur(r.equalWeight[i]) : "") + ".";
    });
    svg.addEventListener("pointerleave", () => cross.setAttribute("visibility", "hidden"));
    const legend = el("ul", undefined, "sc-legend");
    const item = (cls, text) => { const li = el("li"); li.append(el("i", undefined, "sw " + cls), text); legend.append(li); };
    item("bt-c-strategy", "The method (after fees)"); item("bt-c-bench", "Benchmark, bought and held"); if (r.equalWeight) item("bt-c-equal", "United States, Europe, Japan and emerging markets, 25 % each");
    wrap.append(svg, readout, legend);
    return wrap;
}

// The goal is growth per unit of volatility, so the verdict looks at return AND risk, not at beating the benchmark.
function btVerdict(r) {
    const s = r.metrics.strategy, b = r.metrics.benchmark;
    const verdict = el("div", undefined, "bt-verdict");
    let tone = "mid", head;
    if (s.cagr == null || b.cagr == null) head = "Period too short to compare.";
    else {
        const calmer = s.vol < b.vol * 0.95, shallower = s.maxDrawdown > b.maxDrawdown + 0.03, betterRatio = s.sharpe != null && b.sharpe != null && s.sharpe >= b.sharpe;
        if (betterRatio && (calmer || shallower)) { head = "More return per unit of risk than the benchmark, with smaller swings."; tone = "pos"; }
        else if (calmer && !betterRatio) { head = "Calmer than the benchmark, but the risk saved cost more return than it should have."; tone = "warn"; }
        else if (betterRatio) { head = "About as risky as the benchmark, with a slightly better return per unit of risk."; tone = "mid"; }
        else { head = "No better than simply holding the benchmark: return per unit of risk is lower."; tone = "neg"; }
    }
    verdict.classList.add("bt-" + tone);
    verdict.append(el("strong", head), el("p", "Over " + btNumFmt(s.years, 1) + " years: " + btPc(s.cagr) + " a year for a volatility of " + btPc(s.vol) + " and a worst fall of " + btPc(s.maxDrawdown, 0) + ", against " + btPc(b.cagr) + ", " + btPc(b.vol) + " and " + btPc(b.maxDrawdown, 0) + " for the benchmark. Past results do not guarantee future ones."));
    return verdict;
}

function btMetricsTable(r) {
    const m = r.metrics, cols = [["Method", m.strategy], ["Benchmark", m.benchmark]].concat(m.equalWeight ? [["Four regions", m.equalWeight]] : []);
    const row = (label, f) => [label].concat(cols.map(([, x]) => [f(x), "num"]));
    return alTable(["Measure"].concat(cols.map(c => [c[0], "num"])), [
        row("Total return", x => btSigned(x.total)), row("Average return per year", x => btSigned(x.cagr)), row("Volatility (yearly)", x => btPc(x.vol)),
        row("Worst fall from a peak", x => btPc(x.maxDrawdown)), row("Return ÷ volatility", x => btNumFmt(x.sharpe)),
        row("Best month", x => btSigned(x.bestMonth)), row("Worst month", x => btSigned(x.worstMonth)), row("Months that were positive", x => btPc(x.positiveMonths, 0))
    ]);
}

function btResultNodes(r, universeCount) {
    const nodes = [], o = r.options;
    const panel = el("div", undefined, "panel");
    panel.append(el("h2", "Result: " + ST.METHODS[o.strategy]), el("p", "From " + fmtDay(r.dates[0]) + " to " + fmtDay(r.dates[r.dates.length - 1]) + " · " + r.rebalances.length + " rebalances (" + (o.rebalance === "yearly" ? "yearly" : "quarterly") + ") · " + r.withHistory + " of " + universeCount + " securities with history · fees " + o.feeBps + " bp + slippage " + o.slippageBps + " bp per trade.", "muted"));
    panel.append(btVerdict(r));
    if (r.fallbacks && r.fallbacks.length && o.strategy !== "market") panel.append(el("p", "Until " + fmtDay(r.fallbacks[r.fallbacks.length - 1]) + " (" + r.fallbacks.length + " rebalance" + (r.fallbacks.length > 1 ? "s" : "") + "), the method could not run for lack of 36 months of history on the regional ETFs: the market portfolio was held instead. Only the period after that date really tests the method.", "advice-note"));
    panel.append(btCurves(r));
    panel.append(el("h3", "The measures", "sc-sub"), btMetricsTable(r));
    nodes.push(panel);

    const p2 = el("div", undefined, "panel");
    if (r.split) {
        p2.append(el("h3", "Before and after " + fmtDay(r.split.date) + " (out of sample)", "sc-sub"));
        const cell = (x, k) => (x && x[k] ? x[k] : null);
        const line = (label, k, f) => [label, [f(cell(r.split.before, "strategy"), k), "num"], [f(cell(r.split.after, "strategy"), k), "num"], [f(cell(r.split.before, "benchmark"), k), "num"], [f(cell(r.split.after, "benchmark"), k), "num"]];
        p2.append(alTable(["", ["Method before", "num"], ["Method after", "num"], ["Benchmark before", "num"], ["Benchmark after", "num"]], [
            line("Average return per year", "cagr", (x, k) => btSigned(x && x[k])), line("Volatility", "vol", (x, k) => btPc(x && x[k])), line("Worst fall", "maxDrawdown", (x, k) => btPc(x && x[k]))]));
    } else p2.append(el("p", "Tip: fill “Out-of-sample from” with a date about two-thirds into the period and compare the two parts: a method that only works on one of them is fragile.", "muted note"));
    const w = r.threeMonths;
    if (w && w.strategy) {
        p2.append(el("h3", "Over 12 months and 3 months", "sc-sub"));
        const year = { strategy: BT.rolling(r.strategy, 252), benchmark: BT.rolling(r.benchmark, 252) };
        const rowOf = (label, a, b) => [label, [a, "num"], [b, "num"]];
        p2.append(alTable(["", ["Method", "num"], ["Benchmark", "num"]], [
            rowOf("12-month windows that ended in a gain", btPc(year.strategy && year.strategy.positive, 0), btPc(year.benchmark && year.benchmark.positive, 0)),
            rowOf("Worst 12 months", btSigned(year.strategy && year.strategy.worst), btSigned(year.benchmark && year.benchmark.worst)),
            rowOf("Worst 3 months", btSigned(w.strategy.worst), btSigned(w.benchmark.worst))]));
    }
    p2.append(el("h3", "Costs", "sc-sub"), el("p", "Fees and slippage paid in total: " + btEur(r.cost.total) + " · yearly turnover: " + btPc(r.cost.turnoverPerYear, 0) + " of the portfolio · trades: " + r.cost.trades + " · average share invested: " + btPc(r.exposures.reduce((a, x) => a + x, 0) / r.exposures.length, 0) + ".", "muted"));
    nodes.push(p2);

    const p4 = el("div", undefined, "panel");
    p4.append(el("h3", "Weights the method would choose today (data up to " + fmtDay(r.lastDataDate) + ")", "sc-sub"));
    if (r.current.picks.length) p4.append(alTable(["Line", ["Weight", "num"]], r.current.picks.map(x => [x.name + " (" + x.symbol.replace(".PA", "") + ")", [btPc(x.weight, 1), "num"]]).concat(r.current.exposure < 0.999 ? [["Cash", [btPc(1 - r.current.exposure, 1), "num"]]] : [])));
    p4.append(el("p", "To use it, build the same method on the Strategy page and adopt it as your target.", "muted note"));
    nodes.push(p4);

    const p5 = el("div", undefined, "panel bt-warnings");
    p5.append(el("h3", "Read this before trusting the numbers", "sc-sub"));
    const ul = el("ul", undefined, "advice-list advice-warn");
    ["Each decision uses only the prices known on its date (at least 36 months of history); orders are executed at the next day's close. Prices include dividends; taxes are ignored and fractional shares are allowed.",
        "The ETFs were chosen today among those still listed, and several were launched recently: they join the test only once they have 3 years of history (their index-twins stand in before). Ten years is a short sample for equities: one crash more or less changes the ranking.",
        "Fees and slippage are the values you typed. BoursoBank charges sales even on 0 % ETFs.",
        "A better past ratio of return to risk is no promise. The methods that rely least on estimates (global market, risk parity) are usually the most robust."].forEach(t => ul.append(el("li", t)));
    p5.append(ul);
    nodes.push(p5);
    return nodes;
}

function runBacktest() {
    const error = $("bt-error"), out = $("bt-result");
    error.textContent = "";
    const options = btReadOptions(), problem = btValidate(options);
    if (problem) { error.textContent = problem; return; }
    saveFields(BT_KEY, BT_FIELDS);
    $("bt-run").disabled = true; out.replaceChildren(el("p", "Running… (each rebalance recomputes the allocation with the data of its date)", "muted note"));
    setTimeout(() => {
        try {
            const result = btRun(options);
            out.replaceChildren(...btResultNodes(result, (btState.universe || []).length));
        } catch (failure) {
            out.replaceChildren();
            error.textContent = "Cannot run the backtest: " + (failure && failure.message ? failure.message : "unknown error");
        } finally { btRefreshStatus(); }
    }, 30);
}

function compareBacktests() {
    const error = $("bt-error"), out = $("bt-result");
    error.textContent = "";
    const options = btReadOptions(), problem = btValidate(options);
    if (problem) { error.textContent = problem; return; }
    $("bt-compare").disabled = true; out.replaceChildren(el("p", "Running the five methods… this can take a minute.", "muted note"));
    setTimeout(() => {
        try {
            let bench = null;
            const rows = Object.keys(ST.METHODS).map(method => {
                const r = btRun(Object.assign({}, options, { strategy: method, splitDate: null })), m = r.metrics.strategy; bench = r.metrics.benchmark;
                return [ST.METHODS[method], [btSigned(m.cagr), "num"], [btPc(m.vol), "num"], [btNumFmt(m.sharpe), "num"], [btPc(m.maxDrawdown, 0), "num"], [btPc(r.cost.turnoverPerYear, 0), "num"]];
            });
            rows.push(["Benchmark, bought and held", [btSigned(bench.cagr), "num"], [btPc(bench.vol), "num"], [btNumFmt(bench.sharpe), "num"], [btPc(bench.maxDrawdown, 0), "num"], ["—", "num"]]);
            const panel = el("div", undefined, "panel");
            panel.append(el("h2", "The five methods, tested on the same period"), alTable(["Method", ["Return per year", "num"], ["Volatility", "num"], ["Return ÷ volatility", "num"], ["Worst fall", "num"], ["Turnover per year", "num"]], rows));
            panel.append(el("p", "Look first at return ÷ volatility and at the worst fall: that is the goal (growth with the least volatility). Small differences over a single decade are not significant.", "muted note"));
            out.replaceChildren(panel);
        } catch (failure) {
            out.replaceChildren();
            error.textContent = "Cannot run the comparison: " + (failure && failure.message ? failure.message : "unknown error");
        } finally { btRefreshStatus(); }
    }, 30);
}

function renderBacktest() { btRefreshStatus(); }

(function setupStrategyPages() {
    loadFields(BT_KEY, BT_FIELDS);
    if (!ST.METHODS[$("bt-strategy").value]) $("bt-strategy").value = "market"; // settings saved by v15 (momentum...)
    loadFields(ST_KEY, ST_FIELDS, ["st-cash", "st-stocks"]);
    stSyncFields();
    $("bt-load").addEventListener("click", () => loadBtHistory($("bt-force").checked));
    $("bt-form").addEventListener("submit", ev => { ev.preventDefault(); runBacktest(); });
    $("bt-compare").addEventListener("click", compareBacktests);
    $("bt-benchmark").addEventListener("change", btRefreshStatus);
    $("bt-reset").addEventListener("click", () => {
        for (const id in BT_DEFAULTS) $(id).value = BT_DEFAULTS[id];
        $("bt-error").textContent = ""; saveFields(BT_KEY, BT_FIELDS); btRefreshStatus();
    });
    $("st-method").addEventListener("change", stSyncFields);
    $("st-form").addEventListener("submit", ev => { ev.preventDefault(); runStrategy(); });
    $("st-compare").addEventListener("click", compareStrategies);
    $("rb-form").addEventListener("submit", ev => { ev.preventDefault(); runRebalance(false); });
})();

// ---------- PORTFOLIO SCORE PAGE (score.js does the maths) ----------
const SCR = MeridianScore;
const SC_KEY = pk("financeTerminal.score");
const SC_FIELDS = ["sc-years", "sc-monthly", "sc-capital"];

function scGauge(a) {
    const box = el("div", undefined, "sc-gauge sc-grade-" + a.grade);
    const W = 180, H = 104, R = 78, cx = 90, cy = 92;
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "sc-gauge-svg", role: "img", "aria-label": "Score " + a.score + " out of 100" });
    const arc = (from, to) => { const p = t => [cx - R * Math.cos(Math.PI * t), cy - R * Math.sin(Math.PI * t)]; const [x1, y1] = p(from), [x2, y2] = p(to); return `M${x1.toFixed(1)} ${y1.toFixed(1)} A${R} ${R} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`; };
    svg.append(svgEl("path", { d: arc(0, 1), class: "sc-gauge-bg" }), svgEl("path", { d: arc(0, Math.max(0.005, a.score / 100)), class: "sc-gauge-fg" }));
    svg.append(svgEl("text", { x: cx, y: cy - 22, "text-anchor": "middle", class: "sc-gauge-num" }, String(a.score)), svgEl("text", { x: cx, y: cy + 2, "text-anchor": "middle", class: "tx" }, "out of 100"));
    box.append(svg, el("strong", a.grade + " · " + a.gradeLabel, "sc-gauge-grade"));
    return box;
}

function scRegionBars(a) {
    const wrap = el("div", undefined, "sc-regions");
    const bar = (label, mix) => {
        const row = el("div", undefined, "sc-region-row"); row.append(el("span", label, "muted small"));
        const b = el("div", undefined, "sc-region-bar");
        Object.keys(SCR.REGIONS).forEach(k => { if (mix[k] > 0.004) { const s = el("i", mix[k] >= 0.06 ? Math.round(mix[k] * 100) + " %" : "", "sc-r-" + k); s.style.width = (mix[k] * 100) + "%"; s.title = SCR.REGIONS[k] + ": " + btPc(mix[k], 1); b.append(s); } });
        row.append(b); return row;
    };
    wrap.append(bar("Your portfolio", a.regions), bar("World market", a.worldMarket));
    const legend = el("ul", undefined, "sc-legend");
    Object.keys(SCR.REGIONS).forEach(k => { const li = el("li"); li.append(el("i", undefined, "sw sc-sw-" + k), SCR.REGIONS[k]); legend.append(li); });
    wrap.append(legend);
    return wrap;
}

function scFanChart(f) {
    const W = 780, H = 320, L = 78, R = 16, T = 14, B = 34, n = f.fan.months + 1;
    const s = f.scenarios.list;
    const all = f.fan.p10.concat(f.fan.p90, f.fan.invested, ...s.map(x => x.values));
    const lo = Math.min(...all) * 0.95, hi = Math.max(...all) * 1.03;
    const X = t => L + t / (n - 1) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    const wrap = el("div", undefined, "sc-chart");
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart sc-svg", role: "img", "aria-label": "Possible values of the portfolio over time, with the range where 8 outcomes in 10 fall and four scenarios" });
    for (let i = 0; i <= 4; i++) { const v = lo + (hi - lo) * i / 4; svg.append(svgEl("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: "gl" })); svg.append(svgEl("text", { x: L - 6, y: Y(v) + 3, "text-anchor": "end", class: "tx" }, eur0(v))); }
    const yearsN = f.years; for (let y = 0; y <= yearsN; y++) if (yearsN <= 5 || y % 2 === 0) svg.append(svgEl("text", { x: X(y * 12), y: H - 12, "text-anchor": "middle", class: "tx" }, y === 0 ? "today" : "+" + y + " y"));
    const band = (a, b, cls) => svg.append(svgEl("path", { d: a.map((v, t) => (t ? "L" : "M") + X(t).toFixed(1) + " " + Y(v).toFixed(1)).join(" ") + " " + b.map((v, t) => "L" + X(b.length - 1 - t).toFixed(1) + " " + Y(b[b.length - 1 - t]).toFixed(1)).join(" ") + " Z", class: cls }));
    band(f.fan.p90, f.fan.p10, "sc-band"); band(f.fan.p75, f.fan.p25, "sc-band sc-band-in");
    const line = (vals, cls) => svg.append(svgEl("path", { d: vals.map((v, t) => (t ? "L" : "M") + X(t).toFixed(1) + " " + Y(v).toFixed(1)).join(" "), class: cls }));
    line(f.fan.invested, "sc-invested");
    const cls = { central: "sc-s-central", strong: "sc-s-strong", flat: "sc-s-flat", crash: "sc-s-crash" };
    s.forEach(x => line(x.values, "sc-scen " + cls[x.id]));
    const cross = svgEl("line", { y1: T, y2: H - B, class: "sc-cross", visibility: "hidden" }); svg.append(cross);
    const readout = el("p", "Move the pointer over the chart to read the values at a given date.", "muted small sc-readout");
    svg.addEventListener("pointermove", ev => {
        const box = svg.getBoundingClientRect(), x = (ev.clientX - box.left) / box.width * W;
        const t = clampNum(Math.round((x - L) / (W - L - R) * (n - 1)), 0, n - 1);
        cross.setAttribute("x1", X(t)); cross.setAttribute("x2", X(t)); cross.setAttribute("visibility", "visible");
        readout.textContent = (t === 0 ? "Today" : "After " + (t >= 12 ? Math.floor(t / 12) + " y " : "") + (t % 12 ? (t % 12) + " m" : "")) + ": 8 chances in 10 between " + eur0(f.fan.p10[t]) + " and " + eur0(f.fan.p90[t]) + " (median " + eur0(f.fan.p50[t]) + ") · invested " + eur0(f.fan.invested[t])
            + " · " + s.map(x => x.id + " " + eur0(x.values[t])).join(" · ");
    });
    svg.addEventListener("pointerleave", () => cross.setAttribute("visibility", "hidden"));
    const legend = el("ul", undefined, "sc-legend");
    const item = (c, text) => { const li = el("li"); li.append(el("i", undefined, "sw " + c), text); legend.append(li); };
    item("sc-sw-band", "8 outcomes in 10 (darker: 1 in 2)"); item("sc-sw-invested", "Money put in"); item("sc-s-central", "Central"); item("sc-s-strong", "Strong markets"); item("sc-s-flat", "Lost years"); item("sc-s-crash", "Crash then recovery");
    wrap.append(svg, readout, legend);
    return wrap;
}

function scResultNodes(a, f) {
    const nodes = [];
    const p1 = el("div", undefined, "panel");
    const head = el("div", undefined, "sc-head");
    const side = el("div", undefined, "sc-head-text");
    side.append(el("h2", "Your portfolio scores " + a.score + " / 100"), el("p", "Value graded: " + btEur(a.total) + " · " + a.lines.length + " lines · risks measured from " + a.model.from + " to " + a.model.to + ".", "muted"));
    const fams = el("div", undefined, "sc-fams");
    a.families.forEach(fm => {
        const d = el("div", undefined, "sc-fam"); d.append(el("span", fm.label, "muted small"), el("strong", btNumFmt(fm.points, 0) + " / " + fm.max));
        const bar = el("div", undefined, "sc-fam-bar"), fill = el("i"); fill.style.width = (fm.points / fm.max * 100) + "%"; bar.append(fill); d.append(bar); fams.append(d);
    });
    side.append(fams);
    head.append(scGauge(a), side);
    p1.append(head);
    if (a.tips.length) { p1.append(el("h3", "What would raise the score most", "sc-sub")); const ul = el("ul", undefined, "advice-list"); a.tips.forEach(t => ul.append(el("li", t.text + " (up to +" + Math.round(t.gain) + " points)"))); p1.append(ul); }
    nodes.push(p1);

    const p2 = el("div", undefined, "panel");
    p2.append(el("h3", "Detail of the grade", "sc-sub"));
    const rows = [];
    a.families.forEach(fm => fm.criteria.forEach(c => rows.push([el("span", c.label), fm.label, c.observed, [btNumFmt(c.points, 1) + " / " + c.max, "num " + (c.points < c.max * 0.5 ? "neg" : "")]])));
    p2.append(alTable(["Criterion", "Family", "Your portfolio", ["Points", "num"]], rows));
    p2.append(el("h3", "Where your money really is (look-through of the funds)", "sc-sub"), scRegionBars(a));
    const r = a.risk;
    p2.append(alTable(["", ["Your portfolio", "num"], ["World market", "num"]], [
        ["Expected return per year (equilibrium assumption)", [btPc(r.ret), "num"], [btPc(r.market.ret), "num"]],
        ["Expected volatility per year", [btPc(r.vol), "num"], [btPc(r.market.vol), "num"]],
        ["Sensitivity to the world market (beta)", [btNumFmt(r.beta), "num"], ["1,00", "num"]],
        ["Worst fall over the period (today's weights replayed)", [btPc(r.history.maxDrawdown, 0), "num"], [btPc(r.marketHistory.maxDrawdown, 0), "num"]]]));
    nodes.push(p2);

    const p3 = el("div", undefined, "panel");
    p3.append(el("h2", "Possible futures over " + f.years + " year" + (f.years > 1 ? "s" : "")), el("p", "Starting from " + btEur(f.capital) + (f.monthly ? " with " + btEur(f.monthly) + " added every month" : "") + ". The band comes from 2,000 simulated paths with your portfolio's expected return and volatility; the lines show what would happen if world equities followed each scenario.", "muted"));
    p3.append(scFanChart(f));
    const inv = f.scenarios.invested, irrOf = v => btSigned(SCR.irr(f.capital, f.monthly, f.fan.months, v));
    p3.append(alTable(["Scenario", ["Value at the end", "num"], ["Gain or loss", "num"], ["Return per year", "num"]],
        [["8 outcomes in 10: lowest", [eur0(f.fan.p10[f.fan.months]), "num"], [(f.fan.p10[f.fan.months] - inv >= 0 ? "+" : "−") + eur0(Math.abs(f.fan.p10[f.fan.months] - inv)), "num"], [irrOf(f.fan.p10[f.fan.months]), "num"]],
            ["Median of the simulations", [eur0(f.fan.p50[f.fan.months]), "num"], [(f.fan.p50[f.fan.months] - inv >= 0 ? "+" : "−") + eur0(Math.abs(f.fan.p50[f.fan.months] - inv)), "num"], [irrOf(f.fan.p50[f.fan.months]), "num"]],
            ["8 outcomes in 10: highest", [eur0(f.fan.p90[f.fan.months]), "num"], [(f.fan.p90[f.fan.months] - inv >= 0 ? "+" : "−") + eur0(Math.abs(f.fan.p90[f.fan.months] - inv)), "num"], [irrOf(f.fan.p90[f.fan.months]), "num"]]]
            .concat(f.scenarios.list.map(x => [x.label, [eur0(x.final), "num"], [(x.gain >= 0 ? "+" : "−") + eur0(Math.abs(x.gain)), "num " + (x.gain < 0 ? "neg" : "")], [btSigned(x.annualised), "num"]]))));
    p3.append(el("p", "Money put in: " + eur0(inv) + " · chance of ending below it: " + btPc(f.fan.probLoss, 0) + " · chance of doubling it: " + btPc(f.fan.probDouble, 0) + ".", "muted note"));
    nodes.push(p3);

    if (f.stress.length) {
        const p4 = el("div", undefined, "panel");
        p4.append(el("h3", "Your current mix during real past episodes", "sc-sub"));
        p4.append(alTable(["Episode", "Months", ["Your portfolio", "num"], ["World market", "num"]], f.stress.map(e => [e.label, e.from + " → " + e.to, [btSigned(e.portfolio), "num " + (e.portfolio < e.market - 0.02 ? "neg" : "")], [btSigned(e.market), "num"]])));
        p4.append(el("p", "Month-end prices: the lowest points inside a month (e.g. 23 March 2020) are deeper than shown. Single stocks outside the satellite list are replaced by their home market.", "muted note"));
        nodes.push(p4);
    }
    const p5 = el("div", undefined, "panel bt-warnings");
    p5.append(el("h3", "How to read this", "sc-sub"));
    const ul = el("ul", undefined, "advice-list advice-warn");
    ["The score rewards what investment research and large index managers agree on: wide diversification, no unpaid concentrated risk, low costs, a target followed with discipline. It does not say whether your portfolio will beat another one next year.",
        "Expected returns are long-term equilibrium assumptions (world equities " + btPc(a.result.equilibrium.assumptions.marketReturn) + " a year, editable on the Strategy page), not forecasts. Real markets have fatter tails than the simulation.",
        "The scenarios assume your portfolio moves with world equities according to its beta; single stocks can do much better or much worse than their market.",
        "Not personalised investment advice: your other savings, taxes and goals are not taken into account."].forEach(t => ul.append(el("li", t)));
    p5.append(ul); nodes.push(p5);
    return nodes;
}

function runScore() {
    const error = $("sc-error"), out = $("sc-result");
    error.textContent = "";
    const years = Number($("sc-years").value), monthly = btNum("sc-monthly", 0), capital = btNum("sc-capital", null);
    if (!(monthly >= 0 && monthly <= 100000)) { error.textContent = "The monthly amount must be between 0 and 100,000 EUR."; return; }
    if (capital !== null && !(capital >= 0 && capital <= 1e8)) { error.textContent = "The starting amount must be a positive number (or empty)."; return; }
    if (!(portfolioValue() > 0)) { error.textContent = "No position with a price: add your positions (Add position) first."; return; }
    saveFields(SC_KEY, SC_FIELDS);
    $("sc-run").disabled = true; out.replaceChildren(el("p", "Computing…", "muted note"));
    setTimeout(() => {
        try {
            const a = SCR.assess({ portfolio: assets, universe: (btState.universe || []).filter(u => btState.data[u.symbol]), data: btState.data, target: loadTarget(),
                assumptions: stAssumptions() });
            const f = SCR.forecast(a, { years, monthly, capital: capital === null ? a.total : capital });
            out.replaceChildren(...scResultNodes(a, f));
        } catch (failure) {
            out.replaceChildren();
            error.textContent = "Cannot grade the portfolio: " + (failure && failure.message ? failure.message : "unknown error"); console.error(failure);
        } finally { btRefreshStatus(); }
    }, 30);
}
function renderScore() { btRefreshStatus(); }
(function setupScorePage() {
    loadFields(SC_KEY, SC_FIELDS);
    $("sc-form").addEventListener("submit", ev => { ev.preventDefault(); runScore(); });
})();

const TITLES = { summary: "Summary", portfolio: "Portfolio", operations: "Operations", evolution: "Evolution", market: "Market Data", news: "News", reco: "Analysis", score: "Portfolio score", strategy: "Long-term strategy", rebalance: "Rebalance", backtest: "Backtest" };

function showView(name, arg) {
    if (name === "allocation") name = "strategy";                     // v16: Capital Allocation was replaced by Strategy
    if (name === "reco" && !/^[A-Z0-9.\-]{1,12}$/.test(arg || "")) name = "market"; // the Scores ranking was removed; one security's analysis remains
    let view = TITLES[name] ? name : "summary";
    const asset = view === "news" && arg ? assets.find(a => a.ticker === arg) : null;
    if (asset) view = "news-detail";
    const recoSymbol = view === "reco" && /^[A-Z0-9.\-]{1,12}$/.test(arg || "") ? arg : null;
    if (recoSymbol) view = "reco-detail";
    currentView = view;
    currentArg = asset ? asset.ticker : recoSymbol;

    document.querySelectorAll("[data-views]").forEach(section => {
        section.hidden = !section.dataset.views.split(" ").includes(view);
    });
    const navView = view === "news-detail" ? "news" : view === "reco-detail" ? "market" : view;
    document.querySelectorAll(".nav-item").forEach(item => {
        if (item.dataset.view === navView) item.setAttribute("aria-current", "page");
        else item.removeAttribute("aria-current");
    });
    $("view-title").textContent = asset ? asset.name + " · News" : recoSymbol ? ((reco.items[recoSymbol] || {}).name || recoSymbol) + " · Analysis" : TITLES[view];

    if (view === "news") { renderNewsViews(); loadAllNews(false); loadMarketNews(false); }
    if (view === "news-detail") { renderNewsDetail(); loadNews(asset, false); }
    if (!$("refresh-button").disabled) $("refresh-button").textContent = refreshLabel();
    if (view === "operations") renderOperations();
    if (view === "market") { renderMarket(); loadMarket(false); }
    if (view === "reco") { renderReco(); loadReco(false); }
    if (view === "backtest" || view === "strategy" || view === "rebalance" || view === "score") {
        if (view === "backtest") renderBacktest();
        if (view === "score") renderScore();
        if (view === "strategy") renderStrategy();
        if (view === "rebalance") renderRebalance();
        btUniverse().then(() => { if (btState.universe && Object.keys(btState.data).length === 0) btPreload(); else btRefreshStatus(); }).catch(() => {});
    }
    syncNavGroups(navView);
    if (view === "reco-detail") { renderRecoDetail(); if (!reco.items[recoSymbol]) loadOneReco(recoSymbol); }
}

const routeFromHash = () => {
    const [name, arg] = decodeURIComponent(location.hash.slice(1)).split("/");
    showView(name, arg);
};

document.querySelectorAll(".nav-item").forEach(item => {
    item.addEventListener("click", () => { location.hash = item.dataset.view; });
});

// Dropdown groups (My Data, Investment): the group holding the current page is highlighted and open.
function setGroup(group, open) {
    group.querySelector(".nav-group-btn").setAttribute("aria-expanded", String(open));
    group.querySelector(".nav-sub").hidden = !open;
}
function syncNavGroups(navView) {
    document.querySelectorAll(".nav-group").forEach(group => {
        const holds = [...group.querySelectorAll(".nav-item")].some(item => item.dataset.view === navView);
        group.classList.toggle("has-current", holds);
        if (holds) setGroup(group, true);
    });
}
const closeIdleGroups = () => document.querySelectorAll(".nav-group").forEach(group => { if (!group.classList.contains("has-current")) setGroup(group, false); });
document.querySelectorAll(".nav-group-btn").forEach(button => {
    button.addEventListener("click", event => {
        event.stopPropagation();
        const group = button.closest(".nav-group"), open = button.getAttribute("aria-expanded") !== "true";
        document.querySelectorAll(".nav-group").forEach(g => { if (g !== group && !g.classList.contains("has-current")) setGroup(g, false); });
        setGroup(group, open);
    });
});
document.addEventListener("click", event => { if (!event.target.closest(".nav-group")) closeIdleGroups(); });
document.addEventListener("keydown", event => { if (event.key === "Escape") closeIdleGroups(); });
window.addEventListener("hashchange", routeFromHash);

// ---------- START ----------
routeFromHash();
render();
