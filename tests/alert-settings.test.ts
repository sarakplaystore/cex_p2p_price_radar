import assert from "node:assert/strict";
import test from "node:test";
import { POST as sendTestAlert } from "../app/api/alerts/test/route";
import { resetAlertTestRateLimit } from "../lib/alert-test-limit";
import { GET as quotesGET, POST as quotesPOST } from "../app/api/quotes/route";
import {
  alertSettingsHaveCredentials,
  applyPriceMoveAlertSettings,
  applyTelegramOverride,
  DEFAULT_ALERT_SETTINGS,
  MAX_ALERT_MESSAGE_LENGTH,
  normalizeAlertSettings,
  telegramConfigFromSettings,
  type AlertSettings,
} from "../lib/alert-settings";
import type { ArbitrageAlertConfig } from "../lib/alerts";
import type { PriceMoveAlertConfig } from "../lib/price-alerts";
import type { QuotesPayload } from "../lib/p2p";

const BOT_TOKEN = "123456789:" + "a".repeat(35);
const CHAT_ID = "987654321";

function settings(overrides: Partial<AlertSettings> = {}): AlertSettings {
  return { ...DEFAULT_ALERT_SETTINGS, ...overrides };
}

const SERVER_PRICE_MOVE: PriceMoveAlertConfig = {
  enabled: true,
  minMovePercent: 0.05,
  minMoveAbsolute: 0.001,
  cooldownSeconds: 300,
  messageTemplate: null,
  botToken: "111111111:" + "s".repeat(35),
  chatId: "555",
};

const SERVER_ARBITRAGE: ArbitrageAlertConfig = {
  minSpreadPercent: 0.1,
  cooldownSeconds: 900,
  messageTemplate: null,
  botToken: "111111111:" + "s".repeat(35),
  chatId: "555",
};

function jsonRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://example.test/api/alerts/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("alert settings normalize credentials, numbers, and the message template", () => {
  const empty = normalizeAlertSettings(undefined);
  assert.deepEqual(empty.settings, DEFAULT_ALERT_SETTINGS);
  assert.deepEqual(empty.issues, []);

  const parsed = normalizeAlertSettings({
    enabled: false,
    botToken: `  ${BOT_TOKEN}  `,
    chatId: ` ${CHAT_ID} `,
    minMovePercent: "0.25",
    minMoveAbsolute: "0.005",
    cooldownSeconds: "120",
    messageTemplate: "{exchange} moved\\nto {price}",
  });
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.settings.enabled, false);
  assert.equal(parsed.settings.botToken, BOT_TOKEN);
  assert.equal(parsed.settings.chatId, CHAT_ID);
  assert.equal(parsed.settings.minMovePercent, 0.25);
  assert.equal(parsed.settings.minMoveAbsolute, 0.005);
  assert.equal(parsed.settings.cooldownSeconds, 120);
  // Environment-style \n escapes arrive as real line breaks.
  assert.equal(parsed.settings.messageTemplate, "{exchange} moved\nto {price}");
});

test("bad credentials are dropped and reported, never half-applied", () => {
  const badToken = normalizeAlertSettings({ botToken: "not-a-token", chatId: "" });
  assert.deepEqual(badToken.issues, ["botToken"]);
  assert.equal(badToken.settings.botToken, "");

  const badChat = normalizeAlertSettings({ botToken: BOT_TOKEN, chatId: "hello world" });
  assert.deepEqual(badChat.issues, ["chatId"]);
  assert.equal(badChat.settings.chatId, "");

  const loneToken = normalizeAlertSettings({ botToken: BOT_TOKEN, chatId: "" });
  assert.deepEqual(loneToken.issues, ["credentialPair"]);
  assert.equal(alertSettingsHaveCredentials(loneToken.settings), false);
  assert.equal(telegramConfigFromSettings(loneToken.settings), null);

  const loneChat = normalizeAlertSettings({ botToken: "", chatId: CHAT_ID });
  assert.deepEqual(loneChat.issues, ["credentialPair"]);

  // Negative group ids and @channel names are valid destinations.
  assert.deepEqual(normalizeAlertSettings({ botToken: BOT_TOKEN, chatId: "-1001234567890" }).issues, []);
  assert.deepEqual(normalizeAlertSettings({ botToken: BOT_TOKEN, chatId: "@my_channel" }).issues, []);
});

