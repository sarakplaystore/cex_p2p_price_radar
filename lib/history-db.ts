/**
 * Optional SQL backends for the price history, used by `/api/history`.
 * The browser keeps recording into localStorage either way; a database is an
 * extra, durable copy the chart can read instead — nothing here runs unless
 * the visitor saved a connection on the /chart page.
 *
 * SQLite uses Node's built-in `node:sqlite` (no native dependency); Postgres
 * and MySQL use the pure-JS `pg` and `mysql2` drivers. All three share one
 * table shape so a connection string is the only thing that changes.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_SAMPLES,
  HISTORY_MIN_GAP_MS,
  type HistorySample,
} from "./history";

export type HistoryDbDriver = "sqlite" | "postgres" | "mysql";

export interface HistoryBackendSettings {
  driver: HistoryDbDriver;
  url: string;
}

export interface HistoryReadOptions {
  /** Only samples at or after this epoch ms; null reads everything. */
  since: number | null;
  now: number;
}

export interface HistoryBackend {
  /** Create the table if needed and prove the connection works. */
  test(): Promise<void>;
  /** Insert samples that pass the per-fiat gap, then prune by age and cap. */
  append(samples: readonly HistorySample[], now: number): Promise<number>;
  read(options: HistoryReadOptions): Promise<HistorySample[]>;
  /** Drop every stored sample (the chart's Clear history button). */
  clear(): Promise<void>;
  /** Read a short preference (e.g. the tracked-ad position); null when absent. */
  getPref(key: string): Promise<string | null>;
  /** Upsert a short preference. */
  setPref(key: string, value: string): Promise<void>;
  close(): Promise<void> | void;
}

const TABLE = "p2p_price_samples";
const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    t BIGINT NOT NULL,
    fiat TEXT NOT NULL,
    buy TEXT NOT NULL,
    sell TEXT NOT NULL,
    n INTEGER
  )
`;
const CREATE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${TABLE}_t ON ${TABLE} (t)`;
const CREATE_FIAT_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${TABLE}_fiat ON ${TABLE} (fiat, t)`;

/**
 * Small key/value preferences stored alongside the samples — today the
 * tracked-ad position, so a new browser records the same ad as before.
 * VARCHAR key (not TEXT) because MySQL needs a length-bounded primary key.
 */
const PREFS_TABLE = "p2p_history_prefs";
const CREATE_PREFS_SQL = `
  CREATE TABLE IF NOT EXISTS ${PREFS_TABLE} (
    k VARCHAR(64) NOT NULL PRIMARY KEY,
    v TEXT NOT NULL
  )
