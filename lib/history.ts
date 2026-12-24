import { EXCHANGES, DEFAULT_AD_POSITION, MAX_AD_POSITION, sideOfferAtPosition, type ExchangeId, type FiatCurrency, type QuotesPayload } from "./p2p";

/** localStorage key holding the recorded P2P price history. */
export const HISTORY_STORAGE_KEY = "p2p_radar_history";
export const HISTORY_VERSION = 1;
/** Upper bound on stored samples, so months of recording fit in the browser quota. */
export const HISTORY_MAX_SAMPLES = 12_000;
/** Samples older than this are dropped on every write. */
export const HISTORY_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
/**
 * Per fiat: no two samples closer together than this, however often the page
 * re-renders. Sits under the 7-second dashboard refresh so normal jitter can
 * never push a scheduled sample outside the gap and lose it.
 */
export const HISTORY_MIN_GAP_MS = 5_000;
/**
 * Full-resolution window: everything newer is stored sample by sample.
 * Six hours — at the 7-second cadence a full day of exact rows would exceed
 * the 12,000-sample cap on its own and push older history out.
 */
export const HISTORY_FULL_TIER_MS = 6 * 60 * 60 * 1000;
/** Between 6 hours and 7 days old, samples merge into 5-minute buckets. */
export const HISTORY_MID_TIER_MS = 7 * 24 * 60 * 60 * 1000;
export const HISTORY_MID_BUCKET_MS = 5 * 60 * 1000;
/** Beyond 7 days, 30-minute buckets keep two months of history in a few thousand rows. */
export const HISTORY_OLD_BUCKET_MS = 30 * 60 * 1000;

export type HistorySide = "buy" | "sell";
/** A chart line: the market-best price across exchanges, or one exchange's own best ad. */
export type HistorySeriesKey = "best" | ExchangeId;

export interface HistorySample {
  /** Epoch milliseconds of the refresh that produced the sample. */
  t: number;
  fiat: FiatCurrency;
  /** Best (cheapest) buy price per exchange; absent when that side was unavailable. */
  buy: Partial<Record<ExchangeId, number>>;
  /** Best (highest) sell price per exchange; absent when that side was unavailable. */
  sell: Partial<Record<ExchangeId, number>>;
  /** How many raw refreshes this row averages; absent (= 1) for fresh samples. */
  n?: number;
}

export interface HistoryStore {
  version: number;
  samples: HistorySample[];
}

export interface HistoryPoint {
  t: number;
  v: number;
}

export interface HistoryStats {
  count: number;
  first: number;
  last: number;
  high: number;
  low: number;
  avg: number;
  change: number;
  /** Percent change from first to last; null when the first price is zero. */
  changePercent: number | null;
  /** Population standard deviation of the values in the range. */
  stdDev: number;
  startTime: number;
  endTime: number;
}

