import { parseMessageTemplate } from "./alert-template";
import type { TelegramConfig } from "./alerts";
import type { PriceMoveAlertConfig } from "./price-alerts";

/**
 * Telegram alert settings edited in the dashboard.
 *
 * The dashboard has no accounts, so these settings live in the visitor's own
 * browser (`localStorage`) and travel with that browser's `/api/quotes`
 * requests. The server never stores them: with no settings in the request it
 * keeps using the TELEGRAM_* environment variables, exactly as before.
 */
export const ALERT_SETTINGS_STORAGE_KEY = "p2p-radar-alert-settings-v1";
/** Longest custom message kept; a Telegram message is 4,096 characters. */
export const MAX_ALERT_MESSAGE_LENGTH = 600;
export const MAX_ALERT_MOVE_PERCENT = 100;
export const MAX_ALERT_MOVE_ABSOLUTE = 1_000_000;
/** One week, so a saved cooldown can never silence an exchange/side forever. */
export const MAX_ALERT_COOLDOWN_SECONDS = 7 * 24 * 60 * 60;

const MAX_BOT_TOKEN_LENGTH = 200;
const MAX_CHAT_ID_LENGTH = 80;

/** `123456789:AAH…` — BotFather tokens carry a numeric bot id and a secret. */
const BOT_TOKEN_PATTERN = /^\d{5,20}:[A-Za-z0-9_-]{30,60}$/;
/** A numeric chat id (channels/groups are negative) or an @channel username. */
const CHAT_ID_PATTERN = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

