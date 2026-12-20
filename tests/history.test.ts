import assert from "node:assert/strict";
import test from "node:test";
import {
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_SAMPLES,
  HISTORY_MIN_GAP_MS,
  HISTORY_MID_BUCKET_MS,
  HISTORY_MID_TIER_MS,
  HISTORY_OLD_BUCKET_MS,
  appendSample,
  buildHistoryExport,
  compressSamples,
  computeStats,
  downsample,
  extractHistorySample,
  filterRange,
  parseHistory,
  rangeStart,
  seriesPoints,
  withLastPointOverride,
  type HistorySample,
} from "../lib/history";
import type { ExchangeQuote, QuotesPayload } from "../lib/p2p";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

function offer(price: number, merchant = `m-${price}`) {
  return {
    id: `ad-${price}`,
    exchange: "binance" as const,
    side: "buy" as const,
    merchantId: null,
    merchantName: merchant,
    price,
    fiat: "USD" as const,
    paymentMethods: ["ABA Bank"],
    minFiat: null,
    maxFiat: null,
    availableUsdt: null,
    tradeCount: null,
    completionRate: null,
    verified: true,
  };
}

function exchangeQuote(overrides: Partial<ExchangeQuote> & { id: ExchangeQuote["id"] }): ExchangeQuote {
  return {
    buy: { status: "live", offers: [] },
    sell: { status: "live", offers: [] },
    arbitrage: null,
    ...overrides,
  };
}

function payload(fiat: "USD" | "KHR", exchanges: ExchangeQuote[]): QuotesPayload {
  return {
    asset: "USDT",
    fiat,
    paymentMethod: "ABA Bank",
    updatedAt: new Date(NOW).toISOString(),
    refreshAfterSeconds: 30,
    exchanges,
  };
}

function sample(overrides: Partial<HistorySample> & { t: number }): HistorySample {
  return { fiat: "USD", buy: {}, sell: {}, ...overrides };
}

test("extractHistorySample records the selected ad — second by default, best on request", () => {
  const data = payload("USD", [
    exchangeQuote({
      id: "binance",
      buy: { status: "live", offers: [offer(1.004), offer(1.001), offer(1.009)] },
      sell: { status: "live", offers: [{ ...offer(1.012), side: "sell" }, { ...offer(1.02), side: "sell" }] },
    }),
    exchangeQuote({
      id: "okx",
      buy: { status: "empty", offers: [] },
      sell: { status: "error", offers: [offer(1.03)] },
    }),
  ]);

  const extracted = extractHistorySample(data, NOW);
  assert.ok(extracted);
  assert.equal(extracted.t, NOW);
  assert.equal(extracted.fiat, "USD");
  // Default position 2: the second-cheapest buy and second-highest sell.
  assert.equal(extracted.buy.binance, 1.004);
  // Only live sides with offers count: OKX buy is empty, its sell is an error row.
  assert.equal(extracted.buy.okx, undefined);
  assert.equal(extracted.sell.binance, 1.012);
  assert.equal(extracted.sell.okx, undefined);

  // Position 1 restores the cheapest buy / highest sell.
  const best = extractHistorySample(data, NOW, 1);
  assert.equal(best?.buy.binance, 1.001);
  assert.equal(best?.sell.binance, 1.02);

  // A position beyond the live list clamps to the closest available ad.
  const far = extractHistorySample(data, NOW, 9);
  assert.equal(far?.buy.binance, 1.009);
  assert.equal(far?.sell.binance, 1.012);
});

test("extractHistorySample returns null when no side produced an offer", () => {
  const data = payload("KHR", [exchangeQuote({ id: "bybit", buy: { status: "error", offers: [] }, sell: { status: "empty", offers: [] } })]);
  assert.equal(extractHistorySample(data, NOW), null);
});

test("appendSample enforces the per-fiat minimum gap but records the other fiat", () => {
  const first = sample({ t: NOW, buy: { binance: 1.001 } });
  const store = appendSample({ version: 1, samples: [first] }, first, NOW);

  const tooSoon = sample({ t: NOW + HISTORY_MIN_GAP_MS - 1, buy: { binance: 1.002 } });
  const skipped = appendSample(store, tooSoon, NOW + HISTORY_MIN_GAP_MS - 1);
  assert.equal(skipped.samples.length, 1, "same fiat inside the gap is dropped");
  assert.equal(skipped.samples[0].buy.binance, 1.001);

  const otherFiat = sample({ t: NOW + 1_000, fiat: "KHR", buy: { binance: 4_105 } });
  const recorded = appendSample(store, otherFiat, NOW + 1_000);
  assert.equal(recorded.samples.length, 2, "the other fiat market is never gapped");
});

