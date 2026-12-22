import { parseMessageTemplate, renderAlertTemplate } from "./alert-template";
import {
  buildMarketSnapshot,
  exchangeName,
  formatPrice,
  formatSignedPercent,
  formatSignedPrice,
  marketSnapshotTemplateVars,
  sendTelegramMessage,
  type MarketSnapshot,
  type TelegramConfig,
} from "./alerts";
import {
  DEFAULT_AD_POSITION,
  sideOfferAtPosition,
  type ExchangeId,
  type ExchangeQuote,
  type FiatCurrency,
  type P2PSide,
} from "./p2p";

/**
 * Price-move alerts: watch the selected ABA ad on each exchange (ad #2 by
 * default — the tracked position from the dashboard's cookie), both sides,
 * and message Telegram whenever it moves enough since the last alert.
 *
 * Unlike the arbitrage alert (which needs a crossed market), this fires on a
 * plain price change, so it is the "tell me every time the rate moves" alert.
 * Thresholds default to 0, i.e. every real change alerts; set
 * PRICE_MOVE_MIN_PERCENT / PRICE_MOVE_MIN_ABSOLUTE to filter noise.
 */
export interface PriceMoveAlertConfig extends TelegramConfig {
  enabled: boolean;
  /** Optional exchange focus; defaults to all exchanges. */
  focusExchange?: ExchangeId | "all";
  /** Minimum move since the last alert, in percent of the previous price. Default 0 (any move). */
  minMovePercent: number;
  /** Minimum move since the last alert, in fiat per USDT (e.g. 0.001 for $1.000 -> $1.001). Default 0. */
  minMoveAbsolute: number;
  /** How long one exchange/side stays quiet after an alert. Default 0 (every move alerts). */
  cooldownSeconds: number;
  /** Custom PRICE_MOVE_MESSAGE_TEMPLATE text, or null for the built-in message. */
  messageTemplate: string | null;
}

function parseNonNegativeEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return !/^(0|false|no|off|disabled)$/i.test(value.trim());
}

export function getPriceMoveAlertConfig(env: NodeJS.ProcessEnv = process.env): PriceMoveAlertConfig {
  return {
    enabled: parseBooleanEnv(env.PRICE_MOVE_ALERTS_ENABLED, true),
    minMovePercent: parseNonNegativeEnv(env.PRICE_MOVE_MIN_PERCENT, 0),
    minMoveAbsolute: parseNonNegativeEnv(env.PRICE_MOVE_MIN_ABSOLUTE, 0),
    cooldownSeconds: parseNonNegativeEnv(env.PRICE_MOVE_ALERT_COOLDOWN_SECONDS, 0),
    messageTemplate: parseMessageTemplate(env.PRICE_MOVE_MESSAGE_TEMPLATE),
    botToken: env.TELEGRAM_BOT_TOKEN?.trim() || null,
    chatId: env.TELEGRAM_CHAT_ID?.trim() || null,
  };
}

export interface PriceMovement {
  exchange: ExchangeId;
  fiat: FiatCurrency;
  side: P2PSide;
  /** Best price now, in fiat per USDT. */
  price: number;
  /** Best price at the previous alert/baseline, in fiat per USDT. */
  previousPrice: number;
  /** price - previousPrice. */
  change: number;
  /** Change as a percentage of the previous price, signed. */
  changePercent: number;
  direction: "up" | "down";
  merchant: string;
  merchantId: string | null;
}

const TRACKED_SIDES: readonly P2PSide[] = ["buy", "sell"];
/** Hide floating-point dust when a threshold is an exact value (e.g. 0.1%). */
const EPSILON = 1e-9;

interface TrackedPrice {
  price: number;
  merchant: string;
}

/**
 * Baseline per exchange/fiat/side. In memory only, like the arbitrage
 * de-duplication: a cold serverless instance starts by recording a fresh
 * baseline and alerts from the next observation on.
 */
const trackedPrices = new Map<string, TrackedPrice>();

export function resetPriceMoveAlertState(): void {
  trackedPrices.clear();
  lastAlertedAt.clear();
}

const lastAlertedAt = new Map<string, number>();

function priceKey(exchange: ExchangeId, fiat: FiatCurrency, side: P2PSide, adPosition: number): string {
  // The position is part of the key, so switching ads starts a fresh baseline
  // instead of comparing ad #1's price with ad #2's.
  return `${exchange}:${fiat}:${side}:ad${adPosition}`;
}

export interface TrackPriceOptions {
  sides?: readonly P2PSide[];
  minMovePercent?: number;
  minMoveAbsolute?: number;
  /** Which ranked ad to watch (1-based); defaults to the tracked position (#2). */
  adPosition?: number;
}

