import { billAbi, cashAbi, stablecoinAbi } from "../repo/abi";
import { GAS_ASSOCIATE, GAS_CONTROL_LIST, GAS_HTS_TRANSFER, GAS_ISSUE } from "../repo/constants";
import { toInt64 } from "../repo/math";
import { overnightRepoAbi } from "./abi";
import { type Command, type Context, call, getLedger, put, roleAccount, transact } from "./ledger";
import { DEMO, type Role, actors, lenderParams, lenders, roles } from "./params";
import { once, saveStore, sequence } from "./store";
import { parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const associationAbi = parseAbi(["function isAssociated() view returns (bool)"]);

export async function ensureAccounts(ctx: Context, selected: readonly Role[] = roles): Promise<void> {
  const ledger = getLedger(ctx);
  await ledger.guard();
  return sequence(ctx.store, async () => {
    const market = ctx.store.market;
    if (!market) throw new Error("Deploy the market before configuring accounts.");
    const wanted = new Set(selected);
    const borrowers = actors.filter(r => wanted.has(r));
    if (borrowers.length && !wanted.has("guardian") && !ctx.store.accounts.some(a => a.role === "guardian"))
      throw new Error("Borrower setup requires a guardian.");
    const persist = ctx.ledger ? (ctx.persist ?? saveStore) : saveStore;
    const step = (id: string, run: () => Promise<void>) => once(ctx.store, "setup/" + id, run, persist);
    const send = (id: string, command: Command) =>
      step(id, async () => {
        await transact(ctx, ledger, "setup/" + id, command);
      });
    for (const role of wanted) {
      await step(role + "/key", async () => {
        if (!ctx.store.accounts.some(a => a.role === role)) {
          const key = generatePrivateKey();
          put(ctx, () =>
            ctx.store.accounts.push({ role, address: privateKeyToAccount(key).address, key, accountId: null }),
          );
        }
      });
      const { address } = roleAccount(ctx, role);
      await send(role + "/fund", { kind: "fund", signer: "operator", to: address, value: DEMO.accountFundingWei });
      await step(role + "/id", async () => {
        const id = await ledger.entity("accounts", address);
        if (!id) throw new Error("The funded " + role + " account has not reached the mirror node.");
        put(ctx, () => {
          roleAccount(ctx, role).accountId = id;
        });
      });
      await step(role + "/associate", async () => {
        if (!(await ledger.read(ctx.desk.token.address, associationAbi, "isAssociated", [], undefined, address)))
          await transact(
            ctx,
            ledger,
            "setup/" + role + "/associate",
            call(role, ctx.desk.token.address, cashAbi, "associate", [], GAS_ASSOCIATE),
          );
        if (!(await ledger.read(ctx.desk.token.address, associationAbi, "isAssociated", [], undefined, address)))
          throw new Error("Cash token association was not confirmed for " + role + ".");
      });
      if (role !== "guardian")
        await send(
          role + "/allowlist",
          call("operator", ctx.desk.bill.address, billAbi, "addToControlList", [address], GAS_CONTROL_LIST),
        );
    }
    for (const lender of lenders.filter(r => wanted.has(r))) {
      const address = roleAccount(ctx, lender).address,
        terms = lenderParams[lender];
      await send(
        lender + "/mint",
        call("operator", ctx.desk.stablecoin.address, stablecoinAbi, "mint", [address, toInt64(DEMO.lenderCash)]),
      );
      await send(
        lender + "/terms",
        call(lender, market.address, overnightRepoAbi, "publishTerms", [
          terms.chainHaircutBps,
          terms.chainThresholdBps,
        ]),
      );
    }
    for (const actor of borrowers) {
      const borrower = roleAccount(ctx, actor).address,
        guardian = roleAccount(ctx, "guardian").address;
      await send(
        actor + "/cash",
        call(
          "operator",
          ctx.desk.token.address,
          cashAbi,
          "transfer",
          [borrower, toInt64(DEMO.borrowerCash)],
          GAS_HTS_TRANSFER,
        ),
      );
      await send(
        actor + "/bills",
        call("operator", ctx.desk.bill.address, billAbi, "issue", [borrower, DEMO.borrowerBills, "0x"], GAS_ISSUE),
      );
      await send(actor + "/guardian", call(actor, market.address, overnightRepoAbi, "appointGuardian", [guardian]));
      await send(
        actor + "/mandate",
        call("guardian", market.address, overnightRepoAbi, "setMandate", [
          borrower,
          DEMO.principalCap,
          DEMO.maxRateBps,
          DEMO.approvalAbove,
        ]),
      );
    }
    // A later full setup also grants newly added lenders to borrowers provisioned by the thin slice.
    for (const actor of actors.filter(r => ctx.store.done.includes("setup/" + r + "/mandate"))) {
      for (const lender of lenders.filter(r => ctx.store.done.includes("setup/" + r + "/terms"))) {
        await send(
          actor + "/allow/" + lender,
          call("guardian", market.address, overnightRepoAbi, "setLenderAllowed", [
            roleAccount(ctx, actor).address,
            roleAccount(ctx, lender).address,
            true,
          ]),
        );
      }
    }
  });
}
