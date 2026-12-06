import { NextResponse } from "next/server";
import { takeAlertTestAttempt } from "@/lib/alert-test-limit";
import { sendTelegramMessage } from "@/lib/alerts";
import {
  alertSettingsHaveCredentials,
  applyPriceMoveAlertSettings,
  normalizeAlertSettings,
  type AlertSettings,
} from "@/lib/alert-settings";
import {
  formatPriceMoveAlert,
  getPriceMoveAlertConfig,
  type PriceMovement,
} from "@/lib/price-alerts";

export const dynamic = "force-dynamic";
export const maxDuration = 15;

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  return (
    forwarded?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}

/** A plausible move, so the test shows exactly what a real alert looks like. */
function sampleMovement(): PriceMovement {
  return {
    exchange: "okx",
    fiat: "USD",
    side: "buy",
    price: 1.001,
    previousPrice: 1,
    change: 0.001,
    changePercent: 0.1,
    direction: "up",
    merchant: "Sample Merchant",
    merchantId: "123456789",
  };
}

function errorResponse(message: string, status: number, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: message, ...extra }, { status, headers: NO_STORE_HEADERS });
}

/**
 * Sends one Telegram message so the dashboard can prove the bot works. The
 * request may carry the panel's settings (tested before they are saved);
 * without them the server's environment configuration is used. Credentials are
 * only ever used to deliver this message — nothing is stored server-side.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Request body must be valid JSON.", 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return errorResponse("Request body must be an object.", 400);
  }

  const rawSettings = (body as Record<string, unknown>).settings;
  let settings: AlertSettings | null = null;
  if (rawSettings !== undefined && rawSettings !== null) {
    const normalized = normalizeAlertSettings(rawSettings);
    const credentialIssues = normalized.issues.filter((issue) => issue !== "messageTemplate");
    if (credentialIssues.length) {
      return errorResponse("Check the bot token and chat ID.", 400, { issues: credentialIssues });
    }
    settings = normalized.settings;
  }

  // Testing the server's own bot with a bare request is rate-limited and, when
  // the operator protects their endpoints with ALERTS_CHECK_SECRET, needs that
  // secret. A browser that brings its own bot token only ever messages itself.
  const usesBrowserCredentials = settings !== null && alertSettingsHaveCredentials(settings);
  const secret =
    process.env.ALERTS_TEST_SECRET?.trim() || process.env.ALERTS_CHECK_SECRET?.trim() || "";
  if (!usesBrowserCredentials && secret) {
    const provided =
      new URL(request.url).searchParams.get("secret") ?? request.headers.get("x-alerts-secret");
    if (provided !== secret) {
      return errorResponse(
        "This server protects its alert endpoints. Add your own bot token and chat ID here to test, or pass ALERTS_TEST_SECRET.",
        401,
      );
    }
  }

  const config = applyPriceMoveAlertSettings(getPriceMoveAlertConfig(), settings);
  if (!config.botToken || !config.chatId) {
    return errorResponse(
      "Telegram is not configured. Add a bot token and chat ID here, or set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID on the server.",
      400,
      { configured: false },
    );
  }

  const now = new Date();
  const limit = takeAlertTestAttempt(clientKey(request), now.getTime());
  if (limit !== "ok") {
    return errorResponse(
      limit === "global"
        ? "The server already sent its test messages for now. Try again in a few minutes."
        : "Too many test messages. Wait a moment and try again.",
      429,
    );
  }

  const text = [
    "✅ P2P Radar test alert — this is what a real price-move alert looks like:",
    "",
    formatPriceMoveAlert([sampleMovement()], now, {
      template: config.messageTemplate,
      minMovePercent: config.minMovePercent,
      minMoveAbsolute: config.minMoveAbsolute,
    }),
  ].join("\n");

  const sent = await sendTelegramMessage(config, text);
  if (!sent) {
    return errorResponse(
      "Telegram rejected the message. Check the bot token, the chat ID, and that the bot has been started (send it /start once).",
      502,
      { configured: true, sent: false, text },
    );
  }

  return NextResponse.json({ sent: true, configured: true, text }, { headers: NO_STORE_HEADERS });
}
