import { registryAbi } from "../../ens/src/abis";
import { type Reader, locate, proveIsolation } from "../../ens/src/chain";
import { type DirectoryInput, createDirectoryChild, projectClients } from "../../ens/src/directory";
import { type FundingRow, fundLenderBalances } from "../../ens/src/funding";
import { type DiscoveryResult, discoverAtBlock } from "../../ens/src/index";
import { minedBlock, requireCanonical } from "../../ens/src/registration";
import { overnightRepoAbi } from "../services/overnight/abi";
import {
  type RemainingRole,
  completedRemainder,
  ensureAccounts,
  remainingCommands,
  remainingRoles,
  verifyRemainingAccounts,
} from "../services/overnight/accounts";
import { GATE_FILE } from "../services/overnight/gate";
import { type Command, type Context, getLedger, put, roleAccount } from "../services/overnight/ledger";
import { type NoticeCache, readNoticeAssessments } from "../services/overnight/notices";
import { loadOffers, readChainOfferAt } from "../services/overnight/offers";
import { DEMO, type Lender, lenders } from "../services/overnight/params";
import { verificationProblem } from "../services/overnight/policy";
import { PreparationError, type PreparationOptions, withCompletedPreparation } from "../services/overnight/prepare";
import { type SliceNetwork, executeSlice, gasFundedContext, sliceNetwork } from "../services/overnight/slice";
import { evmAddress } from "../services/overnight/store";
import { cashAbi } from "../services/repo/abi";
import { directoryHistory, directoryInput, publishChild } from "./register-directory";
import { resolve } from "node:path";
import { type Address, type Hex, encodeFunctionData, isAddressEqual, zeroAddress } from "viem";

type Head = { number: string; hash: Hex };
type Child = Awaited<ReturnType<typeof publishChild>>;
type History = ReturnType<typeof directoryHistory>;
type HederaRow = { phase: string; hash: Hex; status: "success" | "reverted" | "unconfirmed"; link: string };
export type RemainderEvidence = { hedera: HederaRow[]; sepolia: FundingRow[]; directory: History };

export function directoryMember(result: DiscoveryResult, input: DirectoryInput, resolver: Address, original: boolean) {
  const name = (input.label ?? "beta") + "." + input.parent,
    matched = result.lenders.filter(l => l.name === name),
    row = matched[0],
    records = input.records;
  if (
    matched.length !== 1 ||
    !isAddressEqual(row.account, input.lender) ||
    !isAddressEqual(row.resolver, resolver) ||
    !isAddressEqual(row.lendingContract, records.lendingContract) ||
    row.hederaAccountId !== records.hederaAccountId
  )
    throw Error("The current directory identity differs from the original child.");
  if (
    original &&
    (row.notice !== records.notice ||
      row.rateBps !== records.rateBps ||
      row.haircutBps !== records.haircutBps ||
      row.liquidationThresholdBps !== records.liquidationThresholdBps ||
      row.callFloorBps !== records.callFloorBps ||
      row.maxPrincipalCents !== BigInt(records.maxPrincipalCents) ||
      row.maxTermDays !== records.maxTermDays ||
      row.agentContext !== records.agentContext ||
      row.repaymentPreference !== records.repaymentPreference)
  )
    throw Error("The observed directory terms differ from the original published offer.");
  return row;
}

