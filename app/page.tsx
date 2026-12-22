"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  arbitrageProfitPerThousand,
  blockedMerchantFromOffer,
  blockedMerchantKey,
  blockedMerchantLabel,
  compileMerchantBlocklist,
  DEFAULT_BLOCKED_MERCHANTS,
  DEFAULT_FIAT,
  EXCHANGES,
  findBlockedMerchant,
  findBlockingMerchant,
  hideBlockedOffers,
  INITIAL_MERCHANT_LIMIT,
  isAdmissiblePrice,
  isBlockableMerchantName,
  isOfferBlocked,
  MAX_BLOCKED_MERCHANTS,
  MERCHANTS_PER_SHOW_MORE,
  merchantBlocklistIsEmpty,
  mergeBlockedMerchant,
  normalizeBlockedMerchants,
  removeBlockedMerchant,
  type BlockedMerchant,
  type ExchangeId,
  type ExchangeQuote,
  type FiatCurrency,
  type MerchantBlocklist,
  type P2POffer,
  type P2PSide,
  type QuotesPayload,
  type SideQuote,
} from "@/lib/p2p";
import {
  BLOCKLIST_STORAGE_KEY,
  LEGACY_BLOCKLIST_STORAGE_KEY,
  blocklistEquals,
  readBlocklistSettings,
  readMerchantBlocklistCookieFromDocument,
  writeMerchantBlocklistCookie,
  type MerchantBlocklistSettings,
} from "@/lib/blocklist";
import {
  ALERT_SETTINGS_STORAGE_KEY,
  DEFAULT_ALERT_SETTINGS,
  MAX_ALERT_MESSAGE_LENGTH,
  MAX_ALERT_COOLDOWN_SECONDS,
  MAX_ALERT_MOVE_ABSOLUTE,
  MAX_ALERT_MOVE_PERCENT,
  isValidTelegramBotToken,
  isValidTelegramChatId,
  normalizeAlertSettings,
  type AlertSettings,
  type AlertSettingsIssue,
} from "@/lib/alert-settings";
import { insertTemplateVariable } from "@/lib/alert-template";
import {
  appendHistoryDb,
  extractHistorySample,
  loadHistoryAdPosition,
  loadHistoryDbSettings,
  recordHistorySample,
  saveHistoryAdPosition,
  syncHistoryAdPositionFromDb,
} from "@/lib/history";
import {
  buildMarketSnapshot,
  DEFAULT_PRICE_MOVE_TEMPLATE,
  formatPriceMoveAlert,
  sampleMarketSnapshot,
  samplePriceMovement,
  type MarketSnapshot,
} from "@/lib/price-alerts";

/** Dashboard refresh cadence; also the rate new history samples arrive. */
const REFRESH_MS = 7_000;

/** Display names for the exchange an advertiser ID belongs to. */
const EXCHANGE_NAMES: Partial<Record<ExchangeId, string>> = Object.fromEntries(
  EXCHANGES.map((exchange) => [exchange.id, exchange.name]),
);

function defaultBlocklistSettings(): MerchantBlocklistSettings {
  return { enabled: true, merchants: normalizeBlockedMerchants(DEFAULT_BLOCKED_MERCHANTS) };
}

/** Text inputs for every field, so a half-typed number never becomes NaN. */
interface AlertDraft {
  enabled: boolean;
  focusExchange: AlertSettings["focusExchange"];
  botToken: string;
  chatId: string;
  minMovePercent: string;
  minMoveAbsolute: string;
  cooldownSeconds: string;
  messageTemplate: string;
}

type AlertStatus = {
  kind: "idle" | "saving" | "saved" | "testing" | "sent" | "error";
  message?: string;
};

function settingsToDraft(settings: AlertSettings): AlertDraft {
  return {
    enabled: settings.enabled,
    focusExchange: settings.focusExchange,
    botToken: settings.botToken,
    chatId: settings.chatId,
    minMovePercent: String(settings.minMovePercent),
    minMoveAbsolute: String(settings.minMoveAbsolute),
    cooldownSeconds: String(settings.cooldownSeconds),
    messageTemplate: settings.messageTemplate,
  };
}

function draftToRaw(draft: AlertDraft): Record<string, unknown> {
  return {
    enabled: draft.enabled,
    focusExchange: draft.focusExchange,
    botToken: draft.botToken,
    chatId: draft.chatId,
    minMovePercent: draft.minMovePercent,
    minMoveAbsolute: draft.minMoveAbsolute,
    cooldownSeconds: draft.cooldownSeconds,
    messageTemplate: draft.messageTemplate,
  };
}

function draftToSettings(draft: AlertDraft): AlertSettings {
  return normalizeAlertSettings(draftToRaw(draft)).settings;
}

function readStoredAlertSettings(): AlertSettings | null {
  try {
    const raw = window.localStorage.getItem(ALERT_SETTINGS_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    return normalizeAlertSettings(parsed).settings;
  } catch {
    return null;
  }
}

const ALERT_ISSUE_MESSAGES: Record<AlertSettingsIssue, string> = {
  botToken: "That does not look like a bot token. It looks like 123456789:AA… from @BotFather.",
  chatId: "Chat ID must be a number (e.g. 123456789 or -1001234567890) or an @channelname.",
  credentialPair: "Enter both the bot token and the chat ID, or leave both blank to use the server's.",
  messageTemplate: `The custom message was shortened to ${MAX_ALERT_MESSAGE_LENGTH} characters.`,
};

function alertIssueMessage(issues: readonly AlertSettingsIssue[]): string {
  return issues.map((issue) => ALERT_ISSUE_MESSAGES[issue]).join(" ");
}

/**
 * Live prices when the dashboard has them (so the preview matches the page),
 * otherwise a stable sample that still renders the per-exchange placeholders.
 */
function alertPreviewSnapshot(quotes: QuotesPayload | null, fiat: FiatCurrency): MarketSnapshot {
  if (!quotes || quotes.fiat !== fiat) return sampleMarketSnapshot(fiat);
  const snapshot = buildMarketSnapshot(quotes.exchanges, fiat);
  return snapshot.exchanges.some((row) => row.buy !== null || row.sell !== null)
    ? snapshot
    : sampleMarketSnapshot(fiat);
}

/** The v2 payload, or the v1 names-only one, or nothing at all. */
function readStoredBlocklistSettings(): MerchantBlocklistSettings | null {
  try {
    const raw =
      window.localStorage.getItem(BLOCKLIST_STORAGE_KEY) ??
      window.localStorage.getItem(LEGACY_BLOCKLIST_STORAGE_KEY);
    if (raw === null) return null;
    return readBlocklistSettings(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/**
 * The cookie is what the API routes and other tabs use, so it wins when the two
 * agree. localStorage holds the complete list — a cookie that could not fit is
 * trimmed — so the fuller copy always takes precedence, and neither source
 * being present leaves the built-in defaults.
 */
function readBrowserBlocklistSettings(): MerchantBlocklistSettings {
  const fromCookie = readMerchantBlocklistCookieFromDocument();
  const fromStorage = readStoredBlocklistSettings();

  if (fromStorage && (!fromCookie || fromStorage.merchants.length > fromCookie.merchants.length)) {
    return fromStorage;
  }
  return fromCookie ?? fromStorage ?? defaultBlocklistSettings();
}

function formatPrice(value: number, fiat: FiatCurrency): string {
  const digits = fiat === "USD" ? 4 : 0;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: fiat,
    minimumFractionDigits: fiat === "USD" ? 3 : 0,
    maximumFractionDigits: fiat === "USD" ? digits : 2,
  }).format(value);
}

/** Signed fiat amount for the per-1,000 figure, e.g. "+$2.99" (USD) or "+KHR 5". */
function formatPerThousand(value: number, fiat: FiatCurrency): string {
  const sign = value < 0 ? "-" : "+";
  const amount = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: fiat,
    minimumFractionDigits: fiat === "USD" ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(Math.abs(value));
  return `${sign}${amount}`;
}

/** "1,000 fiat traded" base label matching the selected market. */
function thousandTradedLabel(fiat: FiatCurrency): string {
  return fiat === "USD" ? "$1,000 traded" : "1,000 KHR traded";
}

function formatLimit(value: number, fiat: FiatCurrency): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: fiat,
    maximumFractionDigits: fiat === "USD" ? 2 : 0,
  }).format(value);
}

