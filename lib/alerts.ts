import { parseMessageTemplate, renderAlertTemplate } from "./alert-template";
import {
  EXCHANGES,
  bestSideOffer,
  findArbitrageOpportunities,
  type ArbitrageOpportunity,
  type ExchangeId,
  type ExchangeQuote,
  type FiatCurrency,
  type P2PSide,
} from "./p2p";

/** Telegram delivery details, shared by every alert type. */
export interface TelegramConfig {
  botToken: string | null;
  chatId: string | null;
}

export interface ArbitrageAlertConfig extends TelegramConfig {
  /** Minimum same-exchange spread, in percent of the buy price. Default 0.1 ($1.000 -> $1.001). */
  minSpreadPercent: number;
  /** How long a continuing opportunity stays quiet before it is re-alerted. Default 15 minutes. */
  cooldownSeconds: number;
  /** Custom ARBITRAGE_MESSAGE_TEMPLATE text, or null for the built-in message. */
  messageTemplate: string | null;
}

function parsePositiveEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function getArbitrageAlertConfig(env: NodeJS.ProcessEnv = process.env): ArbitrageAlertConfig {
  return {
    minSpreadPercent: parsePositiveEnv(env.ARBITRAGE_MIN_SPREAD_PERCENT, 0.1),
    cooldownSeconds: parsePositiveEnv(env.ARBITRAGE_ALERT_COOLDOWN_SECONDS, 15 * 60),
    botToken: env.TELEGRAM_BOT_TOKEN?.trim() || null,
    chatId: env.TELEGRAM_CHAT_ID?.trim() || null,
    messageTemplate: parseMessageTemplate(env.ARBITRAGE_MESSAGE_TEMPLATE),
  };
}

export function exchangeName(id: ArbitrageOpportunity["exchange"]): string {
  return EXCHANGES.find((exchange) => exchange.id === id)?.name ?? id;
}

/** USD prices carry four decimals; KHR prices are whole riel with separators. */
export function formatPrice(value: number, fiat: FiatCurrency): string {
  return fiat === "USD" ? value.toFixed(4) : Math.round(value).toLocaleString("en-US");
}

/** Signed price change, e.g. "+0.0010" or "-1,200". */
export function formatSignedPrice(value: number, fiat: FiatCurrency): string {
  return `${value > 0 ? "+" : ""}${formatPrice(value, fiat)}`;
}