export async function verifyRegistrationAt(
  client: Reader,
  name: string,
  hash: Hex,
  subregistry: Address,
  head: { number: bigint; hash: Hex },
  registry?: Address,
) {
  const receipt = await client.getTransactionReceipt({ hash });
  if (receipt.transactionHash !== hash || receipt.status !== "success" || receipt.blockNumber > head.number)
    throw Error("The original name registration was unavailable at this head.");
  const [created, now] = await Promise.all(
    [receipt.blockNumber, head.number].map(async blockNumber => {
      const entry = await locate(client, name, blockNumber);
      const [resolver, sub] = await Promise.all(
        (["getResolver", "getSubregistry"] as const).map(functionName =>
          client.readContract({
            address: entry.registry,
            abi: registryAbi,
            functionName,
            args: [entry.label],
            blockNumber,
          }),
        ),
      );
      return { ...entry, resolver, sub };
    }),
  );
  if (
    (registry && !isAddressEqual(created.registry, registry)) ||
    !isAddressEqual(created.registry, now.registry) ||
    !isAddressEqual(created.state.latestOwner, now.state.latestOwner) ||
    created.state.tokenId !== now.state.tokenId ||
    created.state.resource !== now.state.resource ||
    !isAddressEqual(created.resolver, now.resolver) ||
    !isAddressEqual(created.sub, subregistry) ||
    !isAddressEqual(now.sub, subregistry)
  )
    throw Error("The name owner, registration generation, resolver or subregistry changed.");
  await requireCanonical(client, { number: receipt.blockNumber, hash: receipt.blockHash });
  await requireCanonical(client, head);
}
export async function verifyMarketOffers(
  ctx: Context,
  observed: DiscoveryResult,
  members: DiscoveryResult["lenders"],
  height: bigint,
  timestamp: bigint,
  notices: NoticeCache,
) {
  const stage = ctx.store.remainder!,
    { parent, market } = stage,
    ledger = getLedger(ctx),
    offers = [];
  const actor = roleAccount(ctx, "agent").address;
  const mandate = await ledger.read(market, overnightRepoAbi, "mandates", [actor], height);
  if (!Array.isArray(mandate) || !isAddressEqual(mandate[0], roleAccount(ctx, "guardian").address))
    throw Error("The original borrower mandate is unavailable.");
  const allowed = (
    await Promise.all(
      members.map(async m =>
        (await ledger.read(market, overnightRepoAbi, "lenderAllowed", [actor, m.account], height)) === true
          ? [m.account]
          : [],
      ),
    )
  ).flat();
  if (allowed.length !== members.length) throw Error("A published lender is missing from the borrower mandate.");
  const loaded = await loadOffers(
    {
      discover: async () => observed,
      chain: a => readChainOfferAt(market, ctx.desk.token.address, a, height, ledger.read),
      notices,
    },
    parent,
    market,
    DEMO.cashDecimals,
    timestamp,
    true,
  );
  for (const [i, role] of lenders.entries()) {
    const offer = loaded.offers.find(o => o.name === members[i].name);
    if (!offer?.chain) throw Error("A published lender did not reach the policy verifier.");
    const reason = verificationProblem(
      {
        market,
        borrower: actor,
        mandate: {
          guardian: mandate[0],
          allowedLenders: allowed,
          principalCap: mandate[1],
          maxRateBps: mandate[2],
          approvalAbove: mandate[3],
        },
      },
      offer,
    );
    if (reason !== (role === "gamma" ? "haircut-mismatch" : null))
      throw Error("The observed market and directory verification outcome differs.");
    const published = await readChainOfferAt(
      market,
      ctx.desk.token.address,
      members[i].account,
      BigInt(stage.accountsBlock!.number),
      ledger.read,
    );
    if (
      !published.published ||
      offer.chain.haircutBps !== published.haircutBps ||
      offer.chain.liquidationThresholdBps !== published.liquidationThresholdBps
    )
      throw Error("The confirmed published market terms changed before directory verification.");
    offers.push({
      name: offer.name,
      reason,
      marketHaircutBps: String(offer.chain.haircutBps),
      marketThresholdBps: String(offer.chain.liquidationThresholdBps),
      availableCash: String(offer.chain.availableCash),
    });
  }
  return offers;
}
export async function checkDirectory(
  ctx: Context,
  client: Reader,
  network: SliceNetwork,
  proofs: Record<Lender, Child>,
  sepolia: Head,
  hedera: Head,
  original: boolean,
) {
  const { parent, accountsBlock } = ctx.store.remainder!,
    block = BigInt(sepolia.number),
    height = BigInt(hedera.number),
    head = { number: block, hash: sepolia.hash };
  if (height < BigInt(accountsBlock!.number))
    throw Error("The market verification head predates the confirmed accounts.");
  await verifyRegistrationAt(client, parent, proofs.beta.parentHash, proofs.beta.subregistry, head);
  const observed = await discoverAtBlock(client, parent, block);
  const members = await Promise.all(
    lenders.map(async role => {
      const proof = proofs[role],
        input = directoryInput(ctx, parent, role),
        row = directoryMember(observed, input, proof.resolver, original);
      if (proof.parentHash !== proofs.beta.parentHash || !isAddressEqual(proof.subregistry, proofs.beta.subregistry))
        throw Error("The children do not share the original parent registration.");
      await verifyRegistrationAt(client, row.name, proof.childHash, zeroAddress, head, proof.subregistry);
      return row;
    }),
  );
  const isolation = [];
  for (const own of members)
    for (const sibling of members)
      if (own !== sibling)
        isolation.push({
          ...(await proveIsolation(client, own.account, own.name, sibling.name, head)),
          block: sepolia,
        });
  const offers = original
    ? await verifyMarketOffers(
        ctx,
        observed,
        members,
        height,
        (await network.head!(height)).timestamp,
        readNoticeAssessments(),
      )
    : [];
  await requireCanonical(client, head);
  if (!(await network.canonical(height, hedera.hash))) throw Error("The market verification block changed.");
  return {
    sepolia,
    hedera,
    members: members.map(m => ({ ...m, maxPrincipalCents: String(m.maxPrincipalCents) })),
    discovered: observed.lenders.map(l => l.name),
    offers,
    isolation,
  };
}

