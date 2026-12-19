import assert from "node:assert/strict";
import test from "node:test";
import { insertTemplateVariable } from "../lib/alert-template";
import { GET as checkAlerts } from "../app/api/alerts/check/route";
import {
  formatArbitrageAlert,
  notifyArbitrageOpportunities,
  resetArbitrageAlertState,
  type ArbitrageAlertConfig,
} from "../lib/alerts";
import {
  buildMarketSnapshot,
  DEFAULT_PRICE_MOVE_TEMPLATE,
  formatPriceMoveAlert,
  getPriceMoveAlertConfig,
  notifyPriceMovements,
  resetPriceMoveAlertState,
  trackPriceMovements,
  type PriceMoveAlertConfig,
  type PriceMovement,
} from "../lib/price-alerts";
import {
  findArbitrageOpportunities,
  type ExchangeQuote,
  type FiatCurrency,
  type P2POffer,
} from "../lib/p2p";

function offer(overrides: Partial<P2POffer> = {}): P2POffer {
  return {
    id: "ad-1",
    exchange: "okx",
    side: "buy",
    merchantId: "merchant-1",
    merchantName: "Merchant One",
    price: 1,
    fiat: "USD",
    paymentMethods: ["ABA Bank"],
    minFiat: null,
    maxFiat: null,
    availableUsdt: null,
    tradeCount: null,
    completionRate: null,
    verified: false,
    ...overrides,
  };
}

function quote(
  buyPrice: number | null,
  sellPrice: number | null,
  id: ExchangeQuote["id"] = "okx",
  merchants: { buy?: string; sell?: string } = {},
  fiat: FiatCurrency = "USD",
): ExchangeQuote {
  return {
    id,
    buy: buyPrice === null
      ? { status: "empty", offers: [] }
      : {
          status: "live",
          offers: [
            offer({ price: buyPrice, merchantName: merchants.buy ?? "Buyer", side: "buy", exchange: id, fiat }),
          ],
        },
    sell: sellPrice === null
      ? { status: "empty", offers: [] }
      : {
          status: "live",
          offers: [
            offer({ price: sellPrice, merchantName: merchants.sell ?? "Seller", side: "sell", exchange: id, fiat }),
          ],
        },
  };
}

const TEST_CONFIG: PriceMoveAlertConfig = {
  enabled: true,
  minMovePercent: 0,
  minMoveAbsolute: 0,
  cooldownSeconds: 0,
  messageTemplate: null,
  botToken: "test-token",
  chatId: "42",
};

const CHECKED_AT = new Date("2026-12-05T10:00:00Z");

