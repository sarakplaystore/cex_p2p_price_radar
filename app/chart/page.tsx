"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { DEFAULT_AD_POSITION, EXCHANGES, MAX_AD_POSITION, type ExchangeId, type FiatCurrency } from "@/lib/p2p";
import {
  HISTORY_AD_POSITION_PREF,
  HISTORY_DB_LABELS,
  HISTORY_DB_PLACEHOLDERS,
  HISTORY_DB_DRIVERS,
  HISTORY_RANGES,
  HISTORY_STORAGE_KEY,
  HISTORY_VERSION,
  activePriceOverride,
  appendHistoryDb,
  buildHistoryExport,
  canConfirmPriceOverride,
  clearHistoryDb,
  clearStoredHistory,
  computeStats,
  downsample,
  filterRange,
  formatAxisPrice,
  formatHistoryPrice,
  loadHistory,
  loadHistoryAdPosition,
  loadHistoryDbSettings,
  normalizeHistoryDbSettings,
  parsePriceOverride,
  rangeStart,
  readHistoryDb,
  saveHistoryAdPosition,
  saveHistoryDbSettings,
  seriesPoints,
  syncHistoryAdPositionFromDb,
  testHistoryDb,
  withLastPointOverride,
  writeHistoryPrefDb,
  type HistoryDbDriver,
  type HistoryDbSettings,
  type HistoryPoint,
  type HistoryRange,
  type HistorySide,
  type HistoryStore,
} from "@/lib/history";

/**
 * The chart always plots one line per exchange. There is no composite
 * "Market best" line, so every visible line is one exchange's own price.
 */
type ChartSeriesKey = ExchangeId;
const EXCHANGE_COLORS: Record<ChartSeriesKey, string> = {
  binance: "#f0b90b",
  okx: "#b9c6dd",
  bybit: "#ff8b2b",
  bitget: "#19c6b3",
};
const SERIES_DEFS: readonly { key: ChartSeriesKey; label: string; color: string }[] = EXCHANGES.map(
  (exchange) => ({ key: exchange.id, label: exchange.name, color: EXCHANGE_COLORS[exchange.id] }),
);
const DEFAULT_SELECTED_KEYS: ChartSeriesKey[] = SERIES_DEFS.map((def) => def.key);

/** 1st, 2nd, 3rd, 4th… for the caption's wording of the tracked position. */
function ordinal(position: number): string {
  const mod100 = position % 100;
  const suffix =
    mod100 >= 11 && mod100 <= 13
      ? "th"
      : position % 10 === 1
        ? "st"
        : position % 10 === 2
          ? "nd"
          : position % 10 === 3
            ? "rd"
            : "th";
  return `${position}${suffix}`;
}

const SIDES: readonly { key: HistorySide; label: string; hint: (position: number) => string }[] = [
  {
    key: "buy",
    label: "Buy",
    hint: (position) => (position === 1 ? "cheapest ad to buy USDT" : `${ordinal(position)}-cheapest ad to buy USDT`),
  },
  {
    key: "sell",
    label: "Sell",
    hint: (position) => (position === 1 ? "highest ad selling USDT" : `${ordinal(position)}-highest ad selling USDT`),
  },
];

/** Legend, tooltip, and export label. */
function seriesLabel(def: (typeof SERIES_DEFS)[number]): string {
  return def.label;
}

const EMPTY_STORE: HistoryStore = { version: HISTORY_VERSION, samples: [] };
const MAX_DRAWN_POINTS = 700;
/** How many already-recorded local samples are uploaded when a database is first connected. */
const DB_SEED_LIMIT = 500;

type StorageDriver = HistoryDbDriver | "browser";
type StorageStatus = { kind: "idle" | "saving" | "ok" | "error"; message?: string };

type SeriesData = {
  def: (typeof SERIES_DEFS)[number];
  points: HistoryPoint[];
  drawn: HistoryPoint[];
  stats: ReturnType<typeof computeStats>;
};

