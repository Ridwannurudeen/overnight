import { fundingTarget } from "../../../ens/src/funding";
import { billAbi, cashAbi, stablecoinAbi } from "../repo/abi";
import { GAS_ASSOCIATE, GAS_CONTROL_LIST, GAS_HTS_TRANSFER, GAS_ISSUE } from "../repo/constants";
import { toInt64 } from "../repo/math";
import { overnightRepoAbi } from "./abi";
import { MIRROR, mirrorJson } from "./audit-wire";
import { type Command, type Context, call, getLedger, put, roleAccount, transact } from "./ledger";
import { DEMO, type Lender, type Role, actors, lenderParams, lenders, roles } from "./params";
import { once, saveStore, sequence } from "./store";
import { type Address, isAddress, isAddressEqual } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { z } from "zod/v4";

export async function verifyPreparedAccounts(ctx: Context, block: bigint) {
  const ledger = getLedger(ctx),
    market = ctx.store.market;
  if (!market) throw Error("Missing prepared Overnight market.");
  const [beta, agent, guardian] = (["beta", "agent", "guardian"] as const).map(role => roleAccount(ctx, role));
  const ids = await Promise.all([beta, agent, guardian].map(a => ledger.entity("accounts", a.address)));
  for (const [i, a] of [beta, agent, guardian].entries()) {
    if (!a.accountId || ids[i] !== a.accountId || !isAddressEqual(a.address, privateKeyToAccount(a.key).address))
      throw Error("Prepared account does not match its signer or Mirror identity.");
  }
  const [betaListed, agentListed, ...associated] = await Promise.all([
    ...[beta, agent].map(a => ledger.read(ctx.desk.bill.address, billAbi, "isInControlList", [a.address], block)),
    ...[beta, agent, guardian].map(a =>
      ledger.read(ctx.desk.token.address, cashAbi, "isAssociated", [], block, a.address),
    ),
  ]);
  if (betaListed !== true || agentListed !== true || associated.some(value => value !== true))
    throw Error("Prepared bill control list or cash token association is incomplete at the recorded block.");
  const [lenderCash, agentCash, agentBills, debt, terms, mandate, allowed] = await Promise.all([
    ledger.read(ctx.desk.token.address, cashAbi, "balanceOf", [beta.address], block),
    ledger.read(ctx.desk.token.address, cashAbi, "balanceOf", [agent.address], block),
    ledger.read(ctx.desk.bill.address, billAbi, "balanceOf", [agent.address], block),
    ledger.read(market.address, overnightRepoAbi, "outstandingPrincipal", [agent.address], block),
    ledger.read(market.address, overnightRepoAbi, "lenderTerms", [beta.address], block),
    ledger.read(market.address, overnightRepoAbi, "mandates", [agent.address], block),
    ledger.read(market.address, overnightRepoAbi, "lenderAllowed", [agent.address, beta.address], block),
  ]);
  if (
    lenderCash !== DEMO.lenderCash ||
    agentCash !== DEMO.borrowerCash ||
    agentBills !== DEMO.borrowerBills ||
    debt !== 0n ||
    !Array.isArray(terms) ||
    terms[0] !== lenderParams.beta.chainHaircutBps ||
    terms[1] !== lenderParams.beta.chainThresholdBps ||
    terms[2] !== true ||
    !Array.isArray(mandate) ||
    !isAddressEqual(mandate[0], guardian.address) ||
    mandate[1] !== DEMO.principalCap ||
    mandate[2] !== DEMO.maxRateBps ||
    mandate[3] !== DEMO.approvalAbove ||
    allowed !== true
  )
    throw Error("The prepared account balances, lender terms or guardian mandate do not match the confirmed setup.");
  return [beta, agent, guardian].map(a => ({ role: a.role, address: a.address, accountId: a.accountId! }));
}