test("price move config defaults to every move and reads the Telegram env", () => {
  const defaults = getPriceMoveAlertConfig({} as NodeJS.ProcessEnv);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.minMovePercent, 0);
  assert.equal(defaults.minMoveAbsolute, 0);
  assert.equal(defaults.cooldownSeconds, 0);
  assert.equal(defaults.messageTemplate, null);
  assert.equal(defaults.botToken, null);
  assert.equal(defaults.chatId, null);

  const custom = getPriceMoveAlertConfig({
    TELEGRAM_BOT_TOKEN: "token",
    TELEGRAM_CHAT_ID: "123",
    PRICE_MOVE_ALERTS_ENABLED: "false",
    PRICE_MOVE_MIN_PERCENT: "0.25",
    PRICE_MOVE_MIN_ABSOLUTE: "0.001",
    PRICE_MOVE_ALERT_COOLDOWN_SECONDS: "120",
    PRICE_MOVE_MESSAGE_TEMPLATE: "{exchange} moved\\nto {price}",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(custom.enabled, false);
  assert.equal(custom.minMovePercent, 0.25);
  assert.equal(custom.minMoveAbsolute, 0.001);
  assert.equal(custom.cooldownSeconds, 120);
  assert.equal(custom.messageTemplate, "{exchange} moved\nto {price}");
  assert.equal(custom.botToken, "token");
  assert.equal(custom.chatId, "123");

  // "off" is also accepted; invalid numbers fall back to the defaults.
  assert.equal(getPriceMoveAlertConfig({ PRICE_MOVE_ALERTS_ENABLED: "off" } as unknown as NodeJS.ProcessEnv).enabled, false);
  assert.equal(getPriceMoveAlertConfig({ PRICE_MOVE_MIN_PERCENT: "nope" } as unknown as NodeJS.ProcessEnv).minMovePercent, 0);
});

test("price tracking records a baseline first, then reports up and down moves", (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  // Nothing to compare with yet: the first snapshot is only a baseline.
  assert.deepEqual(trackPriceMovements([quote(1, 1.001)], "USD"), []);

  const [up] = trackPriceMovements([quote(1.002, 1.001)], "USD");
  assert.ok(up);
  assert.equal(up.exchange, "okx");
  assert.equal(up.side, "buy");
  assert.equal(up.previousPrice, 1);
  assert.equal(up.price, 1.002);
  assert.ok(Math.abs(up.change - 0.002) < 1e-12);
  assert.ok(Math.abs(up.changePercent - 0.2) < 1e-9);
  assert.equal(up.direction, "up");
  assert.equal(up.merchant, "Buyer");

  const [down] = trackPriceMovements([quote(0.999, 1.001)], "USD");
  assert.ok(down);
  assert.equal(down.direction, "down");
  assert.equal(down.previousPrice, 1.002);
  assert.ok(Math.abs(down.changePercent + (0.003 / 1.002) * 100) < 1e-9);
});

test("price tracking honours the percent and absolute thresholds, and drifts accumulate", (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  trackPriceMovements([quote(1, 1.002)], "USD");
  // A 0.05% move is below a 0.1% threshold, so it stays quiet...
  assert.deepEqual(trackPriceMovements([quote(1.0005, 1.002)], "USD", { minMovePercent: 0.1 }), []);
  // ...but the baseline stays at 1.000, so the next step crosses the threshold.
  const [movement] = trackPriceMovements([quote(1.001, 1.002)], "USD", { minMovePercent: 0.1 });
  assert.ok(movement);
  assert.equal(movement.previousPrice, 1);

  resetPriceMoveAlertState();
  trackPriceMovements([quote(4000, 4010, "okx", {}, "KHR")], "KHR");
  assert.deepEqual(trackPriceMovements([quote(4000.5, 4010, "okx", {}, "KHR")], "KHR", { minMoveAbsolute: 1 }), []);
  const [absolute] = trackPriceMovements([quote(4001, 4010, "okx", {}, "KHR")], "KHR", { minMoveAbsolute: 1 });
  assert.ok(absolute);
  assert.equal(absolute.previousPrice, 4000);
});

test("an unavailable side keeps its baseline for the next live price", (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  trackPriceMovements([quote(1, null)], "USD");
  // The buy side disappears: nothing alerts and nothing is forgotten.
  assert.deepEqual(trackPriceMovements([quote(null, 1.001)], "USD"), []);
  const [movement] = trackPriceMovements([quote(1.003, 1.001)], "USD");
  assert.ok(movement);
  assert.equal(movement.previousPrice, 1);
  assert.equal(movement.price, 1.003);
});

test("the default price move message names the exchange, side, prices, and merchant", () => {
  const [movement] = (() => {
    resetPriceMoveAlertState();
    trackPriceMovements([quote(1, 1.002)], "USD");
    return trackPriceMovements([quote(1.001, 1.002)], "USD");
  })();

  assert.ok(movement);
  const message = formatPriceMoveAlert([movement], CHECKED_AT);
  assert.match(message, /📈 P2P price move — OKX USDT\/USD/);
  assert.match(message, /Buy side — you buy USDT/);
  assert.match(message, /Price: 1\.0000 → 1\.0010 USD\/USDT \(\+0\.100%\)/);
  assert.match(message, /Merchant: Buyer/);
  assert.match(message, /Checked: 2026-12-05T10:00:00\.000Z/);
  resetPriceMoveAlertState();
});

test("a custom template renders every placeholder, case-insensitively", () => {
  resetPriceMoveAlertState();
  trackPriceMovements([quote(4000, 4020, "okx", { buy: "Khmer Trader" }, "KHR")], "KHR");
  const [movement] = trackPriceMovements(
    [quote(3990, 4020, "okx", { buy: "Khmer Trader" }, "KHR")],
    "KHR",
  );
  assert.ok(movement);

  const template = [
    "{arrow} {Exchange} ({exchangeId}) {pair} {side}",
    "{previousPrice} -> {price} {fiat}/USDT, {change} ({changePercent}), {direction}",
    "merchant={merchant} id={merchantId} at {checkedAt}",
    "unknown={nope}",
  ].join("\n");
  const message = formatPriceMoveAlert([movement], CHECKED_AT, { template });

  assert.match(message, /📉 OKX \(okx\) USDT\/KHR buy/);
  assert.match(message, /4,000 -> 3,990 KHR\/USDT, -10 \(-0\.250%\), down/);
  assert.match(message, /merchant=Khmer Trader id=merchant-1 at 2026-12-05T10:00:00\.000Z/);
  // Unknown placeholders stay visible so a typo is easy to spot.
  assert.match(message, /unknown=\{nope\}/);
  // A custom template replaces the footer entirely.
  assert.doesNotMatch(message, /Checked:/);
  resetPriceMoveAlertState();
});

test("several moves in one check become one Telegram message", async (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  const sent: Array<Record<string, unknown>> = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.match(String(input), /^https:\/\/api\.telegram\.org\/bottest-token\/sendMessage$/);
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const exchanges = [quote(1, 1.002, "okx"), quote(1.001, 1.004, "binance")];
  const first = await notifyPriceMovements(exchanges, "USD", {
    config: TEST_CONFIG,
    now: CHECKED_AT,
    fetchFn,
  });
  assert.equal(first.sent, false);
  assert.equal(first.movements.length, 0);
  assert.equal(sent.length, 0);

  const second = await notifyPriceMovements(
    [quote(1.002, 1.002, "okx"), quote(0.999, 1.004, "binance")],
    "USD",
    { config: TEST_CONFIG, now: CHECKED_AT, fetchFn },
  );
  assert.equal(second.movements.length, 2);
  assert.equal(second.due.length, 2);
  assert.equal(second.sent, true);
  assert.equal(sent.length, 1);
  const text = String(sent[0]?.text);
  assert.match(text, /OKX USDT\/USD/);
  assert.match(text, /Binance USDT\/USD/);
  // Two movements, one message with two blocks: no default header duplication.
  assert.match(text, /OKX USDT\/USD\nBuy side/);
  assert.match(text, /Binance USDT\/USD\nBuy side/);
  assert.equal(text.match(/P2P price move/g)?.length, 2);
  assert.equal(DEFAULT_PRICE_MOVE_TEMPLATE.split("\n")[0], "{arrow} P2P price move — {exchange} {pair}");
});

test("price alerts respect the cooldown, force, and missing Telegram credentials", async (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  const sent: string[] = [];
  const fetchFn = async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(String(JSON.parse(String(init?.body)).text));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const config: PriceMoveAlertConfig = { ...TEST_CONFIG, cooldownSeconds: 300 };

  await notifyPriceMovements([quote(1, 1.002)], "USD", { config, now: CHECKED_AT, fetchFn });

  // First move alerts.
  const first = await notifyPriceMovements([quote(1.001, 1.002)], "USD", {
    config,
    now: new Date(CHECKED_AT.getTime() + 30_000),
    fetchFn,
  });
  assert.equal(first.sent, true);
  assert.equal(sent.length, 1);

  // Second move inside the cooldown is tracked but not sent.
  const second = await notifyPriceMovements([quote(1.002, 1.002)], "USD", {
    config,
    now: new Date(CHECKED_AT.getTime() + 60_000),
    fetchFn,
  });
  assert.equal(second.movements.length, 1);
  assert.deepEqual(second.due, []);
  assert.equal(sent.length, 1);

  // ?force=1 bypasses the cooldown for a manual test.
  await notifyPriceMovements([quote(1.003, 1.002)], "USD", {
    config,
    now: new Date(CHECKED_AT.getTime() + 70_000),
    force: true,
    fetchFn,
  });
  assert.equal(sent.length, 2);

  // No credentials: the move is still reported, nothing is sent.
  const withoutTelegram = await notifyPriceMovements([quote(1.004, 1.002)], "USD", {
    config: { ...config, botToken: null, chatId: null },
    now: new Date(CHECKED_AT.getTime() + 80_000),
    fetchFn,
  });
  assert.equal(withoutTelegram.movements.length, 1);
  assert.equal(withoutTelegram.telegramConfigured, false);
  assert.equal(withoutTelegram.sent, false);
  assert.equal(sent.length, 2);
});

test("disabling price move alerts neither tracks nor sends", async (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const config: PriceMoveAlertConfig = { ...TEST_CONFIG, enabled: false };

  await notifyPriceMovements([quote(1, 1.002)], "USD", { config, now: CHECKED_AT, fetchFn });
  const result = await notifyPriceMovements([quote(1.005, 1.002)], "USD", {
    config,
    now: CHECKED_AT,
    fetchFn,
  });
  assert.deepEqual(result.movements, []);
  assert.equal(result.sent, false);
  assert.equal(calls, 0);
});

test("the arbitrage alert accepts a custom message template too", async (t) => {
  resetArbitrageAlertState();
  t.after(resetArbitrageAlertState);

  const [opportunity] = findArbitrageOpportunities([quote(1, 1.001)], "USD", 0.1);
  assert.ok(opportunity);

  const template =
    "{exchange}: {buyPrice} → {sellPrice} {fiat} ({spreadPercent}, {profit}, {profitPercent}, {profitPercentSigned} {profitPercent2})";
  const message = formatArbitrageAlert([opportunity], 0.1, CHECKED_AT, template);
  assert.equal(message, "OKX: 1.0000 → 1.0010 USD (0.100%, $1.00, 0.100%, +0.100% 0.10%)");

  const sent: Array<Record<string, unknown>> = [];
  const config: ArbitrageAlertConfig = {
    minSpreadPercent: 0.1,
    cooldownSeconds: 900,
    messageTemplate: template,
    botToken: "test-token",
    chatId: "42",
  };
  await notifyArbitrageOpportunities([quote(1, 1.001)], "USD", {
    config,
    now: CHECKED_AT,
    fetchFn: async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(sent.length, 1);
  assert.equal(
    String(sent[0]?.text),
    "OKX: 1.0000 → 1.0010 USD (0.100%, $1.00, 0.100%, +0.100% 0.10%)",
  );
});

test("arbitrage templates can quote every exchange's prices too", () => {
  const [opportunity] = findArbitrageOpportunities([quote(1, 1.001)], "USD", 0.1);
  assert.ok(opportunity);
  const snapshot = buildMarketSnapshot(
    [quote(1, 1.001, "okx"), quote(1.002, 1.003, "binance")],
    "USD",
  );

  const message = formatArbitrageAlert(
    [opportunity],
    0.1,
    CHECKED_AT,
    "{exchange} {spreadPercent} · okx {okxBuy}/{okxSell} · best sell {bestSell} @ {bestSellExchange}",
    snapshot,
  );
  assert.equal(message, "OKX 0.100% · okx 1.0000/1.0010 · best sell 1.0030 @ Binance");
});

test("alerts/check reports price moves and alerts the second time the price changes", async (t) => {
  resetPriceMoveAlertState();
  resetArbitrageAlertState();

  // Sell prices stay below buy prices, so only the price-move alert fires.
  const prices = {
    okxBuy: "1.002",
    okxSell: "1.001",
    binanceBuy: "1.001",
    binanceSell: "0.998",
    bybit: "1.000",
    bitget: "1.000",
  };
  const telegramBodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.telegram.org") {
      telegramBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }
    const aba = (price: string) => ({ price, paymentMethods: ["ABA Bank"] });
    if (url.hostname === "p2p.binance.com") {
      const { tradeType } = JSON.parse(String(init?.body));
      const price = tradeType === "BUY" ? prices.binanceBuy : prices.binanceSell;
      return Response.json({
        code: "000000",
        data: [{ adv: { id: "b", price, tradeMethods: [{ identifier: "ABA" }] } }],
      });
    }
    if (url.hostname === "www.okx.com") {
      // OKX flips the side: a user "buy" reads the API's "sell" book.
      const price = url.searchParams.get("side") === "sell" ? prices.okxBuy : prices.okxSell;
      return Response.json({ code: "0", data: { buy: [aba(price)], sell: [aba(price)] } });
    }
    if (url.pathname.endsWith("/queryAllPaymentList")) {
      return Response.json({ ret_code: 0, result: { paymentConfigVo: [{ paymentType: "194", paymentName: "ABA" }] } });
    }
    if (url.pathname.endsWith("/item/online")) {
      return Response.json({ ret_code: 0, result: { items: [{ id: "by", price: prices.bybit, payments: ["194"] }] } });
    }
    if (url.hostname === "www.bitget.com") {
      return Response.json({ code: "00000", data: { dataList: [{ id: "bg", price: prices.bitget, paymethodInfo: [{ paymethodName: "ABA Bank" }] }] } });
    }
    throw new Error(`Unexpected test URL: ${url}`);
  });

  const previousEnv = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_CHAT_ID = "42";
  delete process.env.ALERTS_CHECK_SECRET;
  delete process.env.PRICE_MOVE_ALERTS_ENABLED;
  delete process.env.PRICE_MOVE_MESSAGE_TEMPLATE;
  process.env.PRICE_MOVE_MESSAGE_TEMPLATE = "{arrow} {exchange} {side}: {previousPrice}→{price}";
  t.after(() => {
    process.env = previousEnv;
    resetPriceMoveAlertState();
    resetArbitrageAlertState();
  });

  const firstResponse = await checkAlerts(new Request("https://example.test/api/alerts/check?fiat=USD"));
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();
  assert.equal(first.priceMoveAlerts.enabled, true);
  assert.equal(first.priceMoveAlerts.customMessage, true);
  assert.deepEqual(first.results[0].priceMoves.movements, []);
  assert.equal(first.results[0].priceMoves.sent, false);
  assert.equal(telegramBodies.length, 0);

  // OKX buy rises, its sell price dips, and Binance buy falls: three moves,
  // still one Telegram message.
  prices.okxBuy = "1.004";
  prices.okxSell = "1.0005";
  prices.binanceBuy = "0.999";
  const secondResponse = await checkAlerts(new Request("https://example.test/api/alerts/check?fiat=USD"));
  const second = await secondResponse.json();
  const moves = second.results[0].priceMoves;
  assert.equal(moves.movements.length, 3);
  assert.equal(moves.alerted, 3);
  assert.equal(moves.sent, true);
  assert.equal(telegramBodies.length, 1);
  const text = String(telegramBodies[0]?.text);
  assert.match(text, /📉 Binance buy: 1\.0010→0\.9990/);
  assert.match(text, /📈 OKX buy: 1\.0020→1\.0040/);
  assert.match(text, /📉 OKX sell: 1\.0010→1\.0005/);
});