function formatTickTime(time: number, spanMs: number): string {
  const date = new Date(time);
  if (spanMs <= 36 * 60 * 60 * 1000) {
    return date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  if (spanMs <= 90 * 24 * 60 * 60 * 1000) {
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString("en-US", { month: "short", year: "numeric" });
}

function formatFullTime(time: number): string {
  return new Date(time).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function nearestPoint(points: readonly HistoryPoint[], time: number): HistoryPoint | null {
  if (points.length === 0) return null;
  let best = points[0];
  let bestDistance = Math.abs(best.t - time);
  for (let index = 1; index < points.length; index += 1) {
    const distance = Math.abs(points[index].t - time);
    if (distance < bestDistance) {
      best = points[index];
      bestDistance = distance;
    }
  }
  return best;
}

function linePath(points: readonly HistoryPoint[], xOf: (t: number) => number, yOf: (v: number) => number): string {
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"}${xOf(point.t).toFixed(1)} ${yOf(point.v).toFixed(1)}`)
    .join(" ");
}

export default function ChartPage() {
  const [fiat, setFiat] = useState<FiatCurrency>("USD");
  const [side, setSide] = useState<HistorySide>("buy");
  const [range, setRange] = useState<HistoryRange>("All");
  const [logScale, setLogScale] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<ChartSeriesKey[]>(DEFAULT_SELECTED_KEYS);
  /**
   * A manual price correction typed into the toolbar: it replaces the
   * current (last) price of the line it was typed for, in the fiat market it
   * was typed for, and only while that line is the selected primary one.
   * Recorded history underneath is never touched.
   */
  const [priceOverride, setPriceOverride] = useState<{ key: ChartSeriesKey; fiat: FiatCurrency; raw: string } | null>(
    null,
  );
  /** Toolbar popover visibility for the override control (a Log-style button). */
  const [overrideOpen, setOverrideOpen] = useState(false);
  /** Text sitting in the override box — a draft until the user confirms it. */
  const [overrideDraft, setOverrideDraft] = useState("");
  /**
   * A confirmed Apply/Enter parks the change here as a prompt naming the
   * exchange; only Confirm promotes it to `priceOverride` (Cancel aborts).
   */
  const [overridePending, setOverridePending] = useState<{ key: ChartSeriesKey; fiat: FiatCurrency; raw: string } | null>(
    null,
  );
  const [store, setStore] = useState<HistoryStore>(EMPTY_STORE);
  const [tick, setTick] = useState(() => Date.now());
  const [svgWidth, setSvgWidth] = useState(960);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverY, setHoverY] = useState<number | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [dbSettings, setDbSettings] = useState<HistoryDbSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftDriver, setDraftDriver] = useState<StorageDriver>("sqlite");
  const [draftUrl, setDraftUrl] = useState("");
  const [storageStatus, setStorageStatus] = useState<StorageStatus>({ kind: "idle" });
  const [storageNote, setStorageNote] = useState<string | null>(null);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [adPosition, setAdPosition] = useState(DEFAULT_AD_POSITION);
  const historyRequestVersionRef = useRef(0);
  const clearingHistoryRef = useRef(false);
  const [positionNote, setPositionNote] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const settingsDialogRef = useRef<HTMLDivElement | null>(null);

  // Pick up the tracked-ad position and a database connection saved earlier
  // (by this or another tab). With a database connected its saved position
  // wins, so every browser records the same ad.
  useEffect(() => {
    setAdPosition(saveHistoryAdPosition(loadHistoryAdPosition()));
    const settings = loadHistoryDbSettings();
    if (!settings) return;
    setDbSettings(settings);
    setDraftDriver(settings.driver);
    setDraftUrl(settings.url);
    void syncHistoryAdPositionFromDb(settings).then((position) => {
      if (position === null) return;
      setAdPosition(position);
      setPositionNote(`Ad #${position} loaded from the database.`);
    });
  }, []);

  // Apply a new tracked ad immediately: localStorage + server cookie now,
  // and the database too when one is connected.
  const changeAdPosition = useCallback(
    (raw: string) => {
      const position = saveHistoryAdPosition(raw);
      setAdPosition(position);
      const database = dbSettings;
      if (database) {
        void writeHistoryPrefDb(database, HISTORY_AD_POSITION_PREF, String(position)).then((saved) => {
          setPositionNote(
            saved
              ? `History and price-move alerts now follow ad #${position} — saved to this browser and the database.`
              : `History and price-move alerts now follow ad #${position} — saved to this browser (the database was unreachable).`,
          );
        });
      } else {
        setPositionNote(`History and price-move alerts now follow ad #${position} — saved to this browser.`);
      }
    },
    [dbSettings],
  );

  // The Settings dialog behaves like a modal: focus lands on it, Escape
  // closes it, the page behind does not scroll, and focus returns to the
  // button that opened it.
  useEffect(() => {
    if (!settingsOpen) return;
    const dialog = settingsDialogRef.current;
    dialog?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSettingsOpen(false);
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      settingsButtonRef.current?.focus();
    };
  }, [settingsOpen]);

  // Reload the recorded history periodically and when another tab writes it,
  // so the chart keeps up while the dashboard refreshes in the background.
  // With a database configured the samples come from /api/history instead,
  // falling back to this browser's copy whenever the connection is down.
  useEffect(() => {
    let cancelled = false;
    let busy = false;
    const refresh = async () => {
      if (busy || clearingHistoryRef.current) return;
      busy = true;
      const requestVersion = historyRequestVersionRef.current;
      try {
        if (dbSettings) {
          const since = rangeStart(range, Date.now());
          const remote = await readHistoryDb(dbSettings, since);
          if (cancelled || requestVersion !== historyRequestVersionRef.current) return;
          if (remote) {
            setStore(remote);
            setStorageNote(null);
            return;
          }
          setStorageNote("Database unreachable — showing this browser's history.");
        }
        if (cancelled || requestVersion !== historyRequestVersionRef.current) return;
        setStore(loadHistory());
      } finally {
        busy = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => {
      void refresh();
      setTick(Date.now());
    }, 7_000);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === HISTORY_STORAGE_KEY) void refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("storage", onStorage);
    };
  }, [dbSettings, range]);

  useLayoutEffect(() => {
    const node = panelRef.current;
    if (!node) return;
    const update = () => setSvgWidth(Math.max(1, node.clientWidth));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const now = tick;
  const fiatSamples = useMemo(() => store.samples.filter((sample) => sample.fiat === fiat), [store, fiat]);
  const rangeSamples = useMemo(
    () => filterRange(fiatSamples, rangeStart(range, now)),
    [fiatSamples, range, now],
  );

  const activeDefs = useMemo(
    () => SERIES_DEFS.filter((def) => selectedKeys.includes(def.key)),
    [selectedKeys],
  );
  // The override only counts while it names the current fiat and parses to a
  // usable price; otherwise the input just shows what was typed, with no effect.
  const activeOverride = useMemo(() => activePriceOverride(priceOverride, fiat), [priceOverride, fiat]);
  const seriesData = useMemo<SeriesData[]>(() => {
    const entries = activeDefs.map((def) => {
      const points = seriesPoints(rangeSamples, side, def.key);
      return { def, points, drawn: downsample(points, MAX_DRAWN_POINTS), stats: computeStats(points) };
    });
    // A manual override replaces the primary line's current (last) price, so
    // the endpoint, the current-price pill, and every stat stay consistent
    // with the corrected number while the recorded history stays untouched.
    if (activeOverride === null) return entries;
    const primaryIndex = entries.findIndex((entry) => entry.drawn.length > 0);
    if (primaryIndex < 0) return entries;
    const entry = entries[primaryIndex]!;
    if (entry.def.key !== activeOverride.key) return entries;
    const points = withLastPointOverride(entry.points, activeOverride.value);
    const drawn = withLastPointOverride(entry.drawn, activeOverride.value);
    entries[primaryIndex] = { ...entry, points, drawn, stats: computeStats(points) };
    return entries;
  }, [activeDefs, rangeSamples, side, activeOverride]);

  const primary = seriesData.find((entry) => entry.drawn.length > 0) ?? null;
  const primaryKey = primary?.def.key ?? null;
  // Strict confirm: a pending change is only valid for the exact line, side,
  // and fiat it was opened for. Changing any of them cancels the prompt, so a
  // stale Confirm can never retarget a different line.
  useEffect(() => {
    setOverridePending(null);
  }, [fiat, side, primaryKey]);
  const otherSide: HistorySide = side === "buy" ? "sell" : "buy";
  /** Exchange lines (selected or not) that do have data for the current side. */
  const availableKeys = useMemo(
    () =>
      SERIES_DEFS.filter((def) => !selectedKeys.includes(def.key) && seriesPoints(rangeSamples, side, def.key).length > 0).map(
        (def) => def.key,
      ),
    [selectedKeys, rangeSamples, side],
  );
  /** Exchange lines with data on the other side — offered when this side is empty. */
  const otherSideHasData = useMemo(
    () => SERIES_DEFS.some((def) => seriesPoints(rangeSamples, otherSide, def.key).length > 0),
    [rangeSamples, otherSide],
  );

  // ---- Geometry -----------------------------------------------------------
  // Three layouts: phone (compact axis, taller plot for thumb use), tablet,
  // and desktop (roomier plot, more ticks).
  const compact = svgWidth < 520;
  const medium = svgWidth >= 520 && svgWidth < 900;
  const height = compact ? 300 : medium ? 360 : 440;
  const axisFontSize = compact ? 10 : 11;
  // The right margin has to fit the price axis label and the current-price
  // pill beside it; KHR labels ("4,105") are wider than USD ones ("1.004").
  const axisRoom = fiat === "KHR" ? 10 : 0;
  const margin = {
    // Top room leaves a clear strip for the unit caption above the first gridline.
    top: 34,
    right: (compact ? 62 : medium ? 72 : 84) + axisRoom,
    bottom: 28,
    left: compact ? 12 : 18,
  };
  const plotWidth = Math.max(60, svgWidth - margin.left - margin.right);
  const plotHeight = Math.max(60, height - margin.top - margin.bottom);

  const xDomain = useMemo(() => {
    const start = rangeStart(range, now);
    const times = rangeSamples.map((sample) => sample.t);
    if (start !== null) {
      const dataEnd = times.length ? Math.max(...times) : now;
      return { start, end: Math.max(now, dataEnd) };
    }
    if (times.length === 0) return { start: now - 24 * 60 * 60 * 1000, end: now };
    const dataStart = Math.min(...times);
    const dataEnd = Math.max(...times);
    const pad = Math.max((dataEnd - dataStart) * 0.02, 60_000);
    return { start: dataStart - pad, end: dataEnd + pad };
  }, [rangeSamples, range, now]);

  const yDomain = useMemo(() => {
    let low = Infinity;
    let high = -Infinity;
    for (const entry of seriesData) {
      for (const point of entry.drawn) {
        if (point.v < low) low = point.v;
        if (point.v > high) high = point.v;
      }
    }
    if (!Number.isFinite(low)) return { low: 0, high: 1 };
    if (low === high) {
      // A flat line still sits inside a readable band instead of on an edge.
      const pad = Math.max(Math.abs(low) * 0.002, fiat === "USD" ? 0.002 : 2);
      return { low: Math.max(0, low - pad), high: low + pad };
    }
    const span = high - low;
    // Prices cluster tightly (cents on USD, tens on KHR); a little extra head
    // room keeps the top line and the price pill off the panel edge.
    const pad = span * 0.12;
    // Keep the band at least as tall as one axis step, so a 0.002 USD spread
    // still gets a few readable gridlines instead of a single empty frame.
    const minBand = Math.max(Math.abs(high) * 0.004, fiat === "USD" ? 0.004 : 4);
    const bandLow = Math.max(0, low - pad);
    const bandHigh = high + pad * 1.25;
    if (bandHigh - bandLow >= minBand) return { low: bandLow, high: bandHigh };
    const middle = (low + high) / 2;
    return { low: Math.max(0, middle - minBand / 2), high: middle + minBand / 2 };
  }, [seriesData, fiat]);

  const xOf = useCallback(
    (time: number) => margin.left + ((time - xDomain.start) / Math.max(1, xDomain.end - xDomain.start)) * plotWidth,
    [margin.left, xDomain, plotWidth],
  );
  const useLog = logScale && yDomain.low > 0;
  const yOf = useCallback(
    (value: number) => {
      const ratio = useLog
        ? (Math.log10(value) - Math.log10(yDomain.low)) / Math.max(1e-9, Math.log10(yDomain.high) - Math.log10(yDomain.low))
        : (value - yDomain.low) / Math.max(1e-9, yDomain.high - yDomain.low);
      return margin.top + plotHeight * (1 - Math.min(1, Math.max(0, ratio)));
    },
    [useLog, yDomain, margin.top, plotHeight],
  );

  const yTicks = useMemo(() => {
    // Ticks are rounded to short decimals so neighbours never print the same
    // label twice (the USD axis used to show "1.002" above "1.002").
    const count = compact ? 4 : medium ? 5 : 6;
    const ticks: number[] = [];
    if (useLog) {
      const logLow = Math.log10(Math.max(yDomain.low, 1e-9));
      const logHigh = Math.log10(yDomain.high);
      for (let index = 0; index < count; index += 1) {
        ticks.push(10 ** (logLow + ((logHigh - logLow) * index) / (count - 1)));
      }
    } else {
      const rawStep = (yDomain.high - yDomain.low) / (count - 1);
      const magnitude = 10 ** Math.floor(Math.log10(rawStep));
      const normalized = rawStep / magnitude;
      // Pick the 1/2/2.5/5/10 step closest to the ideal one, so the axis gets
      // roughly `count` gridlines instead of dropping down to two or three.
      const candidates = [1, 2, 2.5, 5, 10].map((step) => step * magnitude);
      const nice = candidates.reduce((best, step) =>
        Math.abs(step - rawStep) < Math.abs(best - rawStep) ? step : best,
      );
      let value = Math.ceil(yDomain.low / nice) * nice;
      for (let guard = 0; value <= yDomain.high + nice * 1e-6 && guard < 20; guard += 1) {
        ticks.push(value);
        value += nice;
      }
    }
    // Drop any tick whose formatted label repeats the previous one.
    const seen = new Set<string>();
    return ticks.filter((value) => {
      const label = formatAxisPrice(value, fiat);
      if (seen.has(label)) return false;
      seen.add(label);
      return true;
    });
  }, [useLog, yDomain, fiat, compact, medium]);

  const xTicks = useMemo(() => {
    const count = compact ? 4 : medium ? 5 : 7;
    const span = Math.max(1, xDomain.end - xDomain.start);
    const candidates = Array.from({ length: count }, (_, index) => xDomain.start + (span * index) / (count - 1));
    // Two ticks that print the same label ("Dec 23 … Dec 23") read as a
    // rendering bug; drop the later duplicate and keep the first.
    const seen = new Set<string>();
    return candidates.filter((time) => {
      const label = formatTickTime(time, span);
      if (seen.has(label)) return false;
      seen.add(label);
      return true;
    });
  }, [xDomain, compact, medium]);

  // ---- Hover / scrub ------------------------------------------------------
  // The crosshair follows the pointer's time; the tooltip lists every visible
  // exchange at that moment, the one nearest the pointer's height first, so a
  // tap or hover close to a line reads that line's price.
  const hover = useMemo(() => {
    if (hoverTime === null || !primary) return null;
    const anchor = nearestPoint(primary.drawn, hoverTime);
    if (!anchor) return null;
    const rows = seriesData
      .map((entry) => ({ entry, point: nearestPoint(entry.drawn, anchor.t) }))
      .filter((row): row is { entry: SeriesData; point: HistoryPoint } => row.point !== null);
    if (hoverY !== null) {
      rows.sort(
        (a, b) =>
          Math.abs(yOf(a.point.v) - hoverY) - Math.abs(yOf(b.point.v) - hoverY),
      );
    }
    return { anchor, rows };
  }, [hoverTime, hoverY, primary, seriesData, yOf]);

  const hoverX = hover ? xOf(hover.anchor.t) : 0;
  const onPointerMove = useCallback(
    (event: ReactPointerEvent<SVGRectElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      // The SVG is drawn at its own pixel size, but stay correct even when a
      // zoom or transform scales it.
      const scaleX = plotWidth / rect.width;
      const scaleY = plotHeight / rect.height;
      const x = (event.clientX - rect.left) * scaleX;
      const y = (event.clientY - rect.top) * scaleY;
      setHoverTime(xDomain.start + (x / plotWidth) * (xDomain.end - xDomain.start));
      setHoverY(margin.top + Math.min(plotHeight, Math.max(0, y)));
    },
    [xDomain, plotWidth, plotHeight, margin.top],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<SVGRectElement>) => {
      // Touch: capture the pointer so a finger can scrub along the chart
      // without the page scrolling away underneath it.
      if (event.pointerType !== "mouse") event.currentTarget.setPointerCapture(event.pointerId);
      onPointerMove(event);
    },
    [onPointerMove],
  );
  const onPointerEnd = useCallback((event: ReactPointerEvent<SVGRectElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (event.pointerType !== "mouse") {
      setHoverTime(null);
      setHoverY(null);
    }
  }, []);

  // ---- Actions ------------------------------------------------------------
  const toggleSeries = useCallback((key: ChartSeriesKey) => {
    setSelectedKeys((current) => {
      if (current.includes(key)) {
        return current.length > 1 ? current.filter((entry) => entry !== key) : current;
      }
      return [...current, key];
    });
  }, []);

  const exportHistory = useCallback(() => {
    const payload = buildHistoryExport({
      fiat,
      range,
      recordedSamples: rangeSamples.length,
      series: seriesData.map((entry) => ({
        key: entry.def.key,
        side,
        label: seriesLabel(entry.def),
        stats: entry.stats,
        points: entry.points,
      })),
    });
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `p2p-history-${fiat}-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    setActionNote(`Exported ${rangeSamples.length} ${fiat} samples from ${range}.`);
    setSettingsOpen(false);
  }, [fiat, range, rangeSamples, seriesData, side, adPosition]);

  const clearHistory = useCallback(async () => {
    const database = dbSettings;
    const where = database ? "from the database and this browser" : "for both fiat markets";
    if (!window.confirm(`Clear the recorded price history ${where}?`)) return;

    // Invalidate a read already in flight so its stale response cannot refill
    // the chart after the user has just cleared it.
    historyRequestVersionRef.current += 1;
    clearStoredHistory();
    setStore({ version: HISTORY_VERSION, samples: [] });
    setStorageNote(null);

    if (database) {
      clearingHistoryRef.current = true;
      setClearingHistory(true);
      setStorageStatus({ kind: "saving", message: "Clearing database history…" });
      const databaseCleared = await clearHistoryDb(database);
      clearingHistoryRef.current = false;
      setClearingHistory(false);
      if (!databaseCleared) {
        const message = "Could not clear database history. Its samples may reappear when the connection returns.";
        setStorageStatus({ kind: "error", message });
        setStorageNote(message);
        setActionNote("Browser history was cleared, but database history was not.");
        return;
      }
      setStorageStatus({ kind: "ok", message: "History cleared from this browser and the database." });
    } else {
      setStorageStatus({ kind: "idle" });
    }

    setActionNote("History cleared.");
    setSettingsOpen(false);
  }, [dbSettings]);

  /**
   * Save & test a database connection: the chart only switches sources once
   * the server actually reaches the database, and whatever this browser has
   * already recorded is uploaded so the first read is not empty.
   */
  const saveStorage = useCallback(async () => {
    const settings = normalizeHistoryDbSettings({ driver: draftDriver, url: draftUrl });
    if (!settings) {
      setStorageStatus({
        kind: "error",
        message: `Enter a connection string for ${draftDriver === "browser" ? "the database" : HISTORY_DB_LABELS[draftDriver]}.`,
      });
      return;
    }
    setStorageStatus({ kind: "saving", message: "Testing connection…" });
    const result = await testHistoryDb(settings);
    if (!result.ok) {
      setStorageStatus({ kind: "error", message: result.error });
      return;
    }
    const seed = loadHistory().samples.slice(-DB_SEED_LIMIT);
    if (seed.length > 0) {
      setStorageStatus({ kind: "saving", message: `Uploading ${seed.length} recent samples…` });
      const uploaded = await appendHistoryDb(settings, seed);
      if (!uploaded) {
        setStorageStatus({
          kind: "error",
          message: "The connection test passed, but local history could not be copied. Existing storage was left unchanged; try again.",
        });
        return;
      }
    }
    // Do not switch reads to the database until seeding has finished; otherwise
    // the first poll can win the race and briefly replace the chart with empty history.
    saveHistoryDbSettings(settings);
    setDbSettings(settings);
    setStorageStatus({
      kind: "ok",
      message: `Connected to ${HISTORY_DB_LABELS[settings.driver]}${
        seed.length > 0 ? ` — uploaded ${seed.length} recent samples` : ""
      }.`,
    });
  }, [draftDriver, draftUrl]);

  /** Back to localStorage-only; the database copy is left untouched. */
  const forgetDatabase = useCallback(() => {
    saveHistoryDbSettings(null);
    setDbSettings(null);
    setDraftUrl("");
    setStorageStatus({ kind: "idle" });
    setStorageNote(null);
    setStore(loadHistory());
  }, []);

  // ---- Derived display values --------------------------------------------
  const primaryStats = primary?.stats ?? null;
  const lastSample = rangeSamples.length ? rangeSamples[rangeSamples.length - 1] : null;
  const hasAnyHistory = store.samples.length > 0;
  const badgeValue = primary && primary.drawn.length ? primary.drawn[primary.drawn.length - 1] : null;
  // Strict confirm rule: the draft in the box never reaches the chart by
  // itself — only Apply/Enter promotes it to `priceOverride`, and a stale or
  // unusable draft simply cannot be confirmed.
  const canApplyOverride = primary !== null && parsePriceOverride(overrideDraft) !== null;
  // The button lights up only while a confirmed override targets the current
  // line and fiat (an override for another market reads as inactive).
  const overrideActive = activeOverride !== null && primary !== null && activeOverride.key === primary.def.key;
  // The prompt names the line/exchange the change would hit (captured at
  // Apply time, so switching lines mid-prompt cannot retarget it).
  const pendingDef =
    overridePending === null ? null : (SERIES_DEFS.find((def) => def.key === overridePending.key) ?? null);
  const pendingLabel = pendingDef === null ? "" : seriesLabel(pendingDef);
  const toggleOverride = () => {
    if (!overrideOpen && primary !== null) {
      // Seed the box: the confirmed value for this line+fiat, otherwise empty.
      setOverrideDraft(
        priceOverride !== null && priceOverride.fiat === fiat && priceOverride.key === primary.def.key
          ? priceOverride.raw
          : "",
      );
    }
    if (overrideOpen) setOverridePending(null); // closing discards a pending prompt
    setOverrideOpen(!overrideOpen);
  };
  const applyOverride = () => {
    if (!canApplyOverride || primary === null) return;
    // Strict rule: park the change as a prompt — nothing reaches the chart
    // until Confirm.
    setOverridePending({ key: primary.def.key, fiat, raw: overrideDraft });
  };
  const confirmOverride = () => {
    // Strict confirm: only the exact line/fiat the prompt was opened for, and
    // only while the value still parses. Anything else is a no-op.
    if (!canConfirmPriceOverride(overridePending, primary === null ? null : { key: primary.def.key, fiat })) return;
    setPriceOverride(overridePending);
    setOverridePending(null);
  };
  const cancelOverride = () => setOverridePending(null);
  const clearOverride = () => {
    setPriceOverride(null);
    setOverrideDraft("");
    setOverridePending(null);
  };
  const changeColor =
    primaryStats === null || primaryStats.change === 0
      ? "#8fa3b5"
      : primaryStats.change > 0
        ? "#1fd18a"
        : "#ff6b6b";
  const databaseRangeMayHaveOlderSamples = dbSettings !== null && range !== "All";
  const emptyTitle =
    rangeSamples.length > 0
      ? "Nothing to plot for this selection."
      : databaseRangeMayHaveOlderSamples
        ? `No ${fiat} samples in ${range}.`
        : fiatSamples.length > 0
          ? "No samples in this range."
          : `No ${fiat} history recorded yet.`;
  const emptyDescription =
    rangeSamples.length > 0
      ? availableKeys.length > 0
        ? "The selected exchange lines have no data for this side. Show the exchanges below that do have a sample."
        : otherSideHasData
          ? "No exchange has data for this side in this range. Switch to the other side to view the recorded prices."
          : "No prices were recorded for this side in this range."
      : databaseRangeMayHaveOlderSamples
        ? "Try All to search older database samples beyond the selected time window."
        : fiatSamples.length > 0
          ? "Try All or choose a wider time range."
          : "Open the Dashboard and leave it running — it saves a sample on every 7-second refresh.";
  const showAllHistoryAction =
    rangeSamples.length === 0 && range !== "All" && (databaseRangeMayHaveOlderSamples || fiatSamples.length > 0);
  const showDashboardAction = rangeSamples.length === 0 && !showAllHistoryAction && fiatSamples.length === 0;
  const showAvailableExchangesAction = rangeSamples.length > 0 && primary === null && availableKeys.length > 0;
  const showOtherSideAction =
    rangeSamples.length > 0 && primary === null && availableKeys.length === 0 && otherSideHasData;

  // Price axis pill: wide enough for the longest price label, and clamped so it
  // never overhangs the plot when the last price sits at the top or bottom.
  const badgeLabel = badgeValue ? formatAxisPrice(badgeValue.v, fiat) : "";
  // Estimated text width for the pill, capped so it always stays inside the panel.
  const badgeWidth = Math.min(
    Math.max(44, badgeLabel.length * axisFontSize * 0.66 + 14),
    Math.max(40, margin.right - 6),
  );
  const badgeHeight = compact ? 19 : 21;
  const badgeY = badgeValue
    ? Math.min(Math.max(yOf(badgeValue.v), margin.top + badgeHeight / 2), margin.top + plotHeight - badgeHeight / 2)
    : 0;
  const badgeCoversTick = (value: number) =>
    badgeValue !== null && Math.abs(yOf(value) - badgeY) < badgeHeight;

  // Tooltip sits beside the crosshair on whichever side has more room, and on
  // narrow screens docks to the top so it never hides the lines being read.
  const tooltipWidth = Math.min(compact ? 200 : 216, Math.max(120, svgWidth - 16));
  const tooltipLeft = (() => {
    if (!hover) return 8;
    const right = hoverX + 14;
    if (right + tooltipWidth <= svgWidth - 8) return right;
    return Math.max(8, hoverX - 14 - tooltipWidth);
  })();
  // Sit just under the caption row so the unit label stays readable.
  const tooltipTop = compact ? 34 : 30;

  return (
    <main id="top" className="app-shell">
      <div className="ambient ambient-one" />
      <div className="page-container">
        <header className="topbar">
          <a className="brand" href="/" aria-label="P2P Price Radar home">
            <span className="brand-symbol"><span /></span>
            <span className="brand-copy"><strong>P2P<span>RADAR</span></strong><small>CAMBODIA MARKET DESK</small></span>
          </a>
          <nav className="chart-nav" aria-label="Sections">
            <a href="/">Dashboard</a>
            <a href="/chart" className="active" aria-current="page">Chart</a>
          </nav>
          <div className="topbar-right">
            <div className="fiat-switch topbar-fiat-switch" role="group" aria-label="Switch fiat market">
              {(["USD", "KHR"] as const).map((currency) => (
                <button
                  key={currency}
                  type="button"
                  className={fiat === currency ? "selected" : ""}
                  aria-pressed={fiat === currency}
                  onClick={() => setFiat(currency)}
                >
                  {currency}
                </button>
              ))}
            </div>
          </div>
        </header>

        <section className="chart-page-head">
          <div>
            <span className="section-kicker">PRICE HISTORY · ABA BANK MARKET</span>
            <h1>
              USDT/{fiat} P2P price <span>chart</span>
            </h1>
            <p>
              {adPosition === 1
                ? "Best ABA Bank ad per exchange"
                : `${ordinal(adPosition)}-ranked ABA Bank ad per exchange`}
              , recorded from the dashboard every 7 seconds and saved in this browser — or, if you connect one,
              an optional SQL database — for later analysis.{" "}
              {SIDES.find((entry) => entry.key === side)?.hint(adPosition)}.
            </p>
          </div>
          <div className="chart-actions">
            <button
              type="button"
              ref={settingsButtonRef}
              className={`chart-storage-button${dbSettings ? " on" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen(true)}
            >
              <span
                className="chart-chip-dot"
                style={{ background: dbSettings ? "#1fd18a" : "#b7c2c9", opacity: 1 }}
              />
              Settings{dbSettings ? ` · ${HISTORY_DB_LABELS[dbSettings.driver]}` : " · Browser"}
            </button>
          </div>
        </section>


        <div className="chart-toolbar">
          <div className="chart-toolbar-main">
            <div className="chart-segment" role="group" aria-label="Choose side">
              {SIDES.map((entry) => (
                <button
                  key={entry.key}
                  type="button"
                  className={side === entry.key ? "selected" : ""}
                  aria-pressed={side === entry.key}
                  onClick={() => setSide(entry.key)}
                >
                  {entry.label}
                </button>
              ))}
            </div>

            <div className="chart-range" role="group" aria-label="Time range">
              {HISTORY_RANGES.map((entry) => (
                <button
                  key={entry}
                  type="button"
                  className={range === entry ? "selected" : ""}
                  aria-pressed={range === entry}
                  onClick={() => setRange(entry)}
                >
                  {entry}
                </button>
              ))}
            </div>

            <div className="chart-toolbar-tools">
              <button
                type="button"
                className={`chart-log-toggle${logScale ? " on" : ""}`}
                aria-pressed={logScale}
                title="Logarithmic price axis"
                onClick={() => setLogScale((value) => !value)}
              >
                Log
              </button>

              <div className="chart-override-wrap">
                <button
                  type="button"
                  className={`chart-override-btn${overrideActive ? " on" : ""}`}
                  aria-expanded={overrideOpen}
                  aria-controls="chart-price-override-pop"
                  disabled={primary === null}
                  title={
                    primary
                      ? `Adjust the ${seriesLabel(primary.def)} line's current price — Apply shows a confirm prompt naming this exchange, and only Confirm changes the view. The recorded history is untouched.`
                      : "Select a line with data first."
                  }
                  onClick={toggleOverride}
                >
                  Override
                </button>
                {overrideOpen ? (
                  <div
                    className="chart-override-pop"
                    id="chart-price-override-pop"
                    role="group"
                    aria-label="Override current price"
                    onKeyDown={(event) => {
                      if (event.key !== "Escape") return;
                      if (overridePending !== null) cancelOverride();
                      else setOverrideOpen(false);
                    }}
                  >
                    {overridePending !== null ? (
                      <div className="chart-override-confirm" role="status" aria-live="polite">
                        <p>
                          This will override the price on <b>{pendingLabel}</b> to{" "}
                          <b>{overridePending.raw.trim()}</b> — confirm or cancel? Nothing changes until you press
                          Confirm.
                        </p>
                        <button
                          type="button"
                          className="chart-override-apply"
                          autoFocus
                          disabled={!canConfirmPriceOverride(overridePending, primary === null ? null : { key: primary.def.key, fiat })}
                          onClick={confirmOverride}
                        >
                          Confirm
                        </button>
                        <button type="button" className="chart-override-cancel" onClick={cancelOverride}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        <input
                          id="chart-price-override"
                          inputMode="decimal"
                          autoComplete="off"
                          spellCheck={false}
                          autoFocus
                          aria-label="Override current price"
                          value={overrideDraft}
                          maxLength={24}
                          placeholder="e.g. 1.0050"
                          onChange={(event) => setOverrideDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") applyOverride();
                          }}
                        />
                        <button
                          type="button"
                          className="chart-override-apply"
                          disabled={!canApplyOverride}
                          onClick={applyOverride}
                        >
                          Apply
                        </button>
                        {priceOverride !== null || overrideDraft !== "" ? (
                          <button
                            type="button"
                            className="chart-override-clear"
                            aria-label="Clear price override"
                            onClick={clearOverride}
                          >
                            ×
                          </button>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div className="chart-toolbar-series">
            <span className="chart-toolbar-label" aria-hidden="true">Exchanges</span>
            <div className="chart-series-chips" role="group" aria-label="Choose exchange lines">
              {SERIES_DEFS.map((def) => {
                const active = selectedKeys.includes(def.key);
                const isPrimary = primary?.def.key === def.key && active;
                return (
                  <button
                    key={def.key}
                    type="button"
                    className={`chart-chip${active ? " on" : ""}${isPrimary ? " primary" : ""}`}
                    aria-pressed={active}
                    title={`Show or hide the ${def.label} line`}
                    onClick={() => toggleSeries(def.key)}
                    onDoubleClick={() => setSelectedKeys([def.key])}
                  >
                    <span className="chart-chip-dot" style={{ background: def.color, opacity: active ? 1 : 0.35 }} />
                    {seriesLabel(def)}
                  </button>
                );
              })}
            </div>
            {selectedKeys.length < SERIES_DEFS.length ? (
              <button type="button" className="chart-series-all" onClick={() => setSelectedKeys(DEFAULT_SELECTED_KEYS)}>
                Show all
              </button>
            ) : null}
          </div>
        </div>

        <div className="chart-panel" ref={panelRef}>
          {primary === null ? (
            <div className="chart-empty">
              <strong>{emptyTitle}</strong>
              <span>{emptyDescription}</span>
              {showAllHistoryAction ? (
                <button type="button" className="chart-empty-action" onClick={() => setRange("All")}>
                  Search all history
                </button>
              ) : showDashboardAction ? (
                <a className="chart-empty-action" href="/">
                  Open dashboard
                </a>
              ) : showAvailableExchangesAction ? (
                <div className="chart-empty-actions">
                  {availableKeys.map((key) => (
                    <button
                      key={key}
                      type="button"
                      className="chart-empty-action"
                      onClick={() => setSelectedKeys([key])}
                    >
                      Show {SERIES_DEFS.find((def) => def.key === key)?.label ?? key}
                    </button>
                  ))}
                </div>
              ) : showOtherSideAction ? (
                <button type="button" className="chart-empty-action" onClick={() => setSide(otherSide)}>
                  Switch to {otherSide === "buy" ? "Buy" : "Sell"}
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <svg
                className="chart-svg"
                width={svgWidth}
                height={height}
                viewBox={`0 0 ${svgWidth} ${height}`}
                role="img"
                aria-label={`USDT ${fiat} P2P ${side} price history for ${seriesData
                  .map((entry) => entry.def.label)
                  .join(", ")}`}
              >
                <defs>
                  <linearGradient id="chart-area-fill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={primary.def.color} stopOpacity="0.3" />
                    <stop offset="100%" stopColor={primary.def.color} stopOpacity="0.02" />
                  </linearGradient>
                </defs>

                {/* Horizontal grid + right-hand price axis. */}
                {yTicks.map((value, index) => {
                  const y = yOf(value);
                  // Hide a tick label the current-price pill would cover.
                  const covered = badgeCoversTick(value);
                  return (
                    <g key={`y-${index}`}>
                      <line
                        x1={margin.left}
                        x2={margin.left + plotWidth}
                        y1={y}
                        y2={y}
                        stroke="rgba(255,255,255,0.07)"
                        shapeRendering="crispEdges"
                      />
                      <text
                        x={margin.left + plotWidth + 8}
                        y={y + axisFontSize * 0.35}
                        fill="#8fa3b5"
                        fontSize={axisFontSize}
                        fontFamily="inherit"
                        opacity={covered ? 0 : 1}
                      >
                        {formatAxisPrice(value, fiat)}
                      </text>
                    </g>
                  );
                })}

                {/* Time axis. */}
                {xTicks.map((time, index) => (
                  <text
                    key={`x-${index}`}
                    x={xOf(time)}
                    y={height - 9}
                    fill="#7d8fa0"
                    fontSize={compact ? 10 : 11}
                    fontFamily="inherit"
                    textAnchor={index === 0 ? "start" : index === xTicks.length - 1 ? "end" : "middle"}
                  >
                    {formatTickTime(time, xDomain.end - xDomain.start)}
                  </text>
                ))}

                {/* Area + line for the primary series, thinner lines for the rest. */}
                {primary.drawn.length > 1 ? (
                  <path
                    d={linePath(primary.drawn, xOf, yOf) +
                      ` L${xOf(primary.drawn[primary.drawn.length - 1].t).toFixed(1)} ${(margin.top + plotHeight).toFixed(1)}` +
                      ` L${xOf(primary.drawn[0].t).toFixed(1)} ${(margin.top + plotHeight).toFixed(1)} Z`}
                    fill="url(#chart-area-fill)"
                  />
                ) : null}
                {seriesData.map((entry) => (
                  <path
                    key={entry.def.key}
                    d={linePath(entry.drawn, xOf, yOf)}
                    fill="none"
                    stroke={entry.def.color}
                    strokeWidth={entry.def.key === primary.def.key ? 2.4 : 1.6}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    opacity={entry.def.key === primary.def.key ? 1 : 0.92}
                  />
                ))}
                {/* Every visible line ends in a dot, so a one-sample series is still visible. */}
                {seriesData.map((entry) => {
                  const point = entry.drawn.length ? entry.drawn[entry.drawn.length - 1] : undefined;
                  if (!point) return null;
                  return (
                    <circle
                      key={`last-${entry.def.key}`}
                      cx={xOf(point.t)}
                      cy={yOf(point.v)}
                      r={entry.def.key === primary.def.key ? 4.5 : 3.5}
                      fill={entry.def.color}
                      stroke="#0e1420"
                      strokeWidth="2"
                    />
                  );
                })}

                {/* Current price: dotted guide and a pill on the axis. */}
                {badgeValue ? (
                  <g pointerEvents="none">
                    <line
                      x1={margin.left}
                      x2={margin.left + plotWidth}
                      y1={yOf(badgeValue.v)}
                      y2={yOf(badgeValue.v)}
                      stroke={primary.def.color}
                      strokeOpacity="0.5"
                      strokeDasharray="3 4"
                    />
                    <rect
                      x={margin.left + plotWidth + 3}
                      y={badgeY - badgeHeight / 2}
                      width={badgeWidth}
                      height={badgeHeight}
                      rx={badgeHeight / 2}
                      fill={primary.def.color}
                    />
                    <text
                      x={margin.left + plotWidth + 3 + badgeWidth / 2}
                      y={badgeY + (compact ? 3.5 : 4)}
                      fill="#06131b"
                      fontSize={compact ? 11 : 12}
                      fontWeight="700"
                      fontFamily="inherit"
                      textAnchor="middle"
                    >
                      {badgeLabel}
                    </text>
                  </g>
                ) : null}

                {/* Crosshair capture area — mouse hover, or press-and-drag on touch. */}
                <rect
                  className="chart-hit"
                  x={margin.left}
                  y={margin.top}
                  width={plotWidth}
                  height={plotHeight}
                  fill="transparent"
                  onPointerMove={onPointerMove}
                  onPointerDown={onPointerDown}
                  onPointerUp={onPointerEnd}
                  onPointerCancel={onPointerEnd}
                  onPointerLeave={() => {
                    setHoverTime(null);
                    setHoverY(null);
                  }}
                />

                {hover ? (
                  <g pointerEvents="none">
                    <line
                      x1={hoverX}
                      x2={hoverX}
                      y1={margin.top}
                      y2={margin.top + plotHeight}
                      stroke="rgba(255,255,255,0.3)"
                      strokeDasharray="3 3"
                    />
                    {hover.rows.map((row) => (
                      <circle
                        key={row.entry.def.key}
                        cx={xOf(row.point.t)}
                        cy={yOf(row.point.v)}
                        r="4.5"
                        fill={row.entry.def.color}
                        stroke="#0e1420"
                        strokeWidth="2"
                      />
                    ))}
                  </g>
                ) : null}
              </svg>

              {hover ? (
                <div
                  className="chart-tooltip"
                  style={{ left: tooltipLeft, width: tooltipWidth, top: tooltipTop }}
                  aria-hidden="true"
                >
                  <div className="chart-tooltip-time">{formatFullTime(hover.anchor.t)}</div>
                  {hover.rows.map((row, index) => (
                    <div className={`chart-tooltip-row${index === 0 ? " is-nearest" : ""}`} key={row.entry.def.key}>
                      <span className="chart-tooltip-label">
                        <span className="chart-chip-dot" style={{ background: row.entry.def.color, opacity: 1 }} />
                        {seriesLabel(row.entry.def)}
                      </span>
                      <b>{formatHistoryPrice(row.point.v, fiat)}</b>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="chart-panel-caption" aria-hidden="true">
                <span className="chart-panel-unit">USDT/{fiat} · {side === "buy" ? "Buy" : "Sell"}</span>
                <span className="chart-panel-hint">
                  {compact ? "Touch and drag to inspect" : "Hover the chart to inspect any moment"}
                </span>
              </div>
            </>
          )}
        </div>

        <div className="chart-stats-head">
          <h2>Range analysis</h2>
          {primary ? (
            <span className="chart-stats-source">
              <span className="chart-chip-dot" style={{ background: primary.def.color, opacity: 1 }} />
              {seriesLabel(primary.def)} · {side === "buy" ? "Buy" : "Sell"} · {range}
            </span>
          ) : null}
        </div>
        <div className="chart-stats summary-grid" aria-label="Range analysis">
          <div className="summary-card summary-current">
            <span className="summary-label">Current</span>
            <strong className="summary-value">
              {primaryStats ? formatHistoryPrice(primaryStats.last, fiat) : "—"}
            </strong>
            {primary ? (
              <span className="summary-note">
                <span className="chart-chip-dot" style={{ background: primary.def.color, opacity: 1 }} />
                {seriesLabel(primary.def)}
              </span>
            ) : null}
          </div>
          <div className="summary-card summary-change">
            <span className="summary-label">Change in range</span>
            <strong className="summary-value" style={{ color: changeColor }}>
              {primaryStats
                ? `${primaryStats.change >= 0 ? "+" : ""}${formatHistoryPrice(primaryStats.change, fiat)}`
                : "—"}
            </strong>
            {primaryStats && primaryStats.changePercent !== null ? (
              <span className="summary-note" style={{ color: changeColor }}>
                {primaryStats.changePercent >= 0 ? "+" : ""}
                {primaryStats.changePercent.toFixed(3)}%
              </span>
            ) : null}
          </div>
          <div className="summary-card">
            <span className="summary-label">Range high</span>
            <strong className="summary-value">{primaryStats ? formatHistoryPrice(primaryStats.high, fiat) : "—"}</strong>
          </div>
          <div className="summary-card">
            <span className="summary-label">Range low</span>
            <strong className="summary-value">{primaryStats ? formatHistoryPrice(primaryStats.low, fiat) : "—"}</strong>
          </div>
          <div className="summary-card">
            <span className="summary-label">Average</span>
            <strong className="summary-value">{primaryStats ? formatHistoryPrice(primaryStats.avg, fiat) : "—"}</strong>
          </div>
          <div className="summary-card">
            <span className="summary-label">Samples in range</span>
            <strong className="summary-value">{primaryStats ? primaryStats.count.toLocaleString("en-US") : "—"}</strong>
          </div>
        </div>

        <p className="chart-footnote" role="status">
          {actionNote
            ? actionNote
            : primaryStats
              ? `σ ${formatHistoryPrice(primaryStats.stdDev, fiat)} · range ${formatFullTime(primaryStats.startTime)} → ${formatFullTime(primaryStats.endTime)} · ${rangeSamples.length.toLocaleString("en-US")} ${fiat} samples in ${range} · latest ${lastSample ? formatFullTime(lastSample.t) : "—"} · source ${dbSettings ? HISTORY_DB_LABELS[dbSettings.driver] : "browser storage"}.`
              : `History is saved ${dbSettings ? `in ${HISTORY_DB_LABELS[dbSettings.driver]} and this browser` : "in this browser only"}. ${rangeSamples.length.toLocaleString("en-US")} ${fiat} samples in ${range}.`}
          {storageNote ? ` ${storageNote}` : ""}
        </p>

        {settingsOpen ? (
          <div
            className="chart-settings-overlay"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setSettingsOpen(false);
            }}
          >
            <div
              className="chart-settings-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="chart-settings-title"
              tabIndex={-1}
              ref={settingsDialogRef}
            >
              <div className="chart-settings-head">
                <div>
                  <span className="section-kicker">CHART TOOLS</span>
                  <h2 id="chart-settings-title">Settings</h2>
                </div>
                <button
                  type="button"
                  className="chart-settings-close"
                  aria-label="Close settings"
                  onClick={() => setSettingsOpen(false)}
                >
                  ×
                </button>
              </div>

              <section className="chart-settings-section" aria-label="History storage">
                <h3>
                  History storage
                  <span className="chart-settings-source">
                    {dbSettings ? HISTORY_DB_LABELS[dbSettings.driver] : "Browser"}
                  </span>
                </h3>
                <p>
                  Leave this on <b>Browser</b> and nothing changes: samples stay in this browser. Connect a database
                  and the chart reads from it instead, while the dashboard keeps writing both copies. The connection
                  string is saved in this browser and sent only to this app&apos;s <code>/api/history</code> route.
                </p>
                <div className="chart-storage-driver" role="group" aria-label="Choose where history is stored">
                  {(["browser", ...HISTORY_DB_DRIVERS] as const).map((driver) => (
                    <button
                      key={driver}
                      type="button"
                      className={draftDriver === driver ? "selected" : ""}
                      aria-pressed={draftDriver === driver}
                      disabled={storageStatus.kind === "saving" || clearingHistory}
                      onClick={() => setDraftDriver(driver)}
                    >
                      {driver === "browser" ? "Browser" : HISTORY_DB_LABELS[driver]}
                    </button>
                  ))}
                </div>
                {draftDriver !== "browser" ? (
                  <label className="chart-storage-url">
                    <span>Connection string</span>
                    <input
                      type="text"
                      value={draftUrl}
                      onChange={(event) => setDraftUrl(event.target.value)}
                      placeholder={HISTORY_DB_PLACEHOLDERS[draftDriver]}
                      spellCheck={false}
                      autoComplete="off"
                      maxLength={500}
                      disabled={storageStatus.kind === "saving" || clearingHistory}
                    />
                  </label>
                ) : null}
                <div className="chart-storage-buttons">
                  {draftDriver !== "browser" ? (
                    <button
                      type="button"
                      className="chart-export-button"
                      onClick={() => void saveStorage()}
                      disabled={storageStatus.kind === "saving" || clearingHistory}
                    >
                      {clearingHistory ? "Clearing…" : storageStatus.kind === "saving" ? "Working…" : "Save & test"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="chart-clear-button"
                    onClick={forgetDatabase}
                    disabled={!dbSettings || storageStatus.kind === "saving" || clearingHistory}
                  >
                    Use browser storage
                  </button>
                </div>
                {storageStatus.kind !== "idle" && storageStatus.message ? (
                  <p className={`chart-storage-status is-${storageStatus.kind}`} role="status">
                    {storageStatus.message}
                  </p>
                ) : null}
                <small>
                  Optional — the chart works with no input here. SQLite writes a local file (best on your own
                  machine or a server with disk); PostgreSQL and MySQL suit hosted deployments such as Vercel.
                  Browser storage is never deleted when you connect or disconnect a database.
                </small>
              </section>

              <section className="chart-settings-section" aria-label="Tracked ad">
                <h3>
                  Tracked ad
                  <span className="chart-settings-source">Ad #{adPosition}</span>
                </h3>
                <p>
                  Which ABA ad the chart history records — and which ad the price-move alerts watch. Ad #1 is the
                  best price (what the dashboard&apos;s first card shows); #2 is the second card, the default, so a
                  bait-priced first ad never drives the numbers. When fewer ads are live, the closest available ad
                  is used.
                </p>
                <label className="chart-storage-url">
                  <span>Ad position</span>
                  <select value={adPosition} onChange={(event) => changeAdPosition(event.target.value)}>
                    {Array.from({ length: Math.min(MAX_AD_POSITION, 10) }, (_, index) => index + 1).map((position) => (
                      <option key={position} value={position}>
                        Ad #{position}
                        {position === 1 ? " (best)" : position === 2 ? " (second)" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <small>{positionNote ?? "Saved in this browser — and in the database when one is connected, so every browser records the same ad."}</small>
              </section>

              <section className="chart-settings-section" aria-label="History data">
                <h3>History data</h3>
                <p>
                  Export downloads the current view — every sample in the selected range plus the computed
                  statistics — as <code>p2p-history-&lt;fiat&gt;-&lt;date&gt;.json</code> for later analysis. Clear
                  wipes the recording{dbSettings ? " from the database and this browser" : " for both fiat markets"}.
                </p>
                <div className="chart-storage-buttons">
                  <button
                    type="button"
                    className="chart-export-button"
                    onClick={exportHistory}
                    disabled={rangeSamples.length === 0 || seriesData.every((entry) => entry.points.length === 0) || clearingHistory}
                  >
                    Export JSON
                  </button>
                  <button
                    type="button"
                    className="chart-clear-button"
                    onClick={() => void clearHistory()}
                    disabled={(!dbSettings && !hasAnyHistory) || storageStatus.kind === "saving" || clearingHistory}
                  >
                    {clearingHistory ? "Clearing…" : "Clear history"}
                  </button>
                </div>
              </section>
            </div>
          </div>
        ) : null}

        <footer className="page-footer">
          <span className="footer-brand">
            <span className="brand-symbol small"><span /></span>
            P2P RADAR
          </span>
          <p>
            Indicative ABA Bank P2P prices recorded from Binance, OKX, Bybit, and Bitget. Averages and standard
            deviation are computed over the selected range; older samples are merged into 5- and 30-minute buckets.
            Confirm prices on the exchange before trading.
          </p>
          <span className="footer-time" suppressHydrationWarning>{new Date(now).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</span>
        </footer>
      </div>
    </main>
  );
}
