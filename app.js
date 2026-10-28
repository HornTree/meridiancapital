"use strict";

// ==========================================================
// MERIDIAN CAPITAL (Finance Terminal) - app.js
// Sections: config, helpers, storage, calculations, market data,
//           charts, rendering, dialog, operations ledger, navigation
// ==========================================================

// ---------- CONFIG ----------
const STORE_KEY = "financeTerminal.v2";
const HISTORY_KEY = "financeTerminal.history";
const TX_KEY = "financeTerminal.tx.v1";        // operations ledger (buys, sells, dividends, fees, deposits, withdrawals)
const REL_KEY = "financeTerminal.lastRefresh"; // client date-time of the last successful price refresh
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
    if (currentView === "news") loadAllNews(false); // a position was added or edited while on the News page
}

// ---------- ADD / EDIT DIALOG ----------
const EXCHANGE_KEY = "financeTerminal.lastExchange";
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

$("export-button").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ assets, snapshots, txs }, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "finance-terminal-backup.json";
    link.click();
    URL.revokeObjectURL(link.href);
});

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
    const worker = async () => { while (queue.length) await loadNews(queue.shift(), force); };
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
    box.append(grid);
}

function renderNewsViews() {
    if (currentView === "news") renderNewsGrid();
    else if (currentView === "news-detail") {
        if (!assets.some(a => a.ticker === currentArg)) { location.hash = "news"; return; } // asset deleted
        renderNewsDetail();
    }
}

$("news-refresh").addEventListener("click", () => loadAllNews(true));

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
        await Promise.all([worker(), worker(), worker()]);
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
    ]), el("p", "Sources: Yahoo Finance (prices delayed about 15 minutes, aggregated analyst ratings and targets, fundamentals), updated " + i.fetchedAt + ". " + (i.errors.length ? "Some data failed: " + i.errors.join(" | ") : ""), "muted note"));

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
        const response = await fetch("/api/market");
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
const REFRESH_LABELS = { news: "Refresh news", "news-detail": "Refresh news", reco: "Refresh ranking", "reco-detail": "Refresh analysis", market: "Refresh market" };
function refreshLabel() { return REFRESH_LABELS[currentView] || "Refresh prices"; }

function refreshCurrent() {
    if (currentView === "news-detail") { const asset = assets.find(a => a.ticker === currentArg); return asset && loadNews(asset, true); }
    if (currentView === "reco-detail") return loadOneReco(currentArg, true);
    if (currentView === "news") return loadAllNews(true);
    if (currentView === "reco") return loadReco(true);
    if (currentView === "market") return loadMarket(true);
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

const AUTO_KEY = "financeTerminal.auto";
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

// ---------- NAVIGATION ----------
// Hash routes: #summary, #portfolio, #operations, #evolution, #news, #news/<ticker>, #reco, #reco/<symbol>.
const TITLES = { summary: "Summary", portfolio: "Portfolio", operations: "Operations", evolution: "Evolution", market: "Market", news: "News", reco: "Recommendations" };

function showView(name, arg) {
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
    const navView = view === "news-detail" ? "news" : view === "reco-detail" ? "reco" : view;
    document.querySelectorAll(".nav-item").forEach(item => {
        if (item.dataset.view === navView) item.setAttribute("aria-current", "page");
        else item.removeAttribute("aria-current");
    });
    $("view-title").textContent = asset ? asset.name + " · News" : recoSymbol ? ((reco.items[recoSymbol] || {}).name || recoSymbol) + " · Analysis" : TITLES[view];

    if (view === "news") { renderNewsGrid(); loadAllNews(false); }
    if (view === "news-detail") { renderNewsDetail(); loadNews(asset, false); }
    if (!$("refresh-button").disabled) $("refresh-button").textContent = refreshLabel();
    if (view === "operations") renderOperations();
    if (view === "market") { renderMarket(); loadMarket(false); }
    if (view === "reco") { renderReco(); loadReco(false); }
    if (view === "reco-detail") { renderRecoDetail(); if (!reco.items[recoSymbol]) loadOneReco(recoSymbol); }
}

const routeFromHash = () => {
    const [name, arg] = decodeURIComponent(location.hash.slice(1)).split("/");
    showView(name, arg);
};

document.querySelectorAll(".nav-item").forEach(item => {
    item.addEventListener("click", () => { location.hash = item.dataset.view; });
});
window.addEventListener("hashchange", routeFromHash);

// ---------- START ----------
routeFromHash();
render();
