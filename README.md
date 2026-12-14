# Market Brief: a live feed that Siri and AI agents can read

One small Cloudflare Worker (free tier) that gathers:

| Section | What you get | Source | Cost |
|---|---|---|---|
| `crypto` | BTC, ETH, SOL, NEAR, SUI, ZEC in USD, with 24h and 7-day % change | CoinGecko, with Coinbase as backup | Free |
| `commodities` | Gold (per ounce), WTI and Brent oil (per barrel), with 24h and 7-day % change | Yahoo Finance futures. Backups: CoinGecko PAX Gold for gold, OilPriceAPI for oil (optional free key) | Free |
| `options` | Next BTC/ETH options expiry: time, notional open interest, put/call ratio, max pain, plus the biggest expiry in the next 35 days | Deribit public API | Free |
| `fed` | Next FOMC rate decision (in your time zone), upcoming meetings, current fed funds target range | Fed calendar (built in) + NY Fed API | Free |
| `trump` | Latest Truth Social posts | trumpstruth.org RSS (unofficial archive) | Free |
| `elon` | Latest X posts | X API (pay-per-use) | ~$0.025 per refresh |
| `news` | Top world headlines | BBC, Al Jazeera, NPR RSS | Free |

## Endpoints

- `/siri` returns short spoken-style text. Siri reads this.
- `/siri/crypto`, `/siri/commodities` (or `/siri/gold`, `/siri/oil`), `/siri/options`, `/siri/fed`, `/siri/trump`, `/siri/elon`, `/siri/news` return one topic each. Aliases: `btc`, `posts`, `fomc`.
- `/siri?sections=crypto,fed` returns any mix of topics.
- `/api` returns the full JSON (and `/api/options` etc. for one topic).
- `/mcp` is an MCP server for Claude or other agents.
- `/openapi.json` works with ChatGPT custom GPT Actions.
- `/llms.txt` is a plain-text description for AI agents.
- `/` is a live dashboard page.

## 1. Deploy (about 10 minutes)

**Option A: from your phone or browser, no tools needed**
1. Sign up at dash.cloudflare.com (free).
2. Go to **Workers & Pages → Create → Create Worker**, name it `market-brief`, then click **Deploy**.
3. Click **Edit code**, delete everything, paste in all of `worker.js`, then click **Deploy**.
4. Go to **Settings → Variables and Secrets** and add:
   - `ACCESS_KEY` (Secret): any password, e.g. `jay-7h3k9`. This stops strangers from using up your X credits.
   - `TZ` (Text): `Asia/Manila`
   - `OILPRICEAPI_KEY` (Secret, optional): a free key from oilpriceapi.com, used only if Yahoo stops answering for oil.
   - `X_BEARER_TOKEN` (Secret): see step 2. You can skip this for now; the Elon section will just say it isn't set up.
5. Optional but recommended if you use X: go to **Storage → KV → Create namespace** `CACHE`, then under the Worker's **Settings → Bindings**, add a KV binding named `CACHE`.

Your URL will look like `https://market-brief.YOURNAME.workers.dev/?key=YOUR_KEY`.

**Option B: from a computer**
```
npm i -g wrangler
wrangler login
wrangler deploy
wrangler secret put ACCESS_KEY
wrangler secret put X_BEARER_TOKEN
```

## 2. Elon's posts (X API)

The X API has no free tier. It's pay-per-use, about $0.005 per post read.
1. Go to developer.x.com, create an app, and buy a small amount of credits ($5 lasts a long time here).
2. Copy the app's **Bearer Token** into `X_BEARER_TOKEN`.

Each refresh reads 5 posts (about $0.025). The Worker reuses the result for 30 minutes (`ELON_CACHE_SECONDS`), so even heavy use stays at cents per day. It only calls X when you actually ask.

## 3. Phone app (one scroll view)

1. Open `https://market-brief.YOURNAME.workers.dev/?key=YOUR_KEY` in **Safari**. Keep the `?key=` part.
2. Tap **Share → Add to Home Screen → Add**.
3. Open it from the new icon. It runs full-screen, refreshes when you open it and every minute, and supports pull-to-refresh. When you're offline it shows the last data it loaded.

On Android, open the same link in Chrome and use **⋮ → Add to Home screen**.

## 4. Siri

1. Open the **Shortcuts** app, tap **+**, and name it **Market Brief**.
2. Add the action **Get Contents of URL** with `https://market-brief.YOURNAME.workers.dev/siri?key=YOUR_KEY`.
3. Add the action **Speak Text** (input: *Contents of URL*).
4. Say: **"Hey Siri, Market Brief."**

Make more shortcuts for single topics, for example **"Bitcoin price"** → `/siri/crypto?key=...`, **"Gold and oil"** → `/siri/commodities?key=...`, **"Fed meeting"** → `/siri/fed?key=...`, **"Options expiry"** → `/siri/options?key=...`, **"Trump post"** → `/siri/trump?key=...`.

## 5. AI agents

- **Claude:** add a custom connector with the URL `https://market-brief.YOURNAME.workers.dev/mcp?key=YOUR_KEY`. Then ask "what's the market brief?" It has 6 read-only tools.
- **ChatGPT custom GPT:** under Actions, import from `https://.../openapi.json?key=YOUR_KEY`, and set authentication to API key, query parameter `key`.
- **Any other agent or script:** fetch `/api?key=...` (JSON) or `/llms.txt?key=...`.

## Upkeep

- **Fed dates** are built in through January 2028, using the revised 2027 schedule the Fed published on Nov 12, 2026. When the Fed publishes 2028 dates, either update `FED_SCHEDULE` in the code or set the `FED_SCHEDULE` variable to a JSON array of `{"dates":"...","decision_utc":"...Z","decision":true}`.
- **Coins:** change `COINS` to a list like `bitcoin:Bitcoin:BTC,ripple:XRP:XRP` (CoinGecko ids).
- **News sources:** set `NEWS_FEEDS` to any comma-separated RSS URLs.
- **Trump feed** depends on trumpstruth.org, an unofficial archive. If it goes down, point `TRUMP_FEED` at another Truth Social RSS (for example one made with rss.app).

Not financial advice: options and "max pain" figures are estimates from Deribit open interest only.