test("numbers are clamped and an oversized template is reported", () => {
  const normalized = normalizeAlertSettings({
    minMovePercent: -5,
    minMoveAbsolute: "nope",
    cooldownSeconds: 99_999_999,
    messageTemplate: "x".repeat(MAX_ALERT_MESSAGE_LENGTH + 50),
  });
  assert.equal(normalized.settings.minMovePercent, 0);
  assert.equal(normalized.settings.minMoveAbsolute, DEFAULT_ALERT_SETTINGS.minMoveAbsolute);
  assert.equal(normalized.settings.cooldownSeconds, 7 * 24 * 60 * 60);
  assert.equal(normalized.settings.messageTemplate.length, MAX_ALERT_MESSAGE_LENGTH);
  assert.deepEqual(normalized.issues, ["messageTemplate"]);
});

test("browser settings override the server's price-move config", () => {
  const override = normalizeAlertSettings({
    enabled: false,
    minMovePercent: 0.2,
    minMoveAbsolute: 0.002,
    cooldownSeconds: 60,
    messageTemplate: "{exchange}: {previousPrice} -> {price}",
    botToken: BOT_TOKEN,
    chatId: CHAT_ID,
  }).settings;

  const applied = applyPriceMoveAlertSettings(SERVER_PRICE_MOVE, override);
  assert.equal(applied.enabled, false);
  assert.equal(applied.minMovePercent, 0.2);
  assert.equal(applied.minMoveAbsolute, 0.002);
  assert.equal(applied.cooldownSeconds, 60);
  assert.equal(applied.messageTemplate, "{exchange}: {previousPrice} -> {price}");
  assert.equal(applied.botToken, BOT_TOKEN);
  assert.equal(applied.chatId, CHAT_ID);

  // No saved settings means the environment configuration is untouched.
  assert.deepEqual(applyPriceMoveAlertSettings(SERVER_PRICE_MOVE, null), SERVER_PRICE_MOVE);

  // A blank template means "built-in message", not "the server's template".
  const withServerTemplate = { ...SERVER_PRICE_MOVE, messageTemplate: "server text" };
  assert.equal(applyPriceMoveAlertSettings(withServerTemplate, settings()).messageTemplate, null);

  // Without browser credentials the server's bot stays in use.
  const noCredentials = applyPriceMoveAlertSettings(SERVER_PRICE_MOVE, settings({ enabled: true }));
  assert.equal(noCredentials.botToken, SERVER_PRICE_MOVE.botToken);
  assert.equal(noCredentials.chatId, SERVER_PRICE_MOVE.chatId);

  // A lone credential must not silently replace the server's working pair.
  const lone = applyPriceMoveAlertSettings(SERVER_PRICE_MOVE, settings({ botToken: BOT_TOKEN }));
  assert.equal(lone.botToken, SERVER_PRICE_MOVE.botToken);
  assert.equal(lone.chatId, SERVER_PRICE_MOVE.chatId);
});

test("arbitrage alerts share the destination but keep the server's thresholds", () => {
  const override = settings({ botToken: BOT_TOKEN, chatId: CHAT_ID });
  const applied = applyTelegramOverride(SERVER_ARBITRAGE, override);
  assert.equal(applied.botToken, BOT_TOKEN);
  assert.equal(applied.chatId, CHAT_ID);
  assert.equal(applied.minSpreadPercent, SERVER_ARBITRAGE.minSpreadPercent);
  assert.equal(applied.cooldownSeconds, SERVER_ARBITRAGE.cooldownSeconds);

  assert.deepEqual(applyTelegramOverride(SERVER_ARBITRAGE, null), SERVER_ARBITRAGE);
  assert.equal(applyTelegramOverride(SERVER_ARBITRAGE, settings()).botToken, SERVER_ARBITRAGE.botToken);
});

test("alerts/test sends one Telegram message with the panel's bot and template", async (t) => {
  resetAlertTestRateLimit();
  t.after(resetAlertTestRateLimit);

  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true });
  });

  const response = await sendTestAlert(
    jsonRequest({
      settings: {
        ...settings({ botToken: BOT_TOKEN, chatId: CHAT_ID }),
        messageTemplate: "{arrow} {exchange} {pair}: {previousPrice} → {price} ({changePercent})",
      },
    }),
  );
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.sent, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.url ?? "", new RegExp(`/bot${BOT_TOKEN}/sendMessage$`));
  assert.equal(sent[0]?.body.chat_id, CHAT_ID);
  const text = String(sent[0]?.body.text);
  assert.match(text, /P2P Radar test alert/);
  assert.match(text, /📈 OKX USDT\/USD: 1\.0000 → 1\.0010 \(\+0\.100%\)/);
  assert.equal(payload.text, text);
});

