import assert from "node:assert/strict";
import { test } from "node:test";
import { reader } from "../src/chain.js";
import { decodeHederaAccount, encodeHederaAccount, keys, parseRecords, textRecords, type LenderRecords } from "../src/records.js";

const records: LenderRecords = {
  rateBps: 450,
  haircutBps: 2000,
  liquidationThresholdBps: 9900,
  maxPrincipalCents: 9007199254740993n,
  maxTermDays: 30,
  repaymentPreference: "USDC on Hedera testnet",
  hederaAccountId: "0.0.123456",
  lendingContract: "0x0000000000000000000000000000000000001234",
  notice: "Open for lending",
  agentContext: "Treasury-backed lender on Hedera testnet.",
  agentEndpoints: { a2a: "https://example.com/a2a" },
};

test("the directory reader disables offchain gateway fetches", () => {
  assert.equal(reader("http://127.0.0.1:1").ccipRead, false);
});

test("terms retain exact cents and standard Hedera/agent records", () => {
  assert.deepEqual(parseRecords(textRecords(records), encodeHederaAccount(records.hederaAccountId), records.lendingContract), records);
  assert.equal(encodeHederaAccount("1.2.3"), "0x0000000100000000000000020000000000000003");
  assert.equal(decodeHederaAccount(encodeHederaAccount("4294967295.18446744073709551615.18446744073709551615")), "4294967295.18446744073709551615.18446744073709551615");
});

test("missing, malformed and out-of-range text records fail closed", () => {
  for (const key of Object.values(keys)) {
    const texts = textRecords(records);
    delete texts[key];
    assert.throws(() => parseRecords(texts, encodeHederaAccount(records.hederaAccountId), records.lendingContract), /Missing required/);
  }
  for (const [key, value] of [[keys.rateBps, "-1"], [keys.rateBps, "1.5"], [keys.rateBps, "1e2"], [keys.rateBps, "01"], [keys.rateBps, "9007199254740992"], [keys.haircutBps, "10001"], [keys.maxPrincipalCents, "0"], [keys.maxTermDays, "0"], ["agent-endpoint[a2a]", "not-a-url"], ["agent-endpoint[a2a]", "javascript:alert(1)"]]) {
    assert.throws(() => parseRecords({ ...textRecords(records), [key]: value }, encodeHederaAccount(records.hederaAccountId), records.lendingContract));
  }
});

test("terms include the liquidation threshold", () => {
  const key = "xyz.gudman.overnight.threshold-bps";
  for (const threshold of [1, 9900, 10000]) {
    const texts = textRecords({ ...records, liquidationThresholdBps: threshold });
    assert.equal(texts[key], String(threshold));
    assert.equal(parseRecords(texts, encodeHederaAccount(records.hederaAccountId), records.lendingContract).liquidationThresholdBps, threshold);
  }
});

test("missing or out-of-range threshold fails closed", () => {
  for (const value of ["", "0", "10001", "1.5", "001", "-1"]) {
    const texts = { ...textRecords(records), ["xyz.gudman.overnight.threshold-bps"]: value };
    assert.throws(() => parseRecords(texts, encodeHederaAccount(records.hederaAccountId), records.lendingContract), /threshold-bps/);
  }
});

test("field bounds count UTF-8 bytes and reject excess without truncation", () => {
  const fields = [[keys.notice, 2000], [keys.agentContext, 1000], [keys.repaymentPreference, 200]] as const;
  for (const [key, limit] of fields) {
    const exact = "é".repeat(limit / 2);
    const read = (value: string) => parseRecords({ ...textRecords(records), [key]: value }, encodeHederaAccount(records.hederaAccountId), records.lendingContract);
    assert(Object.values(read(exact)).includes(exact));
    assert.throws(() => read(exact + "a"), new RegExp(key));
  }
  for (const protocol of ["a2a", "mcp", "web"] as const) {
    const endpoint = "https://example.com/".padEnd(512, "x");
    const exact = { ...records, agentEndpoints: { [protocol]: endpoint } };
    assert.equal(textRecords(exact)[`agent-endpoint[${protocol}]`], endpoint);
    assert.throws(() => textRecords({ ...records, agentEndpoints: { [protocol]: endpoint + "a" } }), /endpoint/);
  }
  assert.equal(textRecords({ ...records, maxPrincipalCents: BigInt("9".repeat(30)) })[keys.maxPrincipalCents], "9".repeat(30));
  for (const key of [keys.rateBps, keys.haircutBps, "xyz.gudman.overnight.threshold-bps", keys.maxPrincipalCents, keys.maxTermDays]) {
    assert.throws(() => parseRecords({ ...textRecords(records), [key]: "9".repeat(31) }, encodeHederaAccount(records.hederaAccountId), records.lendingContract), /30/);
  }
});

test("Hedera numeric IDs and EVM addresses are validated independently", () => {
  for (const id of ["0.0.0", "00.0.123", "0.0.-1", "4294967296.0.1", "0.18446744073709551616.1", "0.0.18446744073709551616"]) assert.throws(() => encodeHederaAccount(id));
  for (const native of ["0x", "0x12"] as const) assert.throws(() => parseRecords(textRecords(records), native, records.lendingContract));
  for (const contract of ["0x", "0x12", "0x0000000000000000000000000000000000000000"] as const) assert.throws(() => parseRecords(textRecords(records), encodeHederaAccount(records.hederaAccountId), contract));
});