test("appendSample drops samples past the retention window", () => {
  const stale = sample({ t: NOW - HISTORY_MAX_AGE_MS - 60_000, buy: { binance: 1.001 } });
  const fresh = sample({ t: NOW - 60_000, buy: { binance: 1.002 } });
  const store = appendSample({ version: 1, samples: [stale, fresh] }, sample({ t: NOW, buy: { binance: 1.003 } }), NOW);
  assert.deepEqual(
    store.samples.map((entry) => entry.t),
    [NOW - 60_000, NOW],
  );
});

test("compressSamples merges rows older than a day into 5-minute buckets", () => {
  const base = NOW - HISTORY_MID_TIER_MS + 60_000; // ~7 days old: mid tier
  const bucketStart = Math.floor(base / HISTORY_MID_BUCKET_MS) * HISTORY_MID_BUCKET_MS;
  const samples = [
    sample({ t: bucketStart, buy: { binance: 1.000 } }),
    sample({ t: bucketStart + 60_000, buy: { binance: 1.004 } }),
    sample({ t: NOW - 60_000, buy: { binance: 1.010 } }), // full tier: untouched
  ];
  const compressed = compressSamples(samples, NOW);
  assert.equal(compressed.length, 2);
  const merged = compressed.find((entry) => entry.t === bucketStart);
  assert.ok(merged);
  assert.equal(merged.buy.binance, 1.002);
  assert.equal(merged.n, 2);
  assert.ok(compressed.some((entry) => entry.t === NOW - 60_000 && entry.n === undefined));
});

test("compressSamples moves old rows into 30-minute buckets weighted by their counts", () => {
  const old = NOW - HISTORY_MID_TIER_MS - 24 * 60 * 60 * 1000; // > 7 days: old tier
  const bucketStart = Math.floor(old / HISTORY_OLD_BUCKET_MS) * HISTORY_OLD_BUCKET_MS;
  const fiveMinuteMerged = sample({ t: bucketStart, buy: { binance: 1.000 }, n: 5 });
  const fiveMinuteMergedOther = sample({ t: bucketStart + HISTORY_MID_BUCKET_MS, buy: { binance: 1.010 }, n: 5 });
  const fresh = sample({ t: bucketStart + 2 * HISTORY_MID_BUCKET_MS, buy: { binance: 1.020 } });

  const compressed = compressSamples([fiveMinuteMerged, fiveMinuteMergedOther, fresh], NOW);
  assert.equal(compressed.length, 1);
  const merged = compressed[0];
  assert.equal(merged.t, bucketStart);
  // (1.000*5 + 1.010*5 + 1.020*1) / 11 — counts weight the average.
  assert.ok(Math.abs((merged.buy.binance ?? 0) - (5 + 5.05 + 1.02) / 11) < 1e-12);
  assert.equal(merged.n, 11);
});

test("compressSamples is idempotent for already-bucketed rows", () => {
  const old = NOW - HISTORY_MID_TIER_MS - 24 * 60 * 60 * 1000;
  const bucketStart = Math.floor(old / HISTORY_OLD_BUCKET_MS) * HISTORY_OLD_BUCKET_MS;
  const rows = [sample({ t: bucketStart, buy: { binance: 1.000 }, n: 11 })];
  const once = compressSamples(rows, NOW);
  const twice = compressSamples(once, NOW);
  assert.deepEqual(twice, once);
});

