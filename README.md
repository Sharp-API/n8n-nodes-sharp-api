# @sharp-api/n8n-nodes-sharp-api

Official [n8n](https://n8n.io) community node for [SharpAPI](https://sharpapi.io) — real-time sportsbook odds, player props, +EV bets, arbitrage, middles, low-hold markets, live scores, and prediction markets (Polymarket & Kalshi).

Also works natively as an **n8n AI Agent tool** (`usableAsTool: true`; on self-hosted n8n, set `N8N_COMMUNITY_PACKAGES_ALLOW_TOOL_USAGE=true` to enable community nodes as AI tools).

## Installation

### In n8n (Community Nodes — self-hosted n8n for now)
1. Open **Settings → Community Nodes → Install** (n8n Cloud requires community package verification first).
2. Enter `@sharp-api/n8n-nodes-sharp-api` and click **Install**.

### Credentials
1. Create a free or paid API key at [sharpapi.io/dashboard/api-keys](https://sharpapi.io/dashboard/api-keys).
2. In n8n, add a **SharpAPI Odds API** credential (`sharpApiOddsApi`) and paste your key. n8n tests it automatically against `GET /api/v1/account`.
3. **Paid plans note:** If you are on a paid plan and have not chosen your active sportsbooks yet, the `/account` credential test succeeds, while odds endpoints return `403 book_selection_required` until you select your books at [sharpapi.io/dashboard/sportsbooks](https://sharpapi.io/dashboard/sportsbooks).

## Plan Scope & Supported Operations

- **Free plan:** DraftKings & FanDuel odds and player props (60-second delay, 12 requests/minute), plus Events and Catalog endpoints. Note: `Return All` can use up to 10 requests per run, so running it twice in the same minute on the Free plan can hit HTTP `429`.
- **Odds:** `Get Odds` (with `group_by=event`, cursor/offset pagination, and `Return All` — with `group_by=event`, `Return All` stops at 600 events, so filter by league), `Get Best Odds` (requires League, Sport, or Event ID), `Compare Odds`, `Get Odds Delta` (ISO 8601 timestamp; always returns the full envelope with `data`, `removed`, `pagination`, and `meta.server_time` — while `pagination.has_more` is `true`, keep `Since` the same and pass `pagination.next_cursor` as `Cursor`; move `Since` forward to `meta.server_time` only when `has_more` is `false`)
- **Opportunities:** `Find +EV Bets` (Pro+), `Find Arbitrage` (Hobby+), `Find Middles` (Pro+), `Find Low-Hold Markets` (Pro+)
- **Events & Live Scores:** `List Events`, `Get Event Odds` (paginated & filtered via `GET /odds?event_id=`), `Get Live Game State` (Game State add-on; emits one item per game)
- **Prediction Markets & Futures:** `Get Prediction Markets` (Hobby+, Polymarket & Kalshi), `List Futures (Enterprise)`, `Get Futures Odds (Enterprise)` (requires League or Future ID)
- **Catalog:** `List Sports`, `List Leagues`, `List Sportsbooks`, `List Markets`
- **Account:** `Get Account Info`, `Get Usage`

Enable **Full Response** on any data operation (other than `Get Odds Delta`, which always returns the full envelope) to inspect `pagination` (`has_more`, `next_cursor` / `next_offset`), `filter_warning.excluded_sportsbooks`, and `meta` instead of unpacking `data` rows. Sharp books such as Pinnacle and Circa Sports require the Sharp plan; see [Pricing](https://docs.sharpapi.io/en/pricing/) for full tier limits.

## Ready-to-Import Workflow Templates

Import any JSON file from [`templates/`](./templates/) directly in n8n (**Workflows → Import from File**):

1. [`templates/discord-ev-alerts.json`](./templates/discord-ev-alerts.json) — Polls fresh non-pick'em +EV bets every 2 minutes (~21,600 executions/month), deduplicates only sent alerts, and posts Discord embeds with Market, Odds vs Fair, and sportsbook links.
2. [`templates/telegram-arb-alerts.json`](./templates/telegram-arb-alerts.json) — Polls live & upcoming arbitrage opportunities every 1 minute (~43,200 executions/month, Hobby+), skips stale and suspicious-profit warnings, prints **all** legs (2-way and 3-way) with player names, lines, and stake splits, and sends HTML Telegram alerts.
3. [`templates/google-sheets-odds-logger.json`](./templates/google-sheets-odds-logger.json) — Logs active upcoming NBA odds every 15 minutes (~2,880 executions/month) using `group_by=event` and canonical `start_time` into a Google Sheet tab named `OddsLog` (works on the Free plan).

> **n8n Cloud execution budget note:** The default 1-, 2-, and 15-minute schedules run approximately 43,200, 21,600, and 2,880 times per month. Adjust the Schedule Trigger interval to match your n8n plan.

> **Sportsbook deep links:** Depending on the sportsbook, returned links open the betslip, the event page, or the sportsbook homepage. State-specific US links (BetMGM, Caesars, BetRivers) default to Pennsylvania unless you pass a 2-letter US `state` filter (50 states + DC).

## Attribution

Personal and internal workflows require no attribution. Whenever odds or derived figures are published to channels or shown to end users, include `Data provided by SharpAPI` linking to `https://sharpapi.io` (and label Free-tier odds as delayed) per [Crediting SharpAPI](https://docs.sharpapi.io/en/attribution/).