function movement(overrides: Partial<PriceMovement> = {}): PriceMovement {
  return {
    exchange: "okx",
    fiat: "USD",
    side: "buy",
    price: 1.001,
    previousPrice: 1,
    change: 0.001,
    changePercent: 0.1,
    direction: "up",
    merchant: "Buyer",
    merchantId: "merchant-1",
    ...overrides,
  };
}

test("the market snapshot lists all four exchanges with buy and sell prices", () => {
  const snapshot = buildMarketSnapshot([quote(1, 1.002, "okx"), quote(1.001, null, "binance")], "USD");

  // Feed order, one row per exchange even when a feed is down.
  assert.deepEqual(snapshot.exchanges.map((row) => row.exchange), ["binance", "okx", "bybit", "bitget"]);
  const rows = new Map(snapshot.exchanges.map((row) => [row.exchange, row]));
  assert.equal(rows.get("binance")?.buy, 1.001);
  assert.equal(rows.get("binance")?.sell, null);
  assert.equal(rows.get("okx")?.buy, 1);
  assert.equal(rows.get("okx")?.sell, 1.002);
  assert.equal(rows.get("bybit")?.buy, null);

  assert.deepEqual(snapshot.bestBuy, { exchange: "okx", price: 1, merchant: "Buyer" });
  assert.deepEqual(snapshot.bestSell, { exchange: "okx", price: 1.002, merchant: "Seller" });
  assert.equal(buildMarketSnapshot([], "USD").bestBuy, null);
  assert.equal(buildMarketSnapshot([], "USD").bestSell, null);
});

