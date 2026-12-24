# CEX P2P Price Radar

A Vercel-ready dashboard for comparing **USDT P2P buy and sell ads that accept ABA Bank** on Binance, OKX, Bybit, and Bitget. Each side starts with the top two distinct merchants and lets you expand the list to see more, up to 20 merchants when the exchange has enough listings.

## Run locally

```bash
npm install
npm run dev
```

Open <http://localhost:3000>. The dashboard starts with USD selected and refreshes every 7 seconds; use the USD/KHR selector to change the fiat market. No API keys or environment variables are required.

```bash
npm test
npm run build
```

## Arbitrage Telegram alerts

When the best **sell** price on an exchange beats the best **buy** price on the *same* exchange by at least **0.1%** (for example OKX buy $1.000 → sell $1.001), the dashboard sends a Telegram alert naming the exchange, both merchants, the spread, and the **profit in percent** (`Profit: +0.100% (≈ $1.00 per $1,000 traded)`). The same percentage drives the card badge (`ARB +0.10%`) and the alert threshold. Every exchange card shows its own best buy/sell spread and the estimated profit **per $1,000 traded** at those prices (buy $1.000 → sell $1.001 = **+$1.00 per $1,000**, before fees; the KHR market shows KHR per 1,000 KHR) — muted grey normally, turning into the gold `ARB` badge when the alert threshold is reached. The dashboard's buy/sell spread summary and the Telegram alert include the same per-$1,000 figure. Alerts are checked on every dashboard refresh (every 7 seconds) and via the standalone check endpoint below. A continuing opportunity re-alerts at most once per cooldown (default 15 minutes); if it closes and reappears, it alerts again immediately.

Setup (no alert is sent until these are set):

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and copy its token.
2. Send any message to your new bot, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy the `chat.id` value.
3. In Vercel → your project → Settings → Environment Variables (Production), add:
   - `TELEGRAM_BOT_TOKEN` — the BotFather token
   - `TELEGRAM_CHAT_ID` — your chat id
   - Optional: `ARBITRAGE_MIN_SPREAD_PERCENT` (default `0.1`), `ARBITRAGE_ALERT_COOLDOWN_SECONDS` (default `900`), `ARBITRAGE_MESSAGE_TEMPLATE` (custom text), `ALERTS_CHECK_SECRET` (protects the check endpoint).

The same token/chat also drives the price-move alerts below.

To get alerts even when the dashboard is closed, ping the check endpoint every minute with a free scheduler such as [cron-job.org](https://cron-job.org):

```text
GET https://<your-domain>/api/alerts/check?secret=<ALERTS_CHECK_SECRET>
```

It checks both USD and KHR markets on all four exchanges and returns a JSON summary (which opportunities were found, price moves, whether Telegram is configured, and whether an alert was sent). Add `?force=1` to bypass the cooldown for a manual test.

## Price-move Telegram alerts

The bot also messages you **every time the tracked ad's price moves**, on every exchange, on both sides, in both fiat markets. It follows the **selected ad** — ad #2 by default (see *Tracked ad* under the chart's Settings), read from the `p2p_ad_position` cookie so a standalone check sees the same ad as the dashboard; a cookieless cron falls back to #2. The first check of a price only records a baseline (keyed per ad position, so switching ads starts fresh); after that each refresh (and each check-endpoint call) compares the current tracked ABA ad with the last price the bot alerted on and sends one Telegram message with a block per move:

```text
📈 P2P price move — OKX USDT/USD
Buy side — you buy USDT
Price: 1.0000 → 1.0010 USD/USDT (+0.100%)
Merchant: Buyer
```

### Set it up in the dashboard

The **Telegram alerts** panel on the dashboard configures the whole alert channel without a redeploy:

- **Bot token / chat ID** — paste a BotFather token and the chat id (send the bot `/start` once). Leave both blank to keep using the server's `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`.
- **Price moves on/off**, **minimum move %**, **minimum move in fiat per USDT**, and **cooldown seconds** — the same knobs as the env vars below.
- **Custom message** — the same template syntax, with a live preview underneath. Every placeholder is listed below the box as a chip: tap one to insert it where the cursor is (a space is added when it would otherwise glue onto the word before it, and the caret lands after the token), so the message can be built without typing braces by hand.
- **Send test message** — sends one Telegram message immediately so you can confirm the bot works before waiting for a real move.
- **Save settings** stores the panel in this browser's `localStorage` and sends it with every refresh; **Use server settings** removes it again.