`;

function rowToSample(row: { t: unknown; fiat: unknown; buy: unknown; sell: unknown; n: unknown }): HistorySample | null {
  const t = Number(row.t);
  const fiat = row.fiat;
  if (!Number.isFinite(t) || (fiat !== "USD" && fiat !== "KHR")) return null;
  let buy: HistorySample["buy"];
  let sell: HistorySample["sell"];
  try {
    buy = JSON.parse(String(row.buy)) as HistorySample["buy"];
    sell = JSON.parse(String(row.sell)) as HistorySample["sell"];
  } catch {
    return null;
  }
  if (typeof buy !== "object" || buy === null || typeof sell !== "object" || sell === null) return null;
  const sample: HistorySample = { t, fiat, buy, sell };
  const n = Number(row.n);
  if (Number.isFinite(n) && n > 1) sample.n = Math.round(n);
  return sample;
}

/** Parameter placeholder differs per driver: `?` everywhere, `$n` on Postgres. */
function placeholders(driver: HistoryDbDriver, count: number): string {
  if (driver === "postgres") return Array.from({ length: count }, (_, index) => `$${index + 1}`).join(", ");
  return Array.from({ length: count }, () => "?").join(", ");
}

// ---- SQLite (built-in node:sqlite, synchronous) ----------------------------

interface SqliteBackend extends HistoryBackend {
  kind: "sqlite";
}

async function createSqliteBackend(settings: HistoryBackendSettings): Promise<SqliteBackend> {
  const { DatabaseSync } = await import("node:sqlite");
  const rawPath = settings.url.replace(/^file:/i, "").trim();
  if (!rawPath) throw new Error("SQLite needs a file path.");
  // `:memory:` and plain files are both fine; create the parent directory so
  // a suggested path like ./data/p2p-history.db works on the first save.
  if (rawPath !== ":memory:") {
    await mkdir(path.dirname(path.resolve(rawPath)), { recursive: true });
  }
  const db = new DatabaseSync(rawPath);
  db.exec(CREATE_TABLE_SQL);
  db.exec(CREATE_INDEX_SQL);
  db.exec(CREATE_FIAT_INDEX_SQL);
  db.exec(CREATE_PREFS_SQL);

  const insert = db.prepare(
    `INSERT INTO ${TABLE} (t, fiat, buy, sell, n) VALUES (${placeholders("sqlite", 5)})`,
  );
  const lastSameFiat = db.prepare(`SELECT t FROM ${TABLE} WHERE fiat = ? ORDER BY t DESC LIMIT 1`);
  const deleteOlder = db.prepare(`DELETE FROM ${TABLE} WHERE t < ?`);
  const deleteBeyondCap = db.prepare(
    `DELETE FROM ${TABLE} WHERE t < COALESCE((
      SELECT MIN(t) FROM (SELECT t FROM ${TABLE} ORDER BY t DESC LIMIT ?) keep
    ), 0)`,
  );
  const selectAll = db.prepare(`SELECT t, fiat, buy, sell, n FROM ${TABLE} ORDER BY t`);
  const selectSince = db.prepare(`SELECT t, fiat, buy, sell, n FROM ${TABLE} WHERE t >= ? ORDER BY t`);
  const deleteAll = db.prepare(`DELETE FROM ${TABLE}`);
  const countAll = db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`);
  const selectPref = db.prepare(`SELECT v FROM ${PREFS_TABLE} WHERE k = ?`);
  const deletePref = db.prepare(`DELETE FROM ${PREFS_TABLE} WHERE k = ?`);
  const insertPref = db.prepare(`INSERT INTO ${PREFS_TABLE} (k, v) VALUES (?, ?)`);

  return {
    kind: "sqlite",
    async test() {
      countAll.get();
    },
    async append(samples, now) {
      let written = 0;
      for (const sample of samples) {
        const last = lastSameFiat.get(sample.fiat) as { t: unknown } | undefined;
        if (last && sample.t - Number(last.t) < HISTORY_MIN_GAP_MS) continue;
        insert.run(sample.t, sample.fiat, JSON.stringify(sample.buy), JSON.stringify(sample.sell), sample.n ?? null);
        written += 1;
      }
      deleteOlder.run(now - HISTORY_MAX_AGE_MS);
      deleteBeyondCap.run(HISTORY_MAX_SAMPLES);
      return written;
    },
    async read({ since, now }) {
      deleteOlder.run(now - HISTORY_MAX_AGE_MS);
      const rows = (since === null ? selectAll.all() : selectSince.all(since)) as Array<{
        t: unknown;
        fiat: unknown;
        buy: unknown;
        sell: unknown;
        n: unknown;
      }>;
      return rows.map(rowToSample).filter((sample): sample is HistorySample => sample !== null);
    },
    async clear() {
      deleteAll.run();
    },
    async getPref(key) {
      const row = selectPref.get(key) as { v: unknown } | undefined;
      return row ? String(row.v) : null;
    },
    async setPref(key, value) {
      // Delete + insert instead of an upsert: the syntax differs per driver.
      deletePref.run(key);
      insertPref.run(key, value);
    },
    close() {
      db.close();
    },
  };
}

// ---- Postgres (pg) --------------------------------------------------------

async function createPostgresBackend(settings: HistoryBackendSettings): Promise<HistoryBackend> {
  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString: settings.url,
    connectionTimeoutMillis: 4_000,
    max: 2,
    // A visitor-supplied URL is config, not migration authority: the pool
    // should not run arbitrary client-side setup statements on connect.
    allowExitOnIdle: true,
  });
  const ph = (count: number) => placeholders("postgres", count);

  const query = (text: string, params: readonly unknown[] = []) => pool.query(text, [...params]);

  return {
    async test() {
      await query(CREATE_TABLE_SQL);
      await query(CREATE_INDEX_SQL);
      await query(CREATE_FIAT_INDEX_SQL);
      await query(CREATE_PREFS_SQL);
      await query(`SELECT 1`);
    },
    async append(samples, now) {
      let written = 0;
      for (const sample of samples) {
        const last = await query(`SELECT t FROM ${TABLE} WHERE fiat = $1 ORDER BY t DESC LIMIT 1`, [sample.fiat]);
        const lastT = last.rows[0] ? Number(last.rows[0].t) : null;
        if (lastT !== null && sample.t - lastT < HISTORY_MIN_GAP_MS) continue;
        await query(`INSERT INTO ${TABLE} (t, fiat, buy, sell, n) VALUES (${ph(5)})`, [
          sample.t,
          sample.fiat,
          JSON.stringify(sample.buy),
          JSON.stringify(sample.sell),
          sample.n ?? null,
        ]);
        written += 1;
      }
      await query(`DELETE FROM ${TABLE} WHERE t < $1`, [now - HISTORY_MAX_AGE_MS]);
      await query(
        `DELETE FROM ${TABLE} WHERE t < COALESCE((
           SELECT MIN(t) FROM (SELECT t FROM ${TABLE} ORDER BY t DESC LIMIT $1) keep
         ), 0)`,
        [HISTORY_MAX_SAMPLES],
      );
      return written;
    },
    async read({ since, now }) {
      await query(`DELETE FROM ${TABLE} WHERE t < $1`, [now - HISTORY_MAX_AGE_MS]);
      const rows =
        since === null
          ? await query(`SELECT t, fiat, buy, sell, n FROM ${TABLE} ORDER BY t`)
          : await query(`SELECT t, fiat, buy, sell, n FROM ${TABLE} WHERE t >= $1 ORDER BY t`, [since]);
      return rows.rows.map(rowToSample).filter((sample): sample is HistorySample => sample !== null);
    },
    async clear() {
      await query(`DELETE FROM ${TABLE}`);
    },
    async getPref(key) {
      const rows = await query(`SELECT v FROM ${PREFS_TABLE} WHERE k = $1`, [key]);
      return rows.rows[0] ? String(rows.rows[0].v) : null;
    },
    async setPref(key, value) {
      await query(`DELETE FROM ${PREFS_TABLE} WHERE k = $1`, [key]);
      await query(`INSERT INTO ${PREFS_TABLE} (k, v) VALUES ($1, $2)`, [key, value]);
    },
    async close() {
      await pool.end();
    },
  };
}