test("parseHistory survives garbage and validates rows", () => {
  assert.equal(parseHistory(null).samples.length, 0);
  assert.equal(parseHistory("not json").samples.length, 0);
  assert.equal(parseHistory('{"samples": "nope"}').samples.length, 0);

  const raw = JSON.stringify({
    version: 1,
    samples: [
      { t: NOW - 1_000, fiat: "USD", buy: { binance: 1.001 }, sell: {} },
      { t: NOW - 500, fiat: "USD", buy: { doge: 1.002 }, sell: { binance: 1.004 } }, // unknown exchange stripped
      { t: NOW - 300, fiat: "EUR", buy: { binance: 1.003 } }, // unknown fiat dropped
      { t: NOW - 200, fiat: "USD", buy: {}, sell: {} }, // empty row dropped
      { t: NOW - HISTORY_MAX_AGE_MS - 1, fiat: "USD", buy: { binance: 1.009 } }, // stale dropped
      "junk",
      { t: NOW - 100, fiat: "KHR", buy: { okx: 4_105 } },
    ],
  });
  const store = parseHistory(raw, NOW);
  assert.deepEqual(
    store.samples.map((entry) => [entry.t, entry.fiat]),
    [
      [NOW - 1_000, "USD"],
      [NOW - 500, "USD"],
      [NOW - 100, "KHR"],
    ],
  );
  assert.equal("doge" in store.samples[1].buy, false);
  assert.equal(store.samples[1].buy.binance, undefined);
  assert.equal(store.samples[1].sell.binance, 1.004);
});

test("parseHistory caps the store at the sample limit", () => {
  const samples = Array.from({ length: HISTORY_MAX_SAMPLES + 10 }, (_, index) => ({
    t: NOW - (HISTORY_MAX_SAMPLES + 10 - index) * 30_000,
    fiat: "USD" as const,
    buy: { binance: 1 + index / 1e6 },
    sell: {},
  }));
  const store = parseHistory(JSON.stringify({ version: 1, samples }), NOW);
  assert.equal(store.samples.length, HISTORY_MAX_SAMPLES);
  assert.equal(store.samples[store.samples.length - 1].t, NOW - 30_000);
});

test("seriesPoints picks the market best and follows one exchange on request", () => {
  const samples: HistorySample[] = [
    sample({ t: NOW - 60_000, buy: { binance: 1.005, okx: 1.002 }, sell: { binance: 1.012, okx: 1.015 } }),
    sample({ t: NOW - 30_000, buy: { bybit: 1.001 }, sell: { bybit: 1.009 } }),
  ];

  const bestBuy = seriesPoints(samples, "buy", "best");
  assert.deepEqual(bestBuy, [
    { t: NOW - 60_000, v: 1.002 },
    { t: NOW - 30_000, v: 1.001 },
  ]);

  const bestSell = seriesPoints(samples, "sell", "best");
  assert.deepEqual(
    bestSell.map((point) => point.v),
    [1.015, 1.009],
  );

  const binanceBuy = seriesPoints(samples, "buy", "binance");
  assert.deepEqual(binanceBuy, [{ t: NOW - 60_000, v: 1.005 }]);
});

test("computeStats reports high, low, average, change, and deviation", () => {
  const points = [
    { t: NOW - 90_000, v: 1.000 },
    { t: NOW - 60_000, v: 1.004 },
    { t: NOW - 30_000, v: 1.002 },
    { t: NOW, v: 1.006 },
  ];
  const stats = computeStats(points);
  assert.ok(stats);
  assert.equal(stats.count, 4);
  assert.equal(stats.first, 1.000);
  assert.equal(stats.last, 1.006);
  assert.equal(stats.high, 1.006);
  assert.equal(stats.low, 1.000);
  assert.ok(Math.abs(stats.avg - 1.003) < 1e-12);
  assert.ok(Math.abs(stats.change - 0.006) < 1e-12);
  assert.ok(Math.abs((stats.changePercent ?? 0) - 0.6) < 1e-9);
  assert.equal(stats.startTime, NOW - 90_000);
  assert.equal(stats.endTime, NOW);
  // Population deviation of [1, 1.004, 1.002, 1.006] around 1.003.
  assert.ok(Math.abs(stats.stdDev - Math.sqrt(((0.003 ** 2 + 0.001 ** 2 + 0.001 ** 2 + 0.003 ** 2) / 4))) < 1e-12);
  assert.equal(computeStats([]), null);
});