Those settings are per browser: they are never stored on the server, they are only sent to this app (which uses the token solely to call Telegram's `sendMessage`), and the scheduled `/api/alerts/check` job keeps using the environment configuration. Anyone with access to that browser profile can read a token saved there — use "Use server settings" on shared machines.

Setup can also be done entirely with environment variables; both work, and the panel wins for the browser that saved it. Optional environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PRICE_MOVE_ALERTS_ENABLED` | `true` | Set to `0`, `false`, or `off` to turn price-move alerts off. |
| `PRICE_MOVE_MIN_PERCENT` | `0` | Minimum move since the last alert, in percent of the previous price (e.g. `0.05` = 0.05%). `0` alerts on every change. |
| `PRICE_MOVE_MIN_ABSOLUTE` | `0` | Minimum move since the last alert, in fiat per USDT (e.g. `0.001` = $0.001). |
| `PRICE_MOVE_ALERT_COOLDOWN_SECONDS` | `0` | How long one exchange/side stays quiet after a move alert. `0` alerts on every move; `60` limits it to once a minute. |
| `PRICE_MOVE_MESSAGE_TEMPLATE` | built-in text | Your own message (see below). |
| `ARBITRAGE_MESSAGE_TEMPLATE` | built-in text | Your own arbitrage message, using the same placeholders. |

Moves below the thresholds are not forgotten: the baseline stays at the last alerted price, so several tiny drifts add up and alert once they cross the threshold. An exchange side that is temporarily unavailable keeps its old baseline instead of resetting it.

`POST /api/alerts/test` backs the panel's **Send test message** button; it accepts `{ "settings": { … } }` (the same fields as `alerts` in `/api/quotes`) and returns the rendered message. Requests without their own credentials use the server's bot once the operator has set `ALERTS_CHECK_SECRET` (or `ALERTS_TEST_SECRET`), pass it as `?secret=…` or the `x-alerts-secret` header. Sends are rate-limited to 5 per 30 seconds per client and 20 per 5 minutes per server instance.

### Custom messages

`PRICE_MOVE_MESSAGE_TEMPLATE` replaces the text of each move block; several moves in one check are joined into one Telegram message with a blank line between blocks, and the built-in footer is dropped so you control the whole message. Use `\n` for a line break (Vercel's env editor is single-line). Example:

```text
PRICE_MOVE_MESSAGE_TEMPLATE={arrow} {exchange} {pair} {sideLabel}\n{previousPrice} → {price} ({changePercent}) · {merchant}
```

Placeholders (case-insensitive; an unknown `{placeholder}` is left as written so typos are easy to spot):

| Placeholder | Example |
| --- | --- |
| `{arrow}` / `{direction}` | `📈` / `up` (or `📉` / `down`) |
| `{exchange}` / `{exchangeId}` | `OKX` / `okx` |
| `{asset}` / `{fiat}` / `{pair}` | `USDT` / `USD` / `USDT/USD` |
| `{side}` / `{sideLabel}` | `buy` / `Buy side — you buy USDT` |
| `{price}`, `{currentPrice}`, `{newPrice}` | `1.0010` |
| `{previousPrice}` / `{oldPrice}` | `1.0000` |
| `{change}` / `{changePercent}` | `+0.0010` / `+0.100%` |
| `{merchant}` / `{merchantId}` | `Buyer` / `merchant-1` |
| `{checkedAt}` | `2026-12-05T10:00:00.000Z` |
| `{binanceBuy}` / `{binanceSell}` | best buy / sell price on Binance — also `{okxBuy}`, `{okxSell}`, `{bybitBuy}`, `{bybitSell}`, `{bitgetBuy}`, `{bitgetSell}`, or the `{okx_buy}` spelling; `—` when that feed is down |
| `{allPrices}` (or `{prices}`) | every exchange on its own line:<br>`Binance  buy 1.0090 · sell 1.0110` |
| `{buyPrices}` / `{sellPrices}` | one line per side:<br>`Binance 1.0090 · OKX 1.0010 · Bybit — · Bitget 1.0080` |
| `{bestBuy}` / `{bestSell}` | best price across all four exchanges |
| `{bestBuyExchange}` / `{bestBuyMerchant}` | where the best buy price is (same for `bestSell…`) |
| `{bestBuyLine}` / `{bestSellLine}` | `1.0010 on OKX from Sample Merchant` |

Every exchange is always listed, in feed order (Binance, OKX, Bybit, Bitget), with `—` for a side whose feed is unavailable, so a message never shifts around. Example that quotes the whole market under each move:

```text
PRICE_MOVE_MESSAGE_TEMPLATE={arrow} {exchange} {sideLabel}: {previousPrice} → {price} ({changePercent})\n{allPrices}
```

```text
📉 OKX Buy side — you buy USDT: 1.0000 → 0.9990 (-0.100%)
Binance  buy 1.0090 · sell 1.0110
OKX      buy 0.9990 · sell 1.0030
Bybit    buy 1.0100 · sell 1.0120
Bitget   buy 1.0080 · sell 1.0130
```

`ARBITRAGE_MESSAGE_TEMPLATE` accepts `{exchange}`, `{exchangeId}`, `{asset}`, `{fiat}`, `{pair}`, `{buyPrice}`, `{sellPrice}`, `{buyMerchant}`, `{sellMerchant}`, `{spread}`, `{spreadSigned}`, `{spreadPercent}`, `{profit}`, `{profitPerThousand}`, `{profitPercent}`, `{profitPercentSigned}`, `{profitPercent2}`, `{threshold}`, `{checkedAt}`, and every market-wide placeholder above (the per-exchange prices, `{allPrices}`, `{buyPrices}`, `{sellPrices}`, `{bestBuy}`/`{bestSell}` and their exchange/merchant companions).

The profit percentage is the spread as a share of the buy price — the same number `ARBITRAGE_MIN_SPREAD_PERCENT` compares against, fees excluded:

| Placeholder | Example |
| --- | --- |
| `{profitPercent}` | `0.100%` |
| `{profitPercentSigned}` | `+0.100%` |
| `{profitPercent2}` | `0.10%` (two decimals, for tight message layouts) |
| `{profit}` | `$1.00` (USD) / `1,000 KHR` — money per 1,000 USDT traded |
| `{profitPerThousand}` | `$1.00 per $1,000 traded` |

The built-in message quotes both figures: `Profit: +0.100% (≈ $1.00 per $1,000 traded)`.

Example template that leads with the profit percentage:

```text
ARBITRAGE_MESSAGE_TEMPLATE=🚨 {exchange} USDT/{fiat}: {profitPercentSigned} profit\nBuy {buyPrice} from {buyMerchant} → sell {sellPrice} to {sellMerchant}\n≈ {profitPerThousand}
```

Price-move baselines and cooldowns live in memory per server instance, like the arbitrage de-duplication, so a cold start records a fresh baseline instead of alerting on the first price it sees. Keep the dashboard open (it checks every 7 seconds) or schedule the check endpoint for continuous coverage; a scheduled check that lands on a cold instance starts from a new baseline.

## Price history chart

The **Chart** link in the dashboard's top bar opens `/chart`, a CoinMarketCap-style price chart of the recorded ABA Bank USDT market, kept for later analysis:

- **Recording.** Every successful dashboard refresh (every 7 seconds) stores the buy and sell price of the **selected ad** per exchange — **ad #2 by default**, the dashboard's second card (see *Tracked ad* below) — in this browser's `localStorage` (`p2p_radar_history`). Recording happens after the refresh succeeds, never throws, and never leaves the browser — no server storage or API keys. A sample is at most one per 5 seconds per fiat market — just under the refresh cadence, so timing jitter can never lose a sample — and switching USD/KHR quickly cannot duplicate rows.
- **Controls.** Buy or sell side, one or more lines (the tracked ad's market best across exchanges, or Binance/OKX/Bybit/Bitget individually — **each exchange's tracked ad is shown by default**, so movement on one exchange remains visible even when it is not the cross-exchange market best; select Market best for the aggregate line), ranges `24h` / `1W` / `1M` / `1Y` / `All`, a linear/log y-axis toggle, and the USD/KHR switch. The right-hand axis and the current-price pill mirror the CoinMarketCap layout; hovering shows a crosshair with every visible line priced at that moment. Dense lines are downsampled while preserving bucket highs and lows, so narrow price spikes remain visible.
- **Manual price override.** The toolbar's **Override** button (styled like the Log toggle) opens a small box where you type a price for the selected line — and nothing changes until you press **Apply** or **Enter**, which raises an explicit prompt — *"This will override the price on {line} to {value} — confirm or cancel? Nothing changes until you press Confirm."* — naming the exchange that will be hit (typing alone never alters the chart; only a plain positive decimal can be submitted, and **Cancel**/**Escape** abort the prompt without touching the chart). The prompt is strict: **Confirm** is enabled only for the exact line, side, and fiat market it was opened for, and switching any of them cancels the pending prompt so a stale confirm can never retarget another line. Once **Confirm** applies it, the line's endpoint, the current-price pill, and the range stats (current, change, high/low, average) all show the corrected number, while the recorded history underneath is never modified. The button lights up while an applied override targets the current line and fiat market — switching either way deactivates it until you confirm a new value for that context — and **×** (or a page reload) clears it.
- **Analysis.** The cards under the chart report the current price, change over the range (absolute and percent), range high, range low, average, and the number of samples in range; the footnote adds the population standard deviation (σ), the exact range window, and when the last sample was recorded.
- **Settings dialog.** The **Settings** button on `/chart` opens one dialog holding the chart's tools — storage, the *Tracked ad* selector, and, under *History data*, **Export JSON** and **Clear history** — instead of inline panels; the dialog closes on Escape, on a backdrop click, or via **×**, and returns focus to the button. **Export JSON** downloads the current view — every sample in the selected range plus the computed statistics, with ISO timestamps — as `p2p-history-<fiat>-<date>.json` for later analysis. **Clear history** wipes the recording for both fiat markets (and the database copy, when one is connected).
- **Optional database storage.** The database tools live in the Settings dialog's *History storage* section: leave it on **Browser** and nothing changes — every input is optional and the chart works with no configuration at all. Pick **SQLite**, **PostgreSQL**, or **MySQL**, enter a connection string, and **Save & test** verifies it from the server before anything switches; the last 500 locally recorded samples are uploaded so the first read is not empty. While connected, the chart reads from `/api/history` every 7 seconds (falling back to this browser's copy with a note when the database is unreachable), the dashboard sends every refresh's sample to both places, and **Clear history** clears the database too. *Use browser storage* disconnects again without deleting the database. SQLite needs no extra package (Node's built-in `node:sqlite`) and suits a local file on your own machine or a server with disk; PostgreSQL (`pg`) and MySQL (`mysql2`) suit hosted deployments such as Vercel, where the filesystem is read-only. Connection strings are saved in the browser and sent only to this app's `/api/history` route — never echoed back, never sent anywhere else. The shared table (`p2p_price_samples`) keeps 60 days / 12,000 samples with the same 5-second per-fiat gap the browser uses, and the route works the same for all three drivers.
- **Retention.** The first 6 hours stay at full resolution (at the 7-second cadence, a full day of exact rows would exceed the sample cap on its own), samples older than 6 hours merge into 5-minute buckets, samples older than a week into 30-minute buckets (weighted by how many refreshes each row already averages), rows past 60 days are dropped, and the store is capped at 12,000 samples so it always fits the browser quota.

History lives in the browser that recorded it: keep the dashboard open on the device where you want the history to accumulate, and open `/chart` there to read it. The chart reloads every 7 seconds and listens for `storage` events, so it stays current while the dashboard refreshes in another tab.

## Deploy to Vercel

Import this repository into Vercel and keep the detected **Next.js** framework and default build settings. The `/api/quotes` route calls each exchange's public P2P marketplace endpoint server-side, so the browser does not make cross-origin exchange requests. There are no secrets to configure.

## Notes

- The ABA filter applies to both sides in USD and KHR. **USD ads priced outside 0.985–1.022 per USDT are skipped by every price pick** — dashboard ranking and cards, the spread summary, arbitrage, Telegram alerts, and chart history — so a bait or scam listing can never become "the market best"; KHR ads (thousands per USDT) have no band.
- **Which ad is tracked.** The chart history and the price-move alerts follow the **Nth-ranked ad**, **#2 by default**, after the same filters the dashboard ranks with (band, ABA, one ad per trader). Change it in `/chart` → **Settings → Tracked ad** (Ad #1–#10): the choice is saved in `localStorage`, mirrored into the `p2p_ad_position` cookie the server-side routes read, and — when a database is connected — stored in its `p2p_history_prefs` table so every browser records the same ad (the database copy wins on load). When fewer ads are live than the position asks for, the closest available ad is used instead of leaving a gap, and the chart's caption, legend, and side hints say which ad is being tracked.
- The dashboard has an editable merchant blocklist with an on/off mode, and **every offer card on all four exchanges carries a block button** (buy side and sell side alike): one click hides that merchant on every exchange, in both fiat markets, and turns block mode on. With block mode off, blocked merchants stay visible and the same button unblocks them.
- **More than four blocked entries collapse into a dropdown** — the panel shows a single `▾ N blocked — show list` button instead of a wall of chips. The unblock **× appears only while the list is open** (`▴ Hide list` collapses it again), so a long list cannot be unblocked by an accidental click; four or fewer entries keep the always-visible chips they have always had. An open long list scrolls inside a fixed-height box rather than stretching the panel.
- A block stores the advertiser's **exchange merchant ID together with its name**, so a rename cannot undo it, and names match ignoring case, spaces and punctuation: blocking `KingXchanger001` also hides `King-Xchanger.001` on Binance and `king xchanger 001` on OKX. IDs only ever hide on their own exchange, which keeps unrelated advertisers with a similar ID visible. Ads whose name is the anonymous `P2P merchant` placeholder are never blocked by name (that would hide the whole market) — their card blocks by merchant ID instead. The list starts with `KingXchanger001` and `Localcambodiapayeer` blocked.
- Blocked merchants are removed **before ranking** (the loader keeps paging to find an eligible replacement), so a side that empties out says how many ads its blocklist hid instead of claiming the exchange has no ABA ads. Arbitrage spreads and Telegram alerts — including the price-move alerts — are computed on the filtered list, so a blocked merchant can never trigger an alert.
- The "N ads hidden by your blocklist" note **names the blocklist entries behind the count** — the server reports which entries it dropped and the browser adds whatever its own pass removed — but collapsed behind a single `▾ N blocked — show list` toggle: clicking it reveals each entry as a chip with an × that unblocks that merchant right there, on every exchange, both sides, both fiat markets (`▴ Hide list` collapses it again, and the note starts collapsed again the next time it appears). The chip shows the entry's name, or the advertiser ID anchor for a block saved without one.
- The blocklist is saved in the current browser: `localStorage` for the dashboard, and the `p2p_radar_blocklist` cookie, which goes out with every refresh so the server filters the same merchants it is showing. The cookie is written by the page and is therefore not HttpOnly; it holds nothing but merchant names and advertiser IDs. `lib/blocklist.ts` reads it for the API routes, so the standalone alert check uses the dashboard's own list — a cron scheduler sends no cookie and falls back to the defaults. Add up to 50 entries; each keeps up to 8 exchange ID anchors.
- The dashboard's Telegram panel sends its saved settings as `alerts` in the `/api/quotes` request body (`{ enabled, botToken, chatId, minMovePercent, minMoveAbsolute, cooldownSeconds, messageTemplate }`). The response reports the applied configuration in `alerts` (`telegramSource` is `browser`, `server`, or `none`) and never echoes the token. Invalid credentials are dropped and fall back to the server pair, so a half-filled form cannot break the alerts the server already had. Thresholds and the custom message still apply when the credentials were invalid.
- The quotes API accepts a blocklist three ways, in this order of precedence: the request (`blocklist: { enabled, merchants: [{ name, ids: ["binance:123"] }] }`, or the older `blockedMerchants: ["name"]` list / `?blocked=<json>`), then the cookie, then `DEFAULT_BLOCKED_MERCHANTS`. The response echoes what was applied in `blocklist`, and `/api/alerts/check` reports `blocklist.source` as `cookie` or `default`.
- Results are ranked by price for the selected side, with one ad per merchant. The initial view shows two offers per side; show-more reveals up to 20 offers per side as provided by the exchange.
- Sell USDT lists merchants who buy USDT from you. If the first page doesn't contain two distinct ABA buyers, the dashboard checks subsequent pages of the same market (up to five pages of 20 ads). It stops when it finds enough buyers, runs out of listings, or sees a repeated page.
- An ad qualifies if at least one exchange-listed payment method identifies ABA Bank, even if the ad also accepts other methods. Ads with missing or unrecognized methods are excluded before ranking; if none qualify, no ads are shown for that side.
- Bybit ads list numeric payment-method ids only, and the endpoint that translates them is bot-protected and slow from server IPs. Bybit is therefore asked to filter ads by the ABA payment id server-side, with a built-in id/name fallback for the Cambodian methods; if that filter ever stops returning ABA ads, the dashboard restarts on the unfiltered book and verifies methods locally rather than showing nothing.
- The exchange endpoints are public marketplace interfaces, not guaranteed/stable APIs. If an exchange changes its response or blocks serverless requests, that exchange/side is shown as unavailable rather than substituting another bank or fabricated prices.
- P2P prices, limits, merchant status, and availability can change at any time. Confirm all details on the exchange before transferring money; this dashboard is informational only.