/** Signed percentage change, e.g. "+0.100%". */
export function formatSignedPercent(value: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(3)}%`;
}

/** e.g. "$2.99 per $1,000 traded" (USD) or "1,234 KHR per 1,000 KHR traded" (KHR). */
function formatProfitPerThousand(opportunity: ArbitrageOpportunity): string {
  const { profitPerThousand, fiat } = opportunity;
  return fiat === "USD"
    ? `$${profitPerThousand.toFixed(2)} per $1,000 traded`
    : `${Math.round(profitPerThousand).toLocaleString("en-US")} KHR per 1,000 KHR traded`;
}

/** One exchange's best bid/ask for the market snapshot used by templates. */
export interface ExchangePriceSnapshot {
  exchange: ExchangeId;
  /** Best price to buy USDT from this exchange, or null when its feed is down. */
  buy: number | null;
  /** Best price to sell USDT to this exchange, or null when its feed is down. */
  sell: number | null;
}

/**
 * Every exchange's best prices at the moment an alert was rendered, so a
 * custom message can quote the whole market, not just the exchange that moved.
 */
export interface MarketSnapshot {
  fiat: FiatCurrency;
  /** All four exchanges, in feed order, with nulls for unavailable sides. */
  exchanges: ExchangePriceSnapshot[];
  bestBuy: { exchange: ExchangeId; price: number; merchant: string } | null;
  bestSell: { exchange: ExchangeId; price: number; merchant: string } | null;
}

export function buildMarketSnapshot(
  exchanges: readonly ExchangeQuote[],
  fiat: FiatCurrency,
): MarketSnapshot {
  const rows: ExchangePriceSnapshot[] = [];
  let bestBuy: MarketSnapshot["bestBuy"] = null;
  let bestSell: MarketSnapshot["bestSell"] = null;

  // Feed order, always one row per exchange, so a down feed shows as "—"
  // rather than shifting the other prices around in the message.
  for (const { id } of EXCHANGES) {
    const quote = exchanges.find((item) => item.id === id);
    const buyOffer = quote ? bestSideOffer(quote, "buy") : null;
    const sellOffer = quote ? bestSideOffer(quote, "sell") : null;
    rows.push({
      exchange: id,
      buy: buyOffer?.price ?? null,
      sell: sellOffer?.price ?? null,
    });
    if (buyOffer && (!bestBuy || buyOffer.price < bestBuy.price)) {
      bestBuy = { exchange: id, price: buyOffer.price, merchant: buyOffer.merchantName };
    }
    if (sellOffer && (!bestSell || sellOffer.price > bestSell.price)) {
      bestSell = { exchange: id, price: sellOffer.price, merchant: sellOffer.merchantName };
    }
  }

  return { fiat, exchanges: rows, bestBuy, bestSell };
}

function snapshotPrice(value: number | null, fiat: FiatCurrency): string {
  return value === null ? "—" : formatPrice(value, fiat);
}

/**
 * Placeholders for every exchange's buy and sell price, plus whole-market
 * summaries. Registered under both `{okxBuy}` and `{okx_buy}` spellings.
 */
export function marketSnapshotTemplateVars(snapshot: MarketSnapshot): Record<string, string> {
  const { fiat } = snapshot;
  const nameWidth = Math.max(
    ...snapshot.exchanges.map((row) => exchangeName(row.exchange).length),
    1,
  );
  const allPrices = snapshot.exchanges
    .map(
      (row) =>
        `${exchangeName(row.exchange).padEnd(nameWidth, " ")}  buy ${snapshotPrice(row.buy, fiat)} · sell ${snapshotPrice(row.sell, fiat)}`,
    )
    .join("\n");
  const sidePrices = (side: "buy" | "sell") =>
    snapshot.exchanges
      .map((row) => `${exchangeName(row.exchange)} ${snapshotPrice(row[side], fiat)}`)
      .join(" · ");

  const vars: Record<string, string> = {
    fiat,
    pair: `USDT/${fiat}`,
    allPrices,
    prices: allPrices,
    buyPrices: sidePrices("buy"),
    sellPrices: sidePrices("sell"),
    bestBuy: snapshot.bestBuy ? formatPrice(snapshot.bestBuy.price, fiat) : "—",
    bestBuyExchange: snapshot.bestBuy ? exchangeName(snapshot.bestBuy.exchange) : "—",
    bestBuyMerchant: snapshot.bestBuy?.merchant ?? "—",
    bestBuyLine: snapshot.bestBuy
      ? `${formatPrice(snapshot.bestBuy.price, fiat)} on ${exchangeName(snapshot.bestBuy.exchange)} from ${snapshot.bestBuy.merchant}`
      : "—",
    bestSell: snapshot.bestSell ? formatPrice(snapshot.bestSell.price, fiat) : "—",
    bestSellExchange: snapshot.bestSell ? exchangeName(snapshot.bestSell.exchange) : "—",
    bestSellMerchant: snapshot.bestSell?.merchant ?? "—",
    bestSellLine: snapshot.bestSell
      ? `${formatPrice(snapshot.bestSell.price, fiat)} on ${exchangeName(snapshot.bestSell.exchange)} to ${snapshot.bestSell.merchant}`
      : "—",
  };

  for (const row of snapshot.exchanges) {
    const buy = snapshotPrice(row.buy, fiat);
    const sell = snapshotPrice(row.sell, fiat);
    const id = row.exchange;
    vars[`${id}Buy`] = buy;
    vars[`${id}Sell`] = sell;
    vars[`${id}_buy`] = buy;
    vars[`${id}_sell`] = sell;
  }

  return vars;
}

/**
 * Representative prices for the panel preview and the test message, so the
 * per-exchange placeholders render even before the first live refresh.
 */
export function sampleMarketSnapshot(fiat: FiatCurrency): MarketSnapshot {
  const usd = {
    binance: { buy: 1.009, sell: 1.011 },
    okx: { buy: 1.001, sell: 1.003 },
    bybit: { buy: 1.01, sell: 1.012 },
    bitget: { buy: 1.008, sell: 1.013 },
  };
  const khr = {
    binance: { buy: 4_030, sell: 4_050 },
    okx: { buy: 4_010, sell: 4_020 },
    bybit: { buy: 4_040, sell: 4_060 },
    bitget: { buy: 4_025, sell: 4_055 },
  };
  const prices = fiat === "USD" ? usd : khr;
  return buildMarketSnapshot(
    EXCHANGES.map(({ id }) => ({
      id,
      buy: {
        status: "live",
        offers: [
          {
            id: `${id}-buy-sample`,
            exchange: id,
            side: "buy",
            merchantId: null,
            merchantName: "Sample Merchant",
            price: prices[id].buy,
            fiat,
            paymentMethods: ["ABA Bank"],
            minFiat: null,
            maxFiat: null,
            availableUsdt: null,
            tradeCount: null,
            completionRate: null,
            verified: false,
          },
        ],
      },
      sell: {
        status: "live",
        offers: [
          {
            id: `${id}-sell-sample`,
            exchange: id,
            side: "sell",
            merchantId: null,
            merchantName: "Sample Merchant",
            price: prices[id].sell,
            fiat,
            paymentMethods: ["ABA Bank"],
            minFiat: null,
            maxFiat: null,
            availableUsdt: null,
            tradeCount: null,
            completionRate: null,
            verified: false,
          },
        ],
      },
    })) as ExchangeQuote[],
    fiat,
  );
}

/** Placeholders available inside ARBITRAGE_MESSAGE_TEMPLATE. */
export function arbitrageTemplateVars(
  opportunity: ArbitrageOpportunity,
  minSpreadPercent: number,
  checkedAt: Date,
  snapshot?: MarketSnapshot | null,
): Record<string, string> {
  const { fiat } = opportunity;
  return {
    ...(snapshot ? marketSnapshotTemplateVars(snapshot) : {}),
    exchange: exchangeName(opportunity.exchange),
    exchangeId: opportunity.exchange,
    asset: "USDT",
    fiat,
    pair: `USDT/${fiat}`,
    buyPrice: formatPrice(opportunity.buyPrice, fiat),
    sellPrice: formatPrice(opportunity.sellPrice, fiat),
    buyMerchant: opportunity.buyMerchant,
    sellMerchant: opportunity.sellMerchant,
    spread: formatPrice(opportunity.spread, fiat),
    spreadSigned: formatSignedPrice(opportunity.spread, fiat),
    spreadPercent: `${opportunity.spreadPercent.toFixed(3)}%`,
    profit: fiat === "USD"
      ? `$${opportunity.profitPerThousand.toFixed(2)}`
      : `${Math.round(opportunity.profitPerThousand).toLocaleString("en-US")} KHR`,
    profitPerThousand: formatProfitPerThousand(opportunity),
    /** Profit as a percentage of the buy price, e.g. "0.100%" — the same number the threshold uses. */
    profitPercent: `${opportunity.spreadPercent.toFixed(3)}%`,
    profitPercentSigned: formatSignedPercent(opportunity.spreadPercent),
    profitPercent2: `${opportunity.spreadPercent.toFixed(2)}%`,
    threshold: `${minSpreadPercent}%`,
    checkedAt: checkedAt.toISOString(),
  };
}

/**
 * Plain-text Telegram message (no parse mode, so merchant names need no
 * escaping). With `template` set, each opportunity renders that template
 * instead of the built-in block, and the threshold/time footer is left out so
 * the operator controls the whole message.
 */
export function formatArbitrageAlert(
  opportunities: readonly ArbitrageOpportunity[],
  minSpreadPercent: number,
  checkedAt: Date,
  template?: string | null,
  snapshot?: MarketSnapshot | null,
): string {
  if (template) {
    return opportunities
      .map((opportunity) =>
        renderAlertTemplate(
          template,
          arbitrageTemplateVars(opportunity, minSpreadPercent, checkedAt, snapshot),
        ),
      )
      .join("\n\n");
  }

  const lines = [
    "🚨 P2P arbitrage opportunity",
    "",
  ];
  for (const opportunity of opportunities) {
    const fiat = opportunity.fiat;
    lines.push(
      // Profit leads, directly under the title, so the alert is readable at a glance.
      `${formatSignedPercent(opportunity.spreadPercent)} · ${formatProfitPerThousand(opportunity)}`,
      `${exchangeName(opportunity.exchange)} — USDT/${fiat}`,
      `Buy:  ${formatPrice(opportunity.buyPrice, fiat)} ${fiat}/USDT from ${opportunity.buyMerchant}`,
      `Sell: ${formatPrice(opportunity.sellPrice, fiat)} ${fiat}/USDT to ${opportunity.sellMerchant}`,
      `Spread: +${formatPrice(opportunity.spread, fiat)} ${fiat}/USDT`,
      "",
    );
  }
  lines.push(
    `Threshold: ≥ ${minSpreadPercent}% on the same exchange (ABA Bank ads only).`,
    `Checked: ${checkedAt.toISOString()}`,
    "Prices move fast — confirm both ads on the exchange before trading.",
  );
  return lines.join("\n");
}

const TELEGRAM_TIMEOUT_MS = 5_000;

export async function sendTelegramMessage(
  config: TelegramConfig,
  text: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  if (!config.botToken || !config.chatId) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);
  try {
    const response = await fetchFn(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: config.chatId,
        text,
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`[P2P Radar] Telegram alert failed: HTTP ${response.status}`);
      return false;
    }
    return true;
  } catch (error) {
    console.warn(`[P2P Radar] Telegram alert failed: ${error instanceof Error ? error.message : "unknown error"}`);
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Best-effort in-memory de-duplication: an opportunity alerts as soon as it
 * appears, then stays quiet for the cooldown while it persists, and alerts
 * immediately again if it disappears and comes back. State lives per server
 * instance, so a cold start can re-alert once — acceptable for a price alert.
 */
const lastAlertedAt = new Map<string, number>();

export function resetArbitrageAlertState(): void {
  lastAlertedAt.clear();
}

function opportunityKey(opportunity: ArbitrageOpportunity): string {
  return `${opportunity.exchange}:${opportunity.fiat}`;
}

export interface ArbitrageNotificationResult {
  opportunities: ArbitrageOpportunity[];
  due: ArbitrageOpportunity[];
  telegramConfigured: boolean;
  sent: boolean;
}

export async function notifyArbitrageOpportunities(
  exchanges: readonly ExchangeQuote[],
  fiat: FiatCurrency,
  options: {
    config?: ArbitrageAlertConfig;
    now?: Date;
    force?: boolean;
    fetchFn?: typeof fetch;
  } = {},
): Promise<ArbitrageNotificationResult> {
  const config = options.config ?? getArbitrageAlertConfig();
  const now = options.now ?? new Date();
  const opportunities = findArbitrageOpportunities(exchanges, fiat, config.minSpreadPercent);
  const telegramConfigured = Boolean(config.botToken && config.chatId);

  // Forget opportunities that have closed so a reappearance alerts at once.
  const activeKeys = new Set(opportunities.map(opportunityKey));
  for (const key of [...lastAlertedAt.keys()]) {
    if (key.endsWith(`:${fiat}`) && !activeKeys.has(key)) lastAlertedAt.delete(key);
  }

  const cooldownMs = config.cooldownSeconds * 1000;
  const due = opportunities.filter((opportunity) => {
    if (options.force) return true;
    const last = lastAlertedAt.get(opportunityKey(opportunity));
    return last === undefined || now.getTime() - last >= cooldownMs;
  });

  let sent = false;
  if (due.length && telegramConfigured) {
    sent = await sendTelegramMessage(
      config,
      formatArbitrageAlert(
        due,
        config.minSpreadPercent,
        now,
        config.messageTemplate,
        buildMarketSnapshot(exchanges, fiat),
      ),
      options.fetchFn,
    );
    if (sent) {
      for (const opportunity of due) lastAlertedAt.set(opportunityKey(opportunity), now.getTime());
    }
  }

  return { opportunities, due, telegramConfigured, sent };
}
