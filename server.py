"""Local server for the Finance Terminal.
Run:  python server.py   then open http://localhost:8000

It serves this folder and exposes two JSON endpoints (Python standard library only):
  /api/prices?symbols=ELIS.PA,CSX5.AS   daily closes from Yahoo Finance, with "asOf": the exact
                                        UTC date-time of the last quote (data-reliability display)
  /api/news?symbol=CSX5.AS&name=iShares  latest news + analyst consensus score
  /api/market                            prices, changes, sparklines for the whole universe
  /api/universe                          securities to rank (universe.json)
  /api/analysis?symbol=BNP.PA            short/medium/long-term scores 0-100, signal, target price, fundamentals

Sources are unofficial and may change, be delayed, or be blocked:
  - news: Yahoo Finance search + Google News RSS (merged, de-duplicated, ranked)
  - analysts: Yahoo Finance quoteSummary (aggregated broker/bank ratings)"""
import html, http.cookiejar, json, math, os, re, threading, time, unicodedata
import urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
from email.utils import parsedate_to_datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

BASE = os.path.dirname(os.path.abspath(__file__))
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
PRICE_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=5d&interval=1d"
SYMBOL_RE = re.compile(r"[A-Z0-9.\-]{1,12}")

NEWS_TTL = 600      # seconds a news answer stays cached
NEWS_MAX = 12       # articles returned per asset
NEWS_MAX_AGE_DAYS = 60  # articles older than this (about 2 months) are dropped
MAJOR_SOURCES = (
    "reuters", "bloomberg", "les echos", "financial times", "ft.com", "le figaro", "boursorama",
    "zonebourse", "marketscreener", "investir", "cnbc", "wall street journal", "wsj", "afp",
    "bfm", "la tribune", "le monde", "barron", "morningstar", "the economist", "agefi",
)


def http_get(url, opener=None, timeout=15, retries=2):
    """GET with a short back-off on rate limits (429) and temporary server errors."""
    request = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9,fr;q=0.8"})
    for attempt in range(retries + 1):
        try:
            if opener:
                with opener.open(request, timeout=timeout) as response:
                    return response.read()
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            if error.code not in (429, 500, 502, 503, 504) or attempt == retries:
                raise
        except urllib.error.URLError:
            if attempt == retries:
                raise
        time.sleep(1.5 * (attempt + 1))


# ---------------------------------------------------------------- prices
def fetch(symbol):
    result = json.loads(http_get(PRICE_URL.format(urllib.parse.quote(symbol))))["chart"]["result"][0]
    closes = result["indicators"]["quote"][0]["close"]
    pairs = [(t, c) for t, c in zip(result["timestamp"], closes) if c is not None]
    if not pairs:
        raise ValueError("no price returned")
    stamp, close = pairs[-1]
    meta = result["meta"]
    local = datetime.fromtimestamp(stamp, timezone.utc) + timedelta(seconds=meta.get("gmtoffset", 0))
    # "asOf" = exact time of the last trade behind this price (UTC): lets the UI show the
    # quote's date/time and flag delayed quotes. Euronext feeds on Yahoo are delayed ~15 min.
    as_of = meta.get("regularMarketTime") or stamp
    return {"price": round(close, 4), "date": local.strftime("%Y-%m-%d"), "currency": meta.get("currency"),
            "asOf": iso(datetime.fromtimestamp(as_of, timezone.utc)),
            "exchange": meta.get("fullExchangeName") or meta.get("exchangeName")}


# ---------------------------------------------------------------- Yahoo session (cookie + crumb)
class YahooSession:
    """quoteSummary needs a cookie and a 'crumb' token. Both are fetched once and reused."""

    def __init__(self):
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.crumb = None
        self.lock = threading.Lock()

    def _crumb(self):
        with self.lock:
            if self.crumb:
                return self.crumb
            try:
                http_get("https://fc.yahoo.com", self.opener, 10)
            except urllib.error.HTTPError:
                pass  # a 404 here is normal: only the cookie it sets matters
            last_error = None
            for host in ("query1", "query2"):
                try:
                    crumb = http_get("https://%s.finance.yahoo.com/v1/test/getcrumb" % host, self.opener, 10).decode().strip()
                except urllib.error.URLError as error:
                    last_error = error
                    continue
                if crumb and len(crumb) < 40 and "<" not in crumb and " " not in crumb:
                    self.crumb = crumb
                    return crumb
            raise last_error or RuntimeError("Yahoo did not give a session token (rate limit?)")

    def quote_summary(self, symbol, modules):
        for attempt in (1, 2):
            url = "https://query2.finance.yahoo.com/v10/finance/quoteSummary/{}?modules={}&crumb={}".format(
                urllib.parse.quote(symbol), modules, urllib.parse.quote(self._crumb()))
            try:
                return json.loads(http_get(url, self.opener))
            except urllib.error.HTTPError as error:
                if error.code in (401, 403) and attempt == 1:
                    self.crumb = None  # expired crumb: get a new one and retry once
                    continue
                raise