const mirrorIdentity = z.object({
  account: z.string().regex(/^\d+\.\d+\.\d+$/),
  evm_address: z.custom<Address>(a => typeof a === "string" && isAddress(a)),
});
const freshMirror = (address: Address) => mirrorJson(MIRROR + "/accounts/" + address, fetch);
export async function verifyKnownAccounts(
  ctx: Context,
  selected: readonly Role[],
  mirror?: (address: Address) => Promise<unknown>,
) {
  const accounts = ctx.store.accounts,
    ids = accounts.flatMap(a => (a.accountId ? [a.accountId] : []));
  if (
    new Set(accounts.map(a => a.role)).size !== accounts.length ||
    new Set(accounts.map(a => a.address.toLowerCase())).size !== accounts.length ||
    new Set(ids).size !== ids.length
  )
    throw Error("Stored directory account identities overlap.");
  for (const a of accounts.filter(a => selected.includes(a.role))) {
    if (!isAddressEqual(privateKeyToAccount(a.key).address, a.address))
      throw Error("The stored account does not match its signer.");
    if (mirror && a.accountId) {
      const identity = mirrorIdentity.parse(await mirror(a.address));
      if (identity.account !== a.accountId || !isAddressEqual(identity.evm_address, a.address))
        throw Error("The stored account does not match its fresh Mirror identity.");
    }
  }
}
export async function verifyRemainingAccounts(
  ctx: Context,
  block: bigint,
  mirror: (address: Address) => Promise<unknown> = freshMirror,
) {
  const { read } = getLedger(ctx),
    market = ctx.store.market!.address,
    account = (role: Role) => roleAccount(ctx, role);
  const identities = await Promise.all(
    roles.map(async role => {
      const a = account(role),
        identity = mirrorIdentity.parse(await mirror(a.address));
      if (
        identity.account !== a.accountId ||
        !isAddressEqual(identity.evm_address, a.address) ||
        !isAddressEqual(privateKeyToAccount(a.key).address, a.address)
      )
        throw Error("The new directory account does not match its signer or fresh Mirror identity.");
      if (
        (await read(ctx.desk.token.address, cashAbi, "isAssociated", [], block, a.address)) !== true ||
        (role !== "guardian" &&
          (await read(ctx.desk.bill.address, billAbi, "isInControlList", [a.address], block)) !== true)
      )
        throw Error("A directory account lacks its cash association or bill control-list entry.");
      return { role, address: a.address, accountId: identity.account };
    }),
  );
  if (
    new Set(identities.map(a => a.accountId)).size !== roles.length ||
    new Set(identities.map(a => a.address.toLowerCase())).size !== roles.length
  )
    throw Error("Directory account identities overlap.");
  for (const role of lenders) {
    const a = account(role),
      t = lenderParams[role];
    const terms = await read(market, overnightRepoAbi, "lenderTerms", [a.address], block);
    if (
      !Array.isArray(terms) ||
      terms[0] !== t.chainHaircutBps ||
      terms[1] !== t.chainThresholdBps ||
      terms[2] !== true ||
      (role !== "beta" &&
        (await read(ctx.desk.token.address, cashAbi, "balanceOf", [a.address], block)) !== DEMO.lenderCash)
    )
      throw Error("The recorded lender funding or published market terms differ.");
  }
  const bot = account("bot").address,
    guardian = account("guardian").address;
  const [cash, bills, outstanding] = await Promise.all([
    read(ctx.desk.token.address, cashAbi, "balanceOf", [bot], block),
    read(ctx.desk.bill.address, billAbi, "balanceOf", [bot], block),
    read(market, overnightRepoAbi, "outstandingPrincipal", [bot], block),
  ]);
  if (cash !== DEMO.borrowerCash || bills !== DEMO.borrowerBills || outstanding !== 0n)
    throw Error("The bot's initial cash, bills or debt differ.");
  for (const role of actors) {
    const a = account(role).address,
      mandate = await read(market, overnightRepoAbi, "mandates", [a], block);
    if (
      !Array.isArray(mandate) ||
      !isAddressEqual(mandate[0], guardian) ||
      mandate[1] !== DEMO.principalCap ||
      mandate[2] !== DEMO.maxRateBps ||
      mandate[3] !== DEMO.approvalAbove ||
      (
        await Promise.all(
          lenders.map(r => read(market, overnightRepoAbi, "lenderAllowed", [a, account(r).address], block)),
        )
      ).some(x => x !== true)
    )
      throw Error("A borrower mandate or lender allow entry is incomplete.");
  }
  return identities;
}