const EMPTY_STORE: HistoryStore = { version: HISTORY_VERSION, samples: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiat(value: unknown): value is FiatCurrency {
  return value === "USD" || value === "KHR";
}

function isPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

const EXCHANGE_IDS: readonly ExchangeId[] = EXCHANGES.map((exchange) => exchange.id);

/**
 * One history row from a quotes payload: the selected ad per exchange on
 * each side — ad #2 by default (the dashboard's second card), clamped to
 * the closest live ad when fewer are available.
 */
export function extractHistorySample(
  payload: QuotesPayload,
  at = Date.now(),
  adPosition: number = DEFAULT_AD_POSITION,
): HistorySample | null {
  const buy: Partial<Record<ExchangeId, number>> = {};
  const sell: Partial<Record<ExchangeId, number>> = {};
  for (const quote of payload.exchanges) {
    const buyOffer = sideOfferAtPosition(quote, "buy", adPosition);
    if (buyOffer) buy[quote.id] = buyOffer.price;
    const sellOffer = sideOfferAtPosition(quote, "sell", adPosition);
    if (sellOffer) sell[quote.id] = sellOffer.price;
  }
  if (Object.keys(buy).length === 0 && Object.keys(sell).length === 0) return null;
  return { t: at, fiat: payload.fiat, buy, sell };
}

function sampleWeight(sample: HistorySample): number {
  return typeof sample.n === "number" && Number.isFinite(sample.n) && sample.n >= 1 ? sample.n : 1;
}

/** Weighted average of two rows for the same fiat and time bucket. */
function mergePair(a: HistorySample, b: HistorySample, t: number): HistorySample {
  const weightA = sampleWeight(a);
  const weightB = sampleWeight(b);
  const blend = (side: HistorySide): Partial<Record<ExchangeId, number>> => {
    const out: Partial<Record<ExchangeId, number>> = {};
    const pricesA = a[side];
    const pricesB = b[side];
    for (const id of EXCHANGE_IDS) {
      const priceA = pricesA[id];
      const priceB = pricesB[id];
      const weight = (priceA !== undefined ? weightA : 0) + (priceB !== undefined ? weightB : 0);
      if (weight === 0) continue;
      out[id] = ((priceA ?? 0) * weightA + (priceB ?? 0) * weightB) / weight;
    }
    return out;
  };
  return { t, fiat: a.fiat, buy: blend("buy"), sell: blend("sell"), n: weightA + weightB };
}

/**
 * Age-tiered retention: recent samples stay exact, older ones merge into
 * fixed time buckets (weighted by how many refreshes they already average),
 * so the store can hold months of history without growing without bound.
 * Bucket starts are epoch-aligned, so re-running this is idempotent.
 */
export function compressSamples(samples: readonly HistorySample[], now = Date.now()): HistorySample[] {
  const kept: HistorySample[] = [];
  const groups = new Map<string, HistorySample>();
  for (const sample of samples) {
    const age = now - sample.t;
    if (age <= HISTORY_FULL_TIER_MS) {
      kept.push(sample);
      continue;
    }
    const bucketMs = age <= HISTORY_MID_TIER_MS ? HISTORY_MID_BUCKET_MS : HISTORY_OLD_BUCKET_MS;
    const start = Math.floor(sample.t / bucketMs) * bucketMs;
    const key = `${sample.fiat}:${start}`;
    const existing = groups.get(key);
    groups.set(key, existing ? mergePair(existing, sample, start) : { ...sample, t: start });
  }
  const merged = [...kept, ...groups.values()];
  merged.sort((left, right) => left.t - right.t);
  return merged;
}

function pruneByAge(samples: readonly HistorySample[], now: number): HistorySample[] {
  return samples.filter((sample) => now - sample.t <= HISTORY_MAX_AGE_MS);
}

/**
 * Append one sample: drops rows past the retention window, enforces the
 * per-fiat minimum gap (so a re-render cannot duplicate a sample), merges
 * aged rows into buckets, and caps the store.
 */
export function appendSample(store: HistoryStore, sample: HistorySample, now = Date.now()): HistoryStore {
  const pruned = pruneByAge(store.samples, now);
  let lastSameFiat: HistorySample | null = null;
  for (let index = pruned.length - 1; index >= 0; index -= 1) {
    if (pruned[index].fiat === sample.fiat) {
      lastSameFiat = pruned[index];
      break;
    }
  }
  if (lastSameFiat && sample.t - lastSameFiat.t < HISTORY_MIN_GAP_MS) {
    return pruned.length === store.samples.length ? store : { ...store, samples: pruned };
  }
  let samples = compressSamples([...pruned, sample], now);
  if (samples.length > HISTORY_MAX_SAMPLES) {
    samples = samples.slice(samples.length - HISTORY_MAX_SAMPLES);
  }
  return { ...store, samples };
}

function normalizeSide(value: unknown): Partial<Record<ExchangeId, number>> {
  const out: Partial<Record<ExchangeId, number>> = {};
  if (!isRecord(value)) return out;
  for (const id of EXCHANGE_IDS) {
    const price = value[id];
    if (isPrice(price)) out[id] = price;
  }
  return out;
}

function normalizeSample(value: unknown): HistorySample | null {
  if (!isRecord(value)) return null;
  if (typeof value.t !== "number" || !Number.isFinite(value.t) || !isFiat(value.fiat)) return null;
  const buy = normalizeSide(value.buy);
  const sell = normalizeSide(value.sell);
  if (Object.keys(buy).length === 0 && Object.keys(sell).length === 0) return null;
  const sample: HistorySample = { t: value.t, fiat: value.fiat, buy, sell };
  if (typeof value.n === "number" && Number.isFinite(value.n) && value.n > 1) {
    sample.n = Math.round(value.n);
  }
  return sample;
}

/**
 * Validate raw sample rows from any source — localStorage, the history API,
 * or a database — dropping junk, sorting by time, enforcing the retention
 * window, and capping the store. Unknown exchanges are stripped.
 */
export function sanitizeHistorySamples(entries: readonly unknown[], now = Date.now()): HistorySample[] {
  const samples: HistorySample[] = [];
  for (const entry of entries) {
    const sample = normalizeSample(entry);
    if (sample && now - sample.t <= HISTORY_MAX_AGE_MS) samples.push(sample);
  }
  samples.sort((left, right) => left.t - right.t);
  if (samples.length > HISTORY_MAX_SAMPLES) {
    return samples.slice(samples.length - HISTORY_MAX_SAMPLES);
  }
  return samples;
}

/**
 * Parse a stored history blob: invalid JSON or an unknown shape yields an
 * empty store rather than throwing, rows are sorted by time, stale rows are
 * dropped, and unknown exchanges are stripped.
 */
export function parseHistory(raw: string | null | undefined, now = Date.now()): HistoryStore {
  if (!raw) return { ...EMPTY_STORE, samples: [] };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ...EMPTY_STORE, samples: [] };
  }
  if (!isRecord(data) || !Array.isArray(data.samples)) return { ...EMPTY_STORE, samples: [] };
  return { version: HISTORY_VERSION, samples: sanitizeHistorySamples(data.samples, now) };
}

function browserStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    // Storage can be disabled (private mode, blocked cookies): history then
    // lives for the session only and the chart falls back to what it has.
    return null;
  }
}

export function loadHistory(): HistoryStore {
  const storage = browserStorage();
  if (!storage) return { version: HISTORY_VERSION, samples: [] };
  try {
    return parseHistory(storage.getItem(HISTORY_STORAGE_KEY));
  } catch {
    return { version: HISTORY_VERSION, samples: [] };
  }
}

/** Persist the store; on quota pressure it retries once with the older half. */
export function saveHistory(store: HistoryStore): boolean {
  const storage = browserStorage();
  if (!storage) return false;
  const write = (value: HistoryStore) => storage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(value));
  try {
    write(store);
    return true;
  } catch {
    try {
      write({ ...store, samples: store.samples.slice(Math.floor(store.samples.length / 2)) });
      return true;
    } catch {
      return false;
    }
  }
}

export function clearStoredHistory(): void {
  const storage = browserStorage();
  if (!storage) return;
  try {
    storage.removeItem(HISTORY_STORAGE_KEY);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/**
 * Record what the dashboard is showing into this browser's history. Any
 * storage failure is swallowed: recording must never break a refresh.
 * Without an explicit position the saved selection is used, so the browser
 * copy and the database copy always record the same ad.
 */
export function recordHistorySample(payload: QuotesPayload, now = Date.now(), adPosition?: number): HistoryStore | null {
  try {
    const sample = extractHistorySample(payload, now, adPosition ?? loadHistoryAdPosition());
    if (!sample) return null;
    const store = appendSample(loadHistory(), sample, now);
    saveHistory(store);
    return store;
  } catch {
    return null;
  }
}

// ---- Which ad the tracking follows -----------------------------------------

/** localStorage key for the selected ad position (1-based). */
export const HISTORY_AD_POSITION_KEY = "p2p_radar_history_ad";
/**
 * The same number as a cookie, so the server-side routes (/api/quotes,
 * /api/alerts/check) can read it — they cannot see localStorage. Mirrors the
 * merchant blocklist cookie pattern; written by the page, never HttpOnly.
 */
export const AD_POSITION_COOKIE = "p2p_ad_position";
/** Key the database stores the position under ({@link HISTORY_AD_POSITION_PREF}). */
export const HISTORY_AD_POSITION_PREF = "adPosition";

/**
 * Turn a stored candidate (string or number) into a usable position: finite
 * values clamp into 1..MAX_AD_POSITION; anything else is absent/unusable.
 */
export function parseAdPosition(raw: unknown): number | null {
  let n: number;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string" && raw.trim() !== "") n = Number(raw.trim());
  else return null;
  if (!Number.isFinite(n)) return null;
  return Math.min(Math.max(Math.trunc(n), 1), MAX_AD_POSITION);
}

/** The position saved in this browser; the default when absent or unusable. */
export function loadHistoryAdPosition(): number {
  const storage = browserStorage();
  if (!storage) return DEFAULT_AD_POSITION;
  try {
    return parseAdPosition(storage.getItem(HISTORY_AD_POSITION_KEY)) ?? DEFAULT_AD_POSITION;
  } catch {
    return DEFAULT_AD_POSITION;
  }
}

/**
 * Persist the position for this browser and mirror it into the server cookie.
 * Returns the clamped value that was saved.
 */
export function saveHistoryAdPosition(position: unknown): number {
  const parsed = parseAdPosition(position) ?? DEFAULT_AD_POSITION;
  const storage = browserStorage();
  if (storage) {
    try {
      storage.setItem(HISTORY_AD_POSITION_KEY, String(parsed));
    } catch {
      // Storage unavailable: the cookie and the in-memory value still apply.
    }
  }
  try {
    if (typeof document !== "undefined") {
      document.cookie = `${AD_POSITION_COOKIE}=${parsed}; path=/; max-age=31536000; samesite=lax`;
    }
  } catch {
    // No document (SSR): localStorage already carries the value.
  }
  return parsed;
}

/** The position a `Cookie:` request header carries; the default when absent. */
export function readAdPositionCookie(cookieHeader: string | null | undefined): number {
  if (!cookieHeader) return DEFAULT_AD_POSITION;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== AD_POSITION_COOKIE) continue;
    return parseAdPosition(part.slice(separator + 1).trim()) ?? DEFAULT_AD_POSITION;
  }
  return DEFAULT_AD_POSITION;
}