export async function remainingHistory(
  ctx: Context,
  network: Pick<SliceNetwork, "proof" | "canonical">,
  height?: bigint,
  associated?: Record<RemainingRole, boolean>,
  report?: (rows: HederaRow[]) => void,
): Promise<HederaRow[]> {
  const rows: HederaRow[] = [];
  const phases = Object.entries(ctx.store.transactions).filter(
    ([id]) => /^setup\/(alpha|gamma|bot)\//.test(id) || /^setup\/agent\/allow\/(alpha|gamma)(\/|$)/.test(id),
  );
  const stage = ctx.store.remainder,
    upper = height ?? (stage?.accountsBlock ? BigInt(stage.accountsBlock.number) : undefined),
    initial = stage?.associations;
  const expected = remainingCommands(
      ctx,
      associated ?? {
        alpha: initial?.alpha?.associated ?? false,
        gamma: initial?.gamma?.associated ?? false,
        bot: initial?.bot?.associated ?? false,
      },
    ),
    required = [...expected.keys()];
  for (const [id, budget] of Object.entries(ctx.store.remainder?.gas ?? {})) {
    const base = expected.get(id.replace(/\/gas\/\d+$/, ""));
    if (!base || !/\/gas\/\d+$/.test(id)) throw Error("Unexpected Hedera gas funding intent.");
    expected.set(id, () => {
      const { signer } = base();
      if (
        signer === "operator" ||
        !isAddressEqual(roleAccount(ctx, signer).address, budget.address) ||
        BigInt(budget.amount) <= 0n ||
        BigInt(budget.amount) > BigInt(budget.required)
      )
        throw Error("Invalid Hedera gas funding intent.");
      return { kind: "fund", signer: "operator", to: budget.address, value: BigInt(budget.amount) };
    });
  }
  for (const [phase, attempts] of phases)
    for (const a of attempts) {
      let status: HederaRow["status"] = "unconfirmed";
      try {
        const p = await network.proof(a.hash);
        if (
          p.hash === a.hash &&
          p.status === a.state &&
          stage &&
          p.block >= BigInt(stage.repaymentBlock) &&
          (upper === undefined || p.block <= upper) &&
          (await network.canonical(p.block, p.blockHash))
        ) {
          const cmd: Command | undefined = expected.get(phase)?.();
          if (!cmd || cmd.kind === "deploy") throw Error("Unexpected Hedera account setup phase.");
          const from = cmd.signer === "operator" ? ctx.operator.account.address : roleAccount(ctx, cmd.signer).address;
          const data =
            cmd.kind === "fund"
              ? "0x"
              : encodeFunctionData({ abi: cmd.abi, functionName: cmd.functionName, args: cmd.args });
          if (
            !isAddressEqual(p.from, from) ||
            !isAddressEqual(p.to, cmd.to) ||
            p.data !== data ||
            p.value !== (cmd.kind === "fund" ? cmd.value : 0n)
          )
            throw Error("The original Hedera setup transaction differs from its phase.");
          status = p.status;
        }
      } catch {
        status = "unconfirmed";
      }
      rows.push({ phase, hash: a.hash, status, link: "https://hashscan.io/testnet/transaction/" + a.hash });
    }
  report?.(rows);
  if (
    associated &&
    required.some(
      id =>
        !ctx.store.transactions[id]?.length ||
        ctx.store.transactions[id].at(-1)?.state !== "success" ||
        ctx.store.transactions[id].slice(0, -1).some(a => a.state !== "reverted"),
    )
  )
    throw Error("The required Hedera setup receipt inventory is incomplete.");
  if (
    associated &&
    (rows.some(r => r.status === "unconfirmed") || new Set(rows.map(r => r.hash.toLowerCase())).size !== rows.length)
  )
    throw Error("The Hedera setup evidence is incomplete or conflicts with its original intent.");
  return rows;
}