test("templates can quote every exchange's buy and sell price, plus the best ones", () => {
  const snapshot = buildMarketSnapshot(
    [quote(1, 1.002, "okx"), quote(1.001, 1.004, "binance")],
    "USD",
  );
  const template = [
    "{exchange} {previousPrice} → {price} ({changePercent})",
    "{allPrices}",
    "best buy {bestBuy} @ {bestBuyExchange}, best sell {bestSell} @ {bestSellExchange}",
    "buys: {buyPrices}",
    "sells: {sellPrices}",
    "bybit: {bybitBuy}/{bybitSell} · okx alias: {okx_buy}/{okx_sell}",
  ].join("\n");

  const message = formatPriceMoveAlert([movement()], CHECKED_AT, { template, snapshot });

  assert.match(message, /OKX 1\.0000 → 1\.0010 \(\+0\.100%\)/);
  assert.match(
    message,
    /Binance {2}buy 1\.0010 · sell 1\.0040\nOKX {6}buy 1\.0000 · sell 1\.0020\nBybit {4}buy — · sell —\nBitget {3}buy — · sell —/,
  );
  assert.match(message, /best buy 1\.0000 @ OKX, best sell 1\.0040 @ Binance/);
  assert.match(message, /buys: Binance 1\.0010 · OKX 1\.0000 · Bybit — · Bitget —/);
  assert.match(message, /sells: Binance 1\.0040 · OKX 1\.0020 · Bybit — · Bitget —/);
  assert.match(message, /bybit: —\/— · okx alias: 1\.0000\/1\.0020/);
});