export const HISTORY_RANGES = ["24h", "1W", "1M", "1Y", "All"] as const;
export type HistoryRange = (typeof HISTORY_RANGES)[number];

/** Start of a range in epoch ms; null means "everything recorded". */
export function rangeStart(range: HistoryRange, now = Date.now()): number | null {
  const hour = 60 * 60 * 1000;
  switch (range) {
    case "24h":
      return now - 24 * hour;
    case "1W":
      return now - 7 * 24 * hour;
    case "1M":
      return now - 30 * 24 * hour;
    case "1Y":
      return now - 365 * 24 * hour;
    default:
      return null;
  }
}

export function filterRange(samples: readonly HistorySample[], start: number | null): HistorySample[] {
  return start === null ? [...samples] : samples.filter((sample) => sample.t >= start);
}

/**
 * One chart line: for "best", the cheapest buy (or highest sell) ad across
 * every exchange that reported one; otherwise that exchange's own best ad.
 */
export function seriesPoints(
  samples: readonly HistorySample[],
  side: HistorySide,
  key: HistorySeriesKey,
): HistoryPoint[] {
  const points: HistoryPoint[] = [];
  for (const sample of samples) {
    const prices = side === "buy" ? sample.buy : sample.sell;
    let value: number | undefined;
    if (key === "best") {
      for (const id of EXCHANGE_IDS) {
        const price = prices[id];
        if (price === undefined) continue;
        if (value === undefined || (side === "buy" ? price < value : price > value)) value = price;
      }
    } else {
      value = prices[key];
    }
    if (value !== undefined) points.push({ t: sample.t, v: value });
  }
  return points;
}