test("downsample preserves endpoints and price extremes without exceeding its budget", () => {
  const points = Array.from({ length: 500 }, (_, index) => ({ t: NOW - (500 - index) * 30_000, v: 1 + index / 1000 }));
  points[77] = { ...points[77]!, v: 0.9 };
  points[344] = { ...points[344]!, v: 1.6 };

  const drawn = downsample(points, 100);
  assert.ok(drawn.length <= 100);
  assert.ok(drawn.length >= 2);
  assert.deepEqual(drawn[0], points[0], "the first point stays exact");
  assert.deepEqual(drawn[drawn.length - 1], points[points.length - 1], "the latest point stays exact");
  assert.ok(drawn.some((point) => point.t === points[77]!.t && point.v === 0.9), "a brief low is retained");
  assert.ok(drawn.some((point) => point.t === points[344]!.t && point.v === 1.6), "a brief high is retained");
  assert.deepEqual(drawn.map((point) => point.t), [...drawn.map((point) => point.t)].sort((a, b) => a - b));

  const small = downsample(points.slice(0, 50), 100);
  assert.equal(small.length, 50, "already-small lines pass through untouched");
  assert.deepEqual(downsample(points, 1), [points[points.length - 1]], "a one-point budget keeps the latest value");
});

test("withLastPointOverride replaces only the current price and never mutates the input", () => {
  const points = [{ t: 1, v: 1.001 }, { t: 2, v: 1.002 }, { t: 3, v: 1.003 }];
  const patched = withLastPointOverride(points, 1.005);

  assert.deepEqual(patched, [{ t: 1, v: 1.001 }, { t: 2, v: 1.002 }, { t: 3, v: 1.005 }]);
  assert.deepEqual(points, [{ t: 1, v: 1.001 }, { t: 2, v: 1.002 }, { t: 3, v: 1.003 }], "original stays untouched");

  // Unusable values and empty lines fall through as unchanged copies.
  assert.deepEqual(withLastPointOverride(points, Number.NaN), points);
  assert.deepEqual(withLastPointOverride(points, -1), points);
  assert.deepEqual(withLastPointOverride([], 1.005), []);
  // Stats recomputed over the patched line see the corrected current price.
  const stats = computeStats(patched);
  assert.equal(stats?.last, 1.005);
  assert.equal(stats?.high, 1.005);
});

test("rangeStart maps each range to a window and All to everything", () => {
  const hour = 60 * 60 * 1000;
  assert.equal(rangeStart("24h", NOW), NOW - 24 * hour);
  assert.equal(rangeStart("1W", NOW), NOW - 7 * 24 * hour);
  assert.equal(rangeStart("1M", NOW), NOW - 30 * 24 * hour);
  assert.equal(rangeStart("1Y", NOW), NOW - 365 * 24 * hour);
  assert.equal(rangeStart("All", NOW), null);
});

test("filterRange keeps only samples inside the window", () => {
  const samples = [
    sample({ t: NOW - 10 * 60 * 60 * 1000 }),
    sample({ t: NOW - 60 * 60 * 1000 }),
    sample({ t: NOW - 60_000 }),
  ];
  assert.equal(filterRange(samples, null).length, 3);
  const windowed = filterRange(samples, NOW - 2 * 60 * 60 * 1000);
  assert.deepEqual(
    windowed.map((entry) => entry.t),
    [NOW - 60 * 60 * 1000, NOW - 60_000],
  );
});

test("buildHistoryExport produces a JSON-ready snapshot with ISO times", () => {
  const points = [
    { t: NOW - 60_000, v: 1.001 },
    { t: NOW, v: 1.002 },
  ];
  const exported = buildHistoryExport({
    fiat: "USD",
    range: "24h",
    recordedSamples: 42,
    exportedAt: NOW,
    series: [{ key: "best", side: "buy", label: "Market best", stats: computeStats(points), points }],
  });
  assert.equal(exported.fiat, "USD");
  assert.equal(exported.range, "24h");
  assert.equal(exported.recordedSamples, 42);
  assert.equal(exported.exportedAt, new Date(NOW).toISOString());
  const series = exported.series as Array<{ stats: { start: string; end: string } | null; points: Array<{ t: string; price: number }> }>;
  assert.equal(series.length, 1);
  assert.equal(series[0].stats?.start, new Date(NOW - 60_000).toISOString());
  assert.deepEqual(series[0].points[1], { t: new Date(NOW).toISOString(), price: 1.002 });
  // The whole export must survive a JSON round-trip for later analysis.
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(exported)));
});
