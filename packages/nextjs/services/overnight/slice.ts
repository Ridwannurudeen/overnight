import { billAbi, cashAbi, feedAbi } from "../repo/abi";
import { getPublicClient } from "../repo/clients";
import { GAS_ESTIMATE_MARGIN_PERCENT, GAS_HTS_TRANSFER, PARTITION } from "../repo/constants";
import { type FeeQuote, withReadRetry } from "../repo/rpc";
import { overnightRepoAbi } from "./abi";
import { completedRemainder } from "./accounts";
import { type AuditAttempt, evidenceJson } from "./audit";
import { type Command, type Context, call, getLedger, put, recorded, roleAccount, transact, view } from "./ledger";
import { createMarket } from "./market";
import { runDeps } from "./operator";
import { DEMO, type Role, cashPlan } from "./params";
import { decidePolicy } from "./policy";
import { directory } from "./public-runtime";
import { type RunDeps, logStage, snapshot as observeDecision } from "./run";
import { type RunState, savedInput } from "./run-state";
import { runSlice } from "./scenario";
import type { Store } from "./store";
import { type Address, type ContractFunctionReturnType, type Hex, encodeFunctionData, isAddressEqual } from "viem";

type Slice = NonNullable<Store["slice"]>;
type Terminal = NonNullable<Slice["terminal"]>;
type Closure = NonNullable<Store["abandonedSlices"]>[string];
type Head = { number: bigint; timestamp: bigint; hash: Hex };
type Proof = {
  hash: Hex;
  block: bigint;
  blockHash: Hex;
  from: Address;
  to: Address;
  data: Hex;
  value: bigint;
  status: "success" | "reverted";
};
export type SliceNetwork = {
  head?(number?: bigint): Promise<Head>;
  proof(hash: Hex): Promise<Proof>;
  canonical(number: bigint, hash: Hex): Promise<boolean>;
  balance(address: Address, block: bigint): Promise<bigint>;
  quote(command: Command, signer: Address): Promise<FeeQuote>;
};
const hash32 = (v: unknown): v is Hex => typeof v === "string" && /^0x[\da-f]{64}$/i.test(v);
export function sliceNetwork(client = getPublicClient()): SliceNetwork {
  return {
    async head(blockNumber) {
      const b = await withReadRetry(() =>
        client.getBlock(blockNumber === undefined ? { blockTag: "latest" } : { blockNumber }),
      );
      if (!hash32(b.hash) || (blockNumber !== undefined && b.number !== blockNumber))
        throw Error("Missing canonical slice head.");
      return { number: b.number, timestamp: b.timestamp, hash: b.hash };
    },
    async proof(hash) {
      const [t, r] = await withReadRetry(() =>
        Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]),
      );
      if (
        t.hash !== hash ||
        r.transactionHash !== hash ||
        t.chainId !== DEMO.chainId ||
        !t.to ||
        !isAddressEqual(t.from, r.from) ||
        !r.to ||
        !isAddressEqual(t.to, r.to) ||
        !hash32(r.blockHash) ||
        typeof r.blockNumber !== "bigint" ||
        r.blockNumber < 0n ||
        r.blockNumber !== t.blockNumber ||
        r.blockHash !== t.blockHash ||
        !["success", "reverted"].includes(r.status)
      )
        throw Error("The slice transaction and receipt disagree.");
      return {
        hash,
        block: r.blockNumber,
        blockHash: r.blockHash,
        from: t.from,
        to: t.to,
        data: t.input,
        value: t.value,
        status: r.status,
      };
    },
    async canonical(number, hash) {
      const b = await withReadRetry(() => client.getBlock({ blockNumber: number }));
      return hash32(hash) && b.number === number && b.hash === hash;
    },
    balance: (address, blockNumber) => withReadRetry(() => client.getBalance({ address, blockNumber })),
    async quote(command, signer) {
      if (command.kind === "deploy") throw Error("A slice cannot deploy contracts.");
      const data =
        command.kind === "fund"
          ? "0x"
          : encodeFunctionData({ abi: command.abi, functionName: command.functionName, args: command.args });
      const value = command.kind === "fund" ? command.value : 0n;
      const gas =
        command.kind === "call" && command.gas !== undefined
          ? command.gas
          : ((await withReadRetry(() => client.estimateGas({ account: signer, to: command.to, data, value }))) *
              GAS_ESTIMATE_MARGIN_PERCENT) /
            100n;
      return { gas, gasPrice: await withReadRetry(() => client.getGasPrice()) };
    },
  };
}