YAHOO = YahooSession()


# ---------------------------------------------------------------- analyst consensus
RATING_WEIGHTS = {"strongBuy": 100, "buy": 75, "hold": 50, "sell": 25, "strongSell": 0}


def consensus_label(score):
    if score >= 80: return "Strong buy"
    if score >= 60: return "Buy"
    if score >= 40: return "Hold"
    if score >= 20: return "Reduce"
    return "Sell"


def score_from_counts(counts):
    """0-100 buy score: weighted average of the analyst ratings (strong buy = 100 ... strong sell = 0)."""
    total = sum(counts.get(k, 0) for k in RATING_WEIGHTS)
    if total <= 0:
        return None
    return round(sum(counts.get(k, 0) * w for k, w in RATING_WEIGHTS.items()) / total)


def raw(value):
    return value.get("raw") if isinstance(value, dict) else value


def analyst_from(res):
    trend = (res.get("recommendationTrend") or {}).get("trend") or []
    current = next((t for t in trend if t.get("period") == "0m"), trend[0] if trend else None)
    if not current:
        return None
    counts = {k: int(current.get(k) or 0) for k in RATING_WEIGHTS}
    score = score_from_counts(counts)
    if score is None:
        return None
    fin = res.get("financialData") or {}
    price, target = raw(fin.get("currentPrice")), raw(fin.get("targetMeanPrice"))
    return {
        "score": score,
        "label": consensus_label(score),
        "counts": counts,
        "total": sum(counts.values()),
        "targetMean": target,
        "targetHigh": raw(fin.get("targetHighPrice")),
        "targetLow": raw(fin.get("targetLowPrice")),
        "currentPrice": price,
        "upside": round((target / price - 1) * 100, 1) if price and target else None,
        "currency": fin.get("financialCurrency"),
    }


# ---------------------------------------------------------------- news
def iso(moment):
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def yahoo_news(symbol):
    url = "https://query2.finance.yahoo.com/v1/finance/search?q={}&newsCount=20&quotesCount=0".format(urllib.parse.quote(symbol))
    items = []
    for n in json.loads(http_get(url)).get("news") or []:
        if not n.get("title") or not n.get("link") or not n.get("providerPublishTime"):
            continue
        items.append({
            "title": n["title"].strip(),
            "publisher": n.get("publisher") or "Yahoo Finance",
            "link": n["link"],
            "published": iso(datetime.fromtimestamp(n["providerPublishTime"], timezone.utc)),
        })
    return items


def yahoo_rss(symbol):
    url = "https://feeds.finance.yahoo.com/rss/2.0/headline?s={}&region=FR&lang=fr-FR".format(urllib.parse.quote(symbol))
    return parse_rss(http_get(url))


def google_news(name, lang):
    words = "bourse OR action OR résultats OR dividende" if lang == "fr" else "stock OR shares OR earnings OR analyst"
    query = '"{}" ({}) when:{}d'.format(name.replace('"', ""), words, NEWS_MAX_AGE_DAYS)
    url = "https://news.google.com/rss/search?q={}&hl={}&gl=FR&ceid=FR:{}".format(urllib.parse.quote(query), lang, lang)
    return parse_rss(http_get(url))


def parse_rss(xml_bytes):
    items = []
    for item in ET.fromstring(xml_bytes).iter("item"):
        title = html.unescape((item.findtext("title") or "").strip())
        link = (item.findtext("link") or "").strip()
        source = (item.findtext("source") or "").strip()
        try:
            when = parsedate_to_datetime(item.findtext("pubDate"))
        except (TypeError, ValueError):
            continue
        if source and title.endswith(" - " + source):
            title = title[: -len(source) - 3]  # Google appends " - Publisher" to titles
        if title and link:
            items.append({"title": title, "publisher": source or "Google News", "link": link, "published": iso(when)})
    return items


def title_key(title):
    text = unicodedata.normalize("NFKD", title.lower())
    return re.sub(r"[^a-z0-9]", "", text)[:60]


def plain(text):
    return "".join(c for c in unicodedata.normalize("NFKD", text.lower()) if not unicodedata.combining(c))


TOPICS = (  # first match wins: label shown on each article
    ("Risk", ("avertissement", "profit warning", "enquete", "amende", "proces", "lawsuit", "investigation", "fraude", "plonge", "s'effondre", "chute")),
    ("Analysts", ("objectif de cours", "price target", "upgrade", "downgrade", "releve", "abaisse", "recommandation", "analyste", "rating", "conseil")),
    ("Results", ("resultat", "chiffre d'affaires", "earnings", "revenue", "benefice", "profit", "trimestr", "quarter", "semestr", "ebitda")),
    ("Dividend", ("dividend", "coupon", "rachat d'actions", "buyback")),
    ("Deals", ("acquisition", "rachete", "opa", "fusion", "merger", "cession", "takeover", "partenariat", "contrat")),
    ("Outlook", ("prevision", "guidance", "perspective", "outlook", "objectifs", "forecast")),
)