/**
 * Compare the current selected-ad prices against the baselines and return the
 * moves that meet the thresholds. The selected ad is the position-aware pick
 * (ad #2 by default — the dashboard's second card), so a bait-priced first ad
 * never triggers a "price move". A move that does not meet the thresholds
 * leaves its baseline alone, so small drifts accumulate instead of resetting
 * the comparison. The first observation of a price only records a baseline.
 */
export function trackPriceMovements(
  exchanges: readonly ExchangeQuote[],
  fiat: FiatCurrency,
  options: TrackPriceOptions = {},
): PriceMovement[] {
  const sides = options.sides ?? TRACKED_SIDES;
  const minMovePercent = options.minMovePercent ?? 0;
  const minMoveAbsolute = options.minMoveAbsolute ?? 0;
  const adPosition = options.adPosition ?? DEFAULT_AD_POSITION;
  const movements: PriceMovement[] = [];

  for (const quote of exchanges) {
    for (const side of sides) {
      const tracked = sideOfferAtPosition(quote, side, adPosition);
      // An unavailable side keeps its old baseline, so the next live price is
      // still compared with the last price this bot actually saw.
      if (!tracked) continue;

      const key = priceKey(quote.id, fiat, side, adPosition);
      const previous = trackedPrices.get(key);
      if (!previous) {
        trackedPrices.set(key, { price: tracked.price, merchant: tracked.merchantName });
        continue;
      }
      if (previous.price === tracked.price) {
        // Same price, possibly a different merchant: keep the newest name.
        previous.merchant = tracked.merchantName;
        continue;
      }

      const change = tracked.price - previous.price;
      const changePercent = previous.price > 0 ? (change / previous.price) * 100 : 0;
      const meetsThreshold =
        Math.abs(changePercent) + EPSILON >= minMovePercent &&
        Math.abs(change) + EPSILON >= minMoveAbsolute;
      if (!meetsThreshold) continue;

      trackedPrices.set(key, { price: tracked.price, merchant: tracked.merchantName });
      movements.push({
        exchange: quote.id,
        fiat,
        side,
        price: tracked.price,
        previousPrice: previous.price,
        change,
        changePercent,
        direction: change > 0 ? "up" : "down",
        merchant: tracked.merchantName,
        merchantId: tracked.merchantId,
      });
    }
  }

  return movements;
}

/** A representative move for previews and the test message. */
export function samplePriceMovement(fiat: FiatCurrency): PriceMovement {
  const previousPrice = fiat === "USD" ? 1 : 4_000;
  const price = fiat === "USD" ? 1.001 : 4_010;
  const change = price - previousPrice;
  return {
    exchange: "okx",
    fiat,
    side: "buy",
    price,
    previousPrice,
    change,
    changePercent: (change / previousPrice) * 100,
    direction: change > 0 ? "up" : "down",
    merchant: "Sample Merchant",
    merchantId: "123456789",
  };
}

export const DEFAULT_PRICE_MOVE_TEMPLATE = [
  "{arrow} P2P price move — {exchange} {pair}",
  "{sideLabel}",
  "Price: {previousPrice} → {price} {fiat}/USDT ({changePercent})",
  "Merchant: {merchant}",
].join("\n");

export function sideLabel(side: P2PSide): string {
  return side === "buy" ? "Buy side — you buy USDT" : "Sell side — you sell USDT";
}

/** Placeholders available inside PRICE_MOVE_MESSAGE_TEMPLATE. */
export function priceMoveTemplateVars(
  movement: PriceMovement,
  checkedAt: Date,
  snapshot?: MarketSnapshot | null,
): Record<string, string> {
  const { fiat } = movement;
  return {
    ...(snapshot ? marketSnapshotTemplateVars(snapshot) : {}),
    exchange: exchangeName(movement.exchange),
    exchangeId: movement.exchange,
    asset: "USDT",
    fiat,
    pair: `USDT/${fiat}`,
    side: movement.side,
    sideLabel: sideLabel(movement.side),
    price: formatPrice(movement.price, fiat),
    currentPrice: formatPrice(movement.price, fiat),
    newPrice: formatPrice(movement.price, fiat),
    previousPrice: formatPrice(movement.previousPrice, fiat),
    oldPrice: formatPrice(movement.previousPrice, fiat),
    change: formatSignedPrice(movement.change, fiat),
    changePercent: formatSignedPercent(movement.changePercent),
    direction: movement.direction,
    arrow: movement.direction === "up" ? "📈" : "📉",
    merchant: movement.merchant,
    merchantId: movement.merchantId ?? "",
    checkedAt: checkedAt.toISOString(),
  };
}

/**
 * Plain-text Telegram message. With `template` set, each movement renders that
 * template instead of the built-in block (blocks are joined by a blank line),
 * and the footer is left out so the operator controls the whole message.
 */
