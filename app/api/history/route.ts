import { NextResponse } from "next/server";
import { createHistoryBackend, type HistoryBackend } from "@/lib/history-db";
import { normalizeHistoryDbSettings, sanitizeHistorySamples } from "@/lib/history";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

type HistoryOp = "test" | "append" | "read" | "clear";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400, headers: NO_STORE_HEADERS });
}

function backendError(error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown database error.";
  return NextResponse.json({ error: message }, { status: 502, headers: NO_STORE_HEADERS });
}

/**
 * Optional SQL storage for the price history, configured on the /chart page.
 * The browser sends its own connection settings with each call (the same
 * pattern as the Telegram panel); a request with no usable settings is
 * rejected, so an unconfigured deployment simply never hits this route.
 *
 *   { op: "test",   storage: { driver, url} }
 *   { op: "append", storage: { driver, url }, samples: HistorySample[] }
 *   { op: "read",   storage: { driver, url }, since: number | null }
 *   { op: "clear",  storage: { driver, url } }
 *   { op: "prefs",  storage: { driver, url }, action: "get" | "set", key, value? }
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest("Request body must be JSON.");
  }
  if (!isRecord(body)) return badRequest("Request body must be a JSON object.");

  const op = body.op;
  if (op !== "test" && op !== "append" && op !== "read" && op !== "clear" && op !== "prefs") {
    return badRequest("Unknown history operation.");
  }

  // Reuse the browser's own validation so both sides agree on what a usable
  // connection looks like. The URL is never echoed back in any response.
  const storage = normalizeHistoryDbSettings(body.storage);
  if (!storage) return badRequest("No database configured — save a connection on the /chart page first.");

  let backend: HistoryBackend;
  try {
    backend = await createHistoryBackend(storage);
  } catch (error) {
    return backendError(error);
  }

  try {
    if (op === "test") {
      await backend.test();
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    }
    if (op === "append") {
      if (!Array.isArray(body.samples)) return badRequest("`samples` must be an array.");
      const now = Date.now();
      const samples = sanitizeHistorySamples(body.samples, now);
      const written = await backend.append(samples, now);
      return NextResponse.json({ ok: true, written }, { headers: NO_STORE_HEADERS });
    }
    if (op === "read") {
      const now = Date.now();
      const since = typeof body.since === "number" && Number.isFinite(body.since) ? body.since : null;
      const samples = await backend.read({ since, now });
      return NextResponse.json({ ok: true, samples }, { headers: NO_STORE_HEADERS });
    }
    if (op === "prefs") {
      const key = typeof body.key === "string" ? body.key.trim() : "";
      if (!/^[a-z][a-zA-Z0-9_-]{0,63}$/.test(key)) return badRequest("Invalid preference key.");
      if (body.action === "get") {
        const value = await backend.getPref(key);
        return NextResponse.json({ ok: true, value }, { headers: NO_STORE_HEADERS });
      }
      if (body.action === "set") {
        const value = typeof body.value === "string" ? body.value : null;
        if (value === null || value.length > 200) {
          return badRequest("A preference value must be a string of at most 200 characters.");
        }
        await backend.setPref(key, value);
        return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
      }
      return badRequest("A preference op needs action \"get\" or \"set\".");
    }
    await backend.clear();
    return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return backendError(error);
  } finally {
    await backend.close();
  }
}