def topic_of(title):
    text = plain(title)
    return next((label for label, words in TOPICS if any(w in text for w in words)), "General")


def rank_news(items, now=None):
    """Keeps articles from the last NEWS_MAX_AGE_DAYS days. Importance = recency (half-life 7 days)
    + bonus for major outlets and for investor-relevant topics. Duplicates removed."""
    now = now or datetime.now(timezone.utc)
    seen, ranked = set(), []
    for item in items:
        key = title_key(item["title"])
        if key in seen:
            continue
        seen.add(key)
        published = datetime.strptime(item["published"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        age_h = max(0.0, (now - published).total_seconds() / 3600)
        if age_h > NEWS_MAX_AGE_DAYS * 24:
            continue
        major = any(m in item["publisher"].lower() for m in MAJOR_SOURCES)
        topic = topic_of(item["title"])
        ranked.append((0.5 ** (age_h / 168) + (0.25 if major else 0) + (0.15 if topic != "General" else 0), dict(item, topic=topic)))
    ranked.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in ranked[:NEWS_MAX]]


def ts_date(value):
    v = raw(value)
    return datetime.fromtimestamp(v, timezone.utc).strftime("%Y-%m-%d") if v else None


def events_from(res):
    """Upcoming results/dividend dates and recent broker rating changes."""
    cal, detail = res.get("calendarEvents") or {}, res.get("summaryDetail") or {}
    earnings = [ts_date(e) for e in (cal.get("earnings") or {}).get("earningsDate") or []]
    cutoff = time.time() - NEWS_MAX_AGE_DAYS * 86400
    changes = []
    for h in (res.get("upgradeDowngradeHistory") or {}).get("history") or []:
        if (h.get("epochGradeDate") or 0) >= cutoff:
            changes.append({"date": datetime.fromtimestamp(h["epochGradeDate"], timezone.utc).strftime("%Y-%m-%d"),
                            "firm": h.get("firm"), "from": h.get("fromGrade"), "to": h.get("toGrade"), "action": h.get("action")})
    return {"nextEarnings": next((d for d in earnings if d), None), "exDividend": ts_date(cal.get("exDividendDate")),
            "dividendDate": ts_date(cal.get("dividendDate")), "dividendRate": raw(detail.get("dividendRate")),
            "dividendYield": raw(detail.get("dividendYield")), "ratingChanges": changes[:8]}


def get_insights(symbol):
    """One Yahoo call: analyst consensus + upcoming events + recent rating changes."""
    modules = "recommendationTrend,financialData,calendarEvents,upgradeDowngradeHistory,summaryDetail"
    try:
        data = YAHOO.quote_summary(symbol, modules)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None, None  # ETFs and some listings have no company data
        raise
    results = (data.get("quoteSummary") or {}).get("result")
    return (analyst_from(results[0]), events_from(results[0])) if results else (None, None)


NEWS_CACHE, CACHE_LOCK = {}, threading.Lock()


def short(error):
    return "HTTP {}".format(error.code) if isinstance(error, urllib.error.HTTPError) else str(error)[:120]


def news_payload(symbol, name, fresh=False):
    key = (symbol, name.lower())
    with CACHE_LOCK:
        hit = NEWS_CACHE.get(key)
        if hit and not fresh and time.time() - hit[0] < NEWS_TTL:
            return hit[1]
    base = name or symbol.split(".")[0]
    jobs = {"Yahoo news": lambda: yahoo_news(symbol), "Yahoo RSS": lambda: yahoo_rss(symbol),
            "Google News (FR)": lambda: google_news(base, "fr"), "Google News (EN)": lambda: google_news(base, "en"),
            "Analyst data": lambda: get_insights(symbol)}
    items, errors, analyst, events = [], [], None, None
    with ThreadPoolExecutor(max_workers=5) as pool:  # all sources in parallel
        futures = {label: pool.submit(job) for label, job in jobs.items()}
    for label, future in futures.items():
        try:
            if label == "Analyst data":
                analyst, events = future.result()
            else:
                items += future.result()
        except Exception as error:
            errors.append("{}: {}".format(label, short(error)))
    news = rank_news(items)
    payload = {"symbol": symbol, "fetchedAt": datetime.now().strftime("%Y-%m-%d %H:%M"), "maxAgeDays": NEWS_MAX_AGE_DAYS,
               "news": news, "analyst": analyst, "events": events, "errors": errors}
    if news or analyst:
        with CACHE_LOCK:
            NEWS_CACHE[key] = (time.time(), payload)
    return payload


# ---------------------------------------------------------------- recommendations
UNIVERSE_FILE = os.path.join(BASE, "universe.json")
ANALYSIS_TTL = 1800  # seconds an analysis stays cached
CHART_1Y = "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=1y&interval=1d"
ANALYSIS_CACHE = {}


def load_universe():
    """The securities to rank: universe.json (edit it to add or remove PEA-eligible ones)."""
    with open(UNIVERSE_FILE, encoding="utf-8") as f:
        return [i for i in json.load(f) if SYMBOL_RE.fullmatch(str(i.get("symbol", "")))]


def lin(x, bad, good):
    """Maps x to 0..100: `bad` gives 0, `good` gives 100 (works in either direction)."""
    return round(100 * max(0.0, min(1.0, (x - bad) / (good - bad))), 1)


def sma(values, n):
    return sum(values[-n:]) / n if len(values) >= n else None


def rsi14(closes, n=14):
    """Wilder's RSI: below 30 oversold, above 70 overbought."""
    if len(closes) <= n:
        return None
    gains = [max(b - a, 0.0) for a, b in zip(closes, closes[1:])]
    losses = [max(a - b, 0.0) for a, b in zip(closes, closes[1:])]
    avg_gain, avg_loss = sum(gains[:n]) / n, sum(losses[:n]) / n
    for g, l in zip(gains[n:], losses[n:]):
        avg_gain, avg_loss = (avg_gain * (n - 1) + g) / n, (avg_loss * (n - 1) + l) / n
    return 100.0 if avg_loss == 0 else 100 - 100 / (1 + avg_gain / avg_loss)


def ema_series(values, n):
    k, out = 2 / (n + 1), [values[0]]
    for v in values[1:]:
        out.append(v * k + out[-1] * (1 - k))
    return out


def macd_hist(closes):
    """MACD histogram (12/26/9): positive = upward momentum is building."""
    if len(closes) < 35:
        return None
    macd = [a - b for a, b in zip(ema_series(closes, 12), ema_series(closes, 26))]
    return macd[-1] - ema_series(macd, 9)[-1]


def price_stats(symbol):
    """One year of daily closes: live price, momentum, volatility, drawdown, trend indicators, chart series."""
    result = json.loads(http_get(CHART_1Y.format(urllib.parse.quote(symbol))))["chart"]["result"][0]
    pairs = [(t, c) for t, c in zip(result["timestamp"], result["indicators"]["quote"][0]["close"]) if c]
    closes = [c for _, c in pairs]
    if len(closes) < 30:
        raise ValueError("not enough price history")
    meta = result["meta"]
    price = meta.get("regularMarketPrice") or closes[-1]  # latest trade (delayed ~15 min), else last close
    rets = [math.log(b / a) for a, b in zip(closes, closes[1:])]
    mean = sum(rets) / len(rets)
    vol = math.sqrt(sum((r - mean) ** 2 for r in rets) / (len(rets) - 1)) * math.sqrt(252)
    peak, drawdown = closes[0], 0.0
    for c in closes:
        peak = max(peak, c)
        drawdown = min(drawdown, c / peak - 1)
    step = max(1, len(pairs) // 60)
    series = [[datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d"), round(c, 2)] for t, c in pairs[::step]]
    last = datetime.fromtimestamp(pairs[-1][0], timezone.utc).strftime("%Y-%m-%d")
    if series[-1][0] != last:
        series.append([last, round(price, 2)])
    as_of = meta.get("regularMarketTime")
    return meta, {
        "price": price, "ret6m": price / closes[-127] - 1 if len(closes) > 126 else None,
        "ret1y": price / closes[0] - 1, "vol": vol, "maxDrawdown": drawdown,
        "high52": max(closes), "low52": min(closes), "days": len(closes), "series": series,
        "ret1m": price / closes[-22] - 1 if len(closes) > 21 else None,
        "ret3m": price / closes[-64] - 1 if len(closes) > 63 else None,
        "sma20": sma(closes, 20), "sma50": sma(closes, 50), "sma200": sma(closes, 200),
        "rsi": rsi14(closes), "macd": (macd_hist(closes) / price) if macd_hist(closes) is not None else None,
        "asOf": iso(datetime.fromtimestamp(as_of, timezone.utc)) if as_of else None}


def summary_data(symbol):
    modules = "recommendationTrend,financialData,defaultKeyStatistics,summaryDetail,assetProfile"
    try:
        data = YAHOO.quote_summary(symbol, modules)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return {}  # ETFs and some listings have no company data
        raise
    results = (data.get("quoteSummary") or {}).get("result")
    return results[0] if results else {}


def confidence_of(n_analysts, target, high, low, coverage, days):
    """0-100 confidence in the analysis itself (not in the stock): how much solid data supports it."""
    points, reasons = 40 * min(n_analysts / 15, 1.0), []
    reasons.append((n_analysts >= 8, "%d analysts cover it" % n_analysts if n_analysts else "No analyst coverage"))
    if target and high and low:
        spread = (high - low) / target
        points += 25 * (1 - min(spread / 0.6, 1.0))
        reasons.append((spread < 0.35, "Analysts' targets %s (their range is %d%% of the target)" % ("agree" if spread < 0.35 else "differ widely", spread * 100)))
    points += 20 * coverage
    reasons.append((coverage >= 0.8, "%d%% of the score factors have data" % (coverage * 100)))
    points += 15 * min(days / 250, 1.0)
    reasons.append((days >= 240, "%d days of price history" % days))
    score = round(points)
    return {"score": score, "level": "High" if score >= 70 else "Medium" if score >= 40 else "Low",
            "reasons": [{"ok": ok, "text": text} for ok, text in reasons]}


HORIZONS = (
    ("short", "Short term", "a few days to 3 months"),
    ("medium", "Medium term", "3 months to 1 year"),
    ("long", "Long term", "more than 1 year"),
)


def interp(x, points):
    """Piecewise-linear lookup: points = [(x0, y0), (x1, y1), ...] sorted by x."""
    if x <= points[0][0]:
        return points[0][1]
    for (x0, y0), (x1, y1) in zip(points, points[1:]):
        if x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return points[-1][1]


def mean_of(*values):
    values = [v for v in values if v is not None]
    return sum(values) / len(values) if values else None


def signal_of(score, coverage):
    if score is None or coverage < 0.5:
        return "Not enough data"
    if score >= 72:
        return "Buy"
    if score >= 58:
        return "Accumulate"
    if score >= 45:
        return "Wait"
    return "Avoid"


def combine(specs, is_etf):
    """specs: (name, score or None, stock weight, ETF weight, basis). Missing factors are left out and the rest rescaled."""
    parts, have, total = [], 0.0, 0.0
    for name, score, w_stock, w_etf, basis in specs:
        w = w_etf if is_etf else w_stock
        if not w:
            continue
        total += w
        if score is None:
            continue
        have += w
        parts.append({"name": name, "score": round(score, 1), "weight": w, "detail": basis})
    if not parts:
        return {"score": None, "coverage": 0.0, "components": []}
    return {"score": round(sum(p["score"] * p["weight"] for p in parts) / have), "coverage": have / total, "components": parts}


def horizon_scores(f, is_etf):
    """Three 0-100 scores, one per investment horizon. Each horizon weighs different evidence:
    short = price trend and momentum, medium = analyst targets and earnings outlook, long = quality, valuation, dividends, stability."""
    p = f["price"]
    ratio = lambda a, b: (a / b - 1) if a and b else None
    vs20, vs50, vs200, s20_50 = ratio(p, f["sma20"]), ratio(p, f["sma50"]), ratio(p, f["sma200"]), ratio(f["sma20"], f["sma50"])
    pc = lambda v: "n/a" if v is None else "%+.1f%%" % (v * 100)
    sc = lambda v, bad, good: None if v is None else lin(v, bad, good)

    trend_short = mean_of(sc(vs20, -0.05, 0.05), sc(s20_50, -0.05, 0.05))
    rsi_score = None if f["rsi"] is None else interp(f["rsi"], [(20, 45), (30, 60), (45, 80), (60, 90), (70, 65), (80, 25), (90, 10)])
    stability = mean_of(sc(f["vol"], 0.40, 0.15), sc(f["dd"], -0.45, -0.10))
    consensus = None if f["analyst"] is None else float(f["analyst"])
    upside = sc(f["upside"], 0, 0.30)
    valuation = sc(f["pe"], 35, 10)
    growth = sc(f["growth"], -0.10, 0.20)
    analyst_basis = "%d ratings, average %s/100" % (f["n"], f["analyst"])

    short = [
        ("Price trend", trend_short, 25, 30, "Price %s vs its 20-day average; 20-day vs 50-day %s" % (pc(vs20), pc(s20_50))),
        ("1-month momentum", sc(f["ret1m"], -0.10, 0.10), 20, 25, "1-month return %s (-10%% = 0, +10%% = 100)" % pc(f["ret1m"])),
        ("3-month momentum", sc(f["ret3m"], -0.15, 0.20), 10, 15, "3-month return %s (-15%% = 0, +20%% = 100)" % pc(f["ret3m"])),
        ("RSI (overheating)", rsi_score, 15, 20, "RSI %s: 45-65 is healthy, above 70 means stretched, below 30 oversold" % ("n/a" if f["rsi"] is None else "%.0f" % f["rsi"])),
        ("MACD", sc(f["macd"], -0.01, 0.01), 10, 10, "Momentum histogram %s of price (positive = building)" % pc(f["macd"])),
        ("Analyst consensus", consensus, 15, 0, analyst_basis),
        ("Upside to target", upside, 5, 0, "Mean target %s vs current price" % pc(f["upside"])),
    ]
    medium = [
        ("Upside to target", upside, 25, 0, "Mean analyst target %s vs current price (0%% = 0, +30%% = 100)" % pc(f["upside"])),
        ("Analyst consensus", consensus, 20, 0, analyst_basis),
        ("6-month momentum", sc(f["ret6m"], -0.20, 0.30), 15, 30, "6-month return %s (-20%% = 0, +30%% = 100)" % pc(f["ret6m"])),
        ("3-month momentum", sc(f["ret3m"], -0.15, 0.20), 0, 25, "3-month return %s" % pc(f["ret3m"])),
        ("Long-term trend", sc(vs200, -0.10, 0.15), 10, 25, "Price %s vs its 200-day average" % pc(vs200)),
        ("Growth", growth, 15, 0, "Average earnings/revenue growth %s (-10%% = 0, +20%% = 100)" % pc(f["growth"])),
        ("Valuation", valuation, 10, 0, "P/E %s (10 = cheap = 100, 35 = expensive = 0)" % ("n/a" if f["pe"] is None else "%.1f" % f["pe"])),
        ("Risk", sc(f["vol"], 0.45, 0.15), 5, 20, "Volatility %s (15%% = 100, 45%% = 0)" % pc(f["vol"])),
    ]
    long_ = [
        ("Return on equity", sc(f["roe"], 0.05, 0.25), 12, 0, "ROE %s (5%% = 0, 25%% = 100)" % pc(f["roe"])),
        ("Profit margin", sc(f["margin"], 0.03, 0.20), 8, 0, "Net margin %s (3%% = 0, 20%% = 100)" % pc(f["margin"])),
        ("Debt", sc(f["debt"], 200, 40), 8, 0, "Debt/equity %s (200 = 0, 40 = 100)" % ("n/a" if f["debt"] is None else "%.0f" % f["debt"])),
        ("Growth", growth, 14, 0, "Average earnings/revenue growth %s" % pc(f["growth"])),
        ("Valuation", valuation, 14, 0, "P/E %s (10 = cheap = 100, 35 = expensive = 0)" % ("n/a" if f["pe"] is None else "%.1f" % f["pe"])),
        ("Dividend", sc(f["dividend"], 0, 0.05), 10, 0, "Yield %s (0%% = 0, 5%% = 100)" % pc(f["dividend"])),
        ("Stability", stability, 18, 40, "Volatility %s, worst drawdown %s over one year" % (pc(f["vol"]), pc(f["dd"]))),
        ("Analyst consensus", consensus, 8, 0, analyst_basis),
        ("Upside to target", upside, 4, 0, "Mean target %s vs current price" % pc(f["upside"])),
        ("1-year trend", sc(f["ret1y"], -0.20, 0.30), 4, 20, "1-year return %s (-20%% = 0, +30%% = 100)" % pc(f["ret1y"])),
        ("Diversification", 85.0, 0, 40, "ETF: spreads the risk over many companies, low running costs"),
    ]
    result = {}
    for (key, label, span), specs in zip(HORIZONS, (short, medium, long_)):
        h = combine(specs, is_etf)
        h.update(label=label, span=span, signal=signal_of(h["score"], h["coverage"]))
        result[key] = h
    return result


def build_analysis(symbol, name_hint, meta, st, summary, errors, kind_hint=""):
    fin, stats, detail, profile = (summary.get(k) or {} for k in ("financialData", "defaultKeyStatistics", "summaryDetail", "assetProfile"))
    trend = (summary.get("recommendationTrend") or {}).get("trend") or []
    current = next((t for t in trend if t.get("period") == "0m"), trend[0] if trend else None)
    counts = {k: int((current or {}).get(k) or 0) for k in RATING_WEIGHTS}
    analyst_score = score_from_counts(counts)
    price, vol = st["price"], st["vol"]
    target = raw(fin.get("targetMeanPrice"))
    upside = target / price - 1 if target and price else None

    # Model probability: chance the price ends ABOVE the mean target after 12 months,
    # assuming a driftless lognormal walk with the last year's volatility (a statistical
    # estimate, not a forecast).
    probability = None
    if target and vol > 0:
        d = (math.log(target / price) + 0.5 * vol ** 2) / vol
        probability = 0.5 * math.erfc(d / math.sqrt(2))

    sector = profile.get("sector") or ""
    pe = raw(stats.get("forwardPE")) or raw(detail.get("trailingPE"))
    growth = [g for g in (raw(fin.get("earningsGrowth")), raw(fin.get("revenueGrowth"))) if g is not None]
    dividend = raw(detail.get("dividendYield"))
    if dividend and dividend > 0.3:
        dividend /= 100  # some listings report a percentage instead of a ratio
    is_etf = str(meta.get("instrumentType", "")).upper() == "ETF" or kind_hint == "etf"
    facts = {
        "price": price, "vol": vol, "dd": st["maxDrawdown"], "ret1m": st["ret1m"], "ret3m": st["ret3m"], "ret6m": st["ret6m"],
        "ret1y": st["ret1y"], "sma20": st["sma20"], "sma50": st["sma50"], "sma200": st["sma200"], "rsi": st["rsi"], "macd": st["macd"],
        "analyst": analyst_score, "n": sum(counts.values()), "upside": upside, "pe": pe if pe and pe > 0 else None,
        "growth": sum(growth) / len(growth) if growth else None, "roe": raw(fin.get("returnOnEquity")),
        "margin": raw(fin.get("profitMargins")),
        "debt": None if sector.startswith("Financial") else raw(fin.get("debtToEquity")),  # meaningless for banks and insurers
        "dividend": dividend}
    horizons = horizon_scores(facts, is_etf)
    valid = [(k, h) for k, h in horizons.items() if h["score"] is not None and h["coverage"] >= 0.5]
    best_key = max(valid, key=lambda kh: kh[1]["score"])[0] if valid else max(horizons, key=lambda k: horizons[k]["coverage"])
    best = dict(horizons[best_key], key=best_key)
    best.pop("components", None)
    score, weight, parts = best["score"], best["coverage"] * 100, horizons[best_key]["components"]

    confidence = confidence_of(sum(counts.values()), target, raw(fin.get("targetHighPrice")), raw(fin.get("targetLowPrice")), weight / 100, st["days"])
    risk_level = "Low" if vol < 0.20 else "Medium" if vol < 0.35 else "High"
    valuation = None if not (pe and pe > 0) else "Cheap" if pe < 12 else "Fair" if pe < 20 else "Expensive"
    return {
        "confidence": confidence, "risk": {"level": risk_level, "vol": vol}, "valuation": valuation,
        "series": st["series"], "asOf": st["asOf"],
        "symbol": symbol, "name": meta.get("longName") or meta.get("shortName") or name_hint or symbol,
        "kind": "etf" if is_etf else "stock", "horizons": horizons, "best": best, "model": 2,
        "sector": profile.get("sector"), "industry": profile.get("industry"), "currency": meta.get("currency"),
        "price": round(price, 4), "targetMean": target, "targetHigh": raw(fin.get("targetHighPrice")),
        "targetLow": raw(fin.get("targetLowPrice")), "upside": upside, "probability": probability,
        "score": score, "coverage": weight / 100, "components": parts,
        "analyst": {"score": analyst_score, "label": consensus_label(analyst_score) if analyst_score is not None else None,
                    "counts": counts, "total": sum(counts.values())} if analyst_score is not None else None,
        "fundamentals": {
            "forwardPE": raw(stats.get("forwardPE")), "trailingPE": raw(detail.get("trailingPE")), "pegRatio": raw(stats.get("pegRatio")),
            "priceToBook": raw(stats.get("priceToBook")), "dividendYield": raw(detail.get("dividendYield")),
            "marketCap": raw(detail.get("marketCap")), "beta": raw(stats.get("beta")) or raw(detail.get("beta")),
            "revenueGrowth": raw(fin.get("revenueGrowth")), "earningsGrowth": raw(fin.get("earningsGrowth")),
            "profitMargins": raw(fin.get("profitMargins")), "returnOnEquity": raw(fin.get("returnOnEquity")),
            "debtToEquity": raw(fin.get("debtToEquity"))},
        "performance": {k: st[k] for k in ("ret1m", "ret3m", "ret6m", "ret1y", "vol", "maxDrawdown", "high52", "low52", "rsi", "sma50", "sma200")},
        "errors": errors, "fetchedAt": datetime.now().strftime("%Y-%m-%d %H:%M")}


ANALYSIS_FILE = os.path.join(BASE, "analysis_cache.json")


def _load_disk_cache():
    try:
        with open(ANALYSIS_FILE, encoding="utf-8") as f:
            data = json.load(f)
        return {k: v for k, v in data.items() if isinstance(v, dict) and v.get("model") == 2}
    except (OSError, ValueError):
        return {}


DISK_CACHE = _load_disk_cache()  # last good analysis per symbol, kept across restarts


def _store_disk(symbol, payload):
    with CACHE_LOCK:
        DISK_CACHE[symbol] = payload
        tmp = ANALYSIS_FILE + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(DISK_CACHE, f)
            os.replace(tmp, ANALYSIS_FILE)
        except OSError:
            pass  # the cache is a convenience, never a reason to fail


def _stale_copy(symbol, why):
    with CACHE_LOCK:
        old = DISK_CACHE.get(symbol)
    return dict(old, stale=True, staleReason=why) if old else None


def analysis_payload(symbol, name_hint, fresh=False, kind_hint=""):
    with CACHE_LOCK:
        hit = ANALYSIS_CACHE.get(symbol)
        if hit and not fresh and time.time() - hit[0] < ANALYSIS_TTL:
            return hit[1]
    try:
        meta, st = price_stats(symbol)
    except Exception as error:
        why = "Price history: " + short(error)
        # Market closed or Yahoo rate-limiting: show the last good analysis instead of nothing.
        return _stale_copy(symbol, why) or {"symbol": symbol, "name": name_hint or symbol, "error": why}
    errors, summary = [], {}
    try:
        summary = summary_data(symbol)
    except Exception as error:
        errors.append("Analyst/fundamental data: " + short(error))
    if errors:
        old = _stale_copy(symbol, "; ".join(errors))
        if old:
            return old  # a complete older analysis beats a fresh one without analyst data
    payload = build_analysis(symbol, name_hint, meta, st, summary, errors, kind_hint)
    if not errors:
        with CACHE_LOCK:
            ANALYSIS_CACHE[symbol] = (time.time(), payload)
        _store_disk(symbol, payload)
    return payload


# ---------------------------------------------------------------- market overview
MARKET_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=3mo&interval=1d"


def chart_quote(entry):
    """Latest price, day change, 1M/3M performance and a sparkline for one security."""
    result = json.loads(http_get(MARKET_URL.format(urllib.parse.quote(entry["symbol"]))))["chart"]["result"][0]
    meta = result["meta"]
    pairs = [(t, c) for t, c in zip(result["timestamp"], result["indicators"]["quote"][0]["close"]) if c]
    if len(pairs) < 2:
        raise ValueError("not enough price history")
    closes = [c for _, c in pairs]
    price = meta.get("regularMarketPrice") or closes[-1]
    prev = closes[-2]  # previous session close
    when = meta.get("regularMarketTime")
    return {"symbol": entry["symbol"], "name": entry.get("name") or entry["symbol"], "kind": entry.get("kind", "stock"),
            "currency": meta.get("currency"), "price": round(price, 4), "prevClose": round(prev, 4),
            "changePct": price / prev - 1, "volume": meta.get("regularMarketVolume"),
            "ret1m": price / closes[-22] - 1 if len(closes) > 21 else None, "ret3m": price / closes[0] - 1,
            "high52": meta.get("fiftyTwoWeekHigh"), "low52": meta.get("fiftyTwoWeekLow"),
            "asOf": iso(datetime.fromtimestamp(when, timezone.utc)) if when else None,
            "spark": [round(c, 2) for c in closes[-45:]]}


def market_payload():
    rows, errors = [], {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [(entry, pool.submit(chart_quote, entry)) for entry in load_universe()]
    for entry, future in futures:
        try:
            rows.append(future.result())
        except Exception as error:  # a failed symbol is reported, never shown as 0
            errors[entry["symbol"]] = short(error)
    return {"fetchedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"), "rows": rows, "errors": errors}


# ---------------------------------------------------------------- HTTP handler
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE, **kwargs)

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        params = urllib.parse.parse_qs(parsed.query)
        if parsed.path == "/api/prices":
            return self.prices(params)
        if parsed.path == "/api/news":
            return self.news(params)
        if parsed.path == "/api/market":
            return self.market()
        if parsed.path == "/api/universe":
            return self.universe()
        if parsed.path == "/api/analysis":
            return self.analysis(params)
        return super().do_GET()

    def prices(self, params):
        raw_symbols = params.get("symbols", [""])[0]
        symbols = [s for s in raw_symbols.split(",") if SYMBOL_RE.fullmatch(s)][:30]
        quotes, errors = {}, {}
        for symbol in symbols:
            try:
                quotes[symbol] = fetch(symbol)
            except urllib.error.HTTPError as error:
                errors[symbol] = ("%s not found on Yahoo Finance: check the ticker and the exchange" % symbol
                                  if error.code == 404 else "HTTP error %s" % error.code)
            except Exception as error:  # a failed symbol is reported, never returned as 0
                errors[symbol] = str(error)
            time.sleep(0.4)
        self.send_json({"fetchedAt": datetime.now().strftime("%Y-%m-%d %H:%M"), "quotes": quotes, "errors": errors})

    def market(self):
        try:
            self.send_json(market_payload())
        except (OSError, ValueError) as error:
            self.send_json({"error": "universe.json: " + str(error)}, 500)

    def universe(self):
        try:
            self.send_json(load_universe())
        except (OSError, ValueError) as error:
            self.send_json({"error": "universe.json: " + str(error)}, 500)

    def analysis(self, params):
        symbol = params.get("symbol", [""])[0]
        if not SYMBOL_RE.fullmatch(symbol):
            return self.send_json({"error": "invalid symbol"}, 400)
        name = re.sub(r"\s+", " ", params.get("name", [""])[0]).strip()[:80]
        kind = params.get("kind", [""])[0]
        self.send_json(analysis_payload(symbol, name, params.get("fresh", ["0"])[0] == "1", kind if kind in ("stock", "etf") else ""))

    def news(self, params):
        symbol = params.get("symbol", [""])[0]
        if not SYMBOL_RE.fullmatch(symbol):
            return self.send_json({"error": "invalid symbol"}, 400)
        name = re.sub(r"\s+", " ", params.get("name", [""])[0]).strip()[:80]
        self.send_json(news_payload(symbol, name, params.get("fresh", ["0"])[0] == "1"))


if __name__ == "__main__":
    # Render (and most hosts) inject the port to listen on via the PORT env var;
    # the host must be 0.0.0.0 so the service is reachable from outside the container.
    port = int(os.environ.get("PORT", 8000))
    print("Meridian Capital running: http://localhost:%d  (Ctrl+C to stop)" % port)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