test("price move alerts send the whole market, not just the exchange that moved", async (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  const messages: string[] = [];
  const fetchFn = async (_input: RequestInfo | URL, init?: RequestInit) => {
    messages.push(String(JSON.parse(String(init?.body)).text));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const config: PriceMoveAlertConfig = {
    ...TEST_CONFIG,
    messageTemplate: "{exchange} moved to {price} · binance {binanceBuy}/{binanceSell} · bitget {bitgetBuy}/{bitgetSell}",
  };

  await notifyPriceMovements(
    [quote(1, 1.002, "okx"), quote(1.001, 1.004, "binance"), quote(1.005, 1.007, "bitget")],
    "USD",
    { config, now: CHECKED_AT, fetchFn },
  );
  await notifyPriceMovements(
    [quote(1.001, 1.002, "okx"), quote(1.001, 1.004, "binance"), quote(1.005, 1.007, "bitget")],
    "USD",
    { config, now: CHECKED_AT, fetchFn },
  );

  assert.equal(messages.length, 1);
  assert.match(
    messages[0] ?? "",
    /OKX moved to 1\.0010 · binance 1\.0010\/1\.0040 · bitget 1\.0050\/1\.0070/,
  );
});

test("clicking a variable inserts it at the caret and puts the caret after it", () => {
  // Empty message: the token lands on its own and the caret follows it.
  assert.deepEqual(insertTemplateVariable("", 0, 0, "{price}"), {
    text: "{price}",
    caret: 7,
  });

  // Typed text: a space is added so the token never glues onto the word before it.
  const typed = insertTemplateVariable("Price:", 6, 6, "{price}");
  assert.equal(typed.text, "Price: {price}");
  assert.equal(typed.caret, 14);

  // Existing whitespace is respected, and a selection is replaced.
  assert.equal(insertTemplateVariable("Price: ", 7, 7, "{price}").text, "Price: {price}");
  const replaced = insertTemplateVariable("Hi {old}!", 3, 8, "{price}");
  assert.equal(replaced.text, "Hi {price}!");
  assert.equal(replaced.caret, 10);

  // Out-of-range caret positions and the length cap never corrupt the message.
  assert.equal(insertTemplateVariable("abc", 99, 99, "{x}").text, "abc {x}");
  assert.deepEqual(insertTemplateVariable("abcdef", 6, 6, "{price}", 8), {
    text: "abcdef {",
    caret: 8,
  });
});