export async function readOriginalAssociation(
  ctx: Context,
  network: SliceNetwork,
  role: RemainingRole,
  address: Address,
  mode: "fund" | "names",
) {
  const stage = ctx.store.remainder!,
    saved = stage.associations?.[role],
    attempt = ctx.store.transactions["setup/" + role + "/fund"]?.at(-1);
  if (attempt?.state !== "success") throw Error("The confirmed role funding is missing for the original association.");
  const p = await network.proof(attempt.hash);
  if (
    p.hash !== attempt.hash ||
    p.status !== "success" ||
    !isAddressEqual(p.from, ctx.operator.account.address) ||
    !isAddressEqual(p.to, address) ||
    p.value !== DEMO.accountFundingWei ||
    p.data !== "0x" ||
    p.block < BigInt(stage.repaymentBlock) ||
    (stage.accountsBlock && p.block > BigInt(stage.accountsBlock.number)) ||
    (saved && (saved.hash !== p.blockHash || saved.number !== String(p.block)))
  )
    throw Error("The original association differs from the role funding receipt.");
  const value = await getLedger(ctx).read(ctx.desk.token.address, cashAbi, "isAssociated", [], p.block, address);
  if (
    typeof value !== "boolean" ||
    (saved && saved.associated !== value) ||
    !(await network.canonical(p.block, p.blockHash))
  )
    throw Error("A lender's original cash association checkpoint changed.");
  if (!saved) {
    if (stage.accountsBlock || mode !== "fund" || stage.directory)
      throw Error("The original cash association proof is missing.");
    put(ctx, () => {
      (stage.associations ??= {})[role] = { number: String(p.block), hash: p.blockHash, associated: value };
    });
  }
  return value;
}

export async function verifyCompletedDirectory(ctx: Context, network: SliceNetwork = sliceNetwork()) {
  if (!completedRemainder(ctx) || !ctx.store.remainder?.directory || !ctx.store.remainder.accountsBlock)
    throw new PreparationError("The complete original Task 9 proof is required.");
  const stage = ctx.store.remainder,
    parent = stage.parent,
    accountsBlock = stage.accountsBlock!,
    savedDirectory = stage.directory!;
  const repaid = await executeSlice(ctx, { completedOnly: true, historicalOnly: true, network });
  if (
    stage.runId !== repaid.runId ||
    stage.repaymentHash !== repaid.terminal.hash ||
    stage.repaymentBlock !== repaid.terminal.block ||
    stage.repaymentBlockHash !== repaid.terminal.blockHash ||
    stage.market !== repaid.market ||
    parent !== ctx.store.parent
  )
    throw new PreparationError("The directory prerequisite differs from its original repaid slice.");
  const accountHead = await network.head!(BigInt(accountsBlock.number));
  if (accountHead.number < BigInt(repaid.terminal.block) || accountHead.hash !== accountsBlock.hash)
    throw new PreparationError("The original account proof block changed.");
  const accounts = await verifyRemainingAccounts(ctx, BigInt(accountsBlock.number));
  const associated = {
    alpha: await readOriginalAssociation(ctx, network, "alpha", roleAccount(ctx, "alpha").address, "names"),
    gamma: await readOriginalAssociation(ctx, network, "gamma", roleAccount(ctx, "gamma").address, "names"),
    bot: await readOriginalAssociation(ctx, network, "bot", roleAccount(ctx, "bot").address, "names"),
  };
  const history = await remainingHistory(ctx, network, BigInt(accountsBlock.number), associated);
  if (
    JSON.stringify(history.map(({ phase, hash, status }) => ({ phase, hash, status }))) !==
    JSON.stringify(stage.receiptIds)
  )
    throw new PreparationError("The original account receipt inventory changed.");
  if (!(await network.canonical(accountHead.number, accountsBlock.hash)))
    throw new PreparationError("The original account proof block changed during verification.");
  const { client, wallet } = await projectClients();
  const deny = async () => {
    throw new PreparationError("Historical directory verification cannot sign or fund.");
  };
  const readonlyWallet = {
    ...wallet,
    prepareTransactionRequest: deny,
    signTransaction: deny,
    sendTransaction: deny,
    sendRawTransaction: deny,
  };
  const funding = await fundLenderBalances(
    client,
    readonlyWallet,
    {
      runId: stage.runId,
      repaymentHash: stage.repaymentHash,
      repaymentBlock: stage.repaymentBlock,
      repaymentBlockHash: stage.repaymentBlockHash,
      market: evmAddress.parse(stage.market),
      parent,
      parentHash: stage.parentHash,
      lenders: {
        alpha: evmAddress.parse(roleAccount(ctx, "alpha").address),
        beta: evmAddress.parse(roleAccount(ctx, "beta").address),
        gamma: evmAddress.parse(roleAccount(ctx, "gamma").address),
      },
    },
    {
      read: () => stage.funding,
      save: () => {
        throw new PreparationError("Historical funding cannot change.");
      },
    },
    true,
  );
  const create = (input: DirectoryInput) => createDirectoryChild(client, readonlyWallet, input);
  const proofs = {
    beta: await publishChild(directoryInput(ctx, parent, "beta"), create),
    alpha: await publishChild(directoryInput(ctx, parent, "alpha"), create),
    gamma: await publishChild(directoryInput(ctx, parent, "gamma"), create),
  };
  if (lenders.some(role => proofs[role].childHash !== stage.directory!.children[role]))
    throw new PreparationError("An original child registration changed.");
  const original = await checkDirectory(
    ctx,
    client,
    network,
    proofs,
    savedDirectory.sepolia,
    savedDirectory.hedera,
    true,
  );
  const head = minedBlock(await client.getBlock()),
    hedera = await network.head!();
  const current = await checkDirectory(
    ctx,
    client,
    network,
    proofs,
    { number: String(head.number), hash: head.hash },
    { number: String(hedera.number), hash: hedera.hash },
    false,
  );
  return { repaid, accounts, funding, original, current, children: proofs };
}

