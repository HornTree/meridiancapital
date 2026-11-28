"use strict";
// ==========================================================
// MERIDIAN ANALYTICS - backup.js
// Pure functions (no DOM, no storage) to export, validate, merge and restore
// the user's personal data. app.js does the reading/writing; this file decides
// what is valid and what an import will change. It also runs under Node for tests.
// ==========================================================
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.MeridianBackup = factory();
})(typeof self !== "undefined" ? self : this, function () {
    const FORMAT = "meridian-backup";
    const VERSION = 1;
    const APP_NAME = "Meridian Analytics";
    const MAX_CHARS = 25 * 1024 * 1024; // refuse absurdly large files
    const MAX_ITEMS = 100000;
    const MAX_REPORTED = 40;            // detail lines shown per validation problem list
    const MAX_CENTS = 1e12;             // 10 billion euros: anything above is a typing/corruption error

    const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
    const TICKER_RE = /^[A-Z0-9\-]{1,10}(\.[A-Z]{1,3})?$/;
    const SYMBOL_RE = /^[A-Z0-9.\-]{1,12}$/;
    const AUTO_VALUES = ["0", "1", "5", "15"];
    const HORIZON_VALUES = ["short", "medium", "long"];
    const PREF_KEYS = ["riskProfile", "quality", "kindPref", "dividend", "reserve", "maxPurchases", "entryPace", "excludedSectors", "targetReturn", "maxLoss", "years"];

    // ---------- small validators ----------
    const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
    const isNum = (v, min, max) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
    // A real calendar date only: "2026-13-40" or "2026-02-31" are rejected (never thrown on).
    const isDay = v => {
        if (typeof v !== "string" || !DAY_RE.test(v)) return false;
        const t = Date.parse(v + "T12:00:00Z");
        return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
    };
    const isStamp = v => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
    const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const cents = v => Math.round(v);
    const round4 = v => Math.round(v * 1e4) / 1e4;
    const tickerOf = v => String(v || "").trim().toUpperCase().replace(/\.PA$/, ""); // same rule as app.js

    // ---------- integrity checksum ----------
    // SHA-256 of the compact JSON of the "data" block. Returns null when the browser
    // cannot compute it (it needs a secure context: http://localhost is one).
    async function checksum(data) {
        const subtle = typeof globalThis !== "undefined" && globalThis.crypto && globalThis.crypto.subtle;
        if (!subtle) return null;
        const bytes = new TextEncoder().encode(JSON.stringify(data));
        const digest = await subtle.digest("SHA-256", bytes);
        return "sha256:" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    }

    // ---------- export ----------
    // data = { portfolio, transactions, history, settings }
    async function serialize(data, now) {
        const payload = {
            format: FORMAT, version: VERSION, app: APP_NAME,
            exportedAt: (now || new Date()).toISOString(),
            counts: { portfolio: data.portfolio.length, transactions: data.transactions.length, history: data.history.length },
            checksum: await checksum(data),
            data
        };
        return JSON.stringify(payload, null, 2);
    }

    // ---------- item validation ----------
    // Each validator returns { value } for a clean item or { reason } when it must be dropped.
    function validateAsset(raw, newId) {
        if (!isObj(raw)) return { reason: "not an object" };
        const ticker = tickerOf(raw.ticker);
        if (!TICKER_RE.test(ticker)) return { reason: "invalid ticker \"" + text(raw.ticker, 20) + "\"" };
        if (!isNum(raw.shares, 1e-9, 1e9)) return { reason: ticker + ": invalid number of shares" };
        if (!isNum(raw.avgCostCents, 0, MAX_CENTS)) return { reason: ticker + ": invalid average cost" };
        const source = raw.source === "demo" || raw.source === "yahoo" ? raw.source : null;
        const priceDate = isDay(raw.priceDate) ? raw.priceDate : null;
        // A real quote without a valid date cannot be shown honestly: the price is dropped and reloaded by "Refresh prices".
        const keepPrice = isNum(raw.priceCents, 1, MAX_CENTS) && (source === "demo" || priceDate !== null);
        return { value: {
            id: text(raw.id, 64) || newId(),
            ticker,
            name: text(raw.name, 100) || ticker,
            shares: raw.shares,
            avgCostCents: cents(raw.avgCostCents),
            priceCents: keepPrice ? cents(raw.priceCents) : null,
            priceDate: keepPrice ? priceDate : null,
            priceAsOf: keepPrice && isStamp(raw.priceAsOf) ? raw.priceAsOf : null,
            symbol: typeof raw.symbol === "string" && SYMBOL_RE.test(raw.symbol) ? raw.symbol : null,
            source: keepPrice ? source : null
        } };
    }

    const isPos = v => isObj(v) && isNum(v.shares, 0, 1e9) && isNum(v.avgCostCents, 0, MAX_CENTS);
    const posOf = v => ({ shares: v.shares, avgCostCents: cents(v.avgCostCents) });

    function validateTx(raw, txTypes, newId) {
        if (!isObj(raw)) return { reason: "not an object" };
        const info = txTypes[raw.type];
        if (!info) return { reason: "unknown operation type \"" + text(raw.type, 20) + "\"" };
        if (!isDay(raw.day)) return { reason: info.label + ": invalid date \"" + text(raw.day, 20) + "\"" };
        const tx = { id: text(raw.id, 64) || newId(), type: raw.type, day: raw.day, note: text(raw.note, 500) || null };
        const label = info.label + " of " + raw.day;
        if (info.asset) {
            const ticker = tickerOf(raw.ticker);
            if (!TICKER_RE.test(ticker)) return { reason: label + ": invalid ticker \"" + text(raw.ticker, 20) + "\"" };
            tx.ticker = ticker;
            tx.name = text(raw.name, 100) || ticker;
        }
        if (info.trade) {
            if (!isNum(raw.shares, 1e-9, 1e9)) return { reason: label + " (" + tx.ticker + "): invalid shares" };
            if (!isNum(raw.priceCents, 1, MAX_CENTS)) return { reason: label + " (" + tx.ticker + "): invalid unit price" };
            const fee = raw.feeCents == null ? 0 : raw.feeCents;
            if (!isNum(fee, 0, MAX_CENTS)) return { reason: label + " (" + tx.ticker + "): invalid fee" };
            tx.shares = round4(raw.shares);
            tx.priceCents = cents(raw.priceCents);
            tx.feeCents = cents(fee);
            // Bookkeeping that lets the app revert a buy/sell cleanly: it must be complete or the operation is unusable.
            if (raw.type === "buy") {
                if (raw.posBefore !== null && !isPos(raw.posBefore)) return { reason: label + " (" + tx.ticker + "): position history is incomplete" };
                if (!isPos(raw.posAfter)) return { reason: label + " (" + tx.ticker + "): position history is incomplete" };
                tx.posBefore = raw.posBefore === null ? null : posOf(raw.posBefore);
                tx.posAfter = posOf(raw.posAfter);
                if (raw.created === true) tx.created = true;
            } else {
                if (!isPos(raw.posBefore) || (raw.posAfter !== null && !isPos(raw.posAfter))) return { reason: label + " (" + tx.ticker + "): position history is incomplete" };
                if (!isNum(raw.avgCostCents, 0, MAX_CENTS) || !Number.isFinite(raw.realizedCents)) return { reason: label + " (" + tx.ticker + "): realized P&L data is incomplete" };
                tx.avgCostCents = cents(raw.avgCostCents);
                tx.realizedCents = cents(raw.realizedCents);
                tx.posBefore = posOf(raw.posBefore);
                tx.posAfter = raw.posAfter === null ? null : posOf(raw.posAfter);
            }
        }
        if (info.amount) {
            if (!isNum(raw.amountCents, 1, MAX_CENTS)) return { reason: label + ": invalid amount" };
            tx.amountCents = cents(raw.amountCents);
        }
        return { value: tx };
    }

    function validateSnapshot(raw) {
        if (!isObj(raw)) return { reason: "not an object" };
        if (!isDay(raw.day)) return { reason: "invalid date \"" + text(raw.day, 20) + "\"" };
        if (!Array.isArray(raw.positions) || raw.positions.length > 1000) return { reason: raw.day + ": invalid positions" };
        const positions = [];
        for (const p of raw.positions) {
            if (!isObj(p) || !text(p.ticker, 20) || !isNum(p.shares, 0, 1e9) || (p.priceCents != null && !isNum(p.priceCents, 0, MAX_CENTS))) {
                return { reason: raw.day + ": a position line is invalid" };
            }
            positions.push({ ticker: text(p.ticker, 20), name: text(p.name, 100) || text(p.ticker, 20), shares: p.shares, priceCents: p.priceCents == null ? null : cents(p.priceCents) });
        }
        if (!isNum(raw.valueCents, -MAX_CENTS, MAX_CENTS) || !isNum(raw.costCents, 0, MAX_CENTS)) return { reason: raw.day + ": invalid totals" };
        const snap = { day: raw.day, savedAt: isStamp(raw.savedAt) ? raw.savedAt : undefined, valueCents: cents(raw.valueCents), costCents: cents(raw.costCents), positions };
        if (snap.savedAt === undefined) delete snap.savedAt;
        return { value: snap };
    }

    // Settings are a whitelist: anything else in the file is ignored, never stored.
    function validateSettings(raw, exchanges) {
        const out = {}, ignored = [];
        if (!isObj(raw)) return { value: out, ignored };
        if (raw.lastExchange !== undefined) { if (exchanges.includes(raw.lastExchange)) out.lastExchange = raw.lastExchange; else ignored.push("lastExchange"); }
        if (raw.autoRefresh !== undefined) { if (AUTO_VALUES.includes(raw.autoRefresh)) out.autoRefresh = raw.autoRefresh; else ignored.push("autoRefresh"); }
        if (raw.allocation !== undefined) {
            const a = raw.allocation;
            if (isObj(a) && (a.capital === null || isNum(a.capital, 0, 1e9)) && HORIZON_VALUES.includes(a.horizon)) {
                out.allocation = { capital: a.capital, horizon: a.horizon };
                if (a.prefs !== undefined) {
                    // Only shape and size are checked here: the app normalises every answer against its own list of allowed values.
                    const prefs = {};
                    if (isObj(a.prefs)) for (const k of PREF_KEYS) {
                        const v = a.prefs[k];
                        if (typeof v === "string" && v.length <= 40) prefs[k] = v;
                        else if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e4) prefs[k] = v;
                        else if (k === "excludedSectors" && Array.isArray(v)) prefs[k] = v.filter(x => typeof x === "string" && x.length <= 60).slice(0, 20);
                    }
                    out.allocation.prefs = prefs;
                }
            } else ignored.push("allocation");
        }
        if (raw.target !== undefined) { // the long-term target allocation (v16)
            const t = raw.target, num = (x, a, b) => typeof x === "number" && Number.isFinite(x) && x >= a && x <= b;
            const lineOk = l => isObj(l) && typeof l.group === "string" && l.group.length <= 40 && typeof l.symbol === "string" && /^[A-Z0-9.\-]{1,15}$/.test(l.symbol)
                && (l.name === undefined || (typeof l.name === "string" && l.name.length <= 160)) && num(l.weight, 0, 1);
            if (isObj(t) && typeof t.method === "string" && t.method.length <= 20 && typeof t.adoptedOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t.adoptedOn)
                && Array.isArray(t.lines) && t.lines.length >= 1 && t.lines.length <= 30 && t.lines.every(lineOk) && (t.cash === undefined || num(t.cash, 0, 1))) {
                out.target = { method: t.method, label: typeof t.label === "string" ? t.label.slice(0, 80) : t.method, adoptedOn: t.adoptedOn, cash: t.cash || 0,
                    lines: t.lines.map(l => ({ group: l.group, symbol: l.symbol, name: l.name || l.symbol, weight: l.weight })),
                    expected: isObj(t.expected) && num(t.expected.ret, -1, 1) && num(t.expected.vol, 0, 2) ? { ret: t.expected.ret, vol: t.expected.vol } : { ret: 0, vol: 0 } };
            } else ignored.push("target");
        }
        return { value: out, ignored };
    }

    // Validates a whole list; duplicates inside the file are dropped (the first one wins).
    function validateList(list, validate, keyOf, label, issues) {
        const out = [], seen = new Set();
        let dropped = 0;
        for (const raw of list) {
            const r = validate(raw);
            const key = r.value ? keyOf(r.value) : null;
            if (r.value && seen.has(key)) { dropped++; if (issues.length < MAX_REPORTED) issues.push(label + ": duplicate entry ignored (" + key + ")"); continue; }
            if (r.value) { seen.add(key); out.push(r.value); } else { dropped++; if (issues.length < MAX_REPORTED) issues.push(label + ": " + r.reason); }
        }
        return { out, dropped };
    }

    // ---------- parse + validate a backup file ----------
    // opts: { txTypes, exchanges, newId }  (txTypes = the app's TX_TYPES table)
    async function parse(source, opts) {
        const res = { ok: false, fatal: [], issues: [], notes: [], info: {}, data: null };
        const fail = message => { res.fatal.push(message); return res; };
        if (typeof source !== "string" || !source.trim()) return fail("The file is empty.");
        if (source.length > MAX_CHARS) return fail("The file is too large to be a Meridian backup.");
        let file;
        try { file = JSON.parse(source); } catch (error) { return fail("This is not a valid JSON file."); }
        if (!isObj(file)) return fail("This file does not look like a Meridian backup.");

        let rawAssets, rawTxs, rawSnaps, rawSettings = null;
        if (file.format === FORMAT) {
            if (!Number.isInteger(file.version) || file.version < 1) return fail("The backup has no valid version number.");
            if (file.version > VERSION) return fail("This backup was made by a newer version of Meridian (format " + file.version + "). Update the application first.");
            if (!isObj(file.data)) return fail("The backup has no data section.");
            ({ portfolio: rawAssets, transactions: rawTxs, history: rawSnaps, settings: rawSettings } = file.data);
            if (!Array.isArray(rawAssets) || !Array.isArray(rawTxs) || !Array.isArray(rawSnaps)) return fail("The backup is incomplete: portfolio, transactions and history must all be lists.");
            if (typeof file.checksum === "string") {
                const actual = await checksum(file.data);
                if (actual === null) { res.notes.push("The integrity check was skipped: this browser cannot compute SHA-256 here. Open the app from http://localhost:8000."); res.info.integrity = "unavailable"; }
                else if (actual !== file.checksum) return fail("Integrity check failed: the file was modified or damaged after it was exported. Export a new backup from the original computer.");
                else res.info.integrity = "verified";
            } else {
                res.notes.push("This backup has no integrity checksum, so its content could not be verified.");
                res.info.integrity = "none";
            }
            res.info.exportedAt = isStamp(file.exportedAt) ? file.exportedAt : null;
        } else if (Array.isArray(file.assets) || Array.isArray(file.txs) || Array.isArray(file.snapshots)) {
            // Older export (assets / snapshots / txs only): accepted, but it carries no settings or checksum.
            rawAssets = file.assets === undefined ? [] : file.assets;
            rawTxs = file.txs === undefined ? [] : file.txs;
            rawSnaps = file.snapshots === undefined ? [] : file.snapshots;
            if (!Array.isArray(rawAssets) || !Array.isArray(rawTxs) || !Array.isArray(rawSnaps)) return fail("The legacy backup is damaged: its sections must be lists.");
            res.notes.push("Legacy backup format: it contains no settings and no integrity checksum.");
            res.info.legacy = true;
            res.info.integrity = "none";
        } else {
            return fail("This file is not a Meridian backup (unknown structure).");
        }
        if (rawAssets.length > MAX_ITEMS || rawTxs.length > MAX_ITEMS || rawSnaps.length > MAX_ITEMS) return fail("The backup contains too many records.");

        const newId = opts.newId;
        const assets = validateList(rawAssets, r => validateAsset(r, newId), a => a.ticker, "Position", res.issues);
        const txs = validateList(rawTxs, r => validateTx(r, opts.txTypes, newId), t => t.id, "Operation", res.issues);
        const snaps = validateList(rawSnaps, validateSnapshot, s => s.day, "History", res.issues);
        const settings = validateSettings(rawSettings, opts.exchanges);
        if (settings.ignored.length) res.issues.push("Settings: ignored invalid value(s) for " + settings.ignored.join(", "));

        res.dropped = { portfolio: assets.dropped, transactions: txs.dropped, history: snaps.dropped };
        res.data = { assets: assets.out, txs: txs.out, snapshots: snaps.out.sort((a, b) => a.day.localeCompare(b.day)), settings: settings.value };
        res.info.counts = { portfolio: assets.out.length, transactions: txs.out.length, history: snaps.out.length };
        res.info.version = file.version || 0;
        res.ok = true;
        return res;
    }

    // ---------- merge / replace planning ----------
    const txFingerprint = t => JSON.stringify([t.day, t.type, t.ticker || "", t.shares || 0, t.priceCents || 0, t.feeCents || 0, t.amountCents || 0, t.note || ""]);

    // A tx counts as already present when its id exists, or when an identical operation exists
    // (same day, type, security, quantity, price, fee, amount and note). Identical operations are
    // matched one-to-one, so two real identical trades on the same day are never collapsed into one.
    function splitTxs(known, candidates) {
        const ids = new Map(known.map(t => [t.id, t]));
        const counts = new Map();
        for (const t of known) counts.set(txFingerprint(t), (counts.get(txFingerprint(t)) || 0) + 1);
        const fresh = [], duplicates = [], conflicts = [];
        for (const t of candidates) {
            const same = ids.get(t.id);
            if (same) {
                duplicates.push(t);
                if (txFingerprint(same) !== txFingerprint(t)) conflicts.push({ id: t.id, day: t.day, type: t.type, ticker: t.ticker || null });
                continue;
            }
            const fp = txFingerprint(t), left = counts.get(fp) || 0;
            if (left > 0) { counts.set(fp, left - 1); duplicates.push(t); continue; }
            fresh.push(t);
        }
        return { fresh, duplicates, conflicts };
    }

    // The default demo portfolio is not user data: nothing real is lost by replacing it.
    function isPristine(local) {
        return local.txs.length === 0 && local.snapshots.length === 0 && local.assets.every(a => a.source === "demo");
    }

    const samePosition = (a, b) => Math.abs(a.shares - b.shares) < 1e-6 && a.avgCostCents === b.avgCostCents;
    const clone = v => JSON.parse(JSON.stringify(v));

    // local / incoming = { assets, txs, snapshots, settings }. mode = "merge" | "replace".
    // Returns what the data WILL look like plus a report; nothing is written here.
    function plan(local, incoming, mode) {
        const pristine = isPristine(local);
        const effective = pristine ? "replace" : mode;
        const report = { requested: mode, mode: effective, pristine, overwrites: false, assets: {}, tx: {}, history: {}, settings: [], lost: null };
        const result = { assets: [], txs: [], snapshots: [], settings: { ...local.settings } };

        if (effective === "replace") {
            result.assets = clone(incoming.assets);
            result.txs = clone(incoming.txs);
            result.snapshots = clone(incoming.snapshots);
            Object.assign(result.settings, incoming.settings);
            report.settings = Object.keys(incoming.settings);
            report.assets = { added: incoming.assets.map(a => a.ticker), same: 0, conflicts: [] };
            report.tx = { added: incoming.txs.length, duplicates: 0, conflicts: [] };
            report.history = { added: incoming.snapshots.length, present: 0 };
            if (!pristine) {
                // What exists here but not in the backup would be lost: say exactly how much.
                const inBackup = new Set(incoming.assets.map(a => a.ticker));
                const days = new Set(incoming.snapshots.map(s => s.day));
                const localOnlyTxs = splitTxs(incoming.txs, local.txs).fresh;
                const lost = {
                    assets: local.assets.filter(a => a.source !== "demo" && !inBackup.has(a.ticker)).map(a => a.ticker),
                    txs: localOnlyTxs.length,
                    snapshots: local.snapshots.filter(s => !days.has(s.day)).length,
                    changedAssets: local.assets.filter(a => { const b = incoming.assets.find(x => x.ticker === a.ticker); return b && !samePosition(a, b); }).map(a => a.ticker)
                };
                report.lost = lost;
                report.overwrites = true;
            }
            return { mode: effective, result, report };
        }

        // MERGE: nothing local is deleted or modified.
        const localReal = local.assets.filter(a => a.source !== "demo");
        const demoTickers = new Set(local.assets.filter(a => a.source === "demo").map(a => a.ticker));
        result.assets = clone(local.assets);
        report.assets = { added: [], same: 0, conflicts: [], demoReplaced: [] };
        for (const inc of incoming.assets) {
            const mine = localReal.find(a => a.ticker === inc.ticker);
            if (!mine) {
                if (demoTickers.has(inc.ticker)) { // a demo line is a placeholder: the real position takes its place
                    result.assets = result.assets.filter(a => !(a.ticker === inc.ticker && a.source === "demo"));
                    report.assets.demoReplaced.push(inc.ticker);
                }
                result.assets.push(clone(inc));
                report.assets.added.push(inc.ticker);
            } else if (samePosition(mine, inc)) report.assets.same++;
            else report.assets.conflicts.push({ ticker: inc.ticker, local: { shares: mine.shares, avgCostCents: mine.avgCostCents }, backup: { shares: inc.shares, avgCostCents: inc.avgCostCents } });
        }

        const split = splitTxs(local.txs, incoming.txs);
        result.txs = clone(local.txs).concat(clone(split.fresh));
        report.tx = { added: split.fresh.length, duplicates: split.duplicates.length, conflicts: split.conflicts };

        const byDay = new Map(local.snapshots.map(s => [s.day, s]));
        let added = 0, present = 0;
        for (const s of incoming.snapshots) { if (byDay.has(s.day)) present++; else { byDay.set(s.day, clone(s)); added++; } }
        result.snapshots = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
        report.history = { added, present };

        for (const key of Object.keys(incoming.settings)) {
            if (result.settings[key] === undefined) { result.settings[key] = incoming.settings[key]; report.settings.push(key); }
        }
        return { mode: effective, result, report };
    }

    return { FORMAT, VERSION, checksum, serialize, parse, plan, splitTxs, txFingerprint, isPristine, validateAsset, validateTx, validateSnapshot, validateSettings };
});
