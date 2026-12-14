// Market Analysis — a Cloudflare Worker that Siri and AI agents can read.
//
//   /siri            spoken-style plain text (for an iPhone Shortcut / Siri)
//   /siri/crypto     one section only (crypto, commodities, options, fed, trump, news)
//   /api             full JSON          /api/options  one section as JSON
//   /mcp             MCP server (connect Claude or another agent to it)
//   /openapi.json    OpenAPI spec (ChatGPT custom GPT "Actions", etc.)
//   /llms.txt        plain description for AI agents
//   /                live dashboard page
//
// Optional settings (Cloudflare → Worker → Settings → Variables and Secrets):
//   ACCESS_KEY         if set, every request needs ?key=... (or "Authorization: Bearer ...")
//   COINGECKO_API_KEY  optional free CoinGecko demo key (higher rate limits)
//   TZ                 time zone for spoken times, default Asia/Manila
//   COINS              id:Name:SYMBOL list for CoinGecko
//   NEWS_FEEDS         comma-separated RSS feed URLs
//   FED_SCHEDULE       JSON array to override the built-in FOMC schedule
//   OILPRICEAPI_KEY    optional free oilpriceapi.com key, backup for oil if Yahoo is down
// Optional KV binding named CACHE keeps the cache across restarts.

const VERSION = "1.4.0";

const DEFAULTS = {
  TZ: "Asia/Manila",
  COINS:
    "bitcoin:Bitcoin:BTC,ethereum:Ethereum:ETH,solana:Solana:SOL,near:NEAR:NEAR,sui:Sui:SUI,zcash:Zcash:ZEC",
  OPTIONS_CURRENCIES: "BTC,ETH",
  NEWS_FEEDS:
    "https://feeds.bbci.co.uk/news/world/rss.xml,https://www.aljazeera.com/xml/rss/all.xml,https://feeds.npr.org/1004/rss.xml",
  TRUMP_FEED: "https://trumpstruth.org/feed",
};

// FOMC schedule (federalreserve.gov, revised Nov 12, 2026). Decisions are released 2:00 PM US Eastern
// on the second day. The Oct 26-27, 2027 meeting is a strategy meeting with no policy decision.
const FED_SCHEDULE = [
  { dates: "December 8-9, 2026", decision_utc: "2026-12-09T19:00:00Z", decision: true },
  { dates: "January 26-27, 2027", decision_utc: "2027-01-27T19:00:00Z", decision: true },
  { dates: "March 16-17, 2027", decision_utc: "2027-03-17T18:00:00Z", decision: true },
  { dates: "April 27-28, 2027", decision_utc: "2027-04-28T18:00:00Z", decision: true },
  { dates: "June 8-9, 2027", decision_utc: "2027-06-09T18:00:00Z", decision: true },
  { dates: "July 27-28, 2027", decision_utc: "2027-07-28T18:00:00Z", decision: true },
  { dates: "September 14-15, 2027", decision_utc: "2027-09-15T18:00:00Z", decision: true },
  { dates: "October 26-27, 2027", decision_utc: "2027-10-27T18:00:00Z", decision: false,
    note: "Strategy discussion only, no rate decision" },
  { dates: "November 16-17, 2027", decision_utc: "2027-11-17T19:00:00Z", decision: true },
  { dates: "January 25-26, 2028", decision_utc: "2028-01-26T19:00:00Z", decision: true },
];

const SECTIONS = ["crypto", "commodities", "sentiment", "options", "fed", "trump", "news"];
const ALIASES = {
  prices: ["crypto"], price: ["crypto"], btc: ["crypto"], coins: ["crypto"], altcoins: ["crypto"],
  gold: ["commodities"], oil: ["commodities"], commodity: ["commodities"], markets: ["crypto", "commodities"],
  expiry: ["options"], deribit: ["options"],
  rates: ["fed"], fomc: ["fed"], rate: ["fed"],
  fear: ["sentiment"], greed: ["sentiment"], feargreed: ["sentiment"], fng: ["sentiment"],
  tweets: ["trump"], posts: ["trump"], truth: ["trump"],
  headlines: ["news"], all: SECTIONS, brief: SECTIONS,
};

const UA = "MarketAnalysis/1.0 (+personal dashboard)";

// ───────────────────────────── helpers ─────────────────────────────

const cfg = (env, k) => (env && env[k] != null && env[k] !== "" ? String(env[k]) : DEFAULTS[k]);

async function fetchText(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { "user-agent": UA, accept: "*/*", ...(init.headers || {}) },
    signal: AbortSignal.timeout(init.timeout || 9000),
  });
  const body = await res.text();
  if (!res.ok) {
    const err = new Error(`${new URL(url).host} returned HTTP ${res.status}`);
    err.status = res.status;
    err.body = body.slice(0, 300);
    throw err;
  }
  return body;
}
const fetchJSON = async (url, init) => JSON.parse(await fetchText(url, init));

const mem = new Map();
async function cached(env, key, ttlSec, fn) {
  const now = Date.now();
  const hit = mem.get(key);
  if (hit && hit.exp > now) return hit.val;
  if (env.CACHE) {
    try {
      const v = await env.CACHE.get(key, "json");
      if (v && v.exp > now) { mem.set(key, v); return v.val; }
    } catch (_) {}
  }
  const val = await fn();
  if (val && val.ok) {
    const entry = { val, exp: now + ttlSec * 1000 };
    mem.set(key, entry);
    if (env.CACHE) {
      try { await env.CACHE.put(key, JSON.stringify(entry), { expirationTtl: Math.max(60, ttlSec) }); } catch (_) {}
    }
  }
  return val;
}

const round = (n, d = 2) => (typeof n === "number" && isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

function usd(n) {
  if (n == null) return "unavailable";
  if (n >= 1000) return "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (n >= 1) return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return "$" + n.toPrecision(3);
}
function bigUsd(n) {
  if (n == null) return "unknown";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(n >= 1e10 ? 1 : 2)} billion`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(0)} million`;
  return usd(n);
}
const changeWords = (p) =>
  p == null ? "" : Math.abs(p) < 0.05 ? "flat on the day" : `${p > 0 ? "up" : "down"} ${Math.abs(p).toFixed(1)} percent`;

function when(iso, tz) {
  return new Date(iso).toLocaleString("en-US", {
    timeZone: tz, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}
function untilWords(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return "now";
  const h = ms / 3.6e6;
  if (h < 1) return `in ${Math.max(1, Math.round(ms / 6e4))} minutes`;
  if (h < 48) return `in ${Math.round(h)} hours`;
  return `in ${Math.round(h / 24)} days`;
}
function agoWords(iso) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!isFinite(ms)) return "";
  const m = ms / 6e4;
  if (m < 1) return "just now";
  if (m < 60) return `${Math.round(m)} minutes ago`;
  if (m < 60 * 36) return `${Math.round(m / 60)} hours ago`;
  return `${Math.round(m / 1440)} days ago`;
}
function clip(s, max = 300) {
  if (!s || s.length <= max) return s || "";
  const cut = s.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 30)) + "…";
}
const forSpeech = (s) => s.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function cleanText(s) {
  if (!s) return "";
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  s = decodeEntities(s);
  s = s.replace(/<br\s*\/?>/gi, " ").replace(/<\/p>/gi, " ").replace(/<[^>]+>/g, " ");
  return decodeEntities(s).replace(/\s+/g, " ").trim();
}
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i"));
  return m ? m[1] : "";
}
function toIso(d) {
  const t = Date.parse(cleanText(d));
  return isFinite(t) ? new Date(t).toISOString() : null;
}
function parseFeed(xml) {
  const head = xml.split(/<(?:item|entry)[\s>]/i)[0];
  const source = cleanText(tag(head, "title"));
  const items = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const b = m[0];
    items.push({
      title: cleanText(tag(b, "title")),
      link: cleanText(tag(b, "link")) || cleanText(tag(b, "guid")),
      published: toIso(tag(b, "pubDate") || tag(b, "dc:date")),
      text: cleanText(tag(b, "content:encoded")) || cleanText(tag(b, "description")),
    });
  }
  if (!items.length) {
    for (const m of xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/gi)) {
      const b = m[0];
      const href = (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || "";
      items.push({
        title: cleanText(tag(b, "title")),
        link: href,
        published: toIso(tag(b, "updated") || tag(b, "published")),
        text: cleanText(tag(b, "content")) || cleanText(tag(b, "summary")),
      });
    }
  }
  return { source, items };
}