export async function runRemainder(
  mode: "fund" | "names",
  broadcast: boolean,
  parentInput?: string,
  options: PreparationOptions = {},
  report?: (e: RemainderEvidence) => void,
) {
  if (!broadcast) throw new PreparationError("Lender setup requires --broadcast.");
  return withCompletedPreparation(
    { ...options, gateFile: options.gateFile ?? resolve(__dirname, "..", GATE_FILE) },
    async ctx => {
      const parent = ctx.store.parent;
      if (!parent || (parentInput !== undefined && parentInput !== parent))
        throw new PreparationError("Use the existing published parent.");
      const network = sliceNetwork();
      const repaid = await executeSlice(ctx, { completedOnly: true, network });
      const { client, wallet } = await projectClients(),
        create = (input: DirectoryInput, cb?: Parameters<typeof createDirectoryChild>[5]) =>
          createDirectoryChild(client, wallet, input, undefined, undefined, cb);
      const evidence: RemainderEvidence = { hedera: [], sepolia: [], directory: [] },
        histories: Partial<Record<Lender, History>> = {};
      const child = async (role: Lender) => {
        const p = await publishChild(directoryInput(ctx, parent, role), create, rows => {
          histories[role] = rows;
          evidence.directory = directoryHistory(Object.values(histories), true);
          report?.(evidence);
        });
        return p;
      };
      try {
        const beta = await child("beta"),
          t = repaid.terminal;
        const identity = {
          runId: repaid.runId,
          repaymentHash: t.hash,
          repaymentBlock: t.block,
          repaymentBlockHash: t.blockHash,
          market: evmAddress.parse(repaid.market),
          parent,
          parentHash: beta.parentHash,
        };
        if (!ctx.store.remainder) {
          if (mode === "names")
            throw new PreparationError("Complete lender funding before registering the remaining names.");
          put(ctx, () => {
            ctx.store.remainder = { v: 1, ...identity, gas: {} };
          });
        }
        const stage = ctx.store.remainder!;
        if (Object.entries(identity).some(([k, v]) => stage[k as keyof typeof identity] !== v))
          throw new PreparationError("The funding stage belongs to a different completed slice or parent.");
        const readAssociation = (role: RemainingRole, address: Address) =>
          readOriginalAssociation(ctx, network, role, address, mode);
        if (!stage.accountsBlock) {
          if (mode !== "fund") throw new PreparationError("Complete the Hedera account setup first.");
          for (const role of remainingRoles)
            if (stage.associations?.[role]) await readAssociation(role, roleAccount(ctx, role).address);
          await ensureAccounts(
            gasFundedContext(ctx, network, ["alpha", "gamma", "bot", "guardian"], () => stage.gas),
            remainingRoles,
            (role, address) => readAssociation(role as RemainingRole, address),
          );
        }
        const observed = await network.head!(stage.accountsBlock ? BigInt(stage.accountsBlock.number) : undefined),
          accountsBlock = { number: String(observed.number), hash: observed.hash };
        if (
          observed.number < BigInt(repaid.terminal.block) ||
          (stage.accountsBlock && stage.accountsBlock.hash !== accountsBlock.hash)
        )
          throw Error("The saved Hedera account block changed.");
        const accounts = await verifyRemainingAccounts(ctx, observed.number);
        const assoc = {
          alpha: await readAssociation("alpha", roleAccount(ctx, "alpha").address),
          gamma: await readAssociation("gamma", roleAccount(ctx, "gamma").address),
          bot: await readAssociation("bot", roleAccount(ctx, "bot").address),
        };
        evidence.hedera = await remainingHistory(ctx, network, observed.number, assoc, rows => {
          evidence.hedera = rows;
          report?.(evidence);
        });
        const ids = evidence.hedera.map(({ phase, hash, status }) => {
          if (status === "unconfirmed") throw Error("The original Hedera setup evidence is incomplete.");
          return { phase, hash, status };
        });
        if (
          (stage.accountsBlock && JSON.stringify(ids) !== JSON.stringify(stage.receiptIds)) ||
          !(await network.canonical(observed.number, observed.hash))
        )
          throw Error("The original Hedera setup evidence is incomplete.");
        if (!stage.accountsBlock)
          put(ctx, () => {
            stage.accountsBlock = accountsBlock;
            stage.receiptIds = ids;
          });
        const recipients = {
          alpha: evmAddress.parse(roleAccount(ctx, "alpha").address),
          beta: evmAddress.parse(roleAccount(ctx, "beta").address),
          gamma: evmAddress.parse(roleAccount(ctx, "gamma").address),
        };
        const funding = await fundLenderBalances(
          client,
          wallet,
          { ...identity, lenders: recipients },
          {
            read: () => stage.funding,
            save: value =>
              put(ctx, () => {
                stage.funding = value;
              }),
          },
          mode === "names" || !!stage.directory,
          rows => {
            evidence.sepolia = rows;
            report?.(evidence);
          },
        );
        const base = {
          ...identity,
          repaymentLink: "https://hashscan.io/testnet/transaction/" + t.hash,
          accountsBlock,
          accounts,
          hedera: evidence.hedera,
          funding,
        };
        if (mode === "fund") return { ...base, transactions: evidence.directory };
        const proofs = { beta, alpha: await child("alpha"), gamma: await child("gamma") };
        const transactions = directoryHistory(lenders.map(role => proofs[role].transactions));
        const latest = minedBlock(await client.getBlock()),
          current = await network.head!();
        const now = {
          sepolia: { number: String(latest.number), hash: latest.hash },
          hedera: { number: String(current.number), hash: current.hash },
        };
        const blocks = stage.directory ?? now,
          children = { alpha: proofs.alpha.childHash, beta: proofs.beta.childHash, gamma: proofs.gamma.childHash };
        if (stage.directory && lenders.some(role => stage.directory!.children[role] !== children[role]))
          throw Error("The originally registered child changed.");
        const proof = await checkDirectory(ctx, client, network, proofs, blocks.sepolia, blocks.hedera, true);
        const currentProof = stage.directory
          ? await checkDirectory(ctx, client, network, proofs, now.sepolia, now.hedera, false)
          : proof;
        if (!stage.directory)
          put(ctx, () => {
            stage.directory = { ...now, children };
          });
        return {
          ...base,
          transactions,
          children: lenders.map(role => ({
            name: proofs[role].name,
            resolver: proofs[role].resolver,
            factoryHash: proofs[role].factoryHash,
            childHash: proofs[role].childHash,
          })),
          original: proof,
          current: currentProof,
        };
      } finally {
        if (report) {
          if (!evidence.hedera.length) evidence.hedera = await remainingHistory(ctx, network);
          report(evidence);
        }
      }
    },
  );
}