export function computeStats(points: readonly HistoryPoint[]): HistoryStats | null {
  if (points.length === 0) return null;
  let high = points[0].v;
  let low = points[0].v;
  let sum = 0;
  let sumSquares = 0;
  for (const point of points) {
    if (point.v > high) high = point.v;
    if (point.v < low) low = point.v;
    sum += point.v;
    sumSquares += point.v * point.v;
  }
  const count = points.length;
  const first = points[0].v;
  const last = points[count - 1].v;
  const avg = sum / count;
  const variance = Math.max(0, sumSquares / count - avg * avg);
  return {
    count,
    first,
    last,
    high,
    low,
    avg,
    change: last - first,
    changePercent: first !== 0 ? ((last - first) / first) * 100 : null,
    stdDev: Math.sqrt(variance),
    startTime: points[0].t,
    endTime: points[count - 1].t,
  };
}

/**
 * Copy of a line with its final (current) price replaced by a manual
 * override value — the chart's "correct this number" input. Display only:
 * the caller's original points (and the recorded history behind them) are
 * never mutated. An unusable value or an empty line returns an unchanged
 * copy.
 */
export function withLastPointOverride(points: readonly HistoryPoint[], value: number): HistoryPoint[] {
  const copy = [...points];
  if (copy.length === 0 || !Number.isFinite(value) || value <= 0) return copy;
  copy[copy.length - 1] = { ...copy[copy.length - 1]!, v: value };
  return copy;
}

/**
 * Strict parser for the chart's manual price override. Only a plain positive
 * decimal is accepted — no sign, commas, exponents, hex, or words — so a
 * typed draft can never smuggle an unusable value into the confirm step.
 * Returns the numeric value, or null when the draft cannot be applied.
 */
export function parsePriceOverride(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "" || text.length > 24) return null;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** A pending override the user has typed but not yet confirmed. */
export interface PriceOverrideRequest<Key extends string = string> {
  key: Key;
  fiat: FiatCurrency;
  raw: string;
}

/**
 * The override that is actually in force for the current fiat market: the
 * confirmed value when it names this fiat and parses strictly, otherwise
 * nothing. A draft that was never confirmed never reaches this point.
 */
export function activePriceOverride<Key extends string>(
  override: PriceOverrideRequest<Key> | null,
  fiat: FiatCurrency,
): { key: Key; value: number } | null {
  if (override === null || override.fiat !== fiat) return null;
  const value = parsePriceOverride(override.raw);
  return value === null ? null : { key: override.key, value };
}

/**
 * Strict confirm rule: a pending change may be confirmed only while it still
 * names the line and fiat the user is looking at and its value still parses.
 * Switching the line, side, or fiat market — or editing the value into an
 * unusable one — makes the pending prompt unconfirmable.
 */
export function canConfirmPriceOverride<Key extends string>(
  pending: PriceOverrideRequest<Key> | null,
  current: { key: Key; fiat: FiatCurrency } | null,
): boolean {
  if (pending === null || current === null) return false;
  if (pending.key !== current.key || pending.fiat !== current.fiat) return false;
  return parsePriceOverride(pending.raw) !== null;
}

/**
 * Reduce a line to at most `maxPoints` rows for rendering without smoothing
 * away brief price spikes. Each interior time bucket keeps its minimum and
 * maximum in chronological order; the first and latest points stay exact.
 */
export function downsample(points: readonly HistoryPoint[], maxPoints: number): HistoryPoint[] {
  const limit = Number.isFinite(maxPoints) ? Math.floor(maxPoints) : points.length;
  if (points.length === 0 || limit <= 0) return [];
  if (points.length <= limit) return [...points];

  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (limit === 1) return [last];
  // With fewer than four slots there is not room for both endpoints and a
  // min/max pair. Keep the endpoints and never exceed the caller's budget.
  if (limit < 4) return [first, last];

  const interiorCount = points.length - 2;
  const bucketCount = Math.floor((limit - 2) / 2);
  const out: HistoryPoint[] = [first];
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = 1 + Math.floor((bucket * interiorCount) / bucketCount);
    const end = 1 + Math.floor(((bucket + 1) * interiorCount) / bucketCount);
    let minIndex = start;
    let maxIndex = start;
    for (let index = start + 1; index < end; index += 1) {
      if (points[index].v < points[minIndex].v) minIndex = index;
      if (points[index].v > points[maxIndex].v) maxIndex = index;
    }
    if (minIndex === maxIndex) {
      out.push(points[minIndex]!);
    } else if (minIndex < maxIndex) {
      out.push(points[minIndex]!, points[maxIndex]!);
    } else {
      out.push(points[maxIndex]!, points[minIndex]!);
    }
  }
  out.push(last);
  return out;
}