// ───────────────────────────── sections ─────────────────────────────

async function getCrypto(env) {
  const coins = cfg(env, "COINS").split(",").map((s) => {
    const [id, name, symbol] = s.trim().split(":");
    return { id, name: name || id, symbol: (symbol || id).toUpperCase() };
  });
  const headers = env.COINGECKO_API_KEY ? { "x-cg-demo-api-key": env.COINGECKO_API_KEY } : {};
  let source = "CoinGecko";
  let prices;
  try {
    const rows = await fetchJSON(
      `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${coins.map((c) => c.id).join(",")}` +
        "&price_change_percentage=24h,7d&per_page=50",
      { headers }
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    prices = coins.map((c) => {
      const r = byId[c.id] || {};
      return {
        ...c,
        usd: r.current_price ?? null,
        change_24h_pct: round(r.price_change_percentage_24h_in_currency ?? r.price_change_percentage_24h, 2),
        change_7d_pct: round(r.price_change_percentage_7d_in_currency, 2),
        updated: r.last_updated || null,
      };
    });
    if (prices.every((p) => p.usd == null)) throw new Error("CoinGecko returned no prices");
  } catch (e) {
    // Fallback: Coinbase spot prices (no % changes).
    source = "Coinbase (fallback)";
    prices = await Promise.all(
      coins.map(async (c) => {
        try {
          const j = await fetchJSON(`https://api.coinbase.com/v2/prices/${c.symbol}-USD/spot`);
          return { ...c, usd: round(parseFloat(j.data.amount), 6), change_24h_pct: null, change_7d_pct: null, updated: new Date().toISOString() };
        } catch (_) {
          return { ...c, usd: null, change_24h_pct: null, change_7d_pct: null, updated: null };
        }
      })
    );
    if (prices.every((p) => p.usd == null)) return { ok: false, error: `Prices unavailable (${e.message})` };
  }
  return { ok: true, source, prices };
}

const COMMODITIES = [
  { key: "gold", name: "Gold", unit: "ounce", yahoo: "GC=F", coingecko: "pax-gold", oilprice: "GOLD_USD" },
  { key: "wti", name: "WTI oil", unit: "barrel", yahoo: "CL=F", oilprice: "WTI_USD" },
  { key: "brent", name: "Brent oil", unit: "barrel", yahoo: "BZ=F", oilprice: "BRENT_CRUDE_USD" },
];
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

async function yahooQuote(symbol) {
  let lastErr;
  for (const host of ["query1", "query2"]) {
    try {
      const j = await fetchJSON(
        `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1mo&interval=1d`,
        { headers: { "user-agent": BROWSER_UA, accept: "application/json" } }
      );
      const r = j.chart && j.chart.result && j.chart.result[0];
      if (!r) throw new Error("no chart data");
      const ts = r.timestamp || [];
      const closes = (r.indicators && r.indicators.quote && r.indicators.quote[0].close) || [];
      const bars = ts.map((t, i) => ({ t: t * 1000, c: closes[i] })).filter((b) => typeof b.c === "number");
      const price = r.meta.regularMarketPrice ?? (bars.length ? bars[bars.length - 1].c : null);
      if (price == null || bars.length < 2) throw new Error("not enough data");
      const lastT = (r.meta.regularMarketTime || 0) * 1000 || bars[bars.length - 1].t;
      // previous close = last daily bar from an earlier day than the latest quote
      const prev = [...bars].reverse().find((b) => new Date(b.t).toISOString().slice(0, 10) < new Date(lastT).toISOString().slice(0, 10));
      const weekAgo = [...bars].reverse().find((b) => b.t <= lastT - 7 * 864e5);
      return {
        usd: round(price, 2),
        change_24h_pct: prev ? round((price / prev.c - 1) * 100, 2) : null,
        change_7d_pct: weekAgo ? round((price / weekAgo.c - 1) * 100, 2) : null,
        updated: new Date(lastT).toISOString(),
        source: "Yahoo Finance (futures)",
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function getCommodities(env) {
  const items = await Promise.all(
    COMMODITIES.map(async (c) => {
      const base = { key: c.key, name: c.name, unit: c.unit };
      try {
        return { ...base, ...(await yahooQuote(c.yahoo)) };
      } catch (e1) {
        // Gold backup: PAX Gold token on CoinGecko tracks one troy ounce of gold.
        if (c.coingecko) {
          try {
            const headers = env.COINGECKO_API_KEY ? { "x-cg-demo-api-key": env.COINGECKO_API_KEY } : {};
            const [r] = await fetchJSON(
              `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${c.coingecko}&price_change_percentage=24h,7d`,
              { headers }
            );
            if (r && r.current_price) {
              return {
                ...base, usd: round(r.current_price, 2),
                change_24h_pct: round(r.price_change_percentage_24h_in_currency, 2),
                change_7d_pct: round(r.price_change_percentage_7d_in_currency, 2),
                updated: r.last_updated, source: "CoinGecko PAX Gold (backup)",
              };
            }
          } catch (_) {}
        }
        if (env.OILPRICEAPI_KEY && c.oilprice) {
          try {
            const j = await fetchJSON(`https://api.oilpriceapi.com/v1/prices/latest?by_code=${c.oilprice}`, {
              headers: { authorization: `Token ${env.OILPRICEAPI_KEY}` },
            });
            const d = j.data && (j.data.prices ? j.data.prices[0] : j.data);
            if (d && d.price != null) {
              return { ...base, usd: round(+d.price, 2), change_24h_pct: null, change_7d_pct: null,
                updated: d.created_at || null, source: "OilPriceAPI (backup)" };
            }
          } catch (_) {}
        }
        return { ...base, usd: null, change_24h_pct: null, change_7d_pct: null, error: e1.message };
      }
    })
  );
  if (items.every((i) => i.usd == null)) return { ok: false, error: `Gold and oil prices unavailable (${items[0].error})` };
  return { ok: true, source: [...new Set(items.filter((i) => i.source).map((i) => i.source))].join(", "), items };
}

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
function parseInstrument(name) {
  const m = name.match(/^[A-Z_]+-(\d{1,2})([A-Z]{3})(\d{2})-([\dd.]+)-([CP])$/);
  if (!m || MONTHS[m[2]] == null) return null;
  return {
    expiry: Date.UTC(2000 + +m[3], MONTHS[m[2]], +m[1], 8, 0, 0), // Deribit expires 08:00 UTC
    strike: parseFloat(m[4].replace("d", ".")),
    type: m[5],
  };
}
function summarizeExpiry(expiry, rows) {
  let calls = 0, puts = 0, notional = 0;
  for (const r of rows) {
    if (r.type === "C") calls += r.oi; else puts += r.oi;
    notional += r.oi * (r.underlying || 0);
  }
  const strikes = [...new Set(rows.map((r) => r.strike))].sort((a, b) => a - b);
  let maxPain = null, best = Infinity;
  for (const s of strikes) {
    let pain = 0;
    for (const r of rows) pain += r.type === "C" ? r.oi * Math.max(0, s - r.strike) : r.oi * Math.max(0, r.strike - s);
    if (pain < best) { best = pain; maxPain = s; }
  }
  return {
    expiry_utc: new Date(expiry).toISOString(),
    notional_usd: Math.round(notional),
    calls_open_interest: round(calls, 1),
    puts_open_interest: round(puts, 1),
    put_call_ratio: calls > 0 ? round(puts / calls, 2) : null,
    max_pain: maxPain,
    contracts: rows.length,
  };
}
// Option rows: { expiry (ms), strike, type "C"|"P", oi (coins), underlying (USD) }
async function deribitRows(cur) {
  let lastErr;
  for (const host of ["www.deribit.com", "deribit.com"]) {
    try {
      const j = await fetchJSON(`https://${host}/api/v2/public/get_book_summary_by_currency?currency=${cur}&kind=option`, {
        headers: { "user-agent": BROWSER_UA, accept: "application/json" },
      });
      const rows = [];
      for (const r of j.result || []) {
        const p = parseInstrument(r.instrument_name);
        if (p && r.open_interest > 0) rows.push({ ...p, oi: r.open_interest, underlying: r.underlying_price });
      }
      if (!rows.length) throw new Error("no option data");
      return rows;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function okxRows(cur) {
  const h = { headers: { "user-agent": BROWSER_UA, accept: "application/json" } };
  const [oi, idx] = await Promise.all([
    fetchJSON(`https://www.okx.com/api/v5/public/open-interest?instType=OPTION&instFamily=${cur}-USD`, h),
    fetchJSON(`https://www.okx.com/api/v5/market/index-tickers?instId=${cur}-USD`, h),
  ]);
  if (oi.code && oi.code !== "0") throw new Error(`OKX: ${oi.msg || oi.code}`);
  const index = parseFloat(idx.data && idx.data[0] && idx.data[0].idxPx);
  const rows = [];
  for (const r of oi.data || []) {
    const m = (r.instId || "").match(/^[A-Z]+-[A-Z]+-(\d{2})(\d{2})(\d{2})-([\d.]+)-([CP])$/);
    if (!m) continue;
    const coins = parseFloat(r.oiCcy);
    const usdVal = parseFloat(r.oiUsd);
    if (!(coins > 0) && !(usdVal > 0)) continue;
    const under = coins > 0 && usdVal > 0 ? usdVal / coins : index;
    rows.push({
      expiry: Date.UTC(2000 + +m[1], +m[2] - 1, +m[3], 8, 0, 0), // OKX options also expire 08:00 UTC
      strike: parseFloat(m[4]), type: m[5],
      oi: coins > 0 ? coins : usdVal / index, underlying: under,
    });
  }
  if (!rows.length) throw new Error("OKX returned no option data");
  return rows;
}

async function getOptions(env) {
  const currencies = cfg(env, "OPTIONS_CURRENCIES").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const now = Date.now();
  const out = [];
  const errors = [];
  await Promise.all(
    currencies.map(async (cur) => {
      let rows, source;
      try { rows = await deribitRows(cur); source = "Deribit"; }
      catch (e1) {
        try { rows = await okxRows(cur); source = "OKX"; }
        catch (e2) { errors.push(`${cur}: Deribit ${e1.message}; OKX ${e2.message}`); return; }
      }
      const groups = new Map();
      for (const r of rows) {
        if (r.expiry <= now) continue;
        if (!groups.has(r.expiry)) groups.set(r.expiry, []);
        groups.get(r.expiry).push(r);
      }
      const expiries = [...groups.keys()].sort((a, b) => a - b);
      if (!expiries.length) { errors.push(`${cur}: no open option expiries`); return; }
      const next = summarizeExpiry(expiries[0], groups.get(expiries[0]));
      const window = expiries.filter((e) => e - now <= 35 * 864e5).map((e) => summarizeExpiry(e, groups.get(e)));
      const biggest = window.reduce((a, b) => (b.notional_usd > a.notional_usd ? b : a), next);
      const total = expiries.reduce((s, e) => s + groups.get(e).reduce((t, r) => t + r.oi * (r.underlying || 0), 0), 0);
      out.push({
        currency: cur, source, next,
        biggest_next_35_days: biggest.expiry_utc === next.expiry_utc ? null : biggest,
        total_open_interest_usd: Math.round(total),
      });
    })
  );
  if (!out.length) return { ok: false, error: `Options data unavailable (${errors.join(" | ")})` };
  out.sort((a, b) => currencies.indexOf(a.currency) - currencies.indexOf(b.currency));
  return { ok: true, source: [...new Set(out.map((o) => o.source))].join(", "), options: out, errors: errors.length ? errors : undefined };
}

// What a Fed move usually means for the markets in this app. General tendencies, not predictions.
const FED_SCENARIOS = {
  cut: {
    label: "If the Fed cuts",
    summary: "Cheaper money usually lifts risk assets and weakens the dollar.",
    effects: {
      crypto: "Usually positive: lower rates make holding non-yielding, riskier assets more attractive.",
      gold: "Usually positive: gold pays no interest, so lower rates and a weaker dollar help it.",
      oil: "Mixed to positive: hopes of stronger growth and a weaker dollar can lift prices.",
      dollar: "Usually weaker, as US yields fall relative to other countries.",
      stocks: "Usually positive, especially growth and tech stocks.",
    },
    caveat: "A surprise or emergency cut can signal economic trouble and hit markets at first.",
  },
  hold: {
    label: "If the Fed holds",
    summary: "Markets react mostly to the statement and press conference about future moves.",
    effects: {
      crypto: "Depends on the tone: hints of future cuts help, hints of hikes hurt.",
      gold: "Little change unless the outlook for rates shifts.",
      oil: "Driven more by supply, demand and geopolitics than by the Fed that day.",
      dollar: "Moves with the tone of the guidance.",
      stocks: "Driven by the guidance and the Fed's new projections.",
    },
    caveat: "A hold when markets expected a move counts as a surprise and can move prices sharply.",
  },
  hike: {
    label: "If the Fed hikes",
    summary: "Tighter money usually pressures risk assets and strengthens the dollar.",
    effects: {
      crypto: "Usually negative: higher yields elsewhere pull money away from risky assets.",
      gold: "Usually negative: holding gold costs more when cash and bonds pay more.",
      oil: "Usually softer, on worries about slower growth and a stronger dollar.",
      dollar: "Usually stronger, as US yields rise.",
      stocks: "Usually negative, especially high-valuation growth stocks.",
    },
    caveat: "A hike that markets fully expected is often already priced in.",
  },
};

// Kalshi outcome label -> change in basis points
function kalshiOutcomeBps(label) {
  const t = (label || "").toLowerCase();
  if (/maintain|no change|hold/.test(t)) return 0;
  const big = />\s*25|more than 25|50/.test(t);
  if (/cut/.test(t)) return big ? -50 : -25;
  if (/hike|raise|increase/.test(t)) return big ? 50 : 25;
  return null;
}
const kalshiPrice = (m) => {
  const num = (v) => (v == null || v === "" ? null : parseFloat(v));
  const dollars = (k) => num(m[k + "_dollars"]);
  const cents = (k) => (num(m[k]) == null ? null : num(m[k]) / 100);
  const bid = dollars("yes_bid") ?? cents("yes_bid");
  const ask = dollars("yes_ask") ?? cents("yes_ask");
  const last = dollars("last_price") ?? cents("last_price");
  if (bid != null && ask != null && ask > 0 && ask >= bid) return (bid + ask) / 2;
  return last ?? bid ?? null;
};
const MON3 = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

async function fedExpectations(meetings, rate) {
  const j = await fetchJSON(
    "https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=KXFEDDECISION&status=open&with_nested_markets=true&limit=50",
    { headers: { accept: "application/json" } }
  );
  const events = j.events || [];
  const mid = rate && rate.target_low != null && rate.target_high != null ? (rate.target_low + rate.target_high) / 2 : null;
  const out = [];
  let runningBps = 0;
  for (const m of meetings) {
    const d = new Date(m.decision_utc);
    const suffix = String(d.getUTCFullYear()).slice(2) + MON3[d.getUTCMonth()];
    const ev = events.find((e) => (e.event_ticker || "").toUpperCase().endsWith("-" + suffix));
    if (!ev) continue;
    const outcomes = [];
    for (const mk of ev.markets || []) {
      const label = mk.yes_sub_title || mk.subtitle || mk.title || mk.ticker;
      const bps = kalshiOutcomeBps(label);
      const p = kalshiPrice(mk);
      if (bps == null || p == null) continue;
      outcomes.push({ outcome: label, change_bps: bps, probability: p });
    }
    const total = outcomes.reduce((s, o) => s + o.probability, 0);
    if (!total) continue;
    outcomes.forEach((o) => (o.probability = round((o.probability / total) * 100, 1)));
    outcomes.sort((a, b) => b.probability - a.probability);
    const expBps = outcomes.reduce((s, o) => s + (o.probability / 100) * o.change_bps, 0);
    runningBps += expBps;
    const top = outcomes[0];
    out.push({
      meeting: m.dates,
      decision_utc: m.decision_utc,
      most_likely: top.outcome,
      most_likely_probability: top.probability,
      odds: {
        cut: round(outcomes.filter((o) => o.change_bps < 0).reduce((s, o) => s + o.probability, 0), 1),
        hold: round(outcomes.filter((o) => o.change_bps === 0).reduce((s, o) => s + o.probability, 0), 1),
        hike: round(outcomes.filter((o) => o.change_bps > 0).reduce((s, o) => s + o.probability, 0), 1),
      },
      outcomes,
      expected_change_bps: round(expBps, 1),
      expected_rate_mid: mid != null ? round(mid + runningBps / 100, 3) : null,
      market_url: `https://kalshi.com/markets/kxfeddecision/fed-meeting/${(ev.event_ticker || "").toLowerCase()}`,
    });
    if (out.length >= 3) break;
  }
  if (!out.length) throw new Error("no matching Kalshi markets");
  return out;
}

async function getFed(env) {
  let sched = FED_SCHEDULE;
  if (env.FED_SCHEDULE) {
    try { sched = JSON.parse(env.FED_SCHEDULE); } catch (_) {}
  }
  const now = Date.now();
  const upcoming = sched.filter((m) => Date.parse(m.decision_utc) > now);
  const decisions = upcoming.filter((m) => m.decision !== false);
  const next = decisions[0] || null;
  const last = [...sched].reverse().find((m) => m.decision !== false && Date.parse(m.decision_utc) <= now) || null;
  let rate = null;
  try {
    const j = await fetchJSON("https://markets.newyorkfed.org/api/rates/unsecured/effr/last/1.json");
    const r = j.refRates && j.refRates[0];
    if (r) {
      rate = {
        effective_fed_funds_rate: r.percentRate ?? null,
        target_low: r.targetRateFrom ?? null,
        target_high: r.targetRateTo ?? null,
        as_of: r.effectiveDate ?? null,
      };
    }
  } catch (_) {}
  let expectations = null, expectationsError;
  try { expectations = await fedExpectations(decisions.slice(0, 4), rate); }
  catch (e) { expectationsError = `Market odds unavailable (${e.message})`; }
  const sources = ["Federal Reserve FOMC calendar", "New York Fed (EFFR)"];
  if (expectations) sources.push("Kalshi prediction market odds");
  return {
    ok: true,
    source: sources.join("; "),
    current_rate: rate,
    next_decision: next,
    expectations,
    expectations_error: expectationsError,
    scenarios: FED_SCENARIOS,
    last_decision: last,
    upcoming: upcoming.slice(0, 4),
    note: "Dates are tentative until confirmed at the preceding meeting. Statement at 2:00 PM US Eastern, press conference 2:30 PM. Odds are market-implied, not forecasts by this app. Scenario notes describe typical reactions, not guarantees.",
  };
}

const FNG_LABEL = (v) => (v <= 24 ? "Extreme Fear" : v <= 44 ? "Fear" : v <= 55 ? "Neutral" : v <= 75 ? "Greed" : "Extreme Greed");
const titleCase = (s) => String(s || "").replace(/\b\w/g, (c) => c.toUpperCase());

async function getSentiment(env) {
  const [crypto, stocks] = await Promise.all([
    (async () => {
      try {
        const j = await fetchJSON("https://api.alternative.me/fng/?limit=8&format=json");
        const d = j.data || [];
        if (!d.length) throw new Error("empty");
        const v = (i) => (d[i] ? parseInt(d[i].value, 10) : null);
        return {
          ok: true, name: "Crypto Fear & Greed", source: "alternative.me",
          value: v(0), label: d[0].value_classification || FNG_LABEL(v(0)),
          yesterday: v(1), week_ago: v(7),
          updated: d[0].timestamp ? new Date(+d[0].timestamp * 1000).toISOString() : null,
        };
      } catch (e) { return { ok: false, name: "Crypto Fear & Greed", error: e.message }; }
    })(),
    (async () => {
      try {
        const j = await fetchJSON("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", {
          headers: { "user-agent": BROWSER_UA, accept: "application/json", referer: "https://edition.cnn.com/" },
        });
        const f = j.fear_and_greed;
        if (!f || f.score == null) throw new Error("no score");
        const r = (x) => (x == null ? null : Math.round(x));
        return {
          ok: true, name: "Stock Market Fear & Greed", source: "CNN Business",
          value: r(f.score), label: titleCase(f.rating) || FNG_LABEL(r(f.score)),
          yesterday: r(f.previous_close), week_ago: r(f.previous_1_week), month_ago: r(f.previous_1_month),
          updated: f.timestamp || null,
        };
      } catch (e) { return { ok: false, name: "Stock Market Fear & Greed", error: e.message }; }
    })(),
  ]);
  if (!crypto.ok && !stocks.ok) return { ok: false, error: `Fear & Greed unavailable (crypto: ${crypto.error}; stocks: ${stocks.error})` };
  return {
    ok: true,
    source: [crypto.ok && "alternative.me", stocks.ok && "CNN Business"].filter(Boolean).join(", "),
    indexes: [crypto, stocks],
    scale: "0-24 Extreme Fear, 25-44 Fear, 45-55 Neutral, 56-75 Greed, 76-100 Extreme Greed",
  };
}

async function getTrump(env) {
  try {
    const xml = await fetchText(cfg(env, "TRUMP_FEED"));
    const { items } = parseFeed(xml);
    const posts = items.slice(0, 3).map((i) => {
      let text = i.text;
      if (!text && i.title && !/^\[No Title\]/i.test(i.title)) text = i.title;
      return { text: text || "(image, video or link with no text)", url: i.link, published: i.published };
    });
    if (!posts.length) return { ok: false, error: "No posts in feed" };
    return { ok: true, source: "Truth Social via trumpstruth.org (unofficial archive)", platform: "Truth Social", posts };
  } catch (e) {
    return { ok: false, error: `Truth Social feed unavailable (${e.message})` };
  }
}

async function getNews(env) {
  const feeds = cfg(env, "NEWS_FEEDS").split(",").map((s) => s.trim()).filter(Boolean);
  const results = await Promise.allSettled(feeds.map((u) => fetchText(u).then(parseFeed)));
  const seen = new Set();
  const headlines = [];
  results.forEach((r) => {
    if (r.status !== "fulfilled") return;
    const source = r.value.source.replace(/\s*[-–|].*$/, "") || "News";
    for (const i of r.value.items.slice(0, 4)) {
      const key = i.title.toLowerCase();
      if (!i.title || seen.has(key)) continue;
      seen.add(key);
      headlines.push({ title: i.title, summary: clip(i.text, 220), url: i.link, published: i.published, source });
    }
  });
  if (!headlines.length) return { ok: false, error: "News feeds unavailable" };
  headlines.sort((a, b) => (Date.parse(b.published) || 0) - (Date.parse(a.published) || 0));
  return { ok: true, source: "RSS: " + [...new Set(headlines.map((h) => h.source))].join(", "), headlines: headlines.slice(0, 8) };
}

const LOADERS = {
  crypto: { ttl: () => 60, fn: getCrypto },
  commodities: { ttl: () => 300, fn: getCommodities },
  options: { ttl: () => 300, fn: getOptions },
  fed: { ttl: () => 900, fn: getFed },
  sentiment: { ttl: () => 900, fn: getSentiment },
  trump: { ttl: () => 300, fn: getTrump },
  news: { ttl: () => 600, fn: getNews },
};

function resolveSections(list) {
  if (!list || !list.length) return SECTIONS;
  const out = new Set();
  for (const raw of list) {
    const s = raw.trim().toLowerCase();
    if (!s) continue;
    if (LOADERS[s]) out.add(s);
    else if (ALIASES[s]) ALIASES[s].forEach((x) => out.add(x));
  }
  return out.size ? SECTIONS.filter((s) => out.has(s)) : SECTIONS;
}

async function getBrief(env, sections) {
  const data = {};
  await Promise.all(
    sections.map(async (s) => {
      try {
        data[s] = await cached(env, `mb:${s}`, LOADERS[s].ttl(env), () => LOADERS[s].fn(env));
      } catch (e) {
        data[s] = { ok: false, error: e.message };
      }
    })
  );
  return {
    generated_at: new Date().toISOString(),
    timezone: cfg(env, "TZ"),
    sections,
    ...Object.fromEntries(sections.map((s) => [s, data[s]])),
  };
}

// ───────────────────────────── speech ─────────────────────────────

function speak(brief, env) {
  const tz = cfg(env, "TZ");
  const lines = [];
  const solo = brief.sections.length === 1;
  if (!solo) {
    lines.push(
      `Market analysis for ${new Date().toLocaleString("en-US", { timeZone: tz, weekday: "long", hour: "numeric", minute: "2-digit" })}.`
    );
  }

  // Siri reads "%" as "percent".
  const move = (v, when) =>
    v == null ? null : Math.abs(v) < 0.05 ? `flat ${when}` : `${v > 0 ? "up" : "down"} ${Math.abs(v).toFixed(1)}% ${when}`;
  const moves = (d, w) => {
    const out = [move(d, "today"), move(w, "this week")].filter(Boolean);
    return out.length ? ", " + out.join(" and ") : "";
  };
  const c = brief.crypto;
  if (c) {
    if (!c.ok) lines.push(`Crypto prices are unavailable right now.`);
    else {
      const [first, ...rest] = c.prices;
      if (first) lines.push(`${first.name} is ${usd(first.usd)}${moves(first.change_24h_pct, first.change_7d_pct)}.`);
      const parts = rest.filter((p) => p.usd != null).map((p) => `${p.name} ${usd(p.usd)}${moves(p.change_24h_pct, p.change_7d_pct)}`);
      if (parts.length) lines.push(parts.join(". ") + ".");
    }
  }

  const g = brief.commodities;
  if (g) {
    if (!g.ok) lines.push("Gold and oil prices are unavailable right now.");
    else {
      const parts = g.items.filter((i) => i.usd != null)
        .map((i, n) => `${i.name} ${n ? "" : "is "}${usd(i.usd)} per ${i.unit}${moves(i.change_24h_pct, i.change_7d_pct)}`);
      if (parts.length) lines.push(parts.join(". ") + ".");
    }
  }

  const o = brief.options;
  if (o) {
    if (!o.ok) lines.push("Options data is unavailable right now.");
    else {
      for (const x of o.options) {
        const n = x.next;
        let s = `The next ${x.currency} options expiry is ${when(n.expiry_utc, tz)}, ${untilWords(n.expiry_utc)}, with ${bigUsd(n.notional_usd)} in open interest`;
        if (n.put_call_ratio != null) s += `, put call ratio ${n.put_call_ratio}`;
        if (n.max_pain != null) s += `, max pain ${usd(n.max_pain)}`;
        lines.push(s + ".");
        const b = x.biggest_next_35_days;
        if (b) lines.push(`The bigger ${x.currency} expiry is ${when(b.expiry_utc, tz)} with ${bigUsd(b.notional_usd)}${b.max_pain != null ? `, max pain ${usd(b.max_pain)}` : ""}.`);
      }
    }
  }

  const sent = brief.sentiment;
  if (sent) {
    if (!sent.ok) lines.push("The Fear and Greed index is unavailable right now.");
    else {
      const parts = sent.indexes.filter((x) => x.ok).map((x) => {
        let t = `${x.name.replace(" Fear & Greed", "")} is at ${x.value}, ${x.label}`;
        if (x.week_ago != null && x.week_ago !== x.value) t += `, ${x.value > x.week_ago ? "up" : "down"} from ${x.week_ago} a week ago`;
        return t;
      });
      lines.push(`Fear and Greed: ${parts.join(". ")}.`);
    }
  }

  const f = brief.fed;
  if (f) {
    const r = f.current_rate;
    if (r && r.target_low != null && r.target_high != null) {
      lines.push(`The Fed's current rate is ${r.target_low} to ${r.target_high} percent${r.effective_fed_funds_rate != null ? `, with the effective rate at ${r.effective_fed_funds_rate}` : ""}.`);
    } else if (r && r.effective_fed_funds_rate != null) lines.push(`The effective fed funds rate is ${r.effective_fed_funds_rate} percent.`);
    if (f.next_decision) {
      lines.push(`The next rate decision is ${when(f.next_decision.decision_utc, tz)} your time, ${untilWords(f.next_decision.decision_utc)}.`);
    } else lines.push("No upcoming Fed meeting is on the schedule; it needs updating.");
    const e = f.expectations && f.expectations[0];
    if (e) {
      let t = `Markets give a ${Math.round(e.odds.hold)}% chance of no change, ${Math.round(e.odds.cut)}% for a cut and ${Math.round(e.odds.hike)}% for a hike`;
      if (e.expected_rate_mid != null && r && r.target_low != null) {
        const nowMid = (r.target_low + r.target_high) / 2;
        const diff = Math.round((e.expected_rate_mid - nowMid) * 100);
        t += Math.abs(diff) < 3 ? ", so the expected rate is about the same as now" : `, so the expected rate is about ${Math.abs(diff)} basis points ${diff > 0 ? "higher" : "lower"} than now`;
      }
      lines.push(t + ".");
      const say = (o) => o.change_bps === 0 ? "no change" : `${Math.abs(o.change_bps) > 25 ? "a big" : "a quarter-point"} ${o.change_bps < 0 ? "cut" : "hike"}`;
      const later = f.expectations.slice(1).map((x) => `${x.meeting.split(" ")[0]}: ${say(x.outcomes[0])} at ${Math.round(x.most_likely_probability)}%`);
      if (solo && later.length) lines.push(`Later meetings, most likely outcome. ${later.join(". ")}.`);
      const key = e.odds.cut >= e.odds.hold && e.odds.cut >= e.odds.hike ? "cut" : e.odds.hike >= e.odds.hold ? "hike" : "hold";
      if (solo) {
        for (const k of ["cut", "hike"]) {
          const sc = f.scenarios[k];
          lines.push(`${sc.label}: ${sc.summary} Crypto: ${sc.effects.crypto} Gold: ${sc.effects.gold}`);
        }
      } else {
        lines.push(`${f.scenarios[key].label}, ${f.scenarios[key].summary.charAt(0).toLowerCase() + f.scenarios[key].summary.slice(1)}`);
      }
    }
  }

  for (const [key, who] of [["trump", "Trump"]]) {
    const t = brief[key];
    if (!t) continue;
    if (!t.ok) {
      lines.push(t.needs_setup ? `${who}'s posts are not set up yet.` : `${who}'s latest post is unavailable right now.`);
      continue;
    }
    const p = t.posts[0];
    const ago = agoWords(p.published);
    lines.push(`${who}'s latest post on ${t.platform}${ago ? `, ${ago}` : ""}: ${clip(forSpeech(p.text), 320) || "a link or image with no text"}`);
  }

  const n = brief.news;
  if (n) {
    if (!n.ok) lines.push("News is unavailable right now.");
    else {
      const top = n.headlines.slice(0, solo ? 6 : 4);
      lines.push("Top news. " + top.map((h, i) => `${i + 1}. ${h.title.replace(/[.\s]+$/, "")}.`).join(" "));
    }
  }
  return lines.join("\n");
}

// ───────────────────────────── MCP (agents) ─────────────────────────────

const TOOLS = [
  { name: "get_market_brief", sections: SECTIONS, description: "Full brief: BTC and altcoin prices, gold and oil, next options expiry, next Fed decision, latest Trump posts, and world headlines." },
  { name: "get_crypto_prices", sections: ["crypto"], description: "Current USD prices with 24h and 7-day % change for BTC, ETH, SOL, NEAR, SUI and ZEC." },
  { name: "get_gold_oil_prices", sections: ["commodities"], description: "Current gold (per ounce), WTI and Brent oil (per barrel) prices with 24h and 7-day % change." },
  { name: "get_options_expiry", sections: ["options"], description: "Next BTC/ETH options expiry (Deribit, or OKX as backup): time, notional open interest, put/call ratio and max pain, plus the biggest expiry in the next 35 days." },
  { name: "get_fed_schedule", sections: ["fed"], description: "Current fed funds rate, next FOMC decision date, market-implied odds of a cut/hold/hike (Kalshi) with the expected rate, and what a cut or hike typically means for crypto, gold, oil, the dollar and stocks." },
  { name: "get_fear_greed", sections: ["sentiment"], description: "Crypto Fear & Greed index (alternative.me) and CNN stock market Fear & Greed index, with yesterday and week-ago values." },
  { name: "get_trump_posts", sections: ["trump"], description: "Latest posts from Donald Trump on Truth Social." },
  { name: "get_world_news", sections: ["news"], description: "Current top world headlines from major RSS news feeds." },
];

async function handleMcp(request, env) {
  if (request.method !== "POST") {
    return new Response("MCP endpoint: send JSON-RPC with POST.", { status: 405, headers: { allow: "POST" } });
  }
  let msg;
  try { msg = await request.json(); } catch (_) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const handle = async (m) => {
    if (!m || m.id === undefined || m.id === null) return null; // notification
    const reply = (result) => ({ jsonrpc: "2.0", id: m.id, result });
    const fail = (code, message) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });
    switch (m.method) {
      case "initialize": {
        const supported = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
        const asked = m.params && m.params.protocolVersion;
        return reply({
          protocolVersion: supported.includes(asked) ? asked : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "market-analysis", version: VERSION },
          instructions: "Live market analysis. Use get_market_brief for everything, or a specific tool for one topic. Times are UTC ISO in data.",
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true, openWorldHint: true },
          })),
        });
      case "tools/call": {
        const tool = TOOLS.find((t) => t.name === (m.params && m.params.name));
        if (!tool) return fail(-32602, `Unknown tool: ${m.params && m.params.name}`);
        const brief = await getBrief(env, tool.sections);
        return reply({
          content: [{ type: "text", text: speak(brief, env) + "\n\n---\nData (JSON):\n" + JSON.stringify(brief) }],
          structuredContent: brief,
          isError: false,
        });
      }
      default:
        return fail(-32601, `Method not found: ${m.method}`);
    }
  };
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map(handle))).filter(Boolean);
    return out.length ? json(out) : new Response(null, { status: 202 });
  }
  const out = await handle(msg);
  return out ? json(out) : new Response(null, { status: 202 });
}