// ---- MySQL (mysql2) -------------------------------------------------------

async function createMysqlBackend(settings: HistoryBackendSettings): Promise<HistoryBackend> {
  const mysql = await import("mysql2/promise");
  const connection = await mysql.createConnection({ uri: settings.url, connectTimeout: 4_000 });
  const ph = (count: number) => placeholders("mysql", count);
  // `query` (not `execute`) so DDL and the cap subquery never hit prepared-
  // statement restrictions on older MySQL servers.
  const query = (text: string, params: readonly unknown[] = []) => connection.query(text, [...params]);

  await query(CREATE_TABLE_SQL);
  await query(CREATE_INDEX_SQL);
  await query(CREATE_FIAT_INDEX_SQL);
  await query(CREATE_PREFS_SQL);

  return {
    async test() {
      await query(`SELECT 1`);
    },
    async append(samples, now) {
      let written = 0;
      for (const sample of samples) {
        const last = await query(`SELECT t FROM ${TABLE} WHERE fiat = ? ORDER BY t DESC LIMIT 1`, [sample.fiat]);
        const rows = last[0] as Array<{ t: unknown }>;
        const lastT = rows[0] ? Number(rows[0].t) : null;
        if (lastT !== null && sample.t - lastT < HISTORY_MIN_GAP_MS) continue;
        await query(`INSERT INTO ${TABLE} (t, fiat, buy, sell, n) VALUES (${ph(5)})`, [
          sample.t,
          sample.fiat,
          JSON.stringify(sample.buy),
          JSON.stringify(sample.sell),
          sample.n ?? null,
        ]);
        written += 1;
      }
      await query(`DELETE FROM ${TABLE} WHERE t < ?`, [now - HISTORY_MAX_AGE_MS]);
      await query(
        `DELETE FROM ${TABLE} WHERE t < COALESCE((
           SELECT MIN(t) FROM (SELECT t FROM ${TABLE} ORDER BY t DESC LIMIT ?) keep
         ), 0)`,
        [HISTORY_MAX_SAMPLES],
      );
      return written;
    },
    async read({ since, now }) {
      await query(`DELETE FROM ${TABLE} WHERE t < ?`, [now - HISTORY_MAX_AGE_MS]);
      const result =
        since === null
          ? await query(`SELECT t, fiat, buy, sell, n FROM ${TABLE} ORDER BY t`)
          : await query(`SELECT t, fiat, buy, sell, n FROM ${TABLE} WHERE t >= ? ORDER BY t`, [since]);
      const rows = result[0] as Array<{ t: unknown; fiat: unknown; buy: unknown; sell: unknown; n: unknown }>;
      return rows.map(rowToSample).filter((sample): sample is HistorySample => sample !== null);
    },
    async clear() {
      await query(`DELETE FROM ${TABLE}`);
    },
    async getPref(key) {
      const result = await query(`SELECT v FROM ${PREFS_TABLE} WHERE k = ?`, [key]);
      const rows = result[0] as Array<{ v: unknown }>;
      return rows[0] ? String(rows[0].v) : null;
    },
    async setPref(key, value) {
      await query(`DELETE FROM ${PREFS_TABLE} WHERE k = ?`, [key]);
      await query(`INSERT INTO ${PREFS_TABLE} (k, v) VALUES (?, ?)`, [key, value]);
    },
    async close() {
      await connection.end();
    },
  };
}

/** Build the adapter for a saved connection; drivers load lazily. */
export async function createHistoryBackend(settings: HistoryBackendSettings): Promise<HistoryBackend> {
  switch (settings.driver) {
    case "sqlite":
      return createSqliteBackend(settings);
    case "postgres":
      return createPostgresBackend(settings);
    case "mysql":
      return createMysqlBackend(settings);
    default:
      throw new Error(`Unsupported history database driver: ${String(settings.driver)}`);
  }
}