/** Dashboard-style price label: $1.0010 / KHR 4,105. */
export function formatHistoryPrice(value: number, fiat: FiatCurrency): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: fiat,
    minimumFractionDigits: fiat === "USD" ? 3 : 0,
    maximumFractionDigits: fiat === "USD" ? 4 : 2,
  }).format(value);
}

/** Compact axis label in the CoinMarketCap spirit: 1.001 / 4,105 / 46.95K. */
export function formatAxisPrice(value: number, fiat: FiatCurrency): string {
  if (value >= 10_000) return `${(value / 1000).toFixed(2)}K`;
  if (fiat === "USD") {
    if (value >= 100) return value.toFixed(2);
    if (value >= 1) return value.toFixed(3);
    return value.toFixed(4);
  }
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: value < 10 ? 2 : 0 }).format(value);
}

export interface HistoryExportSeries {
  key: HistorySeriesKey;
  side: HistorySide;
  label: string;
  stats: HistoryStats | null;
  points: HistoryPoint[];
}

/** JSON-ready snapshot of the current view, for downloading and later analysis. */
export function buildHistoryExport(input: {
  fiat: FiatCurrency;
  range: HistoryRange;
  series: HistoryExportSeries[];
  recordedSamples: number;
  exportedAt?: number;
}): Record<string, unknown> {
  const iso = (time: number) => new Date(time).toISOString();
  return {
    exportedAt: iso(input.exportedAt ?? Date.now()),
    asset: "USDT",
    fiat: input.fiat,
    paymentMethod: "ABA Bank",
    range: input.range,
    recordedSamples: input.recordedSamples,
    series: input.series.map((series) => ({
      key: series.key,
      side: series.side,
      label: series.label,
      stats: series.stats
        ? { ...series.stats, start: iso(series.stats.startTime), end: iso(series.stats.endTime) }
        : null,
      points: series.points.map((point) => ({ t: iso(point.t), price: point.v })),
    })),
  };
}

// ---- Optional SQL history storage -----------------------------------------
// The chart keeps working from localStorage alone; these helpers cover the
// optional database configured on /chart. Settings live in this browser and
// are sent only to this app's /api/history route, never anywhere else.

export type HistoryDbDriver = "sqlite" | "postgres" | "mysql";

export interface HistoryDbSettings {
  driver: HistoryDbDriver;
  url: string;
}

export const HISTORY_DB_STORAGE_KEY = "p2p_radar_history_db";
const HISTORY_DB_URL_MAX_LENGTH = 500;
export const HISTORY_DB_DRIVERS: readonly HistoryDbDriver[] = ["sqlite", "postgres", "mysql"];

/** Human names for the driver chips and status lines. */
export const HISTORY_DB_LABELS: Record<HistoryDbDriver, string> = {
  sqlite: "SQLite",
  postgres: "PostgreSQL",
  mysql: "MySQL",
};

/** Connection placeholders shown while typing, per driver. */
export const HISTORY_DB_PLACEHOLDERS: Record<HistoryDbDriver, string> = {
  sqlite: "./data/p2p-history.db",
  postgres: "postgresql://user:password@host:5432/database",
  mysql: "mysql://user:password@host:3306/database",
};