function formatCount(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

function getExchangeName(id: ExchangeId): string {
  return EXCHANGES.find((exchange) => exchange.id === id)?.name ?? id;
}

/** Link to the merchant's public P2P advertiser page; retain a market fallback if its ID is absent. */
function getOfferAdUrl(offer: P2POffer): string {
  const advertiser = offer.merchantId ? encodeURIComponent(offer.merchantId) : "";
  const tradeType = offer.side === "buy" ? "SELL" : "BUY";
  const market = `${offer.fiat.toLowerCase()}?asset=USDT&fiat=${offer.fiat}&tradeType=${tradeType}`;
  switch (offer.exchange) {
    case "binance":
      return advertiser
        ? `https://p2p.binance.com/en/advertiserDetail?advertiserNo=${advertiser}&tradeType=${tradeType}`
        : `https://p2p.binance.com/en/trade/${offer.side === "buy" ? "sell" : "buy"}/USDT?fiat=${offer.fiat}`;
    case "okx":
      return `https://www.okx.com/p2p-markets/${offer.fiat.toLowerCase()}/buy-usdt${advertiser ? `?merchantId=${advertiser}` : ""}`;
    case "bybit":
      return `https://www.bybit.com/fiat/trade/otc/${offer.side === "buy" ? "buy" : "sell"}/USDT/${offer.fiat}${advertiser ? `?userId=${advertiser}` : ""}`;
    case "bitget":
      return `https://www.bitget.com/p2p-trade/${market}${advertiser ? `&merchantId=${advertiser}` : ""}`;
  }
}

function getUpdatedTime(value: string | null | undefined): string {
  if (!value) return "Waiting for first refresh";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Updated just now";
  return `Updated ${new Intl.DateTimeFormat("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date)}`;
}

function RefreshIcon({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg className={spinning ? "refresh-icon spinning" : "refresh-icon"} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M16.1 7.2A6.5 6.5 0 0 0 4.7 5.1L3.1 6.7M3.1 6.7V3.8M3.1 6.7H6M3.9 12.8A6.5 6.5 0 0 0 15.3 15l1.6-1.6m0 0v2.9m0-2.9H14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function TrendIcon({ direction }: { direction: "up" | "down" }) {
  return (
    <svg className={`trend-icon ${direction}`} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      {direction === "up" ? (
        <path d="M4 13.5 8 9.5l3 3L16 7.5M11.5 7.5H16v4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="m4 6.5 4 4 3-3 5 5M11.5 12.5H16V8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  );
}

function BankMark() {
  return (
    <span className="bank-mark" aria-hidden="true">
      <svg viewBox="0 0 20 20" fill="none">
        <path d="m2.5 7 7.5-4 7.5 4M4.5 8.5v6m3.65-6v6m3.7-6v6m3.65-6v6M3 16h14M2 18h16" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

/** Circle-slash mark for the per-merchant block toggle on an offer card. */
function BlockIcon() {
  return (
    <svg className="block-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4.15 4.15 11.85 11.85" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function OfferCard({
  offer,
  index,
  side,
  fiat,
  blocklist,
  blocklistFull,
  onToggleBlock,
}: {
  offer: P2POffer;
  index: number;
  side: P2PSide;
  fiat: FiatCurrency;
  blocklist: MerchantBlocklist;
  blocklistFull: boolean;
  onToggleBlock: (offer: P2POffer) => void;
}) {
  const limit = offer.minFiat !== null || offer.maxFiat !== null
    ? `${offer.minFiat !== null ? formatLimit(offer.minFiat, fiat) : "—"} – ${offer.maxFiat !== null ? formatLimit(offer.maxFiat, fiat) : "—"}`
    : "Limits not provided";
  const activity = [
    offer.tradeCount !== null ? `${formatCount(offer.tradeCount)} trades` : null,
    offer.completionRate !== null ? `${Math.round(offer.completionRate)}% completion` : null,
  ].filter(Boolean).join(" · ");
  // Blocked offers stay visible only while block mode is off, where the same
  // button unblocks them. A card is blockable when it has a name or an ID.
  const blocked = isOfferBlocked(offer, blocklist);
  const canBlock = blocked || (!blocklistFull && blockedMerchantFromOffer(offer) !== null);
  const label = offer.merchantName || `${getExchangeName(offer.exchange)} advertiser`;
  const adUrl = getOfferAdUrl(offer);

  return (
    <article
      className={`offer-card offer-card-link ${index === 0 ? "is-best" : ""}`}
      role="link"
      tabIndex={0}
      aria-label={`Open ${label}'s ${side} USDT ad on ${getExchangeName(offer.exchange)} in a new tab`}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        window.open(adUrl, "_blank", "noopener,noreferrer");
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          window.open(adUrl, "_blank", "noopener,noreferrer");
        }
      }}
    >
      <div className="offer-card-top">
        <div className="merchant-title" title={offer.merchantName}>
          <span className="merchant-avatar">{offer.merchantName.slice(0, 1).toUpperCase()}</span>
          <span className="merchant-name">{offer.merchantName}</span>
        </div>
        <div className="offer-card-actions">
          {index === 0 ? <span className="best-pill">BEST</span> : <span className="rank-pill">{String(index + 1).padStart(2, "0")}</span>}
          {canBlock ? (
            <button
              type="button"
              className={`offer-block-button ${blocked ? "is-blocked" : ""}`}
              aria-pressed={blocked}
              aria-label={blocked ? `Unblock ${label} on all exchanges` : `Block ${label} on all exchanges`}
              title={blocked
                ? "Blocked on every exchange — click to show this merchant again"
                : `Block ${label} on all exchanges, both sides, USD and KHR`}
              onClick={() => onToggleBlock(offer)}
            >
              <BlockIcon />
            </button>
          ) : null}
        </div>
      </div>
      <div className="offer-price-line">
        <strong>{formatPrice(offer.price, fiat)}</strong>
        <span>/ USDT</span>
      </div>
      <div className="offer-meta-line">
        <span className="aba-tag" title={offer.paymentMethods.join(", ")}><BankMark /> ABA Bank</span>
        {offer.verified ? <span className="pro-tag">Verified</span> : null}
      </div>
      <div className="offer-divider" />
      <div className="offer-foot">
        <span className="limit-label">Limit</span>
        <span className="limit-value">{limit}</span>
      </div>
      <div className="merchant-stats">{activity || "Merchant activity not listed"}</div>
      <span className="sr-only">{side === "buy" ? "Buy from" : "Sell to"} this merchant on {getExchangeName(offer.exchange)}</span>
    </article>
  );
}

/**
 * The amber "N ads hidden by your blocklist" note. The merchants behind the
 * count collapse behind a single toggle — names and unblock buttons appear
 * only once it is clicked, so the chips cannot be hit by an accidental click.
 */
function BlocklistHiddenNote({
  hiddenCount,
  merchants,
  offers,
  fiat,
  revealed,
  onToggleReveal,
  onUnblock,
}: {
  hiddenCount: number;
  merchants: readonly BlockedMerchant[];
  offers: readonly P2POffer[];
  fiat: FiatCurrency;
  revealed: boolean;
  onToggleReveal: () => void;
  onUnblock: (merchant: BlockedMerchant) => void;
}) {
  return (
    <div
      className="blocklist-hidden-note"
      title="Blocked merchants are dropped before ranking on every exchange, so a hidden ad is replaced by the next eligible one."
    >
      <span className="blocklist-hidden-note-text">
        <BlockIcon /> {hiddenCount} ad{hiddenCount === 1 ? "" : "s"} hidden by your blocklist
      </span>
      {merchants.length > 0 ? (
        <>
          <button
            type="button"
            className="blocklist-dropdown-toggle"
            aria-expanded={revealed}
            onClick={onToggleReveal}
          >
            {revealed ? "▴ Hide list" : `▾ ${merchants.length} blocked — show list`}
          </button>
          {revealed ? (
            <span className="blocklist-hidden-merchants" aria-label="Merchants your blocklist is hiding">
              {merchants.map((merchant, index) => {
                const key = blockedMerchantKey(merchant);
                const label = blockedMerchantLabel(merchant, EXCHANGE_NAMES);
                const blockedPrices = offers
                  .filter((offer) => {
                    const blocker = findBlockingMerchant(offer, merchants);
                    return blocker ? blockedMerchantKey(blocker) === key : false;
                  })
                  .map((offer) => formatPrice(offer.price, fiat));
                const priceLabel = [...new Set(blockedPrices)].join(" / ");
                return (
                  <span className="merchant-blocklist-chip" key={key || `hidden-${index}`}>
                    {label}{priceLabel ? <b className="blocked-offer-price">{priceLabel}</b> : null}
                    <button
                      type="button"
                      title="Unblock on all exchanges, both sides, USD and KHR"
                      aria-label={`Unblock ${label} on all exchanges`}
                      onClick={() => onUnblock(merchant)}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </span>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function OfferSide({
  side,
  quote,
  fiat,
  loading,
  blocklist,
  blocklistFull,
  onToggleBlock,
  onUnblockMerchant,
  onRetry,
}: {
  side: P2PSide;
  quote: SideQuote | undefined;
  fiat: FiatCurrency;
  loading: boolean;
  blocklist: MerchantBlocklist;
  blocklistFull: boolean;
  onToggleBlock: (offer: P2POffer) => void;
  onUnblockMerchant: (merchant: BlockedMerchant) => void;
  onRetry: () => void;
}) {
  const [visibleCount, setVisibleCount] = useState(INITIAL_MERCHANT_LIMIT);
  const title = side === "buy" ? "Buy USDT" : "Sell USDT";
  const description = side === "buy" ? "Lowest advertiser rate first" : "Highest advertiser rate first";
  const sideClass = side === "buy" ? "buy" : "sell";
  const offers = quote?.status === "live" ? quote.offers : [];
  const visibleOffers = offers.slice(0, visibleCount);
  const hasMore = visibleCount < offers.length;
  const nextCount = Math.min(MERCHANTS_PER_SHOW_MORE, offers.length - visibleCount);
  const hiddenCount = quote?.hiddenByBlocklist ?? 0;
  const hiddenMerchants = quote?.hiddenMerchants ?? [];
  const [hiddenRevealed, setHiddenRevealed] = useState(false);
  // Nothing hidden anymore: start the next note collapsed again.
  useEffect(() => {
    if (hiddenCount === 0) setHiddenRevealed(false);
  }, [hiddenCount]);

  return (
    <section className={`side-panel ${sideClass}`} aria-label={`${title} offers`}>
      <div className="side-heading">
        <div className="side-icon"><TrendIcon direction={side === "buy" ? "down" : "up"} /></div>
        <div className="side-heading-copy">
          <h3>{title}</h3>
          <p>{description}</p>
        </div>
        <span className="merchant-count">{quote?.status === "live" ? `${visibleOffers.length}/${offers.length}` : "0"}</span>
      </div>
      {hiddenCount > 0 ? (
        <BlocklistHiddenNote
          hiddenCount={hiddenCount}
          merchants={hiddenMerchants}
          offers={quote?.hiddenOffers ?? []}
          fiat={fiat}
          revealed={hiddenRevealed}
          onToggleReveal={() => setHiddenRevealed((value) => !value)}
          onUnblock={onUnblockMerchant}
        />
      ) : null}

      {loading && !quote ? (
        <div className="offer-list" aria-label="Loading offers">
          <div className="offer-skeleton"><span /><span /><span /></div>
          <div className="offer-skeleton second"><span /><span /><span /></div>
        </div>
      ) : quote?.status === "live" ? (
        <>
          <div className="offer-list">
            {visibleOffers.map((offer, index) => (
              <OfferCard
                key={`${offer.id}-${offer.merchantId ?? offer.merchantName}`}
                offer={offer}
                index={index}
                side={side}
                fiat={fiat}
                blocklist={blocklist}
                blocklistFull={blocklistFull}
                onToggleBlock={onToggleBlock}
              />
            ))}
          </div>
          {offers.length > INITIAL_MERCHANT_LIMIT ? (
            <button
              className="show-more-button"
              type="button"
              aria-expanded={visibleCount > INITIAL_MERCHANT_LIMIT}
              onClick={() => setVisibleCount((current) => (
                current >= offers.length
                  ? INITIAL_MERCHANT_LIMIT
                  : Math.min(current + MERCHANTS_PER_SHOW_MORE, offers.length)
              ))}
            >
              {hasMore ? `Show ${nextCount} more merchant${nextCount === 1 ? "" : "s"}` : "Show fewer"}
              <span aria-hidden="true">{hasMore ? "↓" : "↑"}</span>
            </button>
          ) : null}
        </>
      ) : (
        <div className={`empty-state ${quote?.status === "error" ? "is-error" : ""}`}>
          <span className="empty-state-icon">{quote?.status === "error" ? "!" : "—"}</span>
          <p>{quote?.status === "error" ? "Feed unavailable" : quote?.status === "empty" ? quote.message ?? "No ABA Bank ads found" : "Waiting for market data"}</p>
          <span>{quote?.status === "error" ? (quote.message || "The exchange did not return a usable response.") : "Only ads that list ABA Bank are shown."}</span>
          {quote?.status === "error" ? <button className="feed-retry-button" type="button" onClick={onRetry} disabled={loading}>↻ {loading ? "Retrying all markets…" : "Retry all markets"}</button> : null}
        </div>
      )}
    </section>
  );
}

/** Above this many entries the blocklist collapses into a dropdown, so a long
 * list cannot fill the panel — and its unblock buttons cannot be hit by an
 * accidental click. The × exists only while the dropdown is open. */
const BLOCKLIST_DROPDOWN_THRESHOLD = 4;

function BlocklistChipList({
  merchants,
  open,
  onToggle,
  onRemove,
}: {
  merchants: readonly BlockedMerchant[];
  open: boolean;
  onToggle: () => void;
  onRemove: (key: string) => void;
}) {
  if (merchants.length === 0) {
    return <span className="merchant-blocklist-empty">No merchant names blocked.</span>;
  }
  const collapsible = merchants.length > BLOCKLIST_DROPDOWN_THRESHOLD;
  if (collapsible && !open) {
    return (
      <button type="button" className="blocklist-dropdown-toggle" aria-expanded={false} onClick={onToggle}>
        ▾ {merchants.length} blocked — show list
      </button>
    );
  }
  return (
    <>
      {merchants.map((merchant, index) => {
        const key = blockedMerchantKey(merchant);
        const label = blockedMerchantLabel(merchant, EXCHANGE_NAMES);
        return (
          <span className="merchant-blocklist-chip" key={key || `entry-${index}`}>
            {label}
            {merchant.ids.length > 0 ? (
              <span
                className="blocklist-chip-ids"
                title={merchant.ids
                  .map((id) => `${EXCHANGE_NAMES[id.exchange] ?? id.exchange} advertiser ID ${id.merchantId}`)
                  .join("\n")}
              >
                ID {merchant.ids.length}
              </span>
            ) : null}
            <button type="button" aria-label={`Unblock ${label} on all exchanges`} onClick={() => onRemove(key)}>×</button>
          </span>
        );
      })}
      {collapsible ? (
        <button type="button" className="blocklist-dropdown-toggle" aria-expanded={true} onClick={onToggle}>
          ▴ Hide list
        </button>
      ) : null}
    </>
  );
}

function MerchantBlocklistPanel({
  settings,
  onChange,
}: {
  settings: MerchantBlocklistSettings;
  onChange: (settings: MerchantBlocklistSettings) => void;
}) {
  const [draft, setDraft] = useState("");
  const [listOpen, setListOpen] = useState(false);
  const trimmedDraft = draft.trim();
  const alreadyBlocked = findBlockedMerchant(settings.merchants, trimmedDraft) !== null;
  // Anonymous ads all share one placeholder name, so a typed block is only
  // meaningful when it identifies a real advertiser.
  const blockable = isBlockableMerchantName(trimmedDraft);
  const atCap = settings.merchants.length >= MAX_BLOCKED_MERCHANTS;
  const canAdd = trimmedDraft.length > 0 && blockable && !alreadyBlocked && !atCap;

  function addMerchant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canAdd) return;
    const addition: BlockedMerchant = { name: trimmedDraft, ids: [] };
    onChange({
      // Blocking from the panel is an intent to hide, so it turns block mode on.
      enabled: true,
      merchants: mergeBlockedMerchant(settings.merchants, addition),
    });
    setDraft("");
  }

  function removeMerchant(key: string) {
    onChange({ ...settings, merchants: removeBlockedMerchant(settings.merchants, key) });
  }

  return (
    <section className="merchant-blocklist-panel" aria-label="Merchant blocklist">
      <div className="merchant-blocklist-header">
        <div>
          <span className="section-kicker">MERCHANT FILTER</span>
          <h2>Blocklist <span className="blocklist-count">{settings.merchants.length}/{MAX_BLOCKED_MERCHANTS}</span></h2>
          <p>Blocked merchants are hidden on all {EXCHANGES.length} exchanges, both sides, USD and KHR — or use the block button on any offer card.</p>
        </div>
        <button
          className={`blocklist-mode-toggle ${settings.enabled ? "is-active" : ""}`}
          type="button"
          aria-pressed={settings.enabled}
          onClick={() => onChange({ ...settings, enabled: !settings.enabled })}
        >
          <span className="blocklist-mode-dot" />
          Block mode {settings.enabled ? "on" : "off"}
        </button>
      </div>
      <form className="blocklist-add-form" onSubmit={addMerchant}>
        <label className="sr-only" htmlFor="merchant-blocklist-input">Merchant name to block on all exchanges</label>
        <input
          id="merchant-blocklist-input"
          type="text"
          maxLength={80}
          value={draft}
          placeholder="Type a merchant name to block everywhere"
          onChange={(event) => setDraft(event.target.value)}
          disabled={atCap}
        />
        <button type="submit" disabled={!canAdd}>Block on all exchanges</button>
      </form>
      {trimmedDraft.length > 0 && !blockable ? (
        <p className="merchant-blocklist-warning" role="status">
          “{trimmedDraft}” is the placeholder anonymous ads share, so it cannot be blocked by name. Use the block button on the ad itself and it is matched by advertiser ID instead.
        </p>
      ) : null}
      <div
        className={`merchant-blocklist-list${
          settings.merchants.length > BLOCKLIST_DROPDOWN_THRESHOLD && listOpen ? " is-scrollable" : ""
        }`}
        aria-label="Blocked merchants"
      >
        <BlocklistChipList
          merchants={settings.merchants}
          open={listOpen}
          onToggle={() => setListOpen((value) => !value)}
          onRemove={removeMerchant}
        />
      </div>
      <p className="merchant-blocklist-note">
        {settings.enabled
          ? "Names match ignoring case, spaces and punctuation, so one block covers the same merchant on every exchange; each block also keeps its exchange advertiser ID. Saved in this browser and sent with every refresh, so alerts skip these merchants too."
          : `Block mode is off — ${settings.merchants.length} saved ${settings.merchants.length === 1 ? "entry" : "entries"} are listed but nothing is hidden.`}
      </p>
    </section>
  );
}

function AlertSettingsPanel({
  draft,
  saved,
  status,
  server,
  fiat,
  previewTime,
  snapshot,
  onChange,
  onSave,
  onReset,
  onTest,
}: {
  draft: AlertDraft;
  saved: AlertSettings | null;
  status: AlertStatus;
  server: QuotesPayload["alerts"] | null;
  fiat: FiatCurrency;
  previewTime: string | null;
  snapshot: MarketSnapshot;
  onChange: (next: AlertDraft) => void;
  onSave: () => void;
  onReset: () => void;
  onTest: () => void;
}) {
  const update = (patch: Partial<AlertDraft>) => onChange({ ...draft, ...patch });
  const usingBrowser = saved !== null;
  const serverTelegram = server?.telegramSource === "server";
  const customMessage = draft.messageTemplate.trim().length > 0;
  const preview = previewTime
    ? formatPriceMoveAlert([samplePriceMovement(fiat)], new Date(previewTime), {
        template: customMessage ? draft.messageTemplate : null,
        minMovePercent: Number.parseFloat(draft.minMovePercent) || 0,
        minMoveAbsolute: Number.parseFloat(draft.minMoveAbsolute) || 0,
        snapshot,
      })
    : "";
  const tokenValid = draft.botToken.trim() === "" || isValidTelegramBotToken(draft.botToken);
  const messageRef = useRef<HTMLTextAreaElement | null>(null);

  /** Chips write into the custom message at the caret, so the box builds itself. */
  const insertVariable = (variable: string) => {
    const textarea = messageRef.current;
    const current = draft.messageTemplate;
    const start = textarea?.selectionStart ?? current.length;
    const end = textarea?.selectionEnd ?? current.length;
    const next = insertTemplateVariable(current, start, end, variable, MAX_ALERT_MESSAGE_LENGTH);
    update({ messageTemplate: next.text });
    requestAnimationFrame(() => {
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(next.caret, next.caret);
    });
  };

  const variableChips = (placeholders: readonly string[]) => (
    <span className="alert-var-chips">
      {placeholders.map((placeholder) => (
        <button
          key={placeholder}
          type="button"
          className="alert-var-chip"
          title={`Add ${placeholder} to the message`}
          onClick={() => insertVariable(placeholder)}
        >
          {placeholder}
        </button>
      ))}
    </span>
  );

  const chatValid = draft.chatId.trim() === "" || isValidTelegramChatId(draft.chatId);
  const pairValid = credentialsPaired(draft);

  return (
    <section className="alert-settings-panel" id="telegram-alerts" aria-label="Telegram alert settings">
      <div className="alert-settings-header">
        <div>
          <span className="section-kicker">TELEGRAM ALERTS</span>
          <h2>
            Bot &amp; alert settings
            <span
              className={`alert-settings-chip ${usingBrowser ? "is-browser" : serverTelegram ? "is-server" : "is-off"}`}
            >
              {usingBrowser ? "This browser" : serverTelegram ? "Server bot" : "Not configured"}
            </span>
          </h2>
          <p>
            Alerts are delivered by a Telegram bot. These settings are saved in this browser only and
            sent with its refreshes — leave the token and chat ID blank to use the server&apos;s
            {" "}<code>TELEGRAM_BOT_TOKEN</code> / <code>TELEGRAM_CHAT_ID</code>.
          </p>
        </div>
        <button
          className={`alert-mode-toggle ${draft.enabled ? "is-active" : ""}`}
          type="button"
          aria-pressed={draft.enabled}
          onClick={() => update({ enabled: !draft.enabled })}
        >
          <span className="alert-mode-dot" />
          Price moves {draft.enabled ? "on" : "off"}
        </button>
      </div>

      <div className="alert-settings-grid">
        <div className={`alert-field ${tokenValid ? "" : "is-invalid"}`}>
          <label htmlFor="alert-bot-token">Bot token</label>
          <input
            id="alert-bot-token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            value={draft.botToken}
            placeholder="123456789:AA…"
            onChange={(event) => update({ botToken: event.target.value })}
          />
          <span className="alert-field-hint">From @BotFather. Blank uses the server token.</span>
        </div>
        <div className={`alert-field ${chatValid ? "" : "is-invalid"}`}>
          <label htmlFor="alert-chat-id">Chat ID</label>
          <input
            id="alert-chat-id"
            type="text"
            autoComplete="off"
            spellCheck={false}
            maxLength={80}
            value={draft.chatId}
            placeholder="123456789"
            onChange={(event) => update({ chatId: event.target.value })}
          />
          <span className="alert-field-hint">Message the bot /start once, then use its chat id.</span>
        </div>
      </div>
      {!pairValid ? (
        <p className="alert-settings-warning" role="status">
          Enter both the bot token and the chat ID, or leave both blank to use the server&apos;s bot.
        </p>
      ) : null}

      <div className="alert-settings-grid alert-settings-numbers">
        <div className="alert-field">
          <label htmlFor="alert-focus-exchange">CEX to watch</label>
          <select
            id="alert-focus-exchange"
            value={draft.focusExchange}
            onChange={(event) => update({ focusExchange: event.target.value as AlertSettings["focusExchange"] })}
          >
            <option value="all">All exchanges</option>
            {EXCHANGES.map((exchange) => <option key={exchange.id} value={exchange.id}>{exchange.name}</option>)}
          </select>
          <span className="alert-field-hint">Only price changes on this exchange trigger alerts.</span>
        </div>
        <div className="alert-field">
          <label htmlFor="alert-min-percent">Minimum move %</label>
          <input
            id="alert-min-percent"
            type="number"
            min={0}
            max={MAX_ALERT_MOVE_PERCENT}
            step="0.01"
            value={draft.minMovePercent}
            onChange={(event) => update({ minMovePercent: event.target.value })}
          />
          <span className="alert-field-hint">0 alerts on every change.</span>
        </div>
        <div className="alert-field">
          <label htmlFor="alert-min-absolute">Minimum move {fiat}/USDT</label>
          <input
            id="alert-min-absolute"
            type="number"
            min={0}
            max={MAX_ALERT_MOVE_ABSOLUTE}
            step="0.0001"
            value={draft.minMoveAbsolute}
            onChange={(event) => update({ minMoveAbsolute: event.target.value })}
          />
          <span className="alert-field-hint">e.g. 0.001 = $0.001.</span>
        </div>
        <div className="alert-field">
          <label htmlFor="alert-cooldown">Cooldown (seconds)</label>
          <input
            id="alert-cooldown"
            type="number"
            min={0}
            max={MAX_ALERT_COOLDOWN_SECONDS}
            step="30"
            value={draft.cooldownSeconds}
            onChange={(event) => update({ cooldownSeconds: event.target.value })}
          />
          <span className="alert-field-hint">0 alerts on every move.</span>
        </div>
      </div>

      <div className="alert-field">
        <label htmlFor="alert-template">Custom message</label>
        <textarea
          id="alert-template"
          ref={messageRef}
          rows={4}
          maxLength={MAX_ALERT_MESSAGE_LENGTH}
          value={draft.messageTemplate}
          placeholder={DEFAULT_PRICE_MOVE_TEMPLATE}
          onChange={(event) => update({ messageTemplate: event.target.value })}
        />
        <span className="alert-field-hint">
          Blank uses the built-in message. Tap a placeholder to add it where the cursor is — the
          preview below updates as you build the message.
        </span>
        <span className="alert-field-hint">
          This move:{` `}
          {variableChips([
            "{arrow}",
            "{exchange}",
            "{side}",
            "{previousPrice}",
            "{price}",
            "{changePercent}",
            "{merchant}",
            "{checkedAt}",
          ])}
        </span>
        <span className="alert-field-hint">
          Every exchange, buy then sell:{` `}
          {variableChips([
            "{binanceBuy}",
            "{binanceSell}",
            "{okxBuy}",
            "{okxSell}",
            "{bybitBuy}",
            "{bybitSell}",
            "{bitgetBuy}",
            "{bitgetSell}",
          ])}
        </span>
        <span className="alert-field-hint">
          Whole market:{` `}
          {variableChips(["{allPrices}", "{buyPrices}", "{sellPrices}", "{bestBuy}", "{bestSell}"])}
          {` `}— unknown placeholders are left as written.
        </span>
      </div>

      {preview ? (
        <div className="alert-preview-wrap">
          <span className="alert-preview-label">Preview</span>
          <pre className="alert-preview">{preview}</pre>
        </div>
      ) : null}

      <div className="alert-actions">
        <button className="alert-primary-button" type="button" onClick={onSave}>
          Save settings
        </button>
        <button
          className="alert-secondary-button"
          type="button"
          onClick={onTest}
          disabled={status.kind === "testing" || !pairValid}
        >
          {status.kind === "testing" ? "Sending…" : "Send test message"}
        </button>
        {usingBrowser ? (
          <button className="alert-ghost-button" type="button" onClick={onReset}>
            Use server settings
          </button>
        ) : null}
        <span className={`alert-settings-status is-${status.kind}`} role="status">
          {status.message ?? ""}
        </span>
      </div>
      <p className="alert-settings-note">
        {usingBrowser
          ? "Saved in this browser. Every dashboard refresh uses these settings; other visitors and the scheduled check keep using the server configuration."
          : server
            ? `Using the server configuration: price moves ${server.priceMove.enabled ? "on" : "off"}, threshold ${server.priceMove.minMovePercent}% / ${server.priceMove.minMoveAbsolute} ${fiat}/USDT, cooldown ${server.priceMove.cooldownSeconds}s.`
            : "Loading the server alert configuration…"}
      </p>
    </section>
  );
}

/** Both credentials filled in, or none — a lone field would silently fall back. */
function credentialsPaired(draft: AlertDraft): boolean {
  return Boolean(draft.botToken.trim()) === Boolean(draft.chatId.trim());
}

function ExchangeCard({
  exchange,
  quote,
  fiat,
  loading,
  blocklist,
  blocklistFull,
  onToggleBlock,
  onUnblockMerchant,
  onRetry,
}: {
  exchange: (typeof EXCHANGES)[number];
  quote: ExchangeQuote | undefined;
  fiat: FiatCurrency;
  loading: boolean;
  blocklist: MerchantBlocklist;
  blocklistFull: boolean;
  onToggleBlock: (offer: P2POffer) => void;
  onUnblockMerchant: (merchant: BlockedMerchant) => void;
  onRetry: () => void;
}) {
  const isLive = quote?.buy.status === "live" || quote?.sell.status === "live";
  const isError = quote?.buy.status === "error" || quote?.sell.status === "error";
  const allError = quote?.buy.status === "error" && quote?.sell.status === "error";
  const stateLabel = loading && !quote ? "CONNECTING" : isLive ? "LIVE" : allError ? "OFFLINE" : isError ? "PARTIAL" : quote ? "NO MATCH" : "READY";
  // Spread and $ per $1,000 at this exchange's best prices — shown on every
  // card with both sides live, in gold only when the alert threshold is hit.
  const arb = quote?.arbitrage && quote.buy.status === "live" && quote.sell.status === "live"
    ? quote.arbitrage
    : null;

  return (
    <article className="exchange-card">
      <header className="exchange-card-header">
        <div className="exchange-identity">
          <span className={`exchange-mark mark-${exchange.id}`} style={{ "--exchange-color": exchange.color } as React.CSSProperties}>
            {exchange.monogram}
          </span>
          <div>
            <h2>{exchange.name}</h2>
            <p>USDT / {fiat}</p>
          </div>
        </div>
        {arb ? (
          <span
            className={`arb-pill${arb.opportunity ? "" : " arb-pill-muted"}`}
            title={arb.opportunity
              ? `Best sell price beats best buy price on this exchange — arbitrage alert threshold reached (${arb.spreadPercent.toFixed(3)}% profit, ≈ ${formatPerThousand(arb.profitPerThousand, fiat)} per ${thousandTradedLabel(fiat)}, before fees)`
              : `Best sell vs best buy spread on this exchange (${arb.spreadPercent.toFixed(3)}% profit, ≈ ${formatPerThousand(arb.profitPerThousand, fiat)} per ${thousandTradedLabel(fiat)}, before fees)`}
          >
            {arb.opportunity ? "ARB " : ""}{arb.spreadPercent >= 0 ? "+" : ""}{arb.spreadPercent.toFixed(2)}% · {formatPerThousand(arb.profitPerThousand, fiat)}/1K
          </span>
        ) : null}
        <span className={`exchange-state ${isLive ? "state-live" : isError ? "state-error" : ""}`}>
          <span className="state-dot" />{stateLabel}
        </span>
      </header>
      <div className="exchange-card-body">
        <OfferSide
          key={`${exchange.id}-${fiat}-buy`}
          side="buy"
          quote={quote?.buy}
          fiat={fiat}
          loading={loading}
          blocklist={blocklist}
          blocklistFull={blocklistFull}
          onToggleBlock={onToggleBlock}
          onUnblockMerchant={onUnblockMerchant}
          onRetry={onRetry}
        />
        <OfferSide
          key={`${exchange.id}-${fiat}-sell`}
          side="sell"
          quote={quote?.sell}
          fiat={fiat}
          loading={loading}
          blocklist={blocklist}
          blocklistFull={blocklistFull}
          onToggleBlock={onToggleBlock}
          onUnblockMerchant={onUnblockMerchant}
          onRetry={onRetry}
        />
      </div>
    </article>
  );
}

function SummaryCard({
  kind,
  title,
  offer,
  fiat,
  detail,
  subDetail,
}: {
  kind: "buy" | "sell" | "spread";
  title: string;
  offer?: P2POffer;
  fiat: FiatCurrency;
  detail?: string | null;
  subDetail?: string | null;
}) {
  const icon = kind === "buy" ? "↓" : kind === "sell" ? "↑" : "↔";
  return (
    <article className={`summary-card summary-${kind}`}>
      <div className="summary-label"><span className="summary-icon">{icon}</span>{title}</div>
      <strong className="summary-value">{offer ? formatPrice(offer.price, fiat) : detail || "—"}</strong>
      <span className="summary-detail">
        {offer ? <><b>{getExchangeName(offer.exchange)}</b><span className="detail-separator">·</span>{offer.merchantName}</> : kind === "spread" ? (subDetail ?? "Waiting for both sides") : "No live offers yet"}
      </span>
    </article>
  );
}

function BankArbitragePanel({ alertSettings, serverTelegramConfigured }: { alertSettings: AlertSettings | null; serverTelegramConfigured: boolean }) {
  const [apiUrl, setApiUrl] = useState("");
  const [pollSeconds, setPollSeconds] = useState("0");
  const [randomSeconds, setRandomSeconds] = useState("0");
  const [bankRate, setBankRate] = useState("");
  const [bankBid, setBankBid] = useState("");
  const [bankAsk, setBankAsk] = useState("");
  const [usdPrice, setUsdPrice] = useState("");
  const [khrPrice, setKhrPrice] = useState("");
  const [arbBuyExchange, setArbBuyExchange] = useState("all");
  const [arbSellExchange, setArbSellExchange] = useState("all");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("bank-fx-settings") ?? "{}");
      setApiUrl(saved.apiUrl ?? ""); setBankRate(saved.bankRate ?? "");
      setBankBid(saved.bankBid ?? ""); setBankAsk(saved.bankAsk ?? "");
      setUsdPrice(saved.usdPrice ?? ""); setKhrPrice(saved.khrPrice ?? "");
      setArbBuyExchange(saved.arbBuyExchange ?? "all"); setArbSellExchange(saved.arbSellExchange ?? "all");
      setPollSeconds(saved.pollSeconds ?? "0"); setRandomSeconds(saved.randomSeconds ?? "0");
    } catch { /* Ignore invalid browser settings. */ }
  }, []);
  const save = (next: Partial<{apiUrl:string; bankRate:string; bankBid:string; bankAsk:string; usdPrice:string; khrPrice:string; pollSeconds:string; randomSeconds:string; arbBuyExchange:string; arbSellExchange:string}>) => {
    const value = {apiUrl, bankRate, bankBid, bankAsk, usdPrice, khrPrice, pollSeconds, randomSeconds, arbBuyExchange, arbSellExchange, ...next};
    setApiUrl(value.apiUrl); setBankRate(value.bankRate); setBankBid(value.bankBid); setBankAsk(value.bankAsk); setUsdPrice(value.usdPrice); setKhrPrice(value.khrPrice);
    setPollSeconds(value.pollSeconds); setRandomSeconds(value.randomSeconds);
    setArbBuyExchange(value.arbBuyExchange); setArbSellExchange(value.arbSellExchange);
    try { localStorage.setItem("bank-fx-settings", JSON.stringify(value)); } catch { /* storage may be disabled */ }
  };
  const loadBankRate = useCallback(async () => {
    try {
      const url = new URL(apiUrl);
      if (!/^https?:$/.test(url.protocol)) throw new Error("Use an HTTP(S) bank API URL.");
      setBusy(true); setStatus("Fetching bank exchange rate…");
      const response = await fetch(url.toString(), {cache:"no-store"});
      if (!response.ok) throw new Error(`Bank API returned ${response.status}.`);
      const data = await response.json();
      const payload = data.result ?? data.data ?? data;
      const numberOrNull = (value: unknown) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      };
      const rate = numberOrNull(payload.usdToKhr ?? payload.usd_khr ?? payload.rate);
      const bid = numberOrNull(payload.usdToKhrBid ?? payload.usd_khr_bid ?? payload.bid ?? payload.buyRate ?? payload.buy_rate) ?? rate;
      const ask = numberOrNull(payload.usdToKhrAsk ?? payload.usd_khr_ask ?? payload.ask ?? payload.sellRate ?? payload.sell_rate) ?? rate;
      if (!bid || !ask) throw new Error("API response must include USD/KHR bid and ask rates (or a single usdToKhr/rate value). Check its CORS settings.");
      const midpoint = rate ?? (bid + ask) / 2;
      setBankRate(String(midpoint)); setBankBid(String(bid)); setBankAsk(String(ask));
      try { const stored = JSON.parse(localStorage.getItem("bank-fx-settings") ?? "{}"); localStorage.setItem("bank-fx-settings", JSON.stringify({...stored, apiUrl, bankRate:String(midpoint), bankBid:String(bid), bankAsk:String(ask)})); } catch { /* browser storage may be disabled */ }
      setStatus(`Bank bid ${bid.toLocaleString()} / ask ${ask.toLocaleString()} KHR per USD · ${new Date().toLocaleTimeString()}.`);
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not read bank API."); }
    finally { setBusy(false); }
  }, [apiUrl]);
  useEffect(() => {
    const every = Math.max(0, Number(pollSeconds) || 0);
    if (!apiUrl || every < 1) return;
    let timer: number;
    let cancelled = false;
    const schedule = () => {
      const jitter = Math.max(0, Number(randomSeconds) || 0);
      const delay = (every + Math.random() * jitter) * 1000;
      timer = window.setTimeout(async () => {
        await loadBankRate();
        if (!cancelled) schedule();
      }, delay);
    };
    schedule();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [apiUrl, pollSeconds, randomSeconds, loadBankRate]);
  const b=Number(bankRate), bid=Number(bankBid)||b, ask=Number(bankAsk)||b, u=Number(usdPrice), k=Number(khrPrice);
  const usdToKhr = ask>0&&u>0&&k>0 ? (k/u/ask-1)*100 : null;
  const khrToUsd = bid>0&&u>0&&k>0 ? (bid*u/k-1)*100 : null;
  const alertPending = useRef(false);
  const alertedOpportunity = useRef<string | null>(null);
  useEffect(() => {
    if (!bid || !ask) return;
    let stopped = false;
    let timer: number | undefined;
    const checkMarkets = async () => {
      try {
        const getMarket = async (fiat: FiatCurrency): Promise<QuotesPayload> => {
          const response = await fetch("/api/quotes", {
            method:"POST", headers:{"Content-Type":"application/json"}, cache:"no-store",
            body:JSON.stringify({fiat}),
          });
          if (!response.ok) throw new Error(`Could not refresh ${fiat} P2P market.`);
          return response.json() as Promise<QuotesPayload>;
        };
        const [usdMarket,khrMarket] = await Promise.all([getMarket("USD"),getMarket("KHR")]);
        if (stopped) return;
        type Price = { price:number; exchange:string; merchant:string };
        const best = (market:QuotesPayload, side:"buy"|"sell", focus:"all"|string):Price|null => {
          const offers = market.exchanges.filter(row => focus === "all" || row.id === focus).flatMap(row => {
            const quote = row[side];
            return quote.status === "live" ? quote.offers.filter(o => isAdmissiblePrice(o.price, o.fiat)) : [];
          });
          offers.sort((a,b)=>side === "buy" ? a.price-b.price : b.price-a.price);
          const offer=offers[0];
          return offer ? {price:offer.price,exchange:offer.exchange,merchant:offer.merchantName} : null;
        };
        const usdBuy=best(usdMarket,"buy",arbBuyExchange), usdSell=best(usdMarket,"sell",arbSellExchange);
        const khrBuy=best(khrMarket,"buy",arbBuyExchange), khrSell=best(khrMarket,"sell",arbSellExchange);
        const candidates = [
          usdBuy&&khrSell ? {direction:"usd-to-khr",percent:(khrSell.price/usdBuy.price/ask-1)*100,buy:usdBuy,sell:khrSell} : null,
          khrBuy&&usdSell ? {direction:"khr-to-usd",percent:(bid*usdSell.price/khrBuy.price-1)*100,buy:khrBuy,sell:usdSell} : null,
        ].filter((item): item is NonNullable<typeof item> => item !== null && item.percent > 0)
          .sort((a,b)=>b.percent-a.percent);
        const opportunity=candidates[0];
        if (!opportunity) { alertedOpportunity.current=null; return; }
        const key=`${opportunity.direction}:${opportunity.buy.exchange}:${opportunity.sell.exchange}`;
        if ((!serverTelegramConfigured && !(alertSettings?.botToken && alertSettings?.chatId)) || alertPending.current || alertedOpportunity.current===key) return;
        alertPending.current=true;
        const response=await fetch("/api/alerts/cross-market",{
          method:"POST",headers:{"Content-Type":"application/json"},cache:"no-store",
          body:JSON.stringify({direction:opportunity.direction,percent:opportunity.percent,bid,ask,usdPrice:usdBuy?.price??usdSell?.price,khrPrice:khrBuy?.price??khrSell?.price,buyExchange:opportunity.buy.exchange,sellExchange:opportunity.sell.exchange,buyMerchant:opportunity.buy.merchant,sellMerchant:opportunity.sell.merchant,settings:alertSettings}),
        });
        const result=await response.json();
        if (result.sent) { alertedOpportunity.current=key; setStatus(`Telegram: ${opportunity.buy.exchange} → ${opportunity.sell.exchange} cross-market opportunity sent.`); }
        else if (!result.belowThreshold && result.error) setStatus(result.error);
      } catch (error) { if (!stopped) setStatus(error instanceof Error?error.message:"Failed to check both P2P markets."); }
      finally { alertPending.current=false; if (!stopped) timer=window.setTimeout(checkMarkets,30_000); }
    };
    void checkMarkets();
    return () => { stopped=true; if(timer) window.clearTimeout(timer); };
  }, [bid,ask,alertSettings,serverTelegramConfigured,arbBuyExchange,arbSellExchange]);
  return <section className="bank-arb-panel" aria-label="Bank FX and cross-market arbitrage">
    <div className="section-heading"><div><span className="section-kicker">BANK FX BRIDGE</span><h2>USD ↔ KHR arbitrage</h2></div><span className="updated-time">Before fees and transfer costs</span></div>
    <p className="bank-arb-intro">Live monitor checks USD and KHR USDT buy/sell ads across all CEXs every 30 seconds and alerts Telegram when the bank-adjusted gap clears your arbitrage threshold. The manual price fields below are for the on-screen calculator. API keys should not be placed in a public URL.</p>
    <div className="bank-arb-fields">
      <label>Bank API URL<input value={apiUrl} onChange={e=>save({apiUrl:e.target.value})} placeholder="https://bank.example/api/fx" /></label>
      <button type="button" onClick={()=>void loadBankRate()} disabled={busy||!apiUrl}>{busy?"Fetching…":"Fetch and save"}</button>
      <label>Auto-fetch every · seconds<input type="number" min="0" step="1" inputMode="numeric" value={pollSeconds} onChange={e=>save({pollSeconds:e.target.value})} placeholder="0 = off" /></label>
      <label>Random extra delay · seconds<input type="number" min="0" step="1" inputMode="numeric" value={randomSeconds} onChange={e=>save({randomSeconds:e.target.value})} placeholder="0 = none" /></label>
      <label>Buy USDT on CEX<select value={arbBuyExchange} onChange={e=>save({arbBuyExchange:e.target.value})}><option value="all">Any exchange</option>{EXCHANGES.map(exchange=><option key={exchange.id} value={exchange.id}>{exchange.name}</option>)}</select></label>
      <label>Sell USDT on CEX<select value={arbSellExchange} onChange={e=>save({arbSellExchange:e.target.value})}><option value="all">Any exchange</option>{EXCHANGES.map(exchange=><option key={exchange.id} value={exchange.id}>{exchange.name}</option>)}</select></label>
      <label>USDT price · USD market<input inputMode="decimal" value={usdPrice} onChange={e=>save({usdPrice:e.target.value})} placeholder="USD per USDT" /></label>
      <label>USDT price · KHR market<input inputMode="decimal" value={khrPrice} onChange={e=>save({khrPrice:e.target.value})} placeholder="KHR per USDT" /></label>
    </div>
    <div className="bank-arb-result"><strong>Buy USDT in USD → sell in KHR:</strong> {usdToKhr===null?"Enter all three rates to calculate":`${usdToKhr>=0?"+":""}${usdToKhr.toFixed(2)}%`}</div>
    <div className="bank-arb-result"><strong>Buy USDT in KHR → sell in USD:</strong> {khrToUsd===null?"Enter all three rates to calculate":`${khrToUsd>=0?"+":""}${khrToUsd.toFixed(2)}%`}</div>
    {status?<p className="bank-arb-status" role="status">{status}</p>:null}
    <small>Indicative calculator only. Confirm both exchange listings and the bank’s actual conversion rate; browser API access requires the bank endpoint to allow CORS. Settings are saved only in this browser.</small>
  </section>;
}

export default function HomePage() {
  const [fiat, setFiat] = useState<FiatCurrency>(DEFAULT_FIAT);
  const [quotes, setQuotes] = useState<QuotesPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const retryAllMarketsRef = useRef(false);
  const retryAllMarkets = useCallback(() => {
    retryAllMarketsRef.current = true;
    setRefreshKey((value) => value + 1);
  }, []);
  const [blocklistSettings, setBlocklistSettings] = useState<MerchantBlocklistSettings | null>(null);
  const [alertSettings, setAlertSettings] = useState<AlertSettings | null>(null);
  const [alertDraft, setAlertDraft] = useState<AlertDraft>(() => settingsToDraft(DEFAULT_ALERT_SETTINGS));
  const [alertStatus, setAlertStatus] = useState<AlertStatus>({ kind: "idle" });
  const [alertPreviewTime, setAlertPreviewTime] = useState<string | null>(null);
  const alertDraftTouched = useRef(false);
  const lastSuccessfulFiat = useRef<FiatCurrency | null>(null);

  useEffect(() => {
    setBlocklistSettings(readBrowserBlocklistSettings());
    // Alerts are only ever rendered on the client, so this also gives the
    // message preview a real timestamp without breaking hydration.
    setAlertPreviewTime(new Date().toISOString());
    const stored = readStoredAlertSettings();
    if (stored) {
      alertDraftTouched.current = true;
      setAlertSettings(stored);
      setAlertDraft(settingsToDraft(stored));
    }
  }, []);

  // Nothing saved in this browser yet: show the server's own alert values so
  // the panel starts from what is actually in effect.
  useEffect(() => {
    const serverPriceMove = quotes?.alerts?.priceMove;
    if (!serverPriceMove || alertSettings !== null || alertDraftTouched.current) return;
    setAlertDraft((current) => ({
      ...current,
      enabled: serverPriceMove.enabled,
      minMovePercent: String(serverPriceMove.minMovePercent),
      minMoveAbsolute: String(serverPriceMove.minMoveAbsolute),
      cooldownSeconds: String(serverPriceMove.cooldownSeconds),
    }));
  }, [quotes, alertSettings]);

  // Keep the browser copy and the cookie the API routes read in step, so a
  // refresh and an alert check filter exactly what the dashboard is showing.
  useEffect(() => {
    if (!blocklistSettings) return;
    try {
      window.localStorage.setItem(BLOCKLIST_STORAGE_KEY, JSON.stringify(blocklistSettings));
      window.localStorage.removeItem(LEGACY_BLOCKLIST_STORAGE_KEY);
    } catch {
      // Filtering still works for the current session if storage is unavailable.
    }
    writeMerchantBlocklistCookie(blocklistSettings);
  }, [blocklistSettings]);

  // A block added in another tab writes the same keys; adopt it if it differs.
  useEffect(() => {
    function sync() {
      setBlocklistSettings((current) => {
        const next = readBrowserBlocklistSettings();
        return blocklistEquals(current, next) ? current : next;
      });
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  /**
   * Block/unblock one advertiser from its own card. The entry carries the
   * exchange advertiser ID as well as the name, so the block still holds if
   * that merchant renames itself, and blocking the same merchant on another
   * exchange extends the existing entry instead of adding a second one.
   */
  const toggleBlockedMerchant = useCallback((offer: P2POffer) => {
    setBlocklistSettings((current) => {
      if (!current) return current;
      const entry = blockedMerchantFromOffer(offer);
      const blocklist = compileMerchantBlocklist(current.enabled ? current.merchants : []);
      if (isOfferBlocked(offer, blocklist)) {
        const blocker = findBlockingMerchant(offer, current.merchants);
        return blocker
          ? { ...current, merchants: removeBlockedMerchant(current.merchants, blockedMerchantKey(blocker)) }
          : current;
      }
      if (!entry || current.merchants.length >= MAX_BLOCKED_MERCHANTS) return current;
      return { enabled: true, merchants: mergeBlockedMerchant(current.merchants, entry) };
    });
  }, []);

  /** Unblock from the "hidden by your blocklist" note: drop exactly that entry. */
  const unblockMerchant = useCallback((merchant: BlockedMerchant) => {
    setBlocklistSettings((current) =>
      current
        ? { ...current, merchants: removeBlockedMerchant(current.merchants, blockedMerchantKey(merchant)) }
        : current,
    );
  }, []);

  const changeAlertDraft = useCallback((next: AlertDraft) => {
    alertDraftTouched.current = true;
    setAlertDraft(next);
  }, []);

  /** Save the panel to this browser; the next refresh uses it immediately. */
  const saveAlertSettings = useCallback(() => {
    const normalized = normalizeAlertSettings(draftToRaw(alertDraft));
    if (normalized.issues.length) {
      setAlertStatus({ kind: "error", message: alertIssueMessage(normalized.issues) });
      return;
    }
    try {
      window.localStorage.setItem(ALERT_SETTINGS_STORAGE_KEY, JSON.stringify(normalized.settings));
    } catch {
      // The settings still apply for this session; only persistence failed.
    }
    setAlertSettings(normalized.settings);
    setAlertDraft(settingsToDraft(normalized.settings));
    setAlertStatus({ kind: "saved", message: "Saved in this browser — alerts use these settings from now on." });
  }, [alertDraft]);

  const resetAlertSettings = useCallback(() => {
    try {
      window.localStorage.removeItem(ALERT_SETTINGS_STORAGE_KEY);
    } catch {
      // Nothing saved, or storage is unavailable: the server path still applies.
    }
    alertDraftTouched.current = false;
    const serverPriceMove = quotes?.alerts?.priceMove;
    setAlertSettings(null);
    setAlertDraft({
      ...settingsToDraft(DEFAULT_ALERT_SETTINGS),
      ...(serverPriceMove
        ? {
            enabled: serverPriceMove.enabled,
            minMovePercent: String(serverPriceMove.minMovePercent),
            minMoveAbsolute: String(serverPriceMove.minMoveAbsolute),
            cooldownSeconds: String(serverPriceMove.cooldownSeconds),
          }
        : {}),
    });
    setAlertStatus({ kind: "saved", message: "Using the server's Telegram settings again." });
  }, [quotes]);

  const sendTestAlert = useCallback(async () => {
    const normalized = normalizeAlertSettings(draftToRaw(alertDraft));
    const credentialIssues = normalized.issues.filter((issue) => issue !== "messageTemplate");
    if (credentialIssues.length) {
      setAlertStatus({ kind: "error", message: alertIssueMessage(credentialIssues) });
      return;
    }
    setAlertStatus({ kind: "testing", message: "Sending the test message…" });
    try {
      const response = await fetch("/api/alerts/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: normalized.settings }),
        cache: "no-store",
      });
      const result = (await response.json()) as { sent?: boolean; error?: string };
      if (!response.ok || !result.sent) {
        setAlertStatus({
          kind: "error",
          message: result.error ?? "Telegram did not accept the test message.",
        });
        return;
      }
      setAlertPreviewTime(new Date().toISOString());
      setAlertStatus({ kind: "sent", message: "Test message sent — check your Telegram chat." });
    } catch {
      setAlertStatus({ kind: "error", message: "Could not reach the alert endpoint. Try again." });
    }
  }, [alertDraft]);

  useEffect(() => {
    if (!blocklistSettings) return;
    let active = true;
    let inFlight = false;
    let controller: AbortController | null = null;

    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      controller = new AbortController();
      if (lastSuccessfulFiat.current !== fiat) setLoading(true);
      setRefreshing(true);
      setFetchError(null);

      try {
        const response = await fetch("/api/quotes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fiat,
            blocklist: {
              enabled: blocklistSettings.enabled,
              merchants: blocklistSettings.merchants,
            },
            // Viewer-specific alert settings; omitted until saved, so the
            // server keeps using its environment configuration.
            alerts: alertSettings ?? undefined,
          }),
          cache: "no-store",
          signal: controller.signal,
        });
        const result = (await response.json()) as QuotesPayload | { error?: string };
        if (!response.ok) {
          throw new Error("error" in result && result.error ? result.error : "Could not load P2P data.");
        }
        if (active) {
          setQuotes(result as QuotesPayload);
          lastSuccessfulFiat.current = fiat;
        }
        if (retryAllMarketsRef.current) {
          const otherFiat: FiatCurrency = fiat === "USD" ? "KHR" : "USD";
          const otherResponse = await fetch("/api/quotes", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fiat: otherFiat,
              blocklist: { enabled: blocklistSettings.enabled, merchants: blocklistSettings.merchants },
              alerts: alertSettings ?? undefined,
            }),
            cache: "no-store",
            signal: controller.signal,
          });
          const otherResult = (await otherResponse.json()) as QuotesPayload | { error?: string };
          if (!otherResponse.ok) throw new Error("error" in otherResult && otherResult.error ? otherResult.error : `Could not load ${otherFiat} market data.`);
        }
      } catch (error) {
        if (active && !(error instanceof DOMException && error.name === "AbortError")) {
          setFetchError(error instanceof Error ? error.message : "Could not load P2P data.");
        }
      } finally {
        inFlight = false;
        retryAllMarketsRef.current = false;
        if (active) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    };

    void load();
    const interval = window.setInterval(() => void load(), REFRESH_MS);

    return () => {
      active = false;
      window.clearInterval(interval);
      controller?.abort();
    };
  }, [fiat, refreshKey, blocklistSettings, alertSettings]);

  const activeBlocklist = useMemo(
    () => compileMerchantBlocklist(blocklistSettings?.enabled ? blocklistSettings.merchants : []),
    [blocklistSettings],
  );
  const blocklistFull = (blocklistSettings?.merchants.length ?? 0) >= MAX_BLOCKED_MERCHANTS;
  const visibleQuotes = useMemo(() => {
    if (quotes?.fiat !== fiat) return null;
    if (merchantBlocklistIsEmpty(activeBlocklist)) return quotes;
    return {
      ...quotes,
      exchanges: quotes.exchanges.map((exchange) => ({
        ...exchange,
        buy: hideBlockedOffers(exchange.buy, activeBlocklist),
        sell: hideBlockedOffers(exchange.sell, activeBlocklist),
      })),
    };
  }, [quotes, fiat, activeBlocklist]);
  const quoteByExchange = useMemo(() => {
    const map = new Map<ExchangeId, ExchangeQuote>();
    for (const quote of visibleQuotes?.exchanges ?? []) map.set(quote.id, quote);
    return map;
  }, [visibleQuotes]);

  // Record every successful refresh into this browser's price history, so the
  // /chart page can plot and analyse it later. The recorded price is the
  // selected ad (ad #2 by default), the same in localStorage and in the
  // database. When a database is configured there, the same sample is sent to
  // it as well; recording never throws and never delays the refresh either way.
  useEffect(() => {
    if (!visibleQuotes) return;
    const adPosition = loadHistoryAdPosition();
    const sample = extractHistorySample(visibleQuotes, Date.now(), adPosition);
    if (!sample) return;
    recordHistorySample(visibleQuotes, Date.now(), adPosition);
    const database = loadHistoryDbSettings();
    if (database) void appendHistoryDb(database, [sample]);
  }, [visibleQuotes]);

  // Mirror the tracked-ad position into the server cookie (so price-move
  // alerts watch the same ad) and adopt the database's saved copy when one is
  // connected — the database is authoritative across browsers.
  useEffect(() => {
    saveHistoryAdPosition(loadHistoryAdPosition());
    const database = loadHistoryDbSettings();
    if (database) void syncHistoryAdPositionFromDb(database).catch(() => undefined);
  }, []);

  const { bestBuy, bestSell, spreadValue, spreadPercent, profitPerThousandValue, liveSides } = useMemo(() => {
    // Out-of-band USD ads (see USD_ADMISSIBLE_*) never feed the spread summary.
    const allBuy = (visibleQuotes?.exchanges ?? [])
      .flatMap((exchange) => exchange.buy.offers)
      .filter((offer) => isAdmissiblePrice(offer.price, offer.fiat));
    const allSell = (visibleQuotes?.exchanges ?? [])
      .flatMap((exchange) => exchange.sell.offers)
      .filter((offer) => isAdmissiblePrice(offer.price, offer.fiat));
    const buy = allBuy.slice().sort((left, right) => left.price - right.price)[0];
    const sell = allSell.slice().sort((left, right) => right.price - left.price)[0];
    const spread = buy && sell ? sell.price - buy.price : null;
    return {
      bestBuy: buy,
      bestSell: sell,
      spreadValue: spread,
      spreadPercent: spread !== null && buy && buy.price !== 0 ? (spread / buy.price) * 100 : null,
      profitPerThousandValue: buy && sell && buy.price > 0 ? arbitrageProfitPerThousand(buy.price, sell.price) : null,
      liveSides: (visibleQuotes?.exchanges ?? []).reduce(
        (total, exchange) => total + Number(exchange.buy.status === "live") + Number(exchange.sell.status === "live"),
        0,
      ),
    };
  }, [visibleQuotes]);

  const alertSnapshot = useMemo(
    () => alertPreviewSnapshot(visibleQuotes, fiat),
    [visibleQuotes, fiat],
  );

  const spreadDetail = spreadValue !== null && spreadPercent !== null
    ? `${spreadValue >= 0 ? "+" : ""}${formatPrice(spreadValue, fiat)} · ${spreadPercent.toFixed(2)}%`
    : null;
  const spreadSubDetail = profitPerThousandValue !== null
    ? `≈ ${formatPerThousand(profitPerThousandValue, fiat)} per ${thousandTradedLabel(fiat)}`
    : null;
  const updatedAt = visibleQuotes?.updatedAt ?? null;

  return (
    <main id="top" className="app-shell">
      <div className="ambient ambient-one" />
      <div className="ambient ambient-two" />
      <div className="page-container">
        <header className="topbar">
          <a className="brand" href="#top" aria-label="P2P Price Radar home">
            <span className="brand-symbol"><span /></span>
            <span className="brand-copy"><strong>P2P<span>RADAR</span></strong><small>CAMBODIA MARKET DESK</small></span>
          </a>
          <div className="topbar-right">
            <div className={`feed-status ${liveSides > 0 ? "feed-on" : ""}`}>
              <span className="feed-indicator" />
              <span>{visibleQuotes ? `${liveSides} / ${EXCHANGES.length * 2} feeds live` : "Connecting to markets"}</span>
            </div>
            <div className="fiat-switch topbar-fiat-switch" role="group" aria-label="Switch fiat market">
              {(["USD", "KHR"] as const).map((currency) => (
                <button key={currency} type="button" className={fiat === currency ? "selected" : ""} aria-pressed={fiat === currency} onClick={() => setFiat(currency)}>{currency}</button>
              ))}
            </div>
            <a className="alert-link-button" href="/chart" aria-label="Price history chart">
              <span className="alert-link-icon" aria-hidden="true">📈</span>
              <span>Chart</span>
            </a>
            <a className="alert-link-button" href="#telegram-alerts" aria-label="Telegram alert settings">
              <span className="alert-link-icon" aria-hidden="true">✈</span>
              <span>Alerts</span>
            </a>
            <button className="refresh-button" type="button" aria-label={refreshing ? "Refreshing market data" : "Refresh market data"} onClick={retryAllMarkets} disabled={refreshing}>
              <RefreshIcon spinning={refreshing} />
              <span>{refreshing ? "Refreshing" : "Refresh"}</span>
            </button>
          </div>
        </header>

        <section className="exchange-section" aria-label="Exchange P2P offers">
          <div className="section-heading exchange-section-heading">
            <div><span className="section-kicker">ABA BANK LISTINGS</span><h2>Exchange offers <span className="count-chip">{EXCHANGES.length}</span></h2></div>
            <div className="result-legend"><span className="legend-check">✓</span> Top 2 first · expand to see more merchants</div>
          </div>
          <div className="exchange-grid">
            {EXCHANGES.map((exchange) => (
              <ExchangeCard
                key={exchange.id}
                exchange={exchange}
                quote={quoteByExchange.get(exchange.id)}
                fiat={fiat}
                loading={loading || refreshing}
                blocklist={activeBlocklist}
                blocklistFull={blocklistFull}
                onToggleBlock={toggleBlockedMerchant}
                onUnblockMerchant={unblockMerchant}
                onRetry={retryAllMarkets}
              />
            ))}
          </div>
        </section>

        <section className="hero">
          <div className="hero-copy">
            <div className="eyebrow"><span className="eyebrow-line" /> P2P MARKET OVERVIEW</div>
            <h1>Find your next<br /><span>best P2P rate.</span></h1>
            <p>Compare USDT buy and sell ads that accept ABA Bank across all four exchanges.</p>
          </div>
          <div className="hero-aside">
            <div className="hero-orbit orbit-large" />
            <div className="hero-orbit orbit-small" />
            <div className="hero-aside-card">
              <div className="hero-aside-head"><span className={`market-signal ${liveSides > 0 ? "is-live" : ""}`}><i /></span><span>{liveSides > 0 ? "LIVE MARKET SNAPSHOT" : visibleQuotes ? "MARKET FEED STATUS" : "CONNECTING TO EXCHANGES"}</span></div>
              <div className="hero-aside-rate"><span>USDT</span><span className="rate-arrow">↔</span><span>{fiat}</span></div>
              <div className="hero-aside-foot"><BankMark /> <span>ABA Bank only</span><span className="foot-dot" /> <span>Top 2 per side</span></div>
            </div>
          </div>
        </section>

        <section className="controls-card" aria-label="Market filters">
          <div className="filter-group">
            <span className="filter-label">ASSET</span>
            <div className="asset-select"><span className="usdt-coin">₮</span><strong>USDT</strong><span className="filter-chevron">⌄</span></div>
          </div>
          <div className="filter-divider" />
          <div className="filter-group">
            <span className="filter-label">FIAT MARKET</span>
            <div className="fiat-switch" role="group" aria-label="Select fiat currency">
              {(["USD", "KHR"] as const).map((currency) => (
                <button key={currency} type="button" className={fiat === currency ? "selected" : ""} aria-pressed={fiat === currency} onClick={() => setFiat(currency)}>{currency}</button>
              ))}
            </div>
          </div>
          <div className="filter-divider" />
          <div className="filter-group payment-filter">
            <span className="filter-label">PAYMENT METHOD</span>
            <div className="payment-value"><BankMark /><strong>ABA Bank</strong><span className="fixed-chip">FIXED</span></div>
          </div>
          <div className="filter-spacer" />
          <div className="refresh-info"><span className="refresh-clock"><RefreshIcon /></span><span>Auto refresh<br /><b>Every 7 seconds</b></span></div>
        </section>

        <BankArbitragePanel alertSettings={alertSettings} serverTelegramConfigured={quotes?.alerts?.telegramConfigured ?? false} />

        {blocklistSettings ? (
          <MerchantBlocklistPanel
            settings={blocklistSettings}
            onChange={(settings) => setBlocklistSettings(settings)}
          />
        ) : null}

        <AlertSettingsPanel
          draft={alertDraft}
          saved={alertSettings}
          status={alertStatus}
          server={quotes?.alerts ?? null}
          fiat={fiat}
          previewTime={alertPreviewTime}
          snapshot={alertSnapshot}
          onChange={changeAlertDraft}
          onSave={saveAlertSettings}
          onReset={resetAlertSettings}
          onTest={() => void sendTestAlert()}
        />

        {fetchError ? (
          <div className="alert-banner" role="status">
            <span className="alert-symbol">!</span>
            <span>{fetchError} Individual exchange feeds may still be available below.</span>
            <button type="button" onClick={retryAllMarkets}>Retry all markets</button>
          </div>
        ) : null}

        <section className="snapshot-section" aria-label="Best available prices">
          <div className="section-heading">
            <div><span className="section-kicker">CROSS-EXCHANGE SNAPSHOT</span><h2>Market leaders</h2></div>
            <span className="updated-time"><span className="updated-dot" />{getUpdatedTime(updatedAt)}</span>
          </div>
          <div className="summary-grid">
            <SummaryCard kind="buy" title="Best price to buy" offer={bestBuy} fiat={fiat} />
            <SummaryCard kind="sell" title="Best price to sell" offer={bestSell} fiat={fiat} />
            <SummaryCard kind="spread" title="Buy / sell spread" fiat={fiat} detail={spreadDetail} subDetail={spreadSubDetail} />
          </div>
        </section>

        <footer className="page-footer">
          <div className="footer-brand"><span className="brand-symbol small"><span /></span><strong>P2P RADAR</strong></div>
          <p>Prices and merchant availability can change quickly. Confirm the listing and ABA transfer details on the exchange before trading.</p>
          <span className="footer-time">{getUpdatedTime(updatedAt)}</span>
        </footer>
      </div>
    </main>
  );
}
