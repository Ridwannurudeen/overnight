import { type Context, type Ledger, MarketExecutionError, type Receipt } from "./ledger";
import { createMarket } from "./market";
import { loadStore, saveStore } from "./store";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Hex, padHex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

test("a contradictory receipt cannot reopen a successful payable across repeated durable recovery", async t => {
  const folder = mkdtempSync(join(tmpdir(), "overnight-receipt-"));
  t.after(() => {
    for (const name of readdirSync(folder)) unlinkSync(join(folder, name));
    rmdirSync(folder);
  });
  const file = join(folder, "market.json");
  const store = loadStore(file);
  const operator = privateKeyToAccount(generatePrivateKey());
  const address = (n: number) => padHex(toHex(n), { size: 20 });
  let sends = 0;
  let contradictory = false;
  const ledger: Ledger = {
    guard: async () => {},
    block: async () => assert.fail("A payable must not fetch an unrelated block."),
    read: async () => assert.fail("A payable must not read unrelated chain state."),
    predictHold: async () => assert.fail("A payable must not create a hold."),
    deployment: async () => assert.fail("A payable must not deploy a contract."),
    entity: async () => assert.fail("A payable must not query an entity."),
    send: async (command, checkpoint) => {
      assert.equal(command.kind, "call");
      assert.equal(command.signer, "agent");
      assert.equal(command.functionName, "transfer");
      assert.deepEqual(command.args, [operator.address, 100n]);
      const hash = padHex(toHex(++sends), { size: 32 });
      checkpoint(hash);
      return { hash, status: "success", logs: [] };
    },
    receipt: async (hash: Hex): Promise<Receipt> => ({
      hash,
      status: contradictory ? "reverted" : "success",
      logs: [],
    }),
  };
  const ctx: Context = {
    operator: { account: operator, accountId: "0.0.20" },
    desk: {
      operator: operator.address,
      bill: { address: address(11), contractId: "0.0.11" },
      token: { address: address(12), contractId: "0.0.12" },
      stablecoin: { address: address(13), contractId: "0.0.13" },
      feed: { address: address(14), contractId: "0.0.14" },
    },
    store,
    ledger,
    persist: value => saveStore(value, file),
  };
  const payable = "receipt-consistency";
  const key = "market/payable/agent/" + payable + "/pay";
  const original = await createMarket(ctx).payBill("agent", 100n, payable);
  assert.equal(sends, 1);
  assert.equal(loadStore(file, "handoff").transactions[key].at(-1)!.state, "success");
  contradictory = true;
  await assert.rejects(createMarket(ctx).payBill("agent", 100n, payable), MarketExecutionError);
  for (let attempt = 0; attempt < 2; attempt++) {
    const resumed = { ...ctx, store: loadStore(file, "handoff") };
    const blocked = await createMarket(resumed)
      .payBill("agent", 100n, payable)
      .then(
        () => false,
        error => {
          assert(error instanceof MarketExecutionError);
          return true;
        },
      );
    assert.equal(sends, 1, "A conflicting receipt must never cause a second transfer.");
    assert.equal(blocked, true);
    assert.equal(loadStore(file, "handoff").transactions[key].at(-1)!.state, "success");
  }
  contradictory = false;
  const final = { ...ctx, store: loadStore(file, "handoff") };
  assert.equal(await createMarket(final).payBill("agent", 100n, payable), original);
  assert.equal(sends, 1);
  assert.equal(final.store.loans.agent.adjustment, null);
});