// ───────────────────────────── docs for agents ─────────────────────────────

function llmsTxt(origin, keyQ) {
  return `# Market Analysis

Live crypto, options, Fed, social-post and news brief for an assistant to read.

- Spoken summary (plain text): ${origin}/siri${keyQ}
- One topic as text: ${origin}/siri/{section}${keyQ}
- Full JSON: ${origin}/api${keyQ}
- One topic as JSON: ${origin}/api/{section}${keyQ}
- MCP server (Streamable HTTP): ${origin}/mcp${keyQ}
- OpenAPI: ${origin}/openapi.json${keyQ}

Sections: crypto (BTC, ETH, SOL, NEAR, SUI, ZEC in USD with 24h and 7d % change), commodities (gold per ounce, WTI and Brent oil per barrel, with 24h and 7d % change), options (next BTC/ETH expiry from Deribit or OKX, with notional open interest, put/call ratio, max pain), sentiment (crypto and stock market Fear & Greed indexes), fed (current fed funds rate, next FOMC decision, market odds of cut/hold/hike and expected rate, typical market effects of a cut or hike), trump (latest Truth Social posts), news (world headlines).
Multiple sections: ?sections=crypto,fed. Times in JSON are UTC ISO 8601.
`;
}

function openApi(origin) {
  return {
    openapi: "3.1.0",
    info: { title: "Market Analysis", version: VERSION, description: "Live crypto, gold and oil prices, options expiry, Fed schedule, Trump posts and world news." },
    servers: [{ url: origin }],
    components: { securitySchemes: { key: { type: "apiKey", in: "query", name: "key" } } },
    security: [{ key: [] }],
    paths: {
      "/api": {
        get: {
          operationId: "getMarketBrief",
          summary: "Get the market analysis as JSON",
          parameters: [{
            name: "sections", in: "query", required: false,
            description: "Comma-separated: crypto, commodities, sentiment, options, fed, trump, news. Default all.",
            schema: { type: "string" },
          }],
          responses: { 200: { description: "Brief", content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
      "/siri": {
        get: {
          operationId: "getSpokenBrief",
          summary: "Get the brief as short spoken-style text",
          parameters: [{ name: "sections", in: "query", required: false, schema: { type: "string" } }],
          responses: { 200: { description: "Text", content: { "text/plain": { schema: { type: "string" } } } } },
        },
      },
    },
  };
}

// ───────────────────────────── dashboard ─────────────────────────────

function page(key) {
  const kq = key ? `?key=${encodeURIComponent(key)}` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Market Analysis</title>
<meta name="theme-color" content="#0d0f12">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Market Analysis">
<link rel="apple-touch-icon" href="/icon-180.png">
<link rel="icon" type="image/png" href="/icon-180.png">
<link rel="manifest" href="/manifest.webmanifest${kq}">
<link rel="alternate" type="text/plain" href="/llms.txt${kq}" title="Agent description">
<style>
:root{color-scheme:dark;--bg:#0d0f12;--card:#161a20;--line:#252b33;--txt:#e8eaed;--mut:#8b95a1;--up:#3ecf8e;--dn:#ff6b6b;--acc:#f7931a}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{background:var(--bg);overscroll-behavior-y:contain}
body{margin:0;color:var(--txt);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
header{position:sticky;top:0;z-index:5;background:rgba(13,15,18,.86);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);
 padding:calc(env(safe-area-inset-top) + 10px) max(16px,env(safe-area-inset-right)) 10px max(16px,env(safe-area-inset-left));border-bottom:1px solid var(--line);display:flex;align-items:center;gap:10px}
header h1{font-size:20px;margin:0;flex:1}
#sub{color:var(--mut);font-size:12px;text-align:right}
#sub.stale{color:var(--acc)}
#rbtn{background:var(--line);color:var(--txt);border:0;border-radius:50%;width:34px;height:34px;font-size:17px;line-height:34px;padding:0}
#rbtn.spin{animation:sp .8s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}
#ptr{height:0;overflow:hidden;text-align:center;color:var(--mut);font-size:12px;transition:height .2s}
main{max-width:760px;margin:auto;padding:6px max(14px,env(safe-area-inset-right)) calc(40px + env(safe-area-inset-bottom)) max(14px,env(safe-area-inset-left))}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px 16px;margin:12px 0}
.card h2{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--mut);margin:0 0 10px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px 10px}
.coin b{display:block;font-size:12px;color:var(--mut)}.coin span{font-size:18px;font-variant-numeric:tabular-nums}
.chg{display:flex;flex-direction:column;line-height:1.3}.coin.btc .chg{flex-direction:row;gap:12px}.coin.btc{grid-column:1/-1}.coin.btc span{color:var(--acc);font-size:30px;font-weight:600}
.up{color:var(--up)}.dn{color:var(--dn)}small{color:var(--mut)}a{color:#8ab4f8;text-decoration:none}
.row{padding:9px 0;border-top:1px solid var(--line)}.row:first-of-type{border-top:0}.err{color:var(--dn)}
.big{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}
.pbar{display:grid;grid-template-columns:42px 1fr 42px;align-items:center;gap:8px;margin:6px 0;font-size:13px}.pbar div{height:8px;background:#0a0c0f;border-radius:4px;overflow:hidden}.pbar i{display:block;height:100%;border-radius:4px}.pbar b{text-align:right;font-variant-numeric:tabular-nums}.bc{background:var(--up)}.bh{background:#8b95a1}.bk{background:var(--dn)}
.lm{display:flex;justify-content:space-between;gap:8px;font-size:13px;padding:2px 0}.lm b{font-weight:500}
details.sc{border-top:1px solid var(--line);padding:9px 0}details.sc summary{cursor:pointer;font-weight:600;list-style:none}details.sc summary::-webkit-details-marker{display:none}details.sc summary:before{content:'▸ ';color:var(--mut)}details[open].sc summary:before{content:'▾ '}details.cut summary{color:var(--up)}details.hike summary{color:var(--dn)}.eff{font-size:13px;padding:4px 0 0 14px}.eff b{color:var(--mut);font-weight:500;margin-right:4px}
.fng{display:grid;grid-template-columns:1fr 1fr;gap:14px}.fng .big{font-size:34px}.gauge{position:relative;height:8px;border-radius:4px;margin:8px 0 6px;background:linear-gradient(90deg,#ff4d4d,#ff9f43 30%,#8b95a1 50%,#7bd88f 70%,#22c55e)}.gauge i{position:absolute;top:-3px;width:4px;height:14px;margin-left:-2px;background:#fff;border-radius:2px}
pre{white-space:pre-wrap;background:#0a0c0f;border-radius:10px;padding:12px;font:13px/1.5 ui-monospace,Menlo,monospace;margin:0}
.foot{color:var(--mut);font-size:12px;text-align:center;margin-top:18px}
.skel{height:64px;border-radius:10px;background:linear-gradient(90deg,#1b2027,#222831,#1b2027);background-size:200% 100%;animation:sh 1.2s infinite}
@keyframes sh{to{background-position:-200% 0}}
</style></head><body>
<header><h1>Market Analysis</h1><div id="sub">Loading…</div><button id="rbtn" aria-label="Refresh">↻</button></header>
<div id="ptr">↓ Pull to refresh</div>
<main>
<div id="out">${'<div class="card"><div class="skel"></div></div>'.repeat(4)}</div>
<div class="card"><h2>What Siri reads</h2><pre id="speech">…</pre></div>
<div class="foot">Agents: <a href="/llms.txt${kq}">llms.txt</a> · <a href="/api${kq}">JSON</a> · <a href="/siri${kq}">text</a> · MCP at /mcp</div>
</main><script>
const q=${JSON.stringify(kq)};const $=s=>document.querySelector(s);
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const usd=n=>n==null?"—":"$"+(n>=1000?n.toLocaleString("en-US",{maximumFractionDigits:0}):n>=1?n.toFixed(2):n.toPrecision(3));
const big=n=>n>=1e9?"$"+(n/1e9).toFixed(2)+"B":n>=1e6?"$"+(n/1e6).toFixed(0)+"M":usd(n);
const dt=s=>s?new Date(s).toLocaleString([], {weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"}):"";
const until=s=>{const h=(Date.parse(s)-Date.now())/36e5;return h<1?Math.max(1,Math.round(h*60))+" min":h<48?Math.round(h)+" h":Math.round(h/24)+" days"};
const ago=s=>{if(!s)return"";const m=(Date.now()-Date.parse(s))/6e4;return m<1?"just now":m<60?Math.round(m)+"m ago":m<2160?Math.round(m/60)+"h ago":Math.round(m/1440)+"d ago"};
const fcol=v=>v<=24?'#ff4d4d':v<=44?'#ff9f43':v<=55?'#c9ced6':v<=75?'#7bd88f':'#22c55e';
const card=(t,h)=>'<div class="card"><h2>'+t+'</h2>'+h+'</div>';
const bad=x=>'<div class="err">'+esc(x&&x.error||"Unavailable")+'</div>';
const store={get(k){try{return JSON.parse(localStorage.getItem(k))}catch(e){return null}},set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}};
function render(d,speech){
  let h="";
  const ch=(v,l)=>v==null?"":'<small class="'+(v>=0?"up":"dn")+'">'+(v>=0?"▲":"▼")+Math.abs(v).toFixed(2)+'% '+l+'</small>';
  const tile=(lbl,price,p,cls)=>'<div class="coin'+(cls||"")+'"><b>'+esc(lbl)+'</b><span>'+price+'</span><div class="chg">'+ch(p.change_24h_pct,"24h")+ch(p.change_7d_pct,"7d")+'</div></div>';
  const c=d.crypto;if(c)h+=card("Crypto",c.ok?'<div class="grid">'+c.prices.map((p,i)=>tile(i?p.symbol:p.name+" · "+p.symbol,usd(p.usd),p,i?"":" btc")).join("")+'</div>':bad(c));
  const g=d.commodities;if(g)h+=card("Gold &amp; oil",g.ok?'<div class="grid">'+g.items.map(x=>tile(x.name,x.usd==null?"—":usd(x.usd)+'<small> /'+(x.unit==="ounce"?"oz":"bbl")+'</small>',x)).join("")+'</div>':bad(g));
  const se=d.sentiment;if(se)h+=card("Fear &amp; Greed",se.ok?'<div class="fng">'+se.indexes.map(i=>i.ok?'<div><b>'+esc(i.name.replace(" Fear & Greed",""))+'</b><div class="big" style="color:'+fcol(i.value)+'">'+i.value+'</div><small style="color:'+fcol(i.value)+'">'+esc(i.label)+'</small><div class="gauge"><i style="left:'+i.value+'%"></i></div><small>Yesterday '+(i.yesterday??"—")+' · Week ago '+(i.week_ago??"—")+'</small></div>':'<div><b>'+esc(i.name)+'</b><br><small class="err">Unavailable</small></div>').join("")+'</div>':bad(se));
  const o=d.options;if(o)h+=card("Options expiry"+(o.ok?" · "+esc(o.source):""),o.ok?o.options.map(x=>{const r=(e,lbl)=>'<div class="row"><small>'+x.currency+lbl+' · '+dt(e.expiry_utc)+' · in '+until(e.expiry_utc)+'</small><div class="big">'+big(e.notional_usd)+'</div><small>Put/call '+(e.put_call_ratio??"—")+' · Max pain '+usd(e.max_pain)+'</small></div>';return r(x.next," next")+(x.biggest_next_35_days?r(x.biggest_next_35_days," largest"):"")}).join(""):bad(o));
  const f=d.fed;if(f){let x="";const r=f.current_rate;
   if(r&&r.target_low!=null)x+='<div class="row"><small>Current fed funds target</small><div class="big">'+r.target_low+'–'+r.target_high+'%</div><small>Effective rate '+(r.effective_fed_funds_rate??"?")+'% · as of '+esc(r.as_of||"")+'</small></div>';
   if(f.next_decision)x+='<div class="row"><small>Next rate decision · in '+until(f.next_decision.decision_utc)+'</small><div class="big">'+dt(f.next_decision.decision_utc)+'</div><small>'+esc(f.next_decision.dates)+' meeting · 2:00 PM ET</small></div>';
   const ex=f.expectations||[];
   if(ex.length){const e=ex[0];const bar=(lbl,v,cls)=>'<div class="pbar"><span>'+lbl+'</span><div><i class="'+cls+'" style="width:'+Math.max(v,1)+'%"></i></div><b>'+Math.round(v)+'%</b></div>';
     x+='<div class="row"><small>What markets expect next meeting (Kalshi)</small>'+bar("Cut",e.odds.cut,"bc")+bar("Hold",e.odds.hold,"bh")+bar("Hike",e.odds.hike,"bk");
     if(e.expected_rate_mid!=null&&r&&r.target_low!=null){const now=(r.target_low+r.target_high)/2,df=Math.round((e.expected_rate_mid-now)*100);x+='<small>Expected rate ≈ '+e.expected_rate_mid.toFixed(2)+'% (midpoint) vs '+now.toFixed(3).replace(/0$/,"")+'% now · '+(Math.abs(df)<3?"about the same":(df>0?"+":"−")+Math.abs(df)+" bp")+'</small>';}
     x+='</div>';
     if(ex.length>1)x+='<div class="row"><small>Later meetings · most likely</small>'+ex.slice(1).map(m=>'<div class="lm"><span>'+esc(m.meeting)+'</span><b>'+esc(m.most_likely)+' '+Math.round(m.most_likely_probability)+'%</b></div>').join("")+(ex[ex.length-1].expected_rate_mid!=null?'<small>Expected rate by '+esc(ex[ex.length-1].meeting.split(",")[0])+': ≈ '+ex[ex.length-1].expected_rate_mid.toFixed(2)+'%</small>':"")+'</div>';
   }else if(f.expectations_error)x+='<div class="row"><small class="err">'+esc(f.expectations_error)+'</small></div>';
   if(f.scenarios)x+=["cut","hold","hike"].map(k=>{const s=f.scenarios[k];return '<details class="sc '+k+'"><summary>'+esc(s.label)+' <small>— '+esc(s.summary)+'</small></summary>'+Object.entries(s.effects).map(([a,t])=>'<div class="eff"><b>'+esc(a.charAt(0).toUpperCase()+a.slice(1))+'</b> '+esc(t)+'</div>').join("")+'<div class="eff"><small>'+esc(s.caveat)+'</small></div></details>'}).join("");
   h+=card("Fed rate",x||bad(f));}
  for(const [k,t] of [["trump","Trump · Truth Social"]]){const x=d[k];if(x)h+=card(t,x.ok?x.posts.map(p=>'<div class="row">'+esc(p.text)+'<br><small>'+ago(p.published)+' · <a href="'+esc(p.url)+'" target="_blank" rel="noopener">open</a></small></div>').join(""):bad(x))}
  const n=d.news;if(n)h+=card("World news",n.ok?n.headlines.map(x=>'<div class="row"><a href="'+esc(x.url)+'" target="_blank" rel="noopener">'+esc(x.title)+'</a><br><small>'+esc(x.source)+' · '+ago(x.published)+'</small></div>').join(""):bad(n));
  $("#out").innerHTML=h;if(speech!=null)$("#speech").textContent=speech;
}
let busy=false,last=0;
async function load(){
  if(busy)return;busy=true;$("#rbtn").classList.add("spin");
  try{
    const r=await fetch("/api"+q,{cache:"no-store"});const d=await r.json();
    if(!r.ok||d.error)throw new Error(d.error||("HTTP "+r.status));
    const speech=await (await fetch("/siri"+q,{cache:"no-store"})).text().catch(()=>null);
    render(d,speech);store.set("mb_last",{d,speech});last=Date.now();
    $("#sub").className="";$("#sub").textContent="Updated "+new Date(d.generated_at).toLocaleTimeString([], {hour:"numeric",minute:"2-digit"});
  }catch(e){
    const c=store.get("mb_last");
    if(c&&!last){render(c.d,c.speech);}
    $("#sub").className="stale";$("#sub").textContent=c?"Offline · from "+new Date(c.d.generated_at).toLocaleTimeString([], {hour:"numeric",minute:"2-digit"}):"Couldn't load: "+e.message;
  }finally{busy=false;$("#rbtn").classList.remove("spin")}
}
$("#rbtn").onclick=load;
document.addEventListener("visibilitychange",()=>{if(!document.hidden&&Date.now()-last>20000)load()});
window.addEventListener("pageshow",e=>{if(e.persisted)load()});
setInterval(()=>{if(!document.hidden)load()},60000);
// pull to refresh (iOS home-screen apps have none built in)
let y0=null,pull=0;const ptr=$("#ptr");
addEventListener("touchstart",e=>{y0=scrollY<=0?e.touches[0].clientY:null},{passive:true});
addEventListener("touchmove",e=>{if(y0==null)return;pull=Math.max(0,e.touches[0].clientY-y0);ptr.style.height=Math.min(pull/2,50)+"px";ptr.textContent=pull>110?"↑ Release to refresh":"↓ Pull to refresh"},{passive:true});
addEventListener("touchend",()=>{if(y0!=null&&pull>110)load();y0=null;pull=0;ptr.style.height="0"});
const c0=store.get("mb_last");if(c0)render(c0.d,c0.speech);
load();
</script></body></html>`;
}

function manifest(key) {
  const kq = key ? `?key=${encodeURIComponent(key)}` : "";
  return {
    name: "Market Analysis", short_name: "Markets", start_url: "/" + kq, scope: "/",
    display: "standalone", background_color: "#0d0f12", theme_color: "#0d0f12",
    icons: [
      { src: "/icon-180.png", sizes: "180x180", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
    ],
  };
}

// App icons (PNG, base64)
const ICON_180 = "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";
const ICON_512 = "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";
const png = (b64) => new Response(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), {
  headers: { "content-type": "image/png", "cache-control": "public, max-age=604800" },
});

// ───────────────────────────── router ─────────────────────────────

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization,mcp-protocol-version,mcp-session-id,x-api-key",
};
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS },
  });
}
const text = (s, status = 200, type = "text/plain") =>
  new Response(s, { status, headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", ...CORS } });

function authorized(request, url, env) {
  if (!env.ACCESS_KEY) return true;
  const given =
    url.searchParams.get("key") ||
    request.headers.get("x-api-key") ||
    (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return given === env.ACCESS_KEY;
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (path === "/health") return json({ ok: true, version: VERSION });
    if (path === "/icon-180.png" || path === "/apple-touch-icon.png") return png(ICON_180);
    if (path === "/icon-512.png") return png(ICON_512);
    if (path === "/manifest.webmanifest") {
      const k = url.searchParams.get("key");
      const valid = !env.ACCESS_KEY || k === env.ACCESS_KEY;
      return new Response(JSON.stringify(manifest(valid ? k : "")), {
        headers: { "content-type": "application/manifest+json", "cache-control": "no-store" },
      });
    }
    if (!authorized(request, url, env)) return json({ error: "Missing or wrong key. Add ?key=YOUR_KEY to the URL." }, 401);

    const keyQ = url.searchParams.get("key") ? `?key=${encodeURIComponent(url.searchParams.get("key"))}` : "";
    const parts = path.split("/").filter(Boolean);
    const sectionArg = (parts[1] ? [parts[1]] : (url.searchParams.get("sections") || "").split(",")).filter(Boolean);

    try {
      if (path === "/") return text(page(url.searchParams.get("key") || ""), 200, "text/html");
      if (path === "/mcp") return handleMcp(request, env);
      if (path === "/llms.txt") return text(llmsTxt(url.origin, keyQ));
      if (path === "/openapi.json") return json(openApi(url.origin));
      if (parts[0] === "siri" || parts[0] === "text" || parts[0] === "brief.txt") {
        return text(speak(await getBrief(env, resolveSections(sectionArg)), env));
      }
      if (parts[0] === "api") return json(await getBrief(env, resolveSections(sectionArg)));
      return json({ error: "Not found", try: ["/siri", "/api", "/mcp", "/llms.txt"] }, 404);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  },
};
