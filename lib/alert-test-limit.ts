/**
 * Small in-memory brake for the public "send test message" endpoint, so one
 * visitor (or many) cannot use the bot as a message pump. State is per server
 * instance, which is enough for a best-effort limit.
 */
const TEST_WINDOW_MS = 30_000;
const MAX_TESTS_PER_WINDOW = 5;
/** Even spread across clients, the server bot sends at most this many tests. */
const GLOBAL_WINDOW_MS = 5 * 60_000;
const MAX_GLOBAL_TESTS = 20;
const MAX_TRACKED_CLIENTS = 500;

const attempts = new Map<string, number[]>();
let globalAttempts: number[] = [];

export function resetAlertTestRateLimit(): void {
  attempts.clear();
  globalAttempts = [];
}

export type AlertTestLimit = "ok" | "client" | "global";

/** Sliding windows for one client and for the whole instance. */
export function takeAlertTestAttempt(key: string, now: number): AlertTestLimit {
  const recentGlobal = globalAttempts.filter((at) => now - at < GLOBAL_WINDOW_MS);
  globalAttempts = recentGlobal;
  if (recentGlobal.length >= MAX_GLOBAL_TESTS) return "global";

  const recent = (attempts.get(key) ?? []).filter((at) => now - at < TEST_WINDOW_MS);
  if (recent.length >= MAX_TESTS_PER_WINDOW) {
    attempts.set(key, recent);
    return "client";
  }

  recent.push(now);
  attempts.set(key, recent);
  recentGlobal.push(now);

  if (attempts.size > MAX_TRACKED_CLIENTS) {
    for (const [otherKey, times] of attempts) {
      if (times.every((at) => now - at >= TEST_WINDOW_MS)) attempts.delete(otherKey);
    }
  }
  return "ok";
}