type SetupAction =
  | "fund"
  | "associate"
  | "allowlist"
  | "mint"
  | "terms"
  | "cash"
  | "bills"
  | "guardian"
  | "mandate"
  | "allow";
export function accountCommand(ctx: Context, role: Role, action: SetupAction, lender?: Lender): Command {
  const who = roleAccount(ctx, role).address,
    market = ctx.store.market!.address;
  switch (action) {
    case "fund":
      return { kind: "fund", signer: "operator", to: who, value: DEMO.accountFundingWei };
    case "associate":
      return call(role, ctx.desk.token.address, cashAbi, "associate", [], GAS_ASSOCIATE);
    case "allowlist":
      return call("operator", ctx.desk.bill.address, billAbi, "addToControlList", [who], GAS_CONTROL_LIST);
    case "mint":
      return call("operator", ctx.desk.stablecoin.address, stablecoinAbi, "mint", [who, toInt64(DEMO.lenderCash)]);
    case "terms": {
      if (role !== "alpha" && role !== "beta" && role !== "gamma") throw Error("Published terms require a lender.");
      const t = lenderParams[role];
      return call(role, market, overnightRepoAbi, "publishTerms", [t.chainHaircutBps, t.chainThresholdBps]);
    }
    case "cash":
      return call(
        "operator",
        ctx.desk.token.address,
        cashAbi,
        "transfer",
        [who, toInt64(DEMO.borrowerCash)],
        GAS_HTS_TRANSFER,
      );
    case "bills":
      return call("operator", ctx.desk.bill.address, billAbi, "issue", [who, DEMO.borrowerBills, "0x"], GAS_ISSUE);
    case "guardian":
      return call(role, market, overnightRepoAbi, "appointGuardian", [roleAccount(ctx, "guardian").address]);
    case "mandate":
      return call("guardian", market, overnightRepoAbi, "setMandate", [
        who,
        DEMO.principalCap,
        DEMO.maxRateBps,
        DEMO.approvalAbove,
      ]);
    case "allow":
      if (!lender) throw Error("A lender is required for a mandate permission.");
      return call("guardian", market, overnightRepoAbi, "setLenderAllowed", [
        who,
        roleAccount(ctx, lender).address,
        true,
      ]);
  }
}
export const remainingRoles = ["alpha", "gamma", "bot"] as const;
export type RemainingRole = (typeof remainingRoles)[number];
export function remainingCommands(ctx: Context, associated: Record<RemainingRole, boolean>) {
  const commands = new Map<string, () => Command>();
  const add = (role: Role, action: SetupAction, lender?: Lender) =>
    commands.set(["setup", role, action, ...(lender ? [lender] : [])].join("/"), () =>
      accountCommand(ctx, role, action, lender),
    );
  for (const role of remainingRoles) {
    add(role, "fund");
    add(role, "allowlist");
    if (!associated[role]) add(role, "associate");
    if (role === "bot") for (const action of ["cash", "bills", "guardian", "mandate"] as const) add(role, action);
    else {
      add(role, "mint");
      add(role, "terms");
    }
  }
  for (const role of actors)
    for (const lender of lenders) if (role !== "agent" || lender !== "beta") add(role, "allow", lender);
  return commands;
}
export function completedRemainder(ctx: Context): boolean {
  const stage = ctx.store.remainder;
  if (
    !stage?.directory ||
    !stage.accountsBlock ||
    !stage.funding ||
    !stage.receiptIds?.length ||
    remainingRoles.some(r => !stage.associations?.[r]) ||
    roles.some(r => !ctx.store.accounts.some(a => a.role === r))
  )
    return false;
  const associated = {
    alpha: stage.associations!.alpha!.associated,
    gamma: stage.associations!.gamma!.associated,
    bot: stage.associations!.bot!.associated,
  };
  const required = [...remainingCommands(ctx, associated).keys()],
    phases = [...required, ...Object.keys(stage.gas)];
  if (
    required.some(phase => ctx.store.transactions[phase]?.at(-1)?.state !== "success") ||
    stage.receiptIds.some(
      row =>
        !phases.includes(row.phase) ||
        !ctx.store.transactions[row.phase]?.some(t => t.hash === row.hash && t.state === row.status),
    ) ||
    phases.some(phase =>
      ctx.store.transactions[phase]?.some(
        t => !stage.receiptIds!.some(r => r.phase === phase && r.hash === t.hash && r.status === t.state),
      ),
    )
  )
    return false;
  return lenders.every(role => {
    const p = stage.funding!.payments[role];
    if (!p || !isAddressEqual(p.address, roleAccount(ctx, role).address)) return false;
    const need = fundingTarget - BigInt(p.balance);
    return need <= 0n
      ? p.value === "0" && p.attempt === null
      : BigInt(p.value) === need && p.attempt?.signed === null && p.attempt.receipt?.status === "success";
  });
}
export async function ensureAccounts(
  ctx: Context,
  selected: readonly Role[] = roles,
  originalAssociation?: (role: Role, address: Address) => Promise<boolean>,
): Promise<void> {
  const ledger = getLedger(ctx);
  await ledger.guard();
  return sequence(ctx.store, async () => {
    if (!ctx.store.market) throw new Error("Deploy the market before configuring accounts.");
    await verifyKnownAccounts(ctx, selected, originalAssociation ? freshMirror : undefined);
    const wanted = new Set(selected);
    const borrowers = actors.filter(r => wanted.has(r));
    if (borrowers.length && !wanted.has("guardian") && !ctx.store.accounts.some(a => a.role === "guardian"))
      throw new Error("Borrower setup requires a guardian.");
    const persist = ctx.ledger ? (ctx.persist ?? saveStore) : saveStore;
    const step = (id: string, run: () => Promise<void>) => once(ctx.store, "setup/" + id, run, persist);
    const send = (role: Role, action: SetupAction, lender?: Lender) => {
      const id = [role, action, ...(lender ? [lender] : [])].join("/");
      return step(id, async () => {
        await transact(ctx, ledger, "setup/" + id, accountCommand(ctx, role, action, lender));
      });
    };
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
      await send(role, "fund");
      await step(role + "/id", async () => {
        const id = await ledger.entity("accounts", address);
        if (!id) throw new Error("The funded " + role + " account has not reached the mirror node.");
        put(ctx, () => {
          roleAccount(ctx, role).accountId = id;
        });
      });
      await step(role + "/associate", async () => {
        const id = "setup/" + role + "/associate",
          check = () => ledger.read(ctx.desk.token.address, cashAbi, "isAssociated", [], undefined, address);
        const initial = originalAssociation ? await originalAssociation(role, address) : await check();
        if (!initial) {
          if (originalAssociation && (await check()) && !ctx.store.transactions[id]?.some(a => a.state !== "reverted"))
            throw Error("Cash association changed before its recorded transaction.");
          await transact(ctx, ledger, id, accountCommand(ctx, role, "associate"));
        }
        if (!(await check())) throw Error("Cash token association was not confirmed for " + role + ".");
      });
      if (role !== "guardian") await send(role, "allowlist");
    }
    for (const lender of lenders.filter(r => wanted.has(r))) {
      await send(lender, "mint");
      await send(lender, "terms");
    }
    for (const actor of borrowers) {
      for (const action of ["cash", "bills", "guardian", "mandate"] as const) await send(actor, action);
    }
    // A later full setup also grants newly added lenders to borrowers provisioned by the thin slice.
    for (const actor of actors.filter(r => ctx.store.done.includes("setup/" + r + "/mandate"))) {
      for (const lender of lenders.filter(r => ctx.store.done.includes("setup/" + r + "/terms")))
        await send(actor, "allow", lender);
    }
  });
}
