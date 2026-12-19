import assert from "node:assert/strict";
import test from "node:test";
import { GET, POST } from "../app/api/quotes/route";
import { DEFAULT_BLOCKED_MERCHANTS, DEFAULT_FIAT, EXCHANGES, hasAbaBankPayment, isMerchantBlocked, MAX_BLOCKED_MERCHANTS, MAX_MERCHANTS_PER_SIDE, normalizeBlockedMerchantNames, normalizeCompletionRate, selectTopMerchants, type P2POffer, type QuotesPayload } from "../lib/p2p";
import { addBybitPaymentNames, bitgetMarketSide, bybitAdvertiserSide, extractBitgetRows, extractBybitRows, extractOkxRows, loadSideQuote, normalizeOffer } from "../lib/exchanges";

function offer(overrides: Partial<P2POffer> = {}): P2POffer {
  return {
    id: "ad-1",
    exchange: "binance",
    side: "buy",
    merchantId: "merchant-1",
    merchantName: "Merchant One",
    price: 4_100,
    fiat: "KHR",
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

test("USD is the default fiat market on first load", () => {
  assert.equal(DEFAULT_FIAT, "USD");
});

test("ABA matching accepts named methods without matching other banks or unresolved IDs", () => {
  for (const name of ["ABA Bank", "aba", "ABA Mobile Transfer", "ABABank", "Advanced Bank of Asia"]) {
    assert.ok(hasAbaBankPayment(["Wing Money", name]), name);
  }
  assert.equal(hasAbaBankPayment(["ACLEDA Bank", "ABACUS Exchange", "SABA Bank", "19"]), false);
  assert.equal(hasAbaBankPayment([]), false);
});

test("buy ranking filters to ABA before choosing the cheapest ad per merchant", () => {
  const result = selectTopMerchants(
    [
      offer({ id: "high", merchantId: "m1", merchantName: "One", price: 4_300 }),
      offer({ id: "best", merchantId: "m2", merchantName: "Two", price: 4_000 }),
      offer({ id: "same-merchant", merchantId: "m2", merchantName: "Two", price: 4_050 }),
      offer({ id: "next", merchantId: "m3", merchantName: "Three", price: 4_100 }),
      offer({ id: "wrong-bank", merchantId: "m2", merchantName: "Two", price: 3_800, paymentMethods: ["ACLEDA Bank"] }),
    ],
    "buy",
  );

  assert.deepEqual(result.map((item) => item.id), ["best", "next"]);
});

test("merchant selection can expand beyond the initial two up to its configured cap", () => {
  const offers = Array.from({ length: MAX_MERCHANTS_PER_SIDE + 2 }, (_, index) =>
    offer({
      id: `ad-${index}`,
      merchantId: `merchant-${index}`,
      merchantName: `Merchant ${index}`,
      price: 4_000 + index,
    }),
  );

  assert.equal(selectTopMerchants(offers, "buy").length, 2);
  const expanded = selectTopMerchants(offers, "buy", MAX_MERCHANTS_PER_SIDE);
  assert.equal(expanded.length, MAX_MERCHANTS_PER_SIDE);
  assert.deepEqual(expanded.slice(0, 2).map((item) => item.id), ["ad-0", "ad-1"]);
});

test("sell ranking uses the highest price and caps the result at two", () => {
  const result = selectTopMerchants(
    [
      offer({ id: "unlisted", side: "sell", merchantId: "m4", merchantName: "ABA Trader", price: 4_500, paymentMethods: [] }),
      offer({ id: "low", side: "sell", merchantId: "m1", merchantName: "One", price: 4_100 }),
      offer({ id: "best", side: "sell", merchantId: "m2", merchantName: "Two", price: 4_300 }),
      offer({ id: "next", side: "sell", merchantId: "m3", merchantName: "Three", price: 4_200 }),
    ],
    "sell",
  );

  assert.deepEqual(result.map((item) => item.id), ["best", "next"]);
});

test("completion rates normalize fractions, percentages, and invalid values", () => {
  assert.equal(normalizeCompletionRate(0.985), 98.5);
  assert.equal(normalizeCompletionRate("98.5%"), 98.5);
  assert.equal(normalizeCompletionRate("98.5"), 98.5);
  assert.equal(normalizeCompletionRate("unknown"), null);
});

test("OKX user buy/sell selects the matching advertiser-side list", () => {
  const payload = {
    data: {
      buy: [{ id: "advertiser-buys", price: "4100" }],
      sell: [{ id: "advertiser-sells", price: "4200" }],
    },
  };

  assert.equal(extractOkxRows(payload, "buy")[0]?.id, "advertiser-sells");
  assert.equal(extractOkxRows(payload, "sell")[0]?.id, "advertiser-buys");
});

test("OKX USD buy quote keeps ABA ads inside 0.985-1.022 and drops the rest; KHR has no band", async () => {
  const originalFetch = globalThis.fetch;
  const payload = {
    code: "0",
    data: {
      sell: [
        { id: "below-range", price: "0.984", merchantId: "below-merchant", nickName: "Below", paymentMethods: ["ABA Bank"] },
        { id: "non-aba", price: "1.000", merchantId: "non-aba-merchant", nickName: "NonAba", paymentMethods: ["ACLEDA Bank"] },
        { id: "range-min", price: "0.985", merchantId: "min-merchant", nickName: "Min", paymentMethods: ["ABA Bank"] },
        { id: "range-max", price: "1.022", merchantId: "max-merchant", nickName: "Max", paymentMethods: ["ABA Bank"] },
        { id: "above-range", price: "1.023", merchantId: "above-merchant", nickName: "Above", paymentMethods: ["ABA Bank"] },
      ],
      buy: [],
    },
  };

  globalThis.fetch = async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  try {
    const quote = await loadSideQuote("okx", "buy", "USD");
    assert.equal(quote.status, "live");
    // USD: the band applies, and so does the ABA filter.
    assert.deepEqual(quote.offers.map((item) => item.id), ["range-min", "range-max"]);
    assert.deepEqual(quote.offers[0]?.paymentMethods, ["ABA Bank"]);

    // KHR: no price band — every ABA ad passes, wherever it is priced.
    const khr = await loadSideQuote("okx", "buy", "KHR");
    assert.deepEqual(khr.offers.map((item) => item.id), ["below-range", "range-min", "range-max", "above-range"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("merchant blocklist matches names globally and normalizes user input", () => {
  assert.deepEqual(DEFAULT_BLOCKED_MERCHANTS, ["KingXchanger001", "Localcambodiapayeer"]);
  const normalized = normalizeBlockedMerchantNames([
    " KingXchanger001 ",
    "kingxchanger001",
    "Localcambodiapayeer",
    "",
    "x".repeat(81),
    123,
  ]);
  assert.deepEqual(normalized, ["KingXchanger001", "Localcambodiapayeer"]);

  assert.equal(isMerchantBlocked(offer({ merchantName: " kingxchanger001 " }), normalized), true);
  assert.equal(isMerchantBlocked(offer({ exchange: "okx", side: "sell", fiat: "USD", merchantName: "LOCALCAMBODIAPAYEER" }), normalized), true);
  assert.equal(isMerchantBlocked(offer({ exchange: "bitget", side: "sell", fiat: "USD", merchantName: "Fast_sonic" }), normalized), false);
  assert.deepEqual(normalizeBlockedMerchantNames(null), []);
  assert.equal(normalizeBlockedMerchantNames(Array.from({ length: MAX_BLOCKED_MERCHANTS + 5 }, (_, index) => `M${index}`)).length, MAX_BLOCKED_MERCHANTS);
});

test("OKX USD Sell quote hides the default blocked merchants unless the blocklist is empty", async () => {
  const originalFetch = globalThis.fetch;
  const payload = {
    code: "0",
    data: {
      buy: [
        { id: "king", price: "1.004", merchantId: "okx-king", nickName: "KingXchanger001", paymentMethods: ["ABA Bank"] },
        { id: "local", price: "1.003", merchantId: "okx-local", nickName: "Localcambodiapayeer", paymentMethods: ["ABA Bank"] },
        { id: "fast", price: "1.003", merchantId: "okx-fast", nickName: "Fast_sonic", paymentMethods: ["Wing Money"] },
      ],
      sell: [],
    },
  };

  globalThis.fetch = async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  try {
    // Default blocklist: both named merchants are hidden, leaving no ABA ads.
    const blocked = await loadSideQuote("okx", "sell", "USD");
    assert.equal(blocked.status, "empty");
    assert.deepEqual(blocked.offers, []);

    // An explicitly empty blocklist (block mode off) allows them again.
    const allowed = await loadSideQuote("okx", "sell", "USD", []);
    assert.equal(allowed.status, "live");
    assert.deepEqual(allowed.offers.map((item) => item.merchantName), [
      "KingXchanger001",
      "Localcambodiapayeer",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("quotes API returns only ABA ads for every exchange, side, and fiat", async (t) => {
  function ads(aba: Record<string, unknown>, other: Record<string, unknown>) {
    return [
      { id: "other", price: "1.0", nickName: "ABA Trader", ...other },
      { id: "aba", price: "1.01", nickName: "Multi-bank trader", ...aba },
      { id: "missing", price: "1.2", nickName: "No listed method", paymentRemark: "No ABA transfers" },
    ];
  }

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "p2p.binance.com") {
      const rows = ads({ tradeMethods: [{ tradeMethodName: "ABA Bank" }] }, { tradeMethods: [{ tradeMethodName: "Wing Money" }] });
      return Response.json({ code: "000000", data: rows.map((adv) => ({ adv })) });
    }
    if (url.hostname === "www.okx.com") {
      const rows = ads({ paymentMethods: ["Wing Money", "ABA Bank"] }, { paymentMethods: ["ACLEDA Bank"] });
      return Response.json({ code: "0", data: { buy: rows, sell: rows } });
    }
    if (url.pathname.endsWith("/queryAllPaymentList")) {
      return Response.json({ ret_code: 0, result: { paymentConfigVo: [
        { paymentType: "42", paymentName: "ABA Bank" },
        { paymentType: "19", paymentName: "ACLEDA Bank" },
      ] } });
    }
    if (url.pathname.endsWith("/item/online")) {
      return Response.json({ ret_code: 0, result: { items: ads({ payments: ["42"] }, { payments: ["19", "99"] }) } });
    }
    if (url.hostname === "www.bitget.com") {
      const rows = ads({ paymethodInfo: [{ paymethodName: "ABA Bank" }] }, { paymethodInfo: [{ paymethodName: "ACLEDA Bank" }] });
      return Response.json({ code: "00000", data: { dataList: rows } });
    }
    throw new Error(`Unexpected test URL: ${url}`);
  });

  for (const fiat of ["USD", "KHR"]) {
    const response = await GET(new Request(`https://example.test/api/quotes?fiat=${fiat}`));
    assert.equal(response.status, 200);
    const payload: QuotesPayload = await response.json();
    assert.equal(payload.fiat, fiat);
    assert.equal(payload.paymentMethod, "ABA Bank");
    assert.deepEqual(payload.exchanges.map(({ id }) => id), EXCHANGES.map(({ id }) => id));
    for (const { id, buy, sell } of payload.exchanges) {
      for (const quote of [buy, sell]) {
        assert.equal(quote.status, "live", `${id} ${fiat}`);
        assert.deepEqual(quote.offers.map((item) => item.id), ["aba"], `${id} ${fiat}`);
      }
    }
  }
});

test("quotes API applies the posted merchant blocklist", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const ad = { id: "aba", price: "1.01", nickName: "Multi-bank trader" };
    if (url.hostname === "p2p.binance.com") {
      return Response.json({ code: "000000", data: [{ adv: { ...ad, tradeMethods: [{ tradeMethodName: "ABA Bank" }] } }] });
    }
    if (url.hostname === "www.okx.com") {
      return Response.json({ code: "0", data: { buy: [{ ...ad, paymentMethods: ["ABA Bank"] }], sell: [{ ...ad, paymentMethods: ["ABA Bank"] }] } });
    }
    if (url.pathname.endsWith("/queryAllPaymentList")) {
      return Response.json({ ret_code: 0, result: { paymentConfigVo: [{ paymentType: "42", paymentName: "ABA Bank" }] } });
    }
    if (url.pathname.endsWith("/item/online")) {
      return Response.json({ ret_code: 0, result: { items: [{ ...ad, payments: ["42"] }] } });
    }
    if (url.hostname === "www.bitget.com") {
      return Response.json({ code: "00000", data: { dataList: [{ ...ad, paymethodInfo: [{ paymethodName: "ABA Bank" }] }] } });
    }
    throw new Error(`Unexpected test URL: ${url}`);
  });

  const unblocked = await POST(new Request("https://example.test/api/quotes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fiat: "USD", blockedMerchants: [] }),
  }));
  assert.equal(unblocked.status, 200);
  const unblockedPayload: QuotesPayload = await unblocked.json();
  for (const exchange of unblockedPayload.exchanges) {
    assert.equal(exchange.buy.status, "live", exchange.id);
  }

  const blocked = await POST(new Request("https://example.test/api/quotes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fiat: "USD", blockedMerchants: ["multi-bank TRADER"] }),
  }));
  assert.equal(blocked.status, 200);
  const blockedPayload: QuotesPayload = await blocked.json();
  for (const exchange of blockedPayload.exchanges) {
    assert.equal(exchange.buy.status, "empty", exchange.id);
    assert.equal(exchange.sell.status, "empty", exchange.id);
    assert.deepEqual(exchange.buy.offers, []);
  }

  const malformed = await POST(new Request("https://example.test/api/quotes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fiat: "USD", blockedMerchants: "Multi-bank trader" }),
  }));
  assert.equal(malformed.status, 400);
});

test("Binance stops its unfiltered sell lookup on a repeated non-ABA page", async (t) => {
  const requests: Array<{ page: number; payTypes: string[] }> = [];
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init: RequestInit) => {
    const { page, payTypes } = JSON.parse(String(init.body));
    requests.push({ page, payTypes });
    return Response.json({
      code: "000000",
      data: payTypes.length ? [] : [{ price: "1.1", tradeMethods: [{ tradeMethodName: "Wing Money" }] }],
    });
  });

  const quote = await loadSideQuote("binance", "sell", "USD");
  assert.deepEqual(requests, [
    { page: 1, payTypes: ["ABA"] },
    { page: 1, payTypes: [] },
    { page: 2, payTypes: [] },
  ]);
  assert.equal(quote.status, "empty");
  assert.deepEqual(quote.offers, []);
  assert.match(quote.message ?? "", /ABA Bank/);
});

test("Bybit and Bitget request the correct advertiser sides", () => {
  assert.equal(bybitAdvertiserSide("buy"), "1");
  assert.equal(bybitAdvertiserSide("sell"), "0");
  assert.equal(bitgetMarketSide("buy"), 1);
  assert.equal(bitgetMarketSide("sell"), 2);
});

test("Bitget empty ad list is valid, malformed response is rejected", () => {
  assert.deepEqual(extractBitgetRows({ data: { dataList: null } }), []);
  assert.deepEqual(extractBitgetRows({ data: { dataList: [] } }), []);
  assert.throws(() => extractBitgetRows({ data: {} }), /data.dataList/);
  assert.throws(() => extractBitgetRows({ data: { dataList: {} } }), /not an array/);
});

test("OKX offer details normalize payment, price, and merchant", () => {
  const result = normalizeOffer(
    {
      id: "okx-ad-1",
      price: "4075.5",
      availableAmount: "1200",
      quoteMinAmountPerOrder: "10000",
      quoteMaxAmountPerOrder: "800000",
      completedOrderQuantity: 15,
      completedRate: "0.99",
      merchantId: "okx-merchant-1",
      nickName: "OKX Trader",
      paymentMethods: ["ABA Bank"],
    },
    "okx",
    "buy",
    "KHR",
  );

  assert.ok(result);
  assert.equal(result.merchantId, "okx-merchant-1");
  assert.equal(result.merchantName, "OKX Trader");
  assert.equal(result.minFiat, 10000);
  assert.equal(result.maxFiat, 800000);
  assert.equal(result.tradeCount, 15);
  assert.equal(result.completionRate, 99);
  assert.deepEqual(result.paymentMethods, ["ABA Bank"]);
});

test("Bitget ad shape normalizes ABA method and merchant details", () => {
  const result = normalizeOffer(
    {
      adNo: "bg-ad-1",
      price: "4100.25",
      minAmount: "10000",
      maxAmount: "500000",
      lastAmount: "20",
      paymethodInfo: [{ paymethodId: "123", paymethodName: "ABA Bank" }],
      nickName: "ABA Trader",
      encryptUserId: "bitget-user-1",
      thirtyTunoverNum: 42,
      thirtyCompletionRate: "0.98",
      certifiedMerchant: 1,
    },
    "bitget",
    "buy",
    "KHR",
  );

  assert.ok(result);
  assert.equal(result.merchantId, "bitget-user-1");
  assert.equal(result.merchantName, "ABA Trader");
  assert.equal(result.price, 4100.25);
  assert.equal(result.tradeCount, 42);
  assert.equal(result.completionRate, 98);
  assert.equal(result.verified, true);
  assert.deepEqual(result.paymentMethods, ["ABA Bank"]);
});

test("Bybit result.items ads normalize with ABA payment names", () => {
  const rows = extractBybitRows({
    ret_code: 0,
    result: {
      items: [
        {
          id: "bybit-ad-1",
          price: "4101",
          minAmount: "10000",
          maxAmount: "500000",
          quantity: "250",
          payments: ["19"],
          userInfo: {
            userId: "bybit-user-1",
            nickName: "Bybit Trader",
            recentOrderNum: 120,
            recentExecuteRate: "0.98",
          },
        },
      ],
    },
  });
  const [row] = addBybitPaymentNames(rows, new Map([["19", "ABA Bank"]]));
  const result = row && normalizeOffer(row, "bybit", "buy", "KHR");

  assert.throws(() => extractBybitRows({ result: { items: {} } }), /not an array/);
  assert.ok(result);
  assert.equal(result.merchantId, "bybit-user-1");
  assert.equal(result.merchantName, "Bybit Trader");
  assert.equal(result.price, 4101);
  assert.equal(result.minFiat, 10000);
  assert.equal(result.maxFiat, 500000);
  assert.equal(result.availableUsdt, 250);
  assert.equal(result.tradeCount, 120);
  assert.equal(result.completionRate, 98);
  assert.deepEqual(result.paymentMethods, ["ABA Bank"]);
});
