import { lenderAccepts } from "./lender";
import assert from "node:assert/strict";
import { test } from "node:test";

test("the signing lender accepts its own price and refuses a higher floor, lower rate or unavailable terms", () => {
  const terms = { rateBps: 440n, callFloorBps: 8000n };
  const request = { maxRateBps: 485n, thresholdFloorBps: 8000n };
  assert.deepEqual(lenderAccepts(terms, request), { reason: "accepted", rateBps: 440n });
  assert.equal(lenderAccepts(terms, { ...request, thresholdFloorBps: 9900n }).reason, "floor-too-high");
  assert.equal(lenderAccepts(terms, { ...request, maxRateBps: 400n }).reason, "rate-too-low");
  assert.equal(lenderAccepts(null, request).reason, "terms-unavailable");
});