test("alerts/test renders the per-exchange prices from the sample market", async (t) => {
  resetAlertTestRateLimit();
  t.after(resetAlertTestRateLimit);

  const sent: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  });

  const response = await sendTestAlert(
    jsonRequest({
      settings: {
        ...settings({ botToken: BOT_TOKEN, chatId: CHAT_ID }),
        messageTemplate:
          "{arrow} {exchange} {side}: {previousPrice}→{price}\nbinance {binanceBuy}/{binanceSell} · bitget {bitgetSell}\nbest {bestBuy} @ {bestBuyExchange} · {allPrices}",
      },
    }),
  );
  assert.equal(response.status, 200);
  const text = String(sent[0]?.text);
  assert.match(text, /📈 OKX buy: 1\.0000→1\.0010/);
  assert.match(text, /binance 1\.0090\/1\.0110 · bitget 1\.0130/);
  assert.match(text, /best 1\.0010 @ OKX/);
  assert.match(text, /Bybit {4}buy 1\.0100 · sell 1\.0120/);
});

test("alerts/test falls back to the server env and explains missing credentials", async (t) => {
  resetAlertTestRateLimit();
  const previousEnv = { ...process.env };
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  delete process.env.ALERTS_CHECK_SECRET;
  delete process.env.ALERTS_TEST_SECRET;
  t.after(() => {
    process.env = previousEnv;
    resetAlertTestRateLimit();
  });

  const unconfigured = await sendTestAlert(jsonRequest({}));
  assert.equal(unconfigured.status, 400);
  const unconfiguredPayload = await unconfigured.json();
  assert.equal(unconfiguredPayload.configured, false);
  assert.match(unconfiguredPayload.error, /Telegram is not configured/);

  process.env.TELEGRAM_BOT_TOKEN = "222222222:" + "e".repeat(35);
  process.env.TELEGRAM_CHAT_ID = "4242";
  const sent: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.match(String(input), /222222222/);
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  });

  const response = await sendTestAlert(jsonRequest({}));
  assert.equal(response.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.chat_id, "4242");
});

test("alerts/test rejects malformed input and rate-limits repeated sends", async (t) => {
  resetAlertTestRateLimit();
  t.after(resetAlertTestRateLimit);

  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));

  const malformed = await sendTestAlert(
    new Request("https://example.test/api/alerts/test", { method: "POST", body: "{not json" }),
  );
  assert.equal(malformed.status, 400);

  const invalid = await sendTestAlert(jsonRequest({ settings: { botToken: "nope", chatId: "" } }));
  assert.equal(invalid.status, 400);
  assert.deepEqual((await invalid.json()).issues, ["botToken"]);

  const body = { settings: settings({ botToken: BOT_TOKEN, chatId: CHAT_ID }) };
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await sendTestAlert(jsonRequest(body));
    assert.equal(response.status, 200, `attempt ${attempt + 1}`);
  }
  const limited = await sendTestAlert(jsonRequest(body));
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /Too many test messages/);
});

test("the server bot needs the alert secret when the operator configured one", async (t) => {
  resetAlertTestRateLimit();
  const previousEnv = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = "444444444:" + "w".repeat(35);
  process.env.TELEGRAM_CHAT_ID = "777";
  process.env.ALERTS_CHECK_SECRET = "s3cret";
  delete process.env.ALERTS_TEST_SECRET;
  t.after(() => {
    process.env = previousEnv;
    resetAlertTestRateLimit();
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));

  const denied = await sendTestAlert(jsonRequest({}));
  assert.equal(denied.status, 401);
  assert.match((await denied.json()).error, /protects its alert endpoints/);

  const allowed = await sendTestAlert(jsonRequest({}, { "x-alerts-secret": "s3cret" }));
  assert.equal(allowed.status, 200);

  // A browser that brings its own bot token never needs the server's secret.
  const ownBot = await sendTestAlert(
    jsonRequest({ settings: settings({ botToken: BOT_TOKEN, chatId: CHAT_ID }) }),
  );
  assert.equal(ownBot.status, 200);
});