export function formatPriceMoveAlert(
  movements: readonly PriceMovement[],
  checkedAt: Date,
  options: {
    template?: string | null;
    minMovePercent?: number;
    minMoveAbsolute?: number;
    snapshot?: MarketSnapshot | null;
  } = {},
): string {
  if (!movements.length) return "";
  const template = options.template ?? DEFAULT_PRICE_MOVE_TEMPLATE;
  const blocks = movements.map((movement) =>
    renderAlertTemplate(template, priceMoveTemplateVars(movement, checkedAt, options.snapshot)),
  );

  if (options.template) return blocks.join("\n\n");

  const threshold: string[] = [];
  if ((options.minMovePercent ?? 0) > 0) threshold.push(`≥ ${options.minMovePercent}%`);
  if ((options.minMoveAbsolute ?? 0) > 0) threshold.push(`≥ ${options.minMoveAbsolute} ${movements[0]?.fiat ?? "USD"}/USDT`);
  const footer = [
    threshold.length ? `Threshold: ${threshold.join(" or ")} since the last alert (ABA Bank ads only).` : "",
    `Checked: ${checkedAt.toISOString()}`,
    "Prices move fast — confirm the ad on the exchange before trading.",
  ].filter(Boolean);

  return [...blocks, "", ...footer].join("\n");
}

export interface PriceMoveNotificationResult {
  movements: PriceMovement[];
  due: PriceMovement[];
  telegramConfigured: boolean;
  sent: boolean;
}

/**
 * Track the best prices and send one Telegram message for the moves that are
 * due. `force` bypasses the re-alert cooldown for manual tests; it cannot
 * invent a baseline, so the first check of a price still only records one.
 */
export async function notifyPriceMovements(
  exchanges: readonly ExchangeQuote[],
  fiat: FiatCurrency,
  options: {
    config?: PriceMoveAlertConfig;
    now?: Date;
    force?: boolean;
    fetchFn?: typeof fetch;
    sides?: readonly P2PSide[];
    /** Which ranked ad to watch; the routes pass the browser's cookie value. */
    adPosition?: number;
  } = {},
): Promise<PriceMoveNotificationResult> {
  const config = options.config ?? getPriceMoveAlertConfig();
  const now = options.now ?? new Date();
  const adPosition = options.adPosition ?? DEFAULT_AD_POSITION;
  const telegramConfigured = Boolean(config.botToken && config.chatId);

  if (!config.enabled) {
    return { movements: [], due: [], telegramConfigured, sent: false };
  }

  const movements = trackPriceMovements(exchanges, fiat, {
    sides: options.sides,
    minMovePercent: config.minMovePercent,
    minMoveAbsolute: config.minMoveAbsolute,
    adPosition,
  }).filter((movement) => !config.focusExchange || config.focusExchange === "all" || movement.exchange === config.focusExchange);

  const cooldownMs = config.cooldownSeconds * 1000;
  const due = movements.filter((movement) => {
    if (options.force) return true;
    const last = lastAlertedAt.get(priceKey(movement.exchange, movement.fiat, movement.side, adPosition));
    return last === undefined || now.getTime() - last >= cooldownMs;
  });

  let sent = false;
  if (due.length && telegramConfigured) {
    sent = await sendTelegramMessage(
      config,
      formatPriceMoveAlert(due, now, {
        template: config.messageTemplate,
        minMovePercent: config.minMovePercent,
        minMoveAbsolute: config.minMoveAbsolute,
        snapshot: buildMarketSnapshot(exchanges, fiat),
      }),
      options.fetchFn,
    );
    if (sent) {
      for (const movement of due) {
        lastAlertedAt.set(priceKey(movement.exchange, movement.fiat, movement.side, adPosition), now.getTime());
      }
    }
  }

  return { movements, due, telegramConfigured, sent };
}

/** Config summary for the check endpoint's JSON response. */
export function describePriceMoveAlertConfig(
  config: PriceMoveAlertConfig,
): {
  enabled: boolean;
  minMovePercent: number;
  minMoveAbsolute: number;
  cooldownSeconds: number;
  customMessage: boolean;
} {
  return {
    enabled: config.enabled,
    minMovePercent: config.minMovePercent,
    minMoveAbsolute: config.minMoveAbsolute,
    cooldownSeconds: config.cooldownSeconds,
    customMessage: config.messageTemplate !== null,
  };
}

/** Market-snapshot helpers live in lib/alerts.ts (shared with arbitrage). */
export {
  buildMarketSnapshot,
  marketSnapshotTemplateVars,
  sampleMarketSnapshot,
  type ExchangePriceSnapshot,
  type MarketSnapshot,
} from "./alerts";
