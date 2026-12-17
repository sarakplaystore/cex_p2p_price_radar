import { NextResponse } from "next/server";
import { applyTelegramOverride, normalizeAlertSettings } from "@/lib/alert-settings";
import { getArbitrageAlertConfig, sendTelegramMessage } from "@/lib/alerts";
import { takeAlertTestAttempt } from "@/lib/alert-test-limit";
import { EXCHANGES } from "@/lib/p2p";

export const dynamic = "force-dynamic";
export const maxDuration = 15;
const noStore = { "Cache-Control": "private, no-store" };

/** Send a browser-configured cross-fiat opportunity to Telegram once it qualifies. */
export async function POST(request: Request) {
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({error:"Request body must be valid JSON."},{status:400,headers:noStore}); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({error:"Request body must be an object."},{status:400,headers:noStore});
  const data = body as Record<string, unknown>;
  const usdPrice = Number(data.usdPrice), khrPrice = Number(data.khrPrice);
  const bid = Number(data.bid), ask = Number(data.ask);
  const direction = data.direction;
  const percent = Number(data.percent);
  const exchangeIds = new Set<string>(EXCHANGES.map(exchange => exchange.id));
  const buyExchange = data.buyExchange;
  const sellExchange = data.sellExchange;
  const buyMerchant = typeof data.buyMerchant === "string" ? data.buyMerchant.slice(0,80) : "P2P advertiser";
  const sellMerchant = typeof data.sellMerchant === "string" ? data.sellMerchant.slice(0,80) : "P2P advertiser";
  if (![usdPrice,khrPrice,bid,ask,percent].every(Number.isFinite) || usdPrice<=0 || khrPrice<=0 || bid<=0 || ask<=0 || (direction!=="usd-to-khr"&&direction!=="khr-to-usd") || !exchangeIds.has(String(buyExchange)) || !exchangeIds.has(String(sellExchange))) {
    return NextResponse.json({error:"Valid market and bank bid/ask rates are required."},{status:400,headers:noStore});
  }
  const normalized = normalizeAlertSettings(data.settings);
  const config = applyTelegramOverride(getArbitrageAlertConfig(), normalized.settings);
  if (!config.botToken || !config.chatId) return NextResponse.json({error:"Save Telegram bot credentials in Alerts settings to receive cross-market alerts."},{status:400,headers:noStore});
  if (percent < config.minSpreadPercent) return NextResponse.json({sent:false,belowThreshold:true},{headers:noStore});
  const clientKey = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
  const limit = takeAlertTestAttempt(`cross-market:${clientKey}`, Date.now());
  if (limit !== "ok") return NextResponse.json({error:"Telegram alert rate limit reached. Wait before retrying."},{status:429,headers:noStore});
  const leg = direction === "usd-to-khr" ? "Buy USDT in USD → sell in KHR" : "Buy USDT in KHR → sell in USD";
  const text = [
    "🚨 USD ↔ KHR cross-market arbitrage opportunity",
    "",
    `${leg}: +${percent.toFixed(2)}% before fees`,
    `Route: ${buyExchange} (${buyMerchant}) → ${sellExchange} (${sellMerchant})`,
    `Bank USD/KHR bid / ask: ${bid.toLocaleString()} / ${ask.toLocaleString()}`,
    `Best P2P prices — USD: ${usdPrice.toLocaleString()} | KHR: ${khrPrice.toLocaleString()}`, 
    "Confirm listing limits, transfer costs, and bank conversion availability before trading.",
  ].join("\n");
  const sent = await sendTelegramMessage(config, text);
  return sent
    ? NextResponse.json({sent:true},{headers:noStore})
    : NextResponse.json({error:"Telegram did not accept the cross-market alert."},{status:502,headers:noStore});
}