export function gasFundedContext(
  ctx: Context,
  network: SliceNetwork,
  fundingRoles: readonly Role[],
  gas: () => Slice["gas"],
): Context {
  const operator = ctx.operator.account.address;
  const live: Context = {
    ...ctx,
    beforeSign: async (address, required) => {
      if ((await network.balance(address, (await ledger.block()).number)) < required)
        throw Error("The signer's confirmed HBAR balance cannot cover the exact prepared transaction.");
    },
  };
  const ledger = getLedger(live);
  const fundingContext: Context = { ...ctx, beforeSign: live.beforeSign };
  const fundingLedger = getLedger(fundingContext);
  // Funding is a separate journaled operator send. Complete it before entering the borrower's signing lock.
  live.beforeSend = async (id, command) => {
    const signer = command.signer === "operator" ? operator : roleAccount(ctx, command.signer).address;
    const fees = await network.quote(command, signer),
      needed = fees.gas * fees.gasPrice + (command.kind === "fund" ? command.value : 0n),
      head = await ledger.block();
    const budget = gas(),
      prefix = id + "/gas/";
    const prior = Object.entries(budget).filter(([k]) => k.startsWith(prefix));
    for (const [key, intent] of prior) {
      if (!isAddressEqual(intent.address, signer)) throw Error("Conflicting gas funding recipient.");
      const receipt = await recorded(ctx, ledger, key);
      if (receipt) {
        const p = await confirmed(network, receipt.hash, operator, signer, "0x", BigInt(intent.amount));
        if (p.block > head.number) throw Error("Funding receipt is ahead of the sampled balance.");
      }
    }
    const balance = await network.balance(signer, head.number);
    if (balance >= needed) return fees;
    if (command.signer === "operator") throw Error("The operator cannot cover the transaction gas and value.");
    if (!fundingRoles.includes(command.signer)) throw Error("Unexpected gas funding recipient.");
    const deficit = needed - balance,
      existing = prior.find(
        ([key, b]) =>
          !ctx.store.transactions[key]?.length && b.required === String(needed) && b.amount === String(deficit),
      ),
      key = existing?.[0] ?? prefix + prior.length;
    const funding: Command = { kind: "fund", signer: "operator", to: signer, value: deficit };
    const fundingFees = await network.quote(funding, operator);
    if ((await network.balance(operator, head.number)) < fundingFees.gas * fundingFees.gasPrice + deficit)
      throw Error("The operator cannot cover the verified HBAR deficit and transfer gas.");
    if (!existing)
      put(ctx, () => {
        budget[key] = { address: signer, required: String(needed), amount: String(deficit) };
      });
    const r = await transact({ ...fundingContext, beforeSend: async () => fundingFees }, fundingLedger, key, funding);
    const p = await confirmed(network, r.hash, operator, signer, "0x", deficit);
    if ((await network.balance(signer, p.block)) < needed) throw Error("The funded balance cannot cover this step.");
    await unchanged(network, p);
    return fees;
  };
  return live;
}

