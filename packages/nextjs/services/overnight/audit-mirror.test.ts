import { MIRROR, mirrorJson } from "./audit-wire";
import assert from "node:assert/strict";
import { test } from "node:test";

test("mirror receipt reads recover from throttling and temporary HTTP failures without sending", async () => {
  let reads = 0;
  const fetcher: typeof fetch = async (url, options) => {
    assert.equal(url, MIRROR + "/transactions/public-receipt");
    assert.equal(options?.method, undefined);
    assert.equal(options?.cache, "no-store");
    const status = [429, 503, 200][reads++];
    return new Response(JSON.stringify({ confirmed: true }), { status });
  };
  assert.deepEqual(await mirrorJson(MIRROR + "/transactions/public-receipt", fetcher), { confirmed: true });
  assert.equal(reads, 3);
});

test("mirror retries are bounded and permanent HTTP failures remain immediate", async () => {
  for (const [status, expected] of [
    [503, 4],
    [400, 1],
    [403, 1],
  ] as const) {
    let reads = 0;
    const fetcher: typeof fetch = async () => {
      reads++;
      return new Response(null, { status });
    };
    await assert.rejects(mirrorJson(MIRROR + "/transactions/public-receipt", fetcher), error => {
      assert(error instanceof Error);
      assert.equal(error.message, "Hedera mirror returned HTTP " + status + ".");
      assert.equal(Reflect.get(error, "status"), status);
      return true;
    });
    assert.equal(reads, expected);
  }
});

test("a missing receipt stays missing and malformed successful JSON is never retried", async () => {
  let reads = 0;
  const missing: typeof fetch = async () => {
    reads++;
    return new Response(null, { status: 404 });
  };
  assert.equal(await mirrorJson(MIRROR + "/transactions/public-receipt", missing, true), null);
  assert.equal(reads, 1);
  reads = 0;
  const malformed: typeof fetch = async () => {
    reads++;
    return new Response("not JSON", { status: 200 });
  };
  await assert.rejects(mirrorJson(MIRROR + "/transactions/public-receipt", malformed), SyntaxError);
  assert.equal(reads, 1);
});
