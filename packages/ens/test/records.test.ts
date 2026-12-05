import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeHederaAccount, encodeHederaAccount, keys, parseRecords, textRecords, type LenderRecords } from "../src/records.js";

const records: LenderRecords = {
  rateBps: 450,
  haircutBps: 2000,
  maxPrincipalCents: 9007199254740993n,
  maxTermDays: 30,
  repaymentPreference: "USDC on Hedera testnet",
  hederaAccountId: "0.0.123456",
  lendingContract: "0x0000000000000000000000000000000000001234",
  notice: "Open for lending",
  agentContext: "Treasury-backed lender on Hedera testnet.",
  agentEndpoints: { a2a: "https://example.com/a2a" },
};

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

test("Hedera numeric IDs and EVM addresses are validated independently", () => {
  for (const id of ["0.0.0", "00.0.123", "0.0.-1", "4294967296.0.1", "0.18446744073709551616.1", "0.0.18446744073709551616"]) assert.throws(() => encodeHederaAccount(id));
  for (const native of ["0x", "0x12"] as const) assert.throws(() => parseRecords(textRecords(records), native, records.lendingContract));
  for (const contract of ["0x", "0x12", "0x0000000000000000000000000000000000000000"] as const) assert.throws(() => parseRecords(textRecords(records), encodeHederaAccount(records.hederaAccountId), contract));
});