function belongs(id: string, runId: string) {
  return id.startsWith(runId + "/") || id.startsWith("market/decision/agent/" + encodeURIComponent(runId + "/"));
}
async function confirmed(network: SliceNetwork, hash: Hex, from: Address, to: Address, data: Hex, value = 0n) {
  const p = await network.proof(hash);
  if (
    p.hash !== hash ||
    !isAddressEqual(p.from, from) ||
    !isAddressEqual(p.to, to) ||
    p.data !== data ||
    p.value !== value ||
    p.status !== "success" ||
    typeof p.block !== "bigint" ||
    p.block < 0n ||
    !hash32(p.blockHash) ||
    !(await network.canonical(p.block, p.blockHash))
  )
    throw Error("The canonical transaction differs from its slice intent.");
  return p;
}
async function unchanged(network: SliceNetwork, p: Proof) {
  if (!(await network.canonical(p.block, p.blockHash)))
    throw Error("The canonical slice checkpoint changed during historical reads.");
}
function confirmedStages(
  journal: ReturnType<RunState["read"]>,
  runId: string,
  rows: AuditAttempt[],
  required: string[] = [],
) {
  for (const [id, job] of Object.entries(journal.jobs).filter(([id]) => id.startsWith(runId + "/"))) {
    if (job.verified || job.outcome || job.done || job.attempt > 0) required.push(id + "/decision");
    for (let i = 0; i < job.attempt + (job.done ? 1 : 0); i++) required.push(id + "/outcome/" + i);
  }
  for (const [id, step] of Object.entries(journal.steps).filter(([id]) => id.startsWith(runId + "/"))) {
    if (step.done) required.push(id + "/confirmed");
    for (let i = 0; i < step.attempt; i++) required.push(id + "/failed/" + i);
  }
  for (const phase of required) {
    const chunks = rows.filter(r => r.phase === phase);
    if (
      !chunks.length ||
      chunks.some(r => !chunks.some(ok => ok.chunk === r.chunk && ok.status === "success" && ok.topicId && ok.sequence))
    )
      throw Error("The slice is missing confirmed physical HCS evidence for a completed stage.");
  }
  return rows;
}
export type SliceEvidence = {
  runId: string;
  financial: { phase: string; hash: Hex; status: "success" | "reverted" | "unconfirmed"; link: string }[];
  hcs: AuditAttempt[];
  hcsError?: string;
};
type Options = {
  completedOnly?: true;
  historicalOnly?: true;
  deps?: Pick<RunDeps, "offers" | "audit" | "plan" | "state">;
  network?: SliceNetwork;
  report?: (e: SliceEvidence) => void;
};
type Repaid = SliceEvidence & { market: Address; feed: Address; maturity: string; terminal: Terminal };
type Abandoned = SliceEvidence & { status: "abandoned-unopened"; block: string; blockHash: Hex; timestamp: string };
export function executeSlice(ctx: Context, options?: Options): Promise<Repaid>;
export function executeSlice(
  ctx: Context,
  options: Options & { abandonId: string; readonlyOffers?: RunDeps["offers"] },
): Promise<Abandoned>;
export async function executeSlice(
  ctx: Context,
  options: Options & { abandonId?: string; readonlyOffers?: RunDeps["offers"] } = {},
) {
  if (options.historicalOnly && !options.completedOnly)
    throw Error("Historical slice verification requires completed-only mode.");
  const network = options.network ?? sliceNetwork();
  const operator = ctx.operator.account.address,
    beta = roleAccount(ctx, "beta").address,
    agent = roleAccount(ctx, "agent").address;
  const { market, feed, parent } = ctx.store;
  if (!market || !feed || !parent || isAddressEqual(feed.address, ctx.desk.feed.address))
    throw Error("The published directory, market and dedicated feed are required.");
  const name = "beta." + parent,
    cash = ctx.desk.token.address,
    bill = ctx.desk.bill.address;
  const live = gasFundedContext(ctx, network, ["agent", "beta"], () => ctx.store.slice!.gas),
    ledger = getLedger(live);
  const deps = options.deps ? { ...options.deps, market: createMarket(live) } : runDeps(live),
    state = deps.state;
  if (!state || !deps.audit.evidence || !deps.audit.reconcileEvidence)
    throw Error("The slice requires its durable scenario and audit evidence.");
  const auditEvidence = deps.audit.evidence;
  const archives = ctx.store.abandonedSlices ?? {},
    abandonId = options.abandonId;
  if (abandonId !== undefined && (!abandonId || (!archives[abandonId] && ctx.store.slice?.id !== abandonId)))
    throw Error("The closure requires its original slice UUID.");
  if (abandonId === undefined && Object.values(archives).some(a => a.status === "pending"))
    throw Error("Resume explicit closure of the expired slice before starting a new slice.");
  let slice = (abandonId && archives[abandonId]?.slice) || ctx.store.slice;
  const snapshot = state.read(),
    previous = snapshot.scenario;
  if (options.completedOnly) {
    const stage = ctx.store.remainder;
    const original =
      previous?.id === slice?.id &&
      previous?.kind === "slice" &&
      previous.cli &&
      previous.start === slice?.start &&
      !previous.disposition;
    const closed = stage?.directory ? completedRemainder(ctx) : false;
    const control = snapshot.trapControl;
    const closedTrapId =
      control?.phase === "closed-incomplete"
        ? control.id
        : control?.phase === "preparing" && control.predecessor !== control.id
          ? control.predecessor
          : undefined;
    const archivedTrap = closedTrapId ? snapshot.trapArchives?.[closedTrapId] : undefined;
    const closedTrap =
      closedTrapId &&
      control?.closure?.event === closedTrapId + "/closed-incomplete" &&
      archivedTrap?.id === closedTrapId &&
      archivedTrap.disposition === "closed-incomplete" &&
      !archivedTrap.done;
    const historical =
      ((previous && previous.id !== slice?.id) || (!previous && closedTrap)) &&
      closed &&
      stage &&
      slice?.terminal &&
      stage.runId === slice.id &&
      stage.parent === parent &&
      stage.market === slice.market &&
      stage.repaymentHash === slice.terminal?.hash &&
      stage.repaymentBlock === slice.terminal.block &&
      stage.repaymentBlockHash === slice.terminal.blockHash;
    const archivedRead = options.historicalOnly && historical;
    const unresolvedPointer =
      !!slice &&
      ((snapshot.active && (!snapshot.jobs[snapshot.active] || snapshot.active.startsWith(slice.id + "/"))) ||
        (snapshot.activeStep &&
          (!snapshot.steps[snapshot.activeStep] || snapshot.activeStep.startsWith(slice!.id + "/"))) ||
        (snapshot.guardianActive &&
          (!snapshot.requests[snapshot.guardianActive] ||
            snapshot.requests[snapshot.guardianActive].source.startsWith(slice.id + "/"))));
    const unfinishedOwn =
      !slice ||
      Object.entries(snapshot.jobs).some(([id, j]) => id.startsWith(slice!.id + "/") && !j.done) ||
      Object.entries(snapshot.steps).some(([id, s]) => id.startsWith(slice!.id + "/") && !s.done) ||
      Object.values(snapshot.requests).some(r => r.source.startsWith(slice!.id + "/") && !r.complete);
    if (
      !slice?.terminal ||
      !slice.anchor ||
      abandonId !== undefined ||
      (!previous?.done && !archivedRead) ||
      (!!stage?.directory && !closed) ||
      (!original && !historical) ||
      archives[slice.id] ||
      (archivedRead && unresolvedPointer) ||
      unfinishedOwn ||
      (!archivedRead &&
        (snapshot.active ||
          snapshot.activeStep ||
          snapshot.guardianActive ||
          Object.values(snapshot.jobs).some(j => !j.done) ||
          Object.values(snapshot.steps).some(s => !s.done) ||
          Object.values(snapshot.requests).some(r => !r.complete)))
    )
      throw Error("A completed repaid slice and an idle operator are required.");
    if (!closed) {
      if (!deps.audit.assertIdle) throw Error("Lender setup requires an idle HCS journal.");
      deps.audit.assertIdle("");
    }
  }
  const knownAnchor = (intent: Slice, key: string, attempts: Store["transactions"][string]) =>
    key === intent.id + "/feed-anchor" &&
    !!intent.anchor &&
    attempts.length === 1 &&
    attempts[0].state === "success" &&
    attempts[0].hash === intent.anchor.hash;
  function onlyOriginalFunds(intent?: Slice) {
    const prepared = ctx.store.preparation?.receiptIds ?? [];
    for (const [key, attempts] of Object.entries(ctx.store.transactions)) {
      if (intent && knownAnchor(intent, key, attempts)) continue;
      if (Object.values(archives).some(a => a.status === "archived" && knownAnchor(a.slice, key, attempts))) continue;
      if (
        !attempts.length ||
        !attempts.every(t => prepared.some(p => p.id === key && p.hash === t.hash && p.status === t.state))
      )
        throw Error("An unattributed financial checkpoint lacks its original slice intent.");
    }
    if (
      intent &&
      !knownAnchor(intent, intent.id + "/feed-anchor", ctx.store.transactions[intent.id + "/feed-anchor"] ?? [])
    )
      throw Error("The original slice requires exactly one confirmed anchor.");
  }
  function unopened(intent: Slice) {
    onlyOriginalFunds(intent);
    const j = state!.read(),
      row = j.scenario;
    if (
      !row ||
      row.id !== intent.id ||
      row.start !== intent.start ||
      row.kind !== "slice" ||
      !row.cli ||
      row.done ||
      intent.terminal ||
      Object.keys(intent.gas).length ||
      j.active ||
      j.activeStep ||
      j.guardianActive ||
      Object.keys(j.requests).length ||
      Object.keys(j.steps).length ||
      Object.keys(ctx.store.operations).length ||
      Object.keys(ctx.store.approved).length ||
      Object.keys(ctx.store.payables).length ||
      Object.values(ctx.store.loans).some(loan => Object.values(loan).some(v => v !== null)) ||
      (["agent", "bot"] as const).some(
        actor =>
          evidenceJson(state!.plan(actor)) !== evidenceJson(cashPlan(BigInt(intent.start))) ||
          row.actors[actor].bills.some(b => b.hash) ||
          row.actors[actor].inflow.hash,
      )
    )
      throw Error("The slice has an active or previously opened financial intent.");
    for (const [key, job] of Object.entries(j.jobs)) {
      if (
        !key.startsWith(intent.id + "/") &&
        Object.values(archives).some(a => a.status === "archived" && key.startsWith(a.slice.id + "/"))
      )
        continue;
      const out = job.outcome;
      if (
        !key.startsWith(intent.id + "/") ||
        !/^slice-open(?:\/retry-[1-9]\d*)?$/.test(key.slice(intent.id.length + 1)) ||
        !job.done ||
        job.actor !== "agent" ||
        job.requirement?.type !== "borrow" ||
        job.requirement.lenderName !== name ||
        !job.requirement.lender ||
        !isAddressEqual(job.requirement.lender, beta) ||
        job.recoverySource ||
        !out ||
        out.error ||
        out.notStarted ||
        out.pending ||
        out.request ||
        out.recovered ||
        out.recoveryOf ||
        out.priorRequest ||
        out.lenderDecision ||
        out.tx.length ||
        out.reverted.length ||
        !["revalidation-changed", "scenario-precondition"].includes(out.reason) ||
        deps.market.operationStatus("agent", key) !== "unseen"
      )
        throw Error("The original slice has an unfinished or unexplained decision.");
    }
  }
  async function pristine(intent: Slice, head: Head) {
    const [funds, free, held, principal, requests, loans, linked, maturity] = await Promise.all([
      view<bigint>(ledger, cash, cashAbi, "balanceOf", [agent], head.number),
      view<bigint>(ledger, bill, billAbi, "balanceOf", [agent], head.number),
      view<bigint>(ledger, bill, billAbi, "getHeldAmountForByPartition", [PARTITION, agent], head.number),
      view<bigint>(ledger, market!.address, overnightRepoAbi, "outstandingPrincipal", [agent], head.number),
      view<bigint>(ledger, market!.address, overnightRepoAbi, "nextRequestId", [], head.number),
      view<bigint>(ledger, market!.address, overnightRepoAbi, "nextLoanId", [], head.number),
      view<Address>(ledger, market!.address, overnightRepoAbi, "feed", [], head.number),
      view<bigint>(ledger, intent.feed, feedAbi, "maturityTimestamp", [], head.number),
    ]);
    if (
      funds !== DEMO.borrowerCash ||
      free !== DEMO.borrowerBills ||
      held !== 0n ||
      principal !== 0n ||
      requests !== 1n ||
      loans !== 1n ||
      !isAddressEqual(linked, intent.feed) ||
      maturity !== BigInt(intent.maturity) ||
      !(await network.canonical(head.number, head.hash))
    )
      throw Error("The canonical block does not prove a pristine unopened market.");
  }
  function verifyRefusal(a: Closure) {
    const intent = a.slice;
    const decision = decidePolicy(savedInput(JSON.parse(a.observation).decision.inputs)),
      i = decision.inputs;
    if (
      decision.action.type !== "refuse" ||
      decision.reason !== "no-future-inflow" ||
      i.now !== BigInt(a.timestamp) ||
      i.nextInflow?.at !== BigInt(intent.start) + DEMO.inflowDays * DEMO.secondsPerDay ||
      i.nextInflow.at > i.now ||
      i.cash !== DEMO.borrowerCash ||
      i.freeBills !== DEMO.borrowerBills ||
      i.outstandingPrincipal !== 0n ||
      i.loan ||
      !isAddressEqual(i.borrower, intent.borrower) ||
      !isAddressEqual(i.market, intent.market)
    )
      throw Error("The original policy must refuse an expired inflow for this unopened slice.");
  }
  async function closureEvent(a: Closure, confirmed: boolean) {
    verifyRefusal(a);
    const intent = a.slice;
    return logStage(
      deps,
      intent.id + "/abandon-expired-unopened",
      "agent",
      a.observation,
      "agent",
      "execution",
      "abandon expired unopened slice",
      "no-future-inflow",
      [],
      {
        runId: intent.id,
        anchor: intent.anchor,
        block: a.block,
        blockHash: a.blockHash,
        timestamp: a.timestamp,
        heldBills: "0",
        nextRequestId: "1",
        nextLoanId: "1",
      },
      undefined,
      { isolated: true, confirmed },
    );
  }
  async function verifyArchived(id: string, a: Closure) {
    const intent = a.slice,
      anchor = intent.anchor;
    const run = state!.read(),
      closed = run.abandonedScenarios?.[id];
    if (run.scenario?.id === id && !run.scenario.done) {
      if (closed) throw Error("The closure disposition conflicts with the active slice.");
    } else if (
      !closed ||
      closed.id !== id ||
      closed.start !== intent.start ||
      (run.scenario?.id === id && evidenceJson(run.scenario) !== evidenceJson(closed))
    ) {
      throw Error("The archived slice lacks its original scenario disposition.");
    }
    if (
      !network.head ||
      !anchor ||
      intent.id !== id ||
      intent.terminal ||
      Object.keys(intent.gas).length ||
      a.status !== "archived" ||
      !knownAnchor(intent, id + "/feed-anchor", ctx.store.transactions[id + "/feed-anchor"] ?? []) ||
      Object.entries(ctx.store.transactions).some(
        ([k, attempts]) => belongs(k, id) && !knownAnchor(intent, k, attempts),
      ) ||
      !isAddressEqual(intent.feed, feed!.address) ||
      !isAddressEqual(intent.market, market!.address) ||
      !isAddressEqual(intent.borrower, agent) ||
      !isAddressEqual(intent.lender, beta) ||
      intent.betaName !== name ||
      !isAddressEqual(intent.cash, cash) ||
      !isAddressEqual(intent.bill, bill) ||
      BigInt(intent.maturity) !== BigInt(intent.start) + DEMO.billDays * DEMO.secondsPerDay
    )
      throw Error("The archived slice lacks its original intent and anchor.");
    const p = await confirmed(
      network,
      anchor.hash,
      operator,
      intent.feed,
      encodeFunctionData({ abi: feedAbi, functionName: "setMaturityTimestamp", args: [BigInt(intent.maturity)] }),
    );
    const head = await network.head(BigInt(a.block));
    if (
      String(p.block) !== anchor.block ||
      p.blockHash !== anchor.blockHash ||
      head.hash !== a.blockHash ||
      String(head.number) !== a.block ||
      String(head.timestamp) !== a.timestamp ||
      p.block > head.number
    )
      throw Error("The archived canonical closure block changed.");
    await pristine(intent, head);
    await deps.audit.reconcileEvidence!(id);
    await closureEvent(a, true);
    return confirmedStages(state!.read(), id, auditEvidence(id), [id + "/abandon-expired-unopened"]);
  }
  if (
    slice &&
    (!isAddressEqual(slice.feed, feed.address) ||
      !isAddressEqual(slice.market, market.address) ||
      !isAddressEqual(slice.borrower, agent) ||
      !isAddressEqual(slice.lender, beta) ||
      slice.betaName !== name ||
      !isAddressEqual(slice.cash, cash) ||
      !isAddressEqual(slice.bill, bill) ||
      BigInt(slice.maturity) !== BigInt(slice.start) + DEMO.billDays * DEMO.secondsPerDay)
  )
    throw Error("The saved slice is bound to different assets, identities or maturity.");
  if (!slice) {
    const old = Object.entries(archives);
    if (abandonId !== undefined) throw Error("The original slice intent is missing.");
    onlyOriginalFunds();
    if (old.length) {
      if (
        !previous ||
        !previous.cli ||
        previous.kind !== "slice" ||
        (previous.done
          ? previous.disposition !== "abandoned-unopened" || !archives[previous.id]
          : !previous.predecessor || !archives[previous.predecessor] || !!archives[previous.id])
      )
        throw Error("The archived slice and successor journals disagree. Resume explicit closure.");
      if (!deps.audit.assertIdle) throw Error("The archived slice requires a quiescent HCS journal.");
      deps.audit.assertIdle("");
      for (const [id, a] of old) await verifyArchived(id, a);
    }
    if (
      Object.entries(ctx.store.transactions).some(
        ([k, attempts]) =>
          !old.some(([, a]) => knownAnchor(a.slice, k, attempts)) &&
          (k.endsWith("/feed-anchor") ||
            k.endsWith("/agent/operator-inflow") ||
            /%2Fslice-(?:open|repay)(?:%2F|\/)/i.test(k)),
      )
    )
      throw Error("An existing financial checkpoint lacks its original slice intent.");
    if (
      snapshot.active ||
      snapshot.activeStep ||
      snapshot.guardianActive ||
      (previous &&
        (previous.kind !== "slice" ||
          previous.cli !== true ||
          (previous.done && !old.length) ||
          Object.keys(snapshot.jobs).some(k => !old.some(([id]) => k.startsWith(id + "/"))) ||
          Object.keys(snapshot.steps).length ||
          Object.keys(snapshot.requests).length ||
          (!previous.done && Object.keys(ctx.store.transactions).some(k => belongs(k, previous.id)))))
    )
      throw Error("Reconcile the prior scenario before starting a new slice.");
    await deps.audit.flush();
    const head = await ledger.block();
    const loaded = await deps.offers();
    if (!loaded.offers.some(o => o.name === name && o.resolvedLender && isAddressEqual(o.resolvedLender, beta)))
      throw Error("The published Beta ENS and fresh Hedera account identities are required.");
    const [available, startingCash, held, free, outstanding, linked] = await Promise.all([
      view<bigint>(ledger, cash, cashAbi, "balanceOf", [operator], head.number),
      view<bigint>(ledger, cash, cashAbi, "balanceOf", [agent], head.number),
      view<bigint>(ledger, bill, billAbi, "getHeldAmountForByPartition", [PARTITION, agent], head.number),
      view<bigint>(ledger, bill, billAbi, "balanceOf", [agent], head.number),
      view<bigint>(ledger, market.address, overnightRepoAbi, "outstandingPrincipal", [agent], head.number),
      view<Address>(ledger, market.address, overnightRepoAbi, "feed", [], head.number),
    ]);
    if (
      available < DEMO.inflow ||
      startingCash !== DEMO.borrowerCash ||
      held !== 0n ||
      free !== DEMO.borrowerBills ||
      outstanding !== 0n ||
      !isAddressEqual(linked, feed.address)
    )
      throw Error("The prepared balances or dedicated price feed cannot support the slice.");
    const id = state.start("slice", head.timestamp, !!previous?.done && !!old.length, true),
      start = state.read().scenario!.start;
    slice = {
      id,
      start,
      maturity: String(BigInt(start) + DEMO.billDays * DEMO.secondsPerDay),
      feed: feed.address,
      market: market.address,
      borrower: agent,
      lender: beta,
      betaName: name,
      cash,
      bill,
      anchor: null,
      terminal: null,
      gas: {},
    };
    const intent = slice;
    put(ctx, () => {
      ctx.store.slice = intent;
    });
  }
  const s = slice;
  let hcsError: string | undefined;
  function readHcs(): AuditAttempt[] {
    if (hcsError) return [];
    try {
      return auditEvidence(s.id);
    } catch {
      hcsError = "The slice could not verify its physical HCS evidence.";
      return [];
    }
  }
  async function report(hcs: AuditAttempt[]): Promise<SliceEvidence> {
    const financial: SliceEvidence["financial"] = [];
    for (const [phase, attempts] of Object.entries(ctx.store.transactions).filter(([id]) => belongs(id, s.id))) {
      for (const a of attempts) {
        let status: "unconfirmed" | "success" | "reverted" = "unconfirmed";
        try {
          const p = await network.proof(a.hash);
          if (p.hash === a.hash && hash32(p.blockHash) && (await network.canonical(p.block, p.blockHash)))
            status = p.status;
        } catch {
          /* Keep the signed hash visible until its canonical receipt can be confirmed. */
        }
        financial.push({ phase, hash: a.hash, status, link: "https://hashscan.io/testnet/transaction/" + a.hash });
      }
    }
    return { runId: s.id, financial, hcs, ...(hcsError ? { hcsError } : {}) };
  }
  const inflowId = s.id + "/agent/operator-inflow",
    anchorId = s.id + "/feed-anchor";
  const inflowData = encodeFunctionData({ abi: cashAbi, functionName: "transfer", args: [agent, DEMO.inflow] });
  const anchorData = encodeFunctionData({
    abi: feedAbi,
    functionName: "setMaturityTimestamp",
    args: [BigInt(s.maturity)],
  });
  async function anchor() {
    const known = ctx.store.transactions[anchorId]?.at(-1);
    if (s.anchor && (known?.state !== "success" || known.hash !== s.anchor.hash))
      throw Error("Missing original feed anchor receipt.");
    if (
      !s.anchor &&
      (state!.read().scenario?.done ||
        Object.entries(ctx.store.transactions).some(([k, a]) => belongs(k, s.id) && k !== anchorId && a.length))
    )
      throw Error("Financial evidence has no confirmed original feed anchor.");
    const receipt =
      s.anchor ??
      (await transact(
        live,
        ledger,
        anchorId,
        call("operator", s.feed, feedAbi, "setMaturityTimestamp", [BigInt(s.maturity)]),
      ));
    const p = await confirmed(network, receipt.hash, operator, s.feed, anchorData);
    if (s.anchor && (s.anchor.block !== String(p.block) || s.anchor.blockHash !== p.blockHash))
      throw Error("The original feed anchor block changed.");
    const values = await Promise.all(
      ["maturityTimestamp", "discountRateBps", "secondsPerDay", "pinnedUpdatedAt"].map(k =>
        ledger.read(s.feed, feedAbi, k, [], p.block),
      ),
    );
    if (
      values[0] !== BigInt(s.maturity) ||
      values[1] !== DEMO.discountRateBps ||
      values[2] !== DEMO.secondsPerDay ||
      values[3] !== 0n
    )
      throw Error("The anchored feed getters differ from the original run intent.");
    await unchanged(network, p);
    if (!s.anchor)
      put(ctx, () => {
        s.anchor = { hash: p.hash, block: String(p.block), blockHash: p.blockHash };
      });
  }
  async function verifyInflow(hash: Hex) {
    const p = await confirmed(network, hash, operator, cash, inflowData);
    if (p.block === 0n) throw Error("The inflow has no preceding balance block.");
    const [before, after] = await Promise.all(
      [p.block - 1n, p.block].map(n => view<bigint>(ledger, cash, cashAbi, "balanceOf", [agent], n)),
    );
    if (after - before !== DEMO.inflow)
      throw Error("The historical cash balance does not confirm the exact operator inflow.");
    await unchanged(network, p);
  }
  async function terminal(loanId: bigint, hashes: readonly string[]): Promise<Terminal> {
    const run = state!.read(),
      step = run.steps[inflowId],
      inflow = ctx.store.transactions[inflowId]?.at(-1);
    const repays = Object.entries(ctx.store.transactions)
      .filter(([id]) => belongs(id, s.id) && id.endsWith("/repay"))
      .flatMap(([, a]) => a)
      .filter(a => a.state === "success");
    if (
      repays.length !== 1 ||
      !hashes.includes(repays[0].hash) ||
      !inflow ||
      inflow.state !== "success" ||
      !step?.done ||
      step.hash !== inflow.hash
    )
      throw Error("Missing original confirmed slice inflow or repayment.");
    await verifyInflow(inflow.hash);
    const p = await confirmed(
      network,
      repays[0].hash,
      agent,
      s.market,
      encodeFunctionData({ abi: overnightRepoAbi, functionName: "repay", args: [loanId] }),
    );
    if (s.terminal && (s.terminal.blockHash !== p.blockHash || s.terminal.block !== String(p.block)))
      throw Error("The original repayment checkpoint changed.");
    const job = Object.entries(run.jobs).find(
      ([id, j]) => id.startsWith(s.id + "/slice-repay") && j.done && j.outcome?.tx.includes(p.hash),
    )?.[1];
    if (!job) throw Error("No completed policy decision owns the original repayment.");
    const input = savedInput(JSON.parse(job.verified ?? job.first).decision.inputs);
    if (
      input.payables.length !== 1 ||
      input.payables[0].id !== "payroll" ||
      input.payables[0].amount !== DEMO.payroll ||
      input.cashBuffer !== DEMO.cashBuffer ||
      input.loan?.id !== loanId ||
      !isAddressEqual(input.borrower, agent) ||
      !isAddressEqual(input.market, s.market)
    )
      throw Error("The repayment decision did not preserve the original unpaid payroll and buffer.");
    const openings = Object.entries(run.jobs).filter(
      ([id, j]) =>
        id.startsWith(s.id + "/slice-open") &&
        j.done &&
        j.requirement?.lenderName === name &&
        j.outcome?.lenderDecision?.reason === "accepted" &&
        !j.outcome.error &&
        j.outcome.reason !== "operation-cancelled",
    );
    if (openings.length !== 1) throw Error("Missing the original policy-approved Beta opening.");
    const open = openings[0][1],
      admission = open.outcome!.lenderDecision!;
    const proposal = decidePolicy(savedInput(JSON.parse(open.verified ?? open.first).decision.inputs)).action;
    if (
      proposal.type !== "borrow" ||
      proposal.quote.name !== name ||
      !isAddressEqual(proposal.quote.lender, beta) ||
      admission.name !== name ||
      admission.signer !== "beta" ||
      admission.rateBps === null ||
      admission.requestedFloorBps !== String(proposal.quote.floorBps)
    )
      throw Error("The opening quote and actual lender admission differ from the slice intent.");
    const [loan, outstanding, free, held, funds] = await Promise.all([
      view<ContractFunctionReturnType<typeof overnightRepoAbi, "view", "getLoan">>(
        ledger,
        s.market,
        overnightRepoAbi,
        "getLoan",
        [loanId],
        p.block,
      ),
      view<bigint>(ledger, s.market, overnightRepoAbi, "outstandingPrincipal", [agent], p.block),
      view<bigint>(ledger, bill, billAbi, "balanceOf", [agent], p.block),
      view<bigint>(ledger, bill, billAbi, "getHeldAmountForByPartition", [PARTITION, agent], p.block),
      view<bigint>(ledger, cash, cashAbi, "balanceOf", [agent], p.block),
    ]);
    if (
      loan.state !== 2 ||
      !isAddressEqual(loan.borrower, agent) ||
      !isAddressEqual(loan.lender, beta) ||
      loan.principal !== proposal.quote.principal ||
      loan.repoRateBps !== BigInt(admission.rateBps) ||
      loan.thresholdFloorBps !== proposal.quote.floorBps ||
      outstanding !== 0n ||
      free !== DEMO.borrowerBills ||
      held !== 0n ||
      funds < DEMO.payroll + DEMO.cashBuffer
    )
      throw Error("The original repayment block does not prove repayment, released bills and unpaid payroll coverage.");
    await unchanged(network, p);
    return {
      hash: p.hash,
      block: String(p.block),
      blockHash: p.blockHash,
      loanId: String(loanId),
      principal: String(loan.principal),
      lenderName: name,
      lender: beta,
      borrower: agent,
      rateBps: admission.rateBps,
      floorBps: String(loan.thresholdFloorBps),
      outstandingPrincipal: String(outstanding),
      freeBills: String(free),
      heldBills: String(held),
      cash: String(funds),
      unpaidPayroll: String(DEMO.payroll),
      buffer: String(DEMO.cashBuffer),
      inflowHash: inflow.hash,
    };
  }
  function checkAudit() {
    const rows = readHcs();
    if (hcsError) throw Error(hcsError);
    return confirmedStages(state!.read(), s.id, rows);
  }
  let evidence: SliceEvidence | undefined;
  async function verifyCompletion(loanId: bigint, hashes: readonly string[]) {
    const checked = await terminal(loanId, hashes);
    if (s.terminal && evidenceJson(checked) !== evidenceJson(s.terminal))
      throw Error("The completed slice proof differs from its original checkpoint.");
    evidence = await report(checkAudit());
    const run = state!.read(),
      expected = new Set<string>([s.anchor!.hash, checked.hash, checked.inflowHash]);
    for (const [id, j] of Object.entries(run.jobs))
      if (id.startsWith(s.id + "/") && j.outcome)
        for (const hash of [...j.outcome.tx, ...j.outcome.reverted]) expected.add(hash);
    const rows = evidence.financial,
      unique = new Set(rows.map(r => r.hash));
    if (
      rows.some(
        r =>
          r.status === "unconfirmed" ||
          !ctx.store.transactions[r.phase].some(a => a.hash === r.hash && a.state === r.status),
      ) ||
      rows.length !== unique.size ||
      [...expected].some(h => !unique.has(h as Hex))
    )
      throw Error("The slice is missing canonical financial evidence for an original attempt.");
    if (!s.terminal)
      put(ctx, () => {
        s.terminal = checked;
      });
  }
  try {
    const current = state.read().scenario;
    checkAudit();
    if (abandonId !== undefined) {
      if (!network.head || !deps.audit.assertIdle || !s.anchor || s.terminal)
        throw Error("Closure requires a confirmed original anchor and an unopened slice.");
      const event = s.id + "/abandon-expired-unopened";
      let a = archives[s.id];
      if (a?.status === "archived") {
        evidence = await report(await verifyArchived(s.id, a));
        if (current?.id === s.id && current.done && current.disposition !== "abandoned-unopened")
          throw Error("The scenario lacks its explicit closure disposition.");
      } else {
        if (!ctx.store.slice || evidenceJson(ctx.store.slice) !== evidenceJson(s))
          throw Error("The original slice intent differs.");
        unopened(s);
        deps.audit.assertIdle(event);
        await anchor();
        await deps.audit.reconcileEvidence(s.id);
        checkAudit();
        const head = await network.head();
        if (head.timestamp < BigInt(s.start) + DEMO.inflowDays * DEMO.secondsPerDay)
          throw Error("The original slice inflow has not expired.");
        await pristine(s, head);
        if (!a) {
          const pinned = createMarket({ ...live, ledger: { ...ledger, block: async () => head } });
          const observation = await observeDecision("agent", {
            ...deps,
            market: pinned,
            offers:
              options.readonlyOffers ??
              (async () => {
                const result = await directory();
                if (result.issues.length) throw Error("The read-only lender directory is unavailable.");
                return result;
              }),
          });
          a = {
            slice: structuredClone(s),
            status: "pending",
            block: String(head.number),
            blockHash: head.hash,
            timestamp: String(head.timestamp),
            observation,
          };
          verifyRefusal(a);
          if (!(await network.canonical(head.number, head.hash)))
            throw Error("The original closure observation block changed.");
          const intent = a;
          put(ctx, () => {
            (ctx.store.abandonedSlices ??= {})[s.id] = intent;
          });
        }
        const original = await network.head(BigInt(a.block));
        if (
          String(original.number) !== a.block ||
          original.hash !== a.blockHash ||
          String(original.timestamp) !== a.timestamp ||
          original.number < BigInt(s.anchor.block)
        )
          throw Error("The original closure observation block changed.");
        await pristine(s, original);
        await closureEvent(a, false);
        await deps.audit.reconcileEvidence(s.id);
        evidence = await report(confirmedStages(state.read(), s.id, checkAudit(), [event]));
      }
      if (
        evidence.financial.length !== 1 ||
        evidence.financial[0].phase !== anchorId ||
        evidence.financial[0].hash !== s.anchor.hash ||
        evidence.financial[0].status !== "success"
      )
        throw Error("The closure requires its original, independently confirmed anchor evidence.");
      if (current?.id === s.id && !current.done) {
        unopened(s);
        deps.audit.assertIdle(event);
        await pristine(s, await network.head());
        if (a.status !== "archived")
          put(ctx, () => {
            ctx.store.abandonedSlices![s.id].status = "archived";
            ctx.store.slice = undefined;
          });
        state.update(j => {
          if (j.scenario?.id !== s.id || j.scenario.done) throw Error("The original slice scenario changed.");
          j.scenario.disposition = "abandoned-unopened";
          j.scenario.done = true;
          (j.abandonedScenarios ??= {})[s.id] = {
            ...j.scenario,
            kind: "slice",
            cli: true,
            done: true,
            disposition: "abandoned-unopened",
          };
        });
      } else if (a.status !== "archived") throw Error("The active scenario does not match the pending closure.");
      return {
        ...evidence,
        status: "abandoned-unopened" as const,
        block: a.block,
        blockHash: a.blockHash,
        timestamp: a.timestamp,
      };
    }
    if (
      !s.terminal &&
      (current?.id !== s.id ||
        current.cli !== true ||
        current.start !== s.start ||
        current.kind !== "slice" ||
        current.done)
    )
      throw Error("The active slice does not match the persisted scenario.");
    if (!s.terminal) await deps.audit.flush();
    await anchor();
    if (s.terminal && (current?.id !== s.id || current.done)) {
      await deps.audit.reconcileEvidence(s.id);
      await verifyCompletion(BigInt(s.terminal.loanId), [s.terminal.hash]);
    } else {
      const d = {
        ...deps,
        audit: {
          ...deps.audit,
          flush: async () => {
            checkAudit();
            return deps.audit.flush();
          },
        },
        state,
        lenderAddress: (role: "alpha" | "beta" | "gamma") => roleAccount(ctx, role).address,
        lenderName: (role: "alpha" | "beta" | "gamma") => role + "." + parent,
        transferInflow: async (actor: "agent" | "bot", amount: bigint, id: string) => {
          if (actor !== "agent" || amount !== DEMO.inflow || id !== inflowId)
            throw Error("Unexpected slice inflow intent.");
          const r = await transact(
            live,
            ledger,
            id,
            call("operator", cash, cashAbi, "transfer", [agent, amount], GAS_HTS_TRANSFER),
          );
          await verifyInflow(r.hash);
          return r.hash;
        },
      };
      await runSlice(d, verifyCompletion, {
        sleep: seconds => new Promise(resolve => setTimeout(resolve, Number(seconds) * 1000)),
        verifyUnopened: async () => {
          unopened(s);
          await anchor();
          await deps.audit.reconcileEvidence!(s.id);
          checkAudit();
        },
      });
    }
    return { ...evidence!, market: s.market, feed: s.feed, maturity: s.maturity, terminal: s.terminal! };
  } finally {
    if (options.report) options.report(evidence ?? (await report(readHcs())));
  }
}