export interface AlertSettings {
  /** Price-move alerts on or off for this browser. */
  enabled: boolean;
  /** Exchange to watch for price changes; "all" watches every CEX. */
  focusExchange: "all" | "binance" | "okx" | "bybit" | "bitget";
  /** Blank means "use the server's TELEGRAM_BOT_TOKEN". */
  botToken: string;
  /** Blank means "use the server's TELEGRAM_CHAT_ID". */
  chatId: string;
  minMovePercent: number;
  minMoveAbsolute: number;
  cooldownSeconds: number;
  /** Blank means the built-in message. */
  messageTemplate: string;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = {
  enabled: true,
  focusExchange: "all",
  botToken: "",
  chatId: "",
  minMovePercent: 0,
  minMoveAbsolute: 0,
  cooldownSeconds: 0,
  messageTemplate: "",
};

/** What went wrong with an edited value; the panel shows a message per issue. */
export type AlertSettingsIssue = "botToken" | "chatId" | "credentialPair" | "messageTemplate";

export interface NormalizedAlertSettings {
  settings: AlertSettings;
  issues: AlertSettingsIssue[];
}

export function isValidTelegramBotToken(value: string): boolean {
  return BOT_TOKEN_PATTERN.test(value.trim());
}

export function isValidTelegramChatId(value: string): boolean {
  return CHAT_ID_PATTERN.test(value.trim());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Coerce anything a browser or request could send into usable settings:
 * invalid credentials are dropped (so they can never replace the server's),
 * numbers are clamped, and the template is length-capped. `issues` tells the
 * panel what to explain; the returned settings are always safe to apply.
 */
export function normalizeAlertSettings(value: unknown): NormalizedAlertSettings {
  const record = isRecord(value) ? value : {};
  const issues: AlertSettingsIssue[] = [];

  const rawToken = typeof record.botToken === "string" ? record.botToken.trim() : "";
  const rawChatId = typeof record.chatId === "string" ? record.chatId.trim() : "";
  let botToken = rawToken.slice(0, MAX_BOT_TOKEN_LENGTH);
  let chatId = rawChatId.slice(0, MAX_CHAT_ID_LENGTH);
  if (botToken && !isValidTelegramBotToken(botToken)) {
    botToken = "";
    issues.push("botToken");
  }
  if (chatId && !isValidTelegramChatId(chatId)) {
    chatId = "";
    issues.push("chatId");
  }
  // A lone valid credential is never half-applied: either both fields, or the
  // server's pair. A rejected field is reported once, on its own.
  const loneValidCredential =
    (Boolean(botToken) && !rawChatId) || (Boolean(chatId) && !rawToken);
  if (loneValidCredential) issues.push("credentialPair");

  const parsedTemplate = parseMessageTemplate(
    typeof record.messageTemplate === "string" ? record.messageTemplate : undefined,
  ) ?? "";
  if (parsedTemplate.length > MAX_ALERT_MESSAGE_LENGTH) issues.push("messageTemplate");

  return {
    settings: {
      enabled: typeof record.enabled === "boolean" ? record.enabled : DEFAULT_ALERT_SETTINGS.enabled,
      focusExchange: ["all", "binance", "okx", "bybit", "bitget"].includes(String(record.focusExchange))
        ? record.focusExchange as AlertSettings["focusExchange"]
        : DEFAULT_ALERT_SETTINGS.focusExchange,
      botToken,
      chatId,
      minMovePercent: clamp(
        toNumber(record.minMovePercent, DEFAULT_ALERT_SETTINGS.minMovePercent),
        0,
        MAX_ALERT_MOVE_PERCENT,
      ),
      minMoveAbsolute: clamp(
        toNumber(record.minMoveAbsolute, DEFAULT_ALERT_SETTINGS.minMoveAbsolute),
        0,
        MAX_ALERT_MOVE_ABSOLUTE,
      ),
      cooldownSeconds: clamp(
        toNumber(record.cooldownSeconds, DEFAULT_ALERT_SETTINGS.cooldownSeconds),
        0,
        MAX_ALERT_COOLDOWN_SECONDS,
      ),
      messageTemplate: parsedTemplate.slice(0, MAX_ALERT_MESSAGE_LENGTH),
    },
    issues,
  };
}

export function alertSettingsHaveCredentials(settings: AlertSettings): boolean {
  return isValidTelegramBotToken(settings.botToken) && isValidTelegramChatId(settings.chatId);
}

/** The browser's credentials, or null when it wants the server's pair. */
export function telegramConfigFromSettings(settings: AlertSettings): TelegramConfig | null {
  return alertSettingsHaveCredentials(settings)
    ? { botToken: settings.botToken, chatId: settings.chatId }
    : null;
}

export function alertSettingsEqual(left: AlertSettings | null, right: AlertSettings | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.enabled === right.enabled &&
    left.focusExchange === right.focusExchange &&
    left.botToken === right.botToken &&
    left.chatId === right.chatId &&
    left.minMovePercent === right.minMovePercent &&
    left.minMoveAbsolute === right.minMoveAbsolute &&
    left.cooldownSeconds === right.cooldownSeconds &&
    left.messageTemplate === right.messageTemplate
  );
}

/**
 * Apply the panel's settings on top of the server's price-move config. A null
 * override means "nothing saved in this browser", which keeps the environment
 * behaviour untouched; otherwise the browser owns the thresholds, the custom
 * message, and (when both are filled in) the Telegram destination.
 */
export function applyPriceMoveAlertSettings(
  server: PriceMoveAlertConfig,
  settings: AlertSettings | null,
): PriceMoveAlertConfig {
  if (!settings) return server;
  const telegram = telegramConfigFromSettings(settings);
  return {
    ...server,
    enabled: settings.enabled,
    focusExchange: settings.focusExchange,
    minMovePercent: settings.minMovePercent,
    minMoveAbsolute: settings.minMoveAbsolute,
    cooldownSeconds: settings.cooldownSeconds,
    messageTemplate: settings.messageTemplate || null,
    botToken: telegram?.botToken ?? server.botToken,
    chatId: telegram?.chatId ?? server.chatId,
  };
}

/** Arbitrage alerts share the destination, but keep the server's thresholds. */
export function applyTelegramOverride<T extends TelegramConfig>(
  server: T,
  settings: AlertSettings | null,
): T {
  const telegram = settings ? telegramConfigFromSettings(settings) : null;
  if (!telegram) return server;
  return { ...server, botToken: telegram.botToken, chatId: telegram.chatId };
}