function mockExchangeFetch(t: { mock: { method: Function } }) {
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const aba = (price: string) => ({ price, paymentMethods: ["ABA Bank"] });
    if (url.hostname === "p2p.binance.com") {
      return Response.json({
        code: "000000",
        data: [{ adv: { id: "b", price: "1.000", tradeMethods: [{ identifier: "ABA" }] } }],
      });
    }
    if (url.hostname === "www.okx.com") {
      return Response.json({ code: "0", data: { buy: [aba("1.000")], sell: [aba("1.000")] } });
    }
    if (url.pathname.endsWith("/queryAllPaymentList")) {
      return Response.json({ ret_code: 0, result: { paymentConfigVo: [{ paymentType: "194", paymentName: "ABA" }] } });
    }
    if (url.pathname.endsWith("/item/online")) {
      return Response.json({ ret_code: 0, result: { items: [{ id: "by", price: "1.000", payments: ["194"] }] } });
    }
    if (url.hostname === "www.bitget.com") {
      return Response.json({
        code: "00000",
        data: { dataList: [{ id: "bg", price: "1.000", paymethodInfo: [{ paymethodName: "ABA Bank" }] }] },
      });
    }
    throw new Error(`Unexpected test URL: ${url}`);
  });
}

test("quotes reports the alert configuration it applied, never the credentials", async (t) => {
  const previousEnv = { ...process.env };
  process.env.TELEGRAM_BOT_TOKEN = "333333333:" + "q".repeat(35);
  process.env.TELEGRAM_CHAT_ID = "333";
  t.after(() => {
    process.env = previousEnv;
  });
  mockExchangeFetch(t);

  const serverResponse = await quotesGET(new Request("https://example.test/api/quotes?fiat=USD"));
  const serverPayload: QuotesPayload = await serverResponse.json();
  assert.equal(serverPayload.alerts?.telegramSource, "server");
  assert.equal(serverPayload.alerts?.telegramConfigured, true);
  assert.equal(serverPayload.alerts?.priceMove.enabled, true);
  // The token is never echoed to the browser.
  assert.doesNotMatch(JSON.stringify(serverPayload), /333333333/);

  const browserResponse = await quotesPOST(
    new Request("https://example.test/api/quotes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fiat: "USD",
        blockedMerchants: [],
        alerts: {
          enabled: false,
          minMovePercent: 0.5,
          minMoveAbsolute: 0.002,
          cooldownSeconds: 90,
          messageTemplate: "custom {price}",
          botToken: BOT_TOKEN,
          chatId: CHAT_ID,
        },
      }),
    }),
  );
  assert.equal(browserResponse.status, 200);
  const browserPayload: QuotesPayload = await browserResponse.json();
  assert.equal(browserPayload.alerts?.telegramSource, "browser");
  assert.equal(browserPayload.alerts?.telegramConfigured, true);
  assert.equal(browserPayload.alerts?.priceMove.enabled, false);
  assert.equal(browserPayload.alerts?.priceMove.minMovePercent, 0.5);
  assert.equal(browserPayload.alerts?.priceMove.minMoveAbsolute, 0.002);
  assert.equal(browserPayload.alerts?.priceMove.cooldownSeconds, 90);
  assert.equal(browserPayload.alerts?.priceMove.customMessage, true);
  assert.doesNotMatch(JSON.stringify(browserPayload), /123456789:/);
});

test("invalid posted alert settings fall back to the server configuration", async (t) => {
  const previousEnv = { ...process.env };
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  t.after(() => {
    process.env = previousEnv;
  });
  mockExchangeFetch(t);

  const response = await quotesPOST(
    new Request("https://example.test/api/quotes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fiat: "USD",
        blockedMerchants: [],
        alerts: { botToken: "not-a-token", chatId: "not-a-chat", minMovePercent: 3 },
      }),
    }),
  );
  assert.equal(response.status, 200);
  const payload: QuotesPayload = await response.json();
  assert.equal(payload.alerts?.telegramSource, "none");
  assert.equal(payload.alerts?.telegramConfigured, false);
  // A valid threshold still applies even when the credentials were rejected.
  assert.equal(payload.alerts?.priceMove.minMovePercent, 3);
});