/** Validate what the storage panel produced; null means "not usable". */
export function normalizeHistoryDbSettings(raw: unknown): HistoryDbSettings | null {
  if (!isRecord(raw)) return null;
  const driver = raw.driver;
  if (typeof driver !== "string" || !HISTORY_DB_DRIVERS.includes(driver as HistoryDbDriver)) return null;
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  if (!url || url.length > HISTORY_DB_URL_MAX_LENGTH) return null;
  return { driver: driver as HistoryDbDriver, url };
}

export function loadHistoryDbSettings(): HistoryDbSettings | null {
  const storage = browserStorage();
  if (!storage) return null;
  try {
    return normalizeHistoryDbSettings(JSON.parse(storage.getItem(HISTORY_DB_STORAGE_KEY) ?? "null"));
  } catch {
    return null;
  }
}

export function saveHistoryDbSettings(settings: HistoryDbSettings | null): void {
  const storage = browserStorage();
  if (!storage) return;
  try {
    if (settings) storage.setItem(HISTORY_DB_STORAGE_KEY, JSON.stringify(settings));
    else storage.removeItem(HISTORY_DB_STORAGE_KEY);
  } catch {
    // Storage unavailable: the chart simply stays on the in-memory default.
  }
}

type HistoryDbResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function historyDbRequest<T>(settings: HistoryDbSettings, body: Record<string, unknown>): Promise<HistoryDbResult<T>> {
  try {
    const response = await fetch("/api/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ ...body, storage: settings }),
    });
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok || data.error) {
      return { ok: false, error: data.error ?? `History API returned ${response.status}.` };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, error: "Could not reach the history API." };
  }
}

/** Connection check used by the storage panel's Save & test button. */
export async function testHistoryDb(settings: HistoryDbSettings): Promise<HistoryDbResult<{ ok: true }>> {
  return historyDbRequest<{ ok: true }>(settings, { op: "test" });
}

/** Fire-and-forget append; the localStorage copy is written either way. */
export async function appendHistoryDb(settings: HistoryDbSettings, samples: readonly HistorySample[]): Promise<boolean> {
  if (samples.length === 0) return true;
  const result = await historyDbRequest<{ ok: true; written: number }>(settings, { op: "append", samples });
  return result.ok;
}

/** Read the stored samples for the chart; null means "unreachable, fall back". */
export async function readHistoryDb(settings: HistoryDbSettings, since: number | null): Promise<HistoryStore | null> {
  const result = await historyDbRequest<{ ok: true; samples: unknown[] }>(settings, { op: "read", since });
  if (!result.ok) return null;
  return { version: HISTORY_VERSION, samples: sanitizeHistorySamples(result.data.samples ?? []) };
}

/** Wipe the database copy (the chart's Clear history button, when connected). */
export async function clearHistoryDb(settings: HistoryDbSettings): Promise<boolean> {
  const result = await historyDbRequest<{ ok: true }>(settings, { op: "clear" });
  return result.ok;
}

/** Read one short preference from the connected database; null when absent or unreachable. */
export async function readHistoryPrefDb(settings: HistoryDbSettings, key: string): Promise<string | null> {
  const result = await historyDbRequest<{ ok: true; value: string | null }>(settings, {
    op: "prefs",
    action: "get",
    key,
  });
  return result.ok ? (result.data.value ?? null) : null;
}

/** Store one short preference in the connected database. */
export async function writeHistoryPrefDb(settings: HistoryDbSettings, key: string, value: string): Promise<boolean> {
  const result = await historyDbRequest<{ ok: true }>(settings, { op: "prefs", action: "set", key, value });
  return result.ok;
}

/**
 * The database is authoritative for the tracked-ad position when one is
 * connected: pull its stored value into this browser (localStorage + cookie)
 * so a fresh browser records the same ad as before. Returns the position it
 * applied, or null when the database has no usable value yet.
 */
export async function syncHistoryAdPositionFromDb(settings: HistoryDbSettings): Promise<number | null> {
  const raw = await readHistoryPrefDb(settings, HISTORY_AD_POSITION_PREF);
  if (raw === null) return null;
  const position = parseAdPosition(raw);
  if (position === null) return null;
  return saveHistoryAdPosition(position);
}
