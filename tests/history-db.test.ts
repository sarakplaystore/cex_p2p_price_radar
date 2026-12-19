import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { POST as historyPOST } from "../app/api/history/route";
import {
  HISTORY_DB_STORAGE_KEY,
  appendHistoryDb,
  clearHistoryDb,
  loadHistoryDbSettings,
  normalizeHistoryDbSettings,
  readHistoryDb,
  saveHistoryDbSettings,
  sanitizeHistorySamples,
  testHistoryDb,
  type HistoryDbSettings,
} from "../lib/history";

async function callRoute(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = new Request("https://example.test/api/history", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await historyPOST(request);
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

function sample(t: number, fiat: "USD" | "KHR" = "USD", price = 1.001) {
  return { t, fiat, buy: { binance: price }, sell: { okx: price + 0.004 } };
}

/** A fresh on-disk SQLite file, since `:memory:` does not outlive one request. */
async function withSqliteFile<T>(run: (storage: HistoryDbSettings) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "p2p-history-"));
  try {
    return await run({ driver: "sqlite", url: path.join(dir, "history.db") });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("normalizeHistoryDbSettings accepts the three drivers and rejects junk", () => {
  assert.deepEqual(normalizeHistoryDbSettings({ driver: "sqlite", url: " ./data/h.db " }), {
    driver: "sqlite",
    url: "./data/h.db",
  });
  assert.equal(normalizeHistoryDbSettings({ driver: "postgres", url: "postgresql://u:p@h:5432/db" })?.driver, "postgres");
  assert.equal(normalizeHistoryDbSettings({ driver: "mysql", url: "mysql://u:p@h:3306/db" })?.driver, "mysql");

  assert.equal(normalizeHistoryDbSettings(null), null);
  assert.equal(normalizeHistoryDbSettings({}), null);
  assert.equal(normalizeHistoryDbSettings({ driver: "oracle", url: "x" }), null);
  assert.equal(normalizeHistoryDbSettings({ driver: "sqlite", url: "" }), null);
  assert.equal(normalizeHistoryDbSettings({ driver: "sqlite", url: "   " }), null);
  assert.equal(normalizeHistoryDbSettings({ driver: "sqlite", url: "x".repeat(501) }), null);
  assert.equal(normalizeHistoryDbSettings("sqlite"), null);
});

test("browser storage settings round-trip and clear", () => {
  // The route tests run in Node without a DOM, so emulate localStorage with
  // the same global shape the client helpers expect.
  const data = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    },
  };
  try {
    assert.equal(loadHistoryDbSettings(), null);
    saveHistoryDbSettings({ driver: "postgres", url: "postgresql://u:p@h/db" });
    assert.deepEqual(loadHistoryDbSettings(), { driver: "postgres", url: "postgresql://u:p@h/db" });
    assert.ok(data.has(HISTORY_DB_STORAGE_KEY));
    saveHistoryDbSettings(null);
    assert.equal(loadHistoryDbSettings(), null);
    // Corrupt storage degrades to "no database" instead of throwing.
    data.set(HISTORY_DB_STORAGE_KEY, "{not json");
    assert.equal(loadHistoryDbSettings(), null);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test("the history API rejects unusable requests without touching a database", async () => {
  const missingStorage = await callRoute({ op: "test" });
  assert.equal(missingStorage.status, 400);
  assert.match(String(missingStorage.json.error), /No database configured/);

  const badDriver = await callRoute({ op: "test", storage: { driver: "oracle", url: "x" } });
  assert.equal(badDriver.status, 400);

  const badOp = await callRoute({ op: "drop", storage: { driver: "sqlite", url: ":memory:" } });
  assert.equal(badOp.status, 400);
  assert.match(String(badOp.json.error), /Unknown history operation/);

  const notJson = await historyPOST(
    new Request("https://example.test/api/history", { method: "POST", body: "nope" }),
  );
  assert.equal(notJson.status, 400);

  const appendWithoutSamples = await callRoute({ op: "append", storage: { driver: "sqlite", url: ":memory:" } });
  assert.equal(appendWithoutSamples.status, 400);
});

test("sqlite round-trips samples: test, append, gap, read, since, clear", () =>
  withSqliteFile(async (storage) => {
    const now = Date.now();

    const tested = await callRoute({ op: "test", storage });
    assert.equal(tested.status, 200);
    assert.equal(tested.json.ok, true);

    const first = await callRoute({
      op: "append",
      storage,
      samples: [sample(now - 60_000), sample(now - 30_000, "KHR", 4_105)],
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.written, 2);

    // Inside the 20-second per-fiat gap of the last USD row: skipped, not duplicated.
    const tooSoon = await callRoute({ op: "append", storage, samples: [sample(now - 45_000)] });
    assert.equal(tooSoon.json.written, 0);

    const read = await callRoute({ op: "read", storage, since: null });
    assert.equal(read.status, 200);
    const samples = read.json.samples as Array<{ t: number; fiat: string; buy: Record<string, number> }>;
    assert.equal(samples.length, 2);
    assert.deepEqual(samples.map((entry) => entry.fiat), ["USD", "KHR"]);
    assert.equal(samples[0]?.buy.binance, 1.001);

    const windowed = await callRoute({ op: "read", storage, since: now - 45_000 });
    const windowedSamples = windowed.json.samples as Array<{ t: number }>;
    assert.equal(windowedSamples.length, 1);
    assert.ok(windowedSamples[0]!.t >= now - 45_000);

    // Junk rows are dropped by the same sanitizer the browser uses.
    const junk = await callRoute({
      op: "append",
      storage,
      samples: [{ t: "yesterday", fiat: "EUR", buy: {} }, null, sample(now)],
    });
    assert.equal(junk.json.written, 1);

    const cleared = await callRoute({ op: "clear", storage });
    assert.equal(cleared.json.ok, true);
    const afterClear = await callRoute({ op: "read", storage, since: null });
    assert.equal((afterClear.json.samples as unknown[]).length, 0);
  }));
test("prefs round-trip through the API: get, set, overwrite, and reject junk", () =>
  withSqliteFile(async (storage) => {
    // A key that was never written reads as null, not an error.
    const missing = await callRoute({ op: "prefs", action: "get", storage, key: "adPosition" });
    assert.equal(missing.status, 200);
    assert.equal(missing.json.value, null);

    const set = await callRoute({ op: "prefs", action: "set", storage, key: "adPosition", value: "3" });
    assert.equal(set.status, 200);
    assert.equal(set.json.ok, true);

    const get = await callRoute({ op: "prefs", action: "get", storage, key: "adPosition" });
    assert.equal(get.json.value, "3");

    // Overwriting the same key replaces the value instead of duplicating it.
    await callRoute({ op: "prefs", action: "set", storage, key: "adPosition", value: "5" });
    const again = await callRoute({ op: "prefs", action: "get", storage, key: "adPosition" });
    assert.equal(again.json.value, "5");

    // Other keys stay independent.
    await callRoute({ op: "prefs", action: "set", storage, key: "otherPref", value: "x" });
    const other = await callRoute({ op: "prefs", action: "get", storage, key: "otherPref" });
    assert.equal(other.json.value, "x");

    // Junk keys, actions, and values are rejected before touching the table.
    const badKey = await callRoute({ op: "prefs", action: "get", storage, key: "DROP TABLE p2p_price_samples" });
    assert.equal(badKey.status, 400);
    const badAction = await callRoute({ op: "prefs", action: "delete", storage, key: "adPosition" });
    assert.equal(badAction.status, 400);
    const badValue = await callRoute({ op: "prefs", action: "set", storage, key: "adPosition", value: 42 });
    assert.equal(badValue.status, 400);
    const bigValue = await callRoute({ op: "prefs", action: "set", storage, key: "adPosition", value: "x".repeat(201) });
    assert.equal(bigValue.status, 400);
  }));

test("an unreachable database fails the test op instead of hanging or crashing", async () => {
  // Port 1 refuses connections everywhere; both drivers must report the error.
  const postgres = await callRoute({
    op: "test",
    storage: { driver: "postgres", url: "postgresql://user:pass@127.0.0.1:1/none" },
  });
  assert.equal(postgres.status, 502);
  assert.ok(String(postgres.json.error).length > 0);

  const mysql = await callRoute({
    op: "test",
    storage: { driver: "mysql", url: "mysql://user:pass@127.0.0.1:1/none" },
  });
  assert.equal(mysql.status, 502);
  assert.ok(String(mysql.json.error).length > 0);
});

test("the client helpers talk to /api/history and fall back cleanly", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Success path: a configured database answers test/append/read/clear.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      assert.ok(url.endsWith("/api/history"), url);
      const body = JSON.parse(String(init?.body)) as { op: string; storage: HistoryDbSettings; samples?: unknown[] };
      assert.equal(body.storage.driver, "sqlite");
      if (body.op === "test") return Response.json({ ok: true });
      if (body.op === "append") return Response.json({ ok: true, written: body.samples?.length ?? 0 });
      if (body.op === "read") return Response.json({ ok: true, samples: [sample(Date.now() - 1_000)] });
      return Response.json({ ok: true });
    }) as typeof fetch;

    const storage: HistoryDbSettings = { driver: "sqlite", url: "./data/whatever.db" };
    assert.equal((await testHistoryDb(storage)).ok, true);
    assert.equal(await appendHistoryDb(storage, [sample(Date.now())]), true);
    const store = await readHistoryDb(storage, null);
    assert.equal(store?.samples.length, 1);
    assert.equal(await clearHistoryDb(storage), true);
    assert.equal(await appendHistoryDb(storage, []), true, "nothing to send is not a failure");

    // Failure path: the API is down — reads fall back, writes report false.
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    assert.equal(await readHistoryDb(storage, null), null);
    assert.equal(await appendHistoryDb(storage, [sample(Date.now())]), false);
    const failedTest = await testHistoryDb(storage);
    assert.equal(failedTest.ok, false);

    // HTTP error with a message: the server's wording reaches the panel.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "permission denied for table" }), { status: 502 })) as typeof fetch;
    const httpError = await testHistoryDb(storage);
    assert.equal(httpError.ok, false);
    assert.equal(httpError.ok === false ? httpError.error : "", "permission denied for table");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sanitizeHistorySamples is the shared gate for API and browser payloads", () => {
  const now = Date.now();
  const cleaned = sanitizeHistorySamples(
    [sample(now - 1_000), sample(now), { t: now + 60_000, fiat: "USD", buy: { bitget: 1.002 }, sell: {} }, "junk", null],
    now,
  );
  // The string and null are dropped; valid rows stay sorted by time.
  assert.deepEqual(
    cleaned.map((entry) => entry.t),
    [now - 1_000, now, now + 60_000],
  );
  assert.equal(cleaned[0]?.buy.binance, 1.001);
  // Stale rows fall outside the retention window.
  const stale = sanitizeHistorySamples([sample(now - 61 * 24 * 60 * 60 * 1000)], now);
  assert.equal(stale.length, 0);
});

test("a file-backed sqlite database survives between connections", () =>
  withSqliteFile(async (storage) => {
    const now = Date.now();
    const appended = await callRoute({ op: "append", storage, samples: [sample(now - 30_000), sample(now)] });
    assert.equal(appended.json.written, 2);

    // A fresh connection (a later request makes a new backend) reads the same
    // rows back from disk — this is what makes the database worth using.
    const read = await callRoute({ op: "read", storage, since: null });
    assert.equal((read.json.samples as unknown[]).length, 2);

    const cleared = await callRoute({ op: "clear", storage });
    assert.equal(cleared.json.ok, true);
    const afterClear = await callRoute({ op: "read", storage, since: null });
    assert.equal((afterClear.json.samples as unknown[]).length, 0);
  }));
