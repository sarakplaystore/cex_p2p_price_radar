import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_AD_POSITION,
  MAX_AD_POSITION,
  USD_ADMISSIBLE_MAX,
  USD_ADMISSIBLE_MIN,
  bestSideOffer,
  isAdmissiblePrice,
  rankSideOffers,
  selectTopMerchants,
  sideOfferAtPosition,
  type ExchangeQuote,
  type P2POffer,
  type P2PSide,
  type QuotesPayload,
} from "../lib/p2p";
import { extractHistorySample, parseAdPosition, readAdPositionCookie, AD_POSITION_COOKIE } from "../lib/history";
import { resetPriceMoveAlertState, trackPriceMovements } from "../lib/price-alerts";

function offer(overrides: Partial<P2POffer> = {}): P2POffer {
  return {
    id: "ad-1",
    exchange: "okx",
    side: "buy",
    merchantId: null,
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

function quoteWith(buy: P2POffer[], sell: P2POffer[] = []): ExchangeQuote {
  return {
    id: "okx",
    buy: { status: "live", offers: buy },
    sell: { status: sell.length ? "live" : "empty", offers: sell },
  };
}

test("the default tracked position is the second ad", () => {
  assert.equal(DEFAULT_AD_POSITION, 2);
  assert.equal(USD_ADMISSIBLE_MIN, 0.985);
  assert.equal(USD_ADMISSIBLE_MAX, 1.022);
  assert.ok(MAX_AD_POSITION >= 2);
});

test("isAdmissiblePrice bands USD between 0.985 and 1.022 and never bands KHR", () => {
  assert.equal(isAdmissiblePrice(0.984, "USD"), false);
  assert.equal(isAdmissiblePrice(0.985, "USD"), true);
  assert.equal(isAdmissiblePrice(1, "USD"), true);
  assert.equal(isAdmissiblePrice(1.022, "USD"), true);
  assert.equal(isAdmissiblePrice(1.023, "USD"), false);
  assert.equal(isAdmissiblePrice(0, "USD"), false);
  assert.equal(isAdmissiblePrice(Number.NaN, "USD"), false);
  // KHR prices run in the thousands per USDT: no band applies.
  assert.equal(isAdmissiblePrice(4_100, "KHR"), true);
  assert.equal(isAdmissiblePrice(0.5, "KHR"), true);
});

test("rankSideOffers applies the band and ABA filter, orders by price, and keeps one ad per trader", () => {
  const ranked = rankSideOffers(
    [
      offer({ id: "above", price: 1.05, merchantName: "Above" }),
      offer({ id: "cheap-m1", price: 1.0, merchantId: "m1", merchantName: "Trader One" }),
      offer({ id: "cheaper-m1", price: 0.999, merchantId: "m1", merchantName: "Trader One" }),
      offer({ id: "non-aba", price: 1.01, paymentMethods: ["ACLEDA Bank"], merchantName: "Other Bank" }),
      offer({ id: "m2", price: 1.002, merchantId: "m2", merchantName: "Trader Two" }),
    ],
    "buy",
  );
  // 1.05 is out of band, 1.01 is not ABA, and Trader One's second ad is a dup.
  assert.deepEqual(ranked.map((item) => item.id), ["cheaper-m1", "m2"]);

  const sells = rankSideOffers(
    [
      offer({ id: "low", side: "sell", price: 1.0, merchantName: "Low" }),
      offer({ id: "high", side: "sell", price: 1.02, merchantName: "High" }),
      offer({ id: "out", side: "sell", price: 1.03, merchantName: "Out" }),
    ],
    "sell",
  );
  // Sell ranks highest first, minus the out-of-band ad.
  assert.deepEqual(sells.map((item) => item.id), ["high", "low"]);
});

test("sideOfferAtPosition picks the Nth ranked ad and clamps to the live list", () => {
  const quote = quoteWith([
    offer({ id: "one", price: 1.0, merchantId: "m1", merchantName: "One" }),
    offer({ id: "two", price: 1.001, merchantId: "m2", merchantName: "Two" }),
    offer({ id: "three", price: 1.002, merchantId: "m3", merchantName: "Three" }),
  ]);

  assert.equal(sideOfferAtPosition(quote, "buy", 1)?.id, "one");
  assert.equal(sideOfferAtPosition(quote, "buy", 2)?.id, "two");
  assert.equal(sideOfferAtPosition(quote, "buy", 3)?.id, "three");
  // Past the end clamps to the closest live ad; non-positive clamps to the first.
  assert.equal(sideOfferAtPosition(quote, "buy", 9)?.id, "three");
  assert.equal(sideOfferAtPosition(quote, "buy", 0)?.id, "one");
  assert.equal(sideOfferAtPosition(quote, "buy", -4)?.id, "one");
  // Unusable input falls back to the default position (#2).
  assert.equal(sideOfferAtPosition(quote, "buy", Number.NaN)?.id, "two");

  // A dead side or a side with nothing admissible produces no offer.
  const dead: ExchangeQuote = { id: "okx", buy: { status: "error", offers: [] }, sell: { status: "empty", offers: [] } };
  assert.equal(sideOfferAtPosition(dead, "buy", 2), null);
  const onlyBad = quoteWith([offer({ price: 1.5 })]);
  assert.equal(sideOfferAtPosition(onlyBad, "buy", 1), null);
});

test("sideOfferAtPosition's second ad is the second distinct trader, not the same trader twice", () => {
  const quote = quoteWith([
    offer({ id: "m1-best", price: 1.0, merchantId: "m1", merchantName: "Trader One" }),
    offer({ id: "m1-again", price: 1.001, merchantId: "m1", merchantName: "Trader One" }),
    offer({ id: "m2", price: 1.002, merchantId: "m2", merchantName: "Trader Two" }),
  ]);
  assert.equal(sideOfferAtPosition(quote, "buy", 2)?.id, "m2");
});

test("bestSideOffer and selectTopMerchants skip out-of-band USD ads", () => {
  const quote = quoteWith([offer({ id: "sane", price: 1.0 }), offer({ id: "bait", price: 1.1 })]);
  assert.equal(bestSideOffer(quote, "buy")?.id, "sane");

  const allBad = quoteWith([offer({ id: "high", price: 1.1 }), offer({ id: "low", price: 0.9 })]);
  assert.equal(bestSideOffer(allBad, "buy"), null);

  const selected = selectTopMerchants(
    [offer({ id: "high", price: 1.1 }), offer({ id: "sane", price: 1.0 }), offer({ id: "low", price: 0.98 })],
    "buy",
    5,
  );
  assert.deepEqual(selected.map((item) => item.id), ["sane"]);

  // KHR has no band: the cheapest ad still wins.
  const khr = quoteWith([offer({ id: "best", price: 4_000, fiat: "KHR" }), offer({ id: "worse", price: 4_100, fiat: "KHR" })]);
  assert.equal(bestSideOffer(khr, "buy")?.id, "best");
});

test("parseAdPosition clamps usable values and rejects unusable ones", () => {
  assert.equal(parseAdPosition("2"), 2);
  assert.equal(parseAdPosition(5), 5);
  assert.equal(parseAdPosition(" 7 "), 7);
  assert.equal(parseAdPosition("1.9"), 1);
  // Clamped into the selectable range instead of rejected.
  assert.equal(parseAdPosition("0"), 1);
  assert.equal(parseAdPosition(String(MAX_AD_POSITION + 5)), MAX_AD_POSITION);
  assert.equal(parseAdPosition(-3), 1);
  // Unusable input is absent, not a guess.
  assert.equal(parseAdPosition("abc"), null);
  assert.equal(parseAdPosition(""), null);
  assert.equal(parseAdPosition(null), null);
  assert.equal(parseAdPosition(undefined), null);
  assert.equal(parseAdPosition(Number.NaN), null);
});

test("readAdPositionCookie reads the tracked position from a Cookie header", () => {
  assert.equal(readAdPositionCookie(`${AD_POSITION_COOKIE}=5; other=x`), 5);
  assert.equal(readAdPositionCookie(`other=x; ${AD_POSITION_COOKIE}=3`), 3);
  // Absent or unusable falls back to the default (#2), never a crash.
  assert.equal(readAdPositionCookie("other=x"), DEFAULT_AD_POSITION);
  assert.equal(readAdPositionCookie(null), DEFAULT_AD_POSITION);
  assert.equal(readAdPositionCookie(""), DEFAULT_AD_POSITION);
  assert.equal(readAdPositionCookie(`${AD_POSITION_COOKIE}=junk`), DEFAULT_AD_POSITION);
  // A hand-written oversized value clamps to the selectable maximum.
  assert.equal(readAdPositionCookie(`${AD_POSITION_COOKIE}=999`), MAX_AD_POSITION);
});

test("extractHistorySample ignores out-of-band USD ads on both sides", () => {
  const payload: QuotesPayload = {
    asset: "USDT",
    fiat: "USD",
    paymentMethod: "ABA Bank",
    updatedAt: new Date(0).toISOString(),
    refreshAfterSeconds: 30,
    exchanges: [
      {
        id: "okx",
        buy: { status: "live", offers: [offer({ id: "bait", price: 1.2 })] },
        sell: { status: "live", offers: [offer({ id: "sane-sell", side: "sell", price: 1.001 })] },
      },
    ],
  };
  const sample = extractHistorySample(payload, 1_000);
  assert.ok(sample);
  assert.equal(sample.buy.okx, undefined);
  assert.equal(sample.sell.okx, 1.001);
});

test("trackPriceMovements follows the selected ad and keeps a baseline per position", (t) => {
  resetPriceMoveAlertState();
  t.after(resetPriceMoveAlertState);

  // Buy ranks cheapest first, so #1 is the lowest price and #2 the next one.
  const buyers = (cheapest: number, second: number) =>
    quoteWith([
      offer({ id: "cheapest", price: cheapest, merchantId: "m1", merchantName: "Cheapest" }),
      offer({ id: "second", price: second, merchantId: "m2", merchantName: "Second" }),
    ]);

  // Default (#2): the baseline is the second-cheapest ad's price, not the best's.
  assert.deepEqual(trackPriceMovements([buyers(1.0, 1.001)], "USD"), []);
  const [move] = trackPriceMovements([buyers(1.0, 1.002)], "USD");
  assert.ok(move);
  assert.equal(move.previousPrice, 1.001);
  assert.equal(move.price, 1.002);
  assert.equal(move.merchant, "Second");

  // Switching to #1 starts its own baseline instead of reusing #2's, even
  // though the second ad's price is mid-move.
  const fresh = trackPriceMovements([buyers(1.0, 1.002)], "USD", { adPosition: 1 });
  assert.deepEqual(fresh, []);
  const [bestMove] = trackPriceMovements([buyers(0.999, 1.002)], "USD", { adPosition: 1 });
  assert.ok(bestMove);
  assert.equal(bestMove.previousPrice, 1.0);
  assert.equal(bestMove.price, 0.999);
  assert.equal(bestMove.merchant, "Cheapest");
});
