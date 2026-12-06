import { billAbi, cashAbi, feedAbi } from "../repo/abi";
import { getPublicClient } from "../repo/clients";
import { GAS_ESTIMATE_MARGIN_PERCENT, GAS_HTS_TRANSFER, PARTITION } from "../repo/constants";
import { withReadRetry } from "../repo/rpc";
import { overnightRepoAbi } from "./abi";
import { type AuditAttempt, evidenceJson } from "./audit";
import { type Command, type Context, call, getLedger, put, recorded, roleAccount, transact, view } from "./ledger";
import { createMarket } from "./market";
import { runDeps } from "./operator";
import { DEMO } from "./params";
import { decidePolicy } from "./policy";
import type { RunDeps } from "./run";
import { savedInput } from "./run-state";
import { runSlice } from "./scenario";
import type { Store } from "./store";
import { type Address, type ContractFunctionReturnType, type Hex, encodeFunctionData, isAddressEqual } from "viem";

type Slice = NonNullable<Store["slice"]>;
type Terminal = NonNullable<Slice["terminal"]>;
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
  proof(hash: Hex): Promise<Proof>;
  canonical(number: bigint, hash: Hex): Promise<boolean>;
  balance(address: Address, block: bigint): Promise<bigint>;
  cost(command: Command, signer: Address): Promise<bigint>;
};
const hash32 = (v: unknown): v is Hex => typeof v === "string" && /^0x[\da-f]{64}$/i.test(v);
export function sliceNetwork(client = getPublicClient()): SliceNetwork {
  return {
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
    async cost(command, signer) {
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
      return gas * (await withReadRetry(() => client.getGasPrice())) + value;
    },
  };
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
export type SliceEvidence = {
  runId: string;
  financial: { phase: string; hash: Hex; status: "success" | "reverted" | "unconfirmed"; link: string }[];
  hcs: AuditAttempt[];
  hcsError?: string;
};
export async function executeSlice(
  ctx: Context,
  options: {
    deps?: Pick<RunDeps, "offers" | "audit" | "plan" | "state">;
    network?: SliceNetwork;
    report?: (e: SliceEvidence) => void;
  } = {},
) {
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
  const live: Context = {
    ...ctx,
    beforeSign: async (address, required) => {
      if ((await network.balance(address, (await ledger.block()).number)) < required)
        throw Error("The signer's confirmed HBAR balance cannot cover the exact prepared transaction.");
    },
  };
  const ledger = getLedger(live);
  // Funding is a separate journaled operator send. Complete it before entering the borrower's signing lock.
  live.beforeSend = async (id, command) => {
    const signer = command.signer === "operator" ? operator : roleAccount(ctx, command.signer).address;
    const needed = await network.cost(command, signer),
      head = await ledger.block();
    const budget = ctx.store.slice!.gas,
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
    if (balance >= needed) return;
    if (command.signer === "operator") throw Error("The operator cannot cover the transaction gas and value.");
    if (command.signer !== "agent" && command.signer !== "beta") throw Error("Unexpected slice funding recipient.");
    const deficit = needed - balance,
      key = prefix + prior.length;
    const funding: Command = { kind: "fund", signer: "operator", to: signer, value: deficit };
    if ((await network.balance(operator, head.number)) < (await network.cost(funding, operator)))
      throw Error("The operator cannot cover the verified HBAR deficit and transfer gas.");
    put(ctx, () => {
      budget[key] = { address: signer, required: String(needed), amount: String(deficit) };
    });
    const r = await transact(ctx, ledger, key, funding);
    const p = await confirmed(network, r.hash, operator, signer, "0x", deficit);
    if ((await network.balance(signer, p.block)) < needed) throw Error("The funded balance cannot cover this step.");
    await unchanged(network, p);
  };
  const deps = options.deps ? { ...options.deps, market: createMarket(live) } : runDeps(live),
    state = deps.state;
  if (!state || !deps.audit.evidence || !deps.audit.reconcileEvidence)
    throw Error("The slice requires its durable scenario and audit evidence.");
  const auditEvidence = deps.audit.evidence;
  let slice = ctx.store.slice;
  const snapshot = state.read(),
    previous = snapshot.scenario;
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
    if (
      Object.keys(ctx.store.transactions).some(
        k =>
          k.endsWith("/feed-anchor") ||
          k.endsWith("/agent/operator-inflow") ||
          /%2Fslice-(?:open|repay)(?:%2F|\/)/i.test(k),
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
          previous.done ||
          Object.keys(snapshot.jobs).length ||
          Object.keys(snapshot.steps).length ||
          Object.keys(ctx.store.transactions).some(k => belongs(k, previous.id))))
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
    const id = state.start("slice", head.timestamp, false, true),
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
    const journal = state!.read(),
      required: string[] = [];
    for (const [id, job] of Object.entries(journal.jobs).filter(([id]) => id.startsWith(s.id + "/"))) {
      if (job.verified || job.outcome || job.done || job.attempt > 0) required.push(id + "/decision");
      for (let i = 0; i < job.attempt + (job.done ? 1 : 0); i++) required.push(id + "/outcome/" + i);
    }
    for (const [id, step] of Object.entries(journal.steps).filter(([id]) => id.startsWith(s.id + "/"))) {
      if (step.done) required.push(id + "/confirmed");
      for (let i = 0; i < step.attempt; i++) required.push(id + "/failed/" + i);
    }
    const rows = readHcs();
    if (hcsError) throw Error(hcsError);
    for (const phase of required) {
      const chunks = rows.filter(r => r.phase === phase);
      if (
        !chunks.length ||
        chunks.some(
          r => !chunks.some(ok => ok.chunk === r.chunk && ok.status === "success" && ok.topicId && ok.sequence),
        )
      )
        throw Error("The slice is missing confirmed physical HCS evidence for a completed stage.");
    }
    return rows;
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
      await runSlice(d, verifyCompletion);
    }
    return { ...evidence!, market: s.market, feed: s.feed, maturity: s.maturity, terminal: s.terminal! };
  } finally {
    if (options.report) options.report(evidence ?? (await report(readHcs())));
  }
}
