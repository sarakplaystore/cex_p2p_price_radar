import assert from "node:assert/strict";
import test from "node:test";
import {
  activePriceOverride,
  canConfirmPriceOverride,
  parsePriceOverride,
  withLastPointOverride,
} from "../lib/history";

test("the override parser accepts only a plain positive decimal", () => {
  assert.equal(parsePriceOverride("1.0050"), 1.005);
  assert.equal(parsePriceOverride(" 1.005 "), 1.005);
  assert.equal(parsePriceOverride(".5"), 0.5);
  assert.equal(parsePriceOverride("4105"), 4105);
  assert.equal(parsePriceOverride("0.001"), 0.001);

  for (const raw of ["", " ", "abc", "1,005", "1e3", "0x10", "Infinity", "NaN", "-1", "+1", "0", "0.0", "1.", "1.005abc", "1".repeat(25)]) {
    assert.equal(parsePriceOverride(raw), null, JSON.stringify(raw));
  }
  assert.equal(parsePriceOverride(null), null);
  assert.equal(parsePriceOverride(undefined), null);
  assert.equal(parsePriceOverride(123), null);
});

test("only a confirmed override for the current fiat is in force", () => {
  const override = { key: "binance", fiat: "USD" as const, raw: "1.0050" };
  assert.deepEqual(activePriceOverride(override, "USD"), { key: "binance", value: 1.005 });
  assert.equal(activePriceOverride(override, "KHR"), null);
  assert.equal(activePriceOverride(null, "USD"), null);
  assert.equal(activePriceOverride({ ...override, raw: "1e3" }, "USD"), null);
  assert.equal(activePriceOverride({ ...override, raw: "0" }, "USD"), null);
});

test("a pending change confirms only for the exact line and fiat it was opened for", () => {
  const pending = { key: "okx", fiat: "USD" as const, raw: "1.002" };
  assert.equal(canConfirmPriceOverride(pending, { key: "okx", fiat: "USD" }), true);
  assert.equal(canConfirmPriceOverride(pending, { key: "binance", fiat: "USD" }), false);
  assert.equal(canConfirmPriceOverride(pending, { key: "okx", fiat: "KHR" }), false);
  assert.equal(canConfirmPriceOverride({ ...pending, raw: "nope" }, { key: "okx", fiat: "USD" }), false);
  assert.equal(canConfirmPriceOverride(null, { key: "okx", fiat: "USD" }), false);
  assert.equal(canConfirmPriceOverride(pending, null), false);
});

test("the override replaces only the last point and never mutates the recorded line", () => {
  const points = [
    { t: 1, v: 1.001 },
    { t: 2, v: 1.002 },
  ];
  const overridden = withLastPointOverride(points, 1.005);
  assert.deepEqual(overridden, [
    { t: 1, v: 1.001 },
    { t: 2, v: 1.005 },
  ]);
  assert.deepEqual(points, [
    { t: 1, v: 1.001 },
    { t: 2, v: 1.002 },
  ]);
  assert.deepEqual(withLastPointOverride([], 1.005), []);
  assert.deepEqual(withLastPointOverride(points, 0), points);
  assert.deepEqual(withLastPointOverride(points, Number.NaN), points);
});
