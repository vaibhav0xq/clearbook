import bs58 from "bs58";
import {
  CASH_MINTS,
  WSOL_MINT,
  getAsset,
  getDemoWallet,
  isDemoId,
  type LedgerEventInput,
} from "@workspace/ledger";
import { env, loadGatewayStatus } from "../lib/env";
import { badRequest, HttpError } from "../lib/errors";
import { randomHex, sleep } from "../lib/id";
import { logger } from "../lib/logger";
import { rpc, RpcDeadline, type ParsedTransaction, type SignatureInfo } from "./rpc";
import type { Wallet } from "./rows";
import { claimIndexRun, finishOwnedRun, getWallet, listEvents, putLedger, updateOwnedRun } from "./store";

export function isValidAddress(address: string): boolean {
  if (isDemoId(address)) return true;
  try {
    return bs58.decode(address).length === 32;
  } catch {
    return false;
  }
}

export function assertAddress(address: string): void {
  if (!isValidAddress(address)) throw badRequest("Not a valid Solana address.", { address });
}

interface Classified {
  events: LedgerEventInput[];
  unknown: boolean;
}

interface TokenDelta {
  mint: string;
  raw: bigint;
  decimals: number;
}

export function tokenDeltasForOwner(tx: ParsedTransaction, owner: string): TokenDelta[] {
  const pre = new Map<string, { amount: bigint; decimals: number; mint: string }>();
  const post = new Map<string, { amount: bigint; decimals: number; mint: string }>();
  for (const b of tx.meta?.preTokenBalances ?? []) {
    if (b.owner !== owner) continue;
    pre.set(`${b.accountIndex}`, { amount: BigInt(b.uiTokenAmount.amount), decimals: b.uiTokenAmount.decimals, mint: b.mint });
  }
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (b.owner !== owner) continue;
    post.set(`${b.accountIndex}`, { amount: BigInt(b.uiTokenAmount.amount), decimals: b.uiTokenAmount.decimals, mint: b.mint });
  }
  const byMint = new Map<string, TokenDelta>();
  const keys = new Set([...pre.keys(), ...post.keys()]);
  for (const k of keys) {
    const a = pre.get(k);
    const b = post.get(k);
    const mint = (b ?? a)!.mint;
    const decimals = (b ?? a)!.decimals;
    const delta = (b?.amount ?? 0n) - (a?.amount ?? 0n);
    if (delta === 0n) continue;
    const cur = byMint.get(mint);
    byMint.set(mint, { mint, raw: (cur?.raw ?? 0n) + delta, decimals });
  }
  return [...byMint.values()];
}

/**
 * Cash value of a stock trade the wallet settled in SOL. A router that starts from SOL still
 * fills the stock against its stablecoin pool on the last hop, so the accounts that handed over
 * the stock received the stablecoins in the same transaction. Their balance changes give the
 * exact cash leg without a price lookup. Returns null unless the counterparties account for the
 * whole stock amount and every one of them settled in stablecoins, so a route that fills part
 * of the order from a SOL pool stays unknown rather than understated.
 */
export function stableLegAtCounterparty(tx: ParsedTransaction, owner: string, stockMint: string, stockRaw: bigint): { usd: number; symbol: string } | null {
  const rows = new Map<number, { owner: string; mint: string; pre: bigint; post: bigint; decimals: number }>();
  for (const b of tx.meta?.preTokenBalances ?? []) {
    if (!b.owner || b.owner === owner) continue;
    rows.set(b.accountIndex, { owner: b.owner, mint: b.mint, pre: BigInt(b.uiTokenAmount.amount), post: 0n, decimals: b.uiTokenAmount.decimals });
  }
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (!b.owner || b.owner === owner) continue;
    const row = rows.get(b.accountIndex);
    if (row) row.post = BigInt(b.uiTokenAmount.amount);
    else rows.set(b.accountIndex, { owner: b.owner, mint: b.mint, pre: 0n, post: BigInt(b.uiTokenAmount.amount), decimals: b.uiTokenAmount.decimals });
  }
  const byOwner = new Map<string, { stock: bigint; cash: number; symbols: Set<string> }>();
  for (const r of rows.values()) {
    const delta = r.post - r.pre;
    if (delta === 0n) continue;
    const cash = CASH_MINTS[r.mint];
    if (r.mint !== stockMint && !cash) continue;
    const cur = byOwner.get(r.owner) ?? { stock: 0n, cash: 0, symbols: new Set<string>() };
    if (r.mint === stockMint) cur.stock += delta;
    else if (cash) {
      cur.cash += Number(delta) / 10 ** cash.decimals;
      cur.symbols.add(cash.symbol);
    }
    byOwner.set(r.owner, cur);
  }
  const wantStockSign = stockRaw > 0n ? -1n : 1n;
  let matched = 0n;
  let usd = 0;
  const symbols = new Set<string>();
  for (const c of byOwner.values()) {
    if (c.stock === 0n || (c.stock > 0n ? 1n : -1n) !== wantStockSign) continue;
    // The pool that sent the stock must have taken in cash; one that received the stock must have paid it out.
    if (c.cash === 0 || Math.sign(c.cash) !== Number(-wantStockSign)) return null;
    matched += c.stock < 0n ? -c.stock : c.stock;
    usd += Math.abs(c.cash);
    for (const s of c.symbols) symbols.add(s);
  }
  const want = stockRaw < 0n ? -stockRaw : stockRaw;
  if (matched === 0n || matched * 1000n < want * 995n) return null;
  return { usd, symbol: symbols.size === 1 ? [...symbols][0] : "stables" };
}

function solDeltaLamports(tx: ParsedTransaction, owner: string): number {
  const idx = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === owner);
  if (idx < 0 || !tx.meta) return 0;
  let delta = tx.meta.postBalances[idx] - tx.meta.preBalances[idx];
  if (idx === 0) delta += tx.meta.fee; // exclude the network fee paid by this wallet
  return delta;
}

function classify(sig: SignatureInfo, tx: ParsedTransaction, owner: string): Classified {
  const blockTime = new Date((tx.blockTime ?? sig.blockTime ?? 0) * 1000);
  const deltas = tokenDeltasForOwner(tx, owner);
  const stock = deltas.filter((d) => getAsset(d.mint));
  if (stock.length === 0) return { events: [], unknown: false };

  let cashUsd = 0;
  let cashSymbol: string | null = null;
  let cashAmount = 0;
  for (const d of deltas) {
    const cash = CASH_MINTS[d.mint];
    if (cash) {
      const amount = Number(d.raw) / 10 ** cash.decimals;
      cashUsd += amount;
      cashAmount += amount;
      cashSymbol = cashSymbol && cashSymbol !== cash.symbol ? "stables" : cash.symbol;
    }
  }
  let solAmount = 0;
  const wsol = deltas.find((d) => d.mint === WSOL_MINT);
  if (wsol) solAmount += Number(wsol.raw) / 1e9;
  solAmount += solDeltaLamports(tx, owner) / 1e9;
  if (Math.abs(solAmount) < 0.0005) solAmount = 0;

  const programs = new Set(tx.transaction.message.instructions.map((i) => i.programId));
  const venue = programs.has("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4") || programs.has("JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB")
    ? "Jupiter"
    : programs.has("DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH")
      ? "DFlow"
      : null;
  const base = (suffix: string, kind: LedgerEventInput["kind"], d: TokenDelta): LedgerEventInput => ({
    id: `${owner}:${sig.signature}:${suffix}`,
    signature: sig.signature,
    slot: tx.slot,
    blockTime,
    kind,
    mint: d.mint,
    rawDelta: d.raw,
    grossUsd: null,
    feeUsd: null,
    counterAsset: null,
    counterAmount: null,
    multiplierAtEvent: null,
    referencePriceUsd: null,
    source: "live",
    venue,
    note: null,
  });

  if (stock.length === 1) {
    const d = stock[0];
    const cashOpposite = cashUsd !== 0 && Math.sign(cashUsd) !== Math.sign(Number(d.raw));
    const solOpposite = solAmount !== 0 && Math.sign(solAmount) !== Math.sign(Number(d.raw));
    if (cashOpposite) {
      const kind = d.raw > 0n ? "buy" : "sell";
      const e = base(d.mint, kind, d);
      e.grossUsd = Math.abs(cashUsd);
      e.feeUsd = 0;
      e.counterAsset = cashSymbol;
      e.counterAmount = Math.abs(cashAmount);
      return { events: [e], unknown: false };
    }
    if (solOpposite) {
      const kind = d.raw > 0n ? "buy" : "sell";
      const e = base(d.mint, kind, d);
      e.counterAsset = "SOL";
      e.counterAmount = Math.abs(solAmount);
      const leg = stableLegAtCounterparty(tx, owner, d.mint, d.raw);
      if (leg) {
        e.grossUsd = leg.usd;
        e.feeUsd = 0;
        e.note = `Settled in SOL. Cash value read from the ${leg.symbol === "stables" ? "stablecoin" : leg.symbol} leg of the same swap.`;
      } else {
        e.note = "Settled in SOL. The USD value at trade time was not available, so the cash leg is unknown.";
      }
      return { events: [e], unknown: false };
    }
    const kind = d.raw > 0n ? "transfer_in" : "transfer_out";
    const e = base(d.mint, kind, d);
    e.note = d.raw > 0n ? "Received without a cash leg in this wallet." : "Sent out without a cash leg in this wallet.";
    return { events: [e], unknown: false };
  }

  if (stock.length === 2 && Math.sign(Number(stock[0].raw)) !== Math.sign(Number(stock[1].raw))) {
    const out = stock.find((d) => d.raw < 0n)!;
    const inn = stock.find((d) => d.raw > 0n)!;
    const outAsset = getAsset(out.mint)!;
    const inAsset = getAsset(inn.mint)!;
    const sameUnderlying = outAsset.underlyingSymbol === inAsset.underlyingSymbol;
    const value = cashUsd !== 0 ? Math.abs(cashUsd) : null;
    const eOut = base(out.mint, "wrapper_swap_out", out);
    eOut.grossUsd = value;
    eOut.counterAsset = inAsset.symbol;
    eOut.counterAmount = Number(inn.raw) / 10 ** inn.decimals;
    eOut.note = sameUnderlying
      ? `Swapped into ${inAsset.symbol}, another wrapper of ${outAsset.underlyingSymbol}.`
      : `Swapped into ${inAsset.symbol}. Treated as a disposal and a new acquisition.`;
    const eIn = base(inn.mint, "wrapper_swap_in", inn);
    eIn.grossUsd = value;
    eIn.counterAsset = outAsset.symbol;
    eIn.counterAmount = Number(-out.raw) / 10 ** out.decimals;
    eIn.note = `Swapped from ${outAsset.symbol}.`;
    return { events: [eOut, eIn], unknown: false };
  }

  const events = stock.map((d) => {
    const e = base(d.mint, "unknown", d);
    e.note = "Several tokenized stocks moved in one transaction. Not classified. Balance change recorded without basis.";
    return e;
  });
  return { events, unknown: true };
}

interface SignatureScan {
  signatures: SignatureInfo[];
  truncated: boolean;
  ownerHistoryRead: boolean;
  accountsSkipped: number;
}

/**
 * Reads signatures for the tokenized stock accounts the wallet holds. The owner level
 * history is only read when it is short, so that busy wallets do not drag in thousands of
 * unrelated transactions through a rate limited endpoint. Accounts with a balance are read
 * first so that a deadline cut costs closed positions before open ones.
 */
async function collectSignatures(owner: string, accounts: TokenAccountRef[], deadline: number, onPage?: (found: number) => void): Promise<SignatureScan> {
  const client = rpc();
  const cap = env.maxSignatures;
  const seen = new Map<string, SignatureInfo>();
  let truncated = false;
  let accountsSkipped = 0;
  const pull = async (address: string, limit: number) => {
    let before: string | undefined;
    let fetched = 0;
    while (fetched < limit) {
      if (Date.now() > deadline) return true;
      let page: SignatureInfo[];
      try {
        page = await client.getSignaturesForAddress(address, Math.min(100, limit - fetched), before, deadline);
      } catch (err) {
        if (err instanceof RpcDeadline) return true;
        throw err;
      }
      for (const s of page) if (!s.err) seen.set(s.signature, s);
      onPage?.(seen.size);
      fetched += page.length;
      if (page.length < 100) return false;
      before = page[page.length - 1].signature;
    }
    return true;
  };
  let ownerHistoryRead = false;
  try {
    const ownerPage = await client.getSignaturesForAddress(owner, 100, undefined, deadline);
    ownerHistoryRead = ownerPage.length < 100;
    if (ownerHistoryRead) for (const s of ownerPage) if (!s.err) seen.set(s.signature, s);
  } catch (err) {
    if (!(err instanceof RpcDeadline)) throw err;
    truncated = true;
  }
  const ordered = [...accounts].sort((a, b) => Number(BigInt(b.amount) > 0n) - Number(BigInt(a.amount) > 0n));
  const perAccount = Math.max(50, Math.floor(cap / Math.max(1, ordered.length)));
  for (const account of ordered) {
    if (Date.now() > deadline) {
      accountsSkipped += 1;
      truncated = true;
      continue;
    }
    truncated = (await pull(account.pubkey, perAccount)) || truncated;
  }
  const signatures = [...seen.values()].sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0) || a.slot - b.slot);
  return { signatures: signatures.slice(-cap), truncated: truncated || signatures.length > cap, ownerHistoryRead, accountsSkipped };
}

/** One warning per symbol reads fine for a handful of positions and drowns everything else for a market maker. */
function summariseSymbols(symbols: string[], suffix: string): string[] {
  if (symbols.length === 0) return [];
  if (symbols.length <= 6) return symbols.map((symbol) => `${symbol}: ${suffix}`);
  return [`${symbols.length} positions (${symbols.slice(0, 5).join(", ")} and ${symbols.length - 5} more): ${suffix}`];
}

interface TokenAccountRef {
  pubkey: string;
  amount: string;
}

/**
 * Wall clock budget for one indexing run, after which the run degrades to a partial ledger instead
 * of hanging. A configured provider is paced at env.rpcRequestsPerSecond rows, so the 400
 * signature cap takes about 80 seconds at the default rate. The public endpoint reads about one
 * transaction per second, so it gets a longer budget.
 */
const indexTimeBudgetMs = (): number => (env.rpcConfigured ? 120_000 : 150_000);
/**
 * Wall clock cap for a whole run, counted from before the token accounts are read. Every RPC
 * request of the run carries it, so no rate limit pause runs past it.
 */
const RUN_HARD_STOP_MS = 200_000;
/**
 * Without the Web Locks API a wallet stuck in "indexing" longer than this is treated as abandoned.
 * A live run touches its row at least every 20 seconds even while it waits out a rate limit.
 */
const INDEX_STALE_MS = 90_000;

/** How long a wallet that could not be read keeps saying so before opening it tries again. */
const ERROR_RETRY_MS = 60_000;

/** How often a running index writes its counters, so a client polling the status sees it move. */
const PROGRESS_WRITE_MS = 1000;
/** Signatures read per pass of the transaction loop. Progress is reported after each pass. */
const READ_SLICE = 10;
/** Longest quiet stretch before a running index touches its row anyway. Well inside INDEX_STALE_MS. */
const HEARTBEAT_MS = 20_000;

interface IndexRun {
  /** Settles once the wallet row shows the run in progress. */
  started: Promise<Wallet>;
  /** Settles with the final wallet row. Only callers that need the result ask for it. */
  finished: () => Promise<Wallet>;
}

/**
 * Runs this page owns, so two requests for the same wallet share one run instead of racing on the
 * ledger. Across tabs a run holds a browser lock for as long as it lasts. The browser frees the lock
 * when the tab closes or reloads, so a lost run is noticed at once and started again.
 */
const inFlight = new Map<string, IndexRun>();

const lockName = (address: string): string => `clearbook-index:${address}`;
const lockManager = (): LockManager | undefined => (typeof navigator === "undefined" ? undefined : navigator.locks);

/** Runs `work` with the wallet's lock. It learns whether it got it, or null where the browser has no locks. */
async function withRunLock<T>(address: string, work: (held: boolean | null) => Promise<T>): Promise<T> {
  const locks = lockManager();
  if (!locks) return work(null);
  return (await locks.request(lockName(address), { ifAvailable: true }, (lock) => work(lock !== null))) as T;
}

const isStale = (wallet: Wallet): boolean => Date.now() - wallet.updatedAt.getTime() > INDEX_STALE_MS;

/** True when a wallet reads as indexing but the page that was reading it is gone. */
async function runIsLost(wallet: Wallet): Promise<boolean> {
  if (wallet.state !== "indexing" || inFlight.has(wallet.address)) return false;
  const locks = lockManager();
  if (!locks) return isStale(wallet);
  const { held = [] } = await locks.query();
  return !held.some((lock) => lock.name === lockName(wallet.address));
}

/** Thrown to a caller that cannot wait for the run any longer. The wallet row keeps reporting it. */
export class IndexStillRunning extends HttpError {
  constructor() {
    super(503, "index_running", "The wallet is still being indexed. Try again in a minute.");
  }
}

async function currentRow(address: string): Promise<Wallet> {
  // The tab that won the lock writes the row a moment later.
  for (let attempt = 0; attempt < 10; attempt++) {
    const wallet = await getWallet(address);
    if (wallet) return wallet;
    await sleep(200);
  }
  throw new Error(`wallet ${address} disappeared during its index run`);
}

/** Follows a run owned by another tab through its row and resolves with the final row. A lost run is started again here. */
async function followRun(address: string): Promise<Wallet> {
  const giveUpAt = Date.now() + RUN_HARD_STOP_MS + INDEX_STALE_MS;
  for (;;) {
    const wallet = await currentRow(address);
    if (wallet.state !== "indexing") return wallet;
    if (await runIsLost(wallet)) return launch(address).finished();
    if (Date.now() > giveUpAt) throw new IndexStillRunning();
    await sleep(1000);
  }
}

function launch(address: string): IndexRun {
  const running = inFlight.get(address);
  if (running) return running;
  const token = randomHex(32);
  let announce!: (wallet: Wallet) => void;
  let fail!: (reason: unknown) => void;
  const started = new Promise<Wallet>((resolve, reject) => {
    announce = resolve;
    fail = reject;
  });
  // Resolves with the final row, or null when another tab owns the run.
  const owned = withRunLock(address, async (held): Promise<Wallet | null> => {
    const claimed =
      held === false
        ? undefined
        : await claimIndexRun(
            {
              address,
              isDemo: false,
              state: "indexing",
              source: "live",
              message: "Reading transaction history.",
              eventsIndexed: 0,
              signaturesScanned: 0,
              unknownTransactions: 0,
              warnings: [],
              runToken: token,
            },
            held ? () => true : isStale,
          );
    if (!claimed) {
      announce(await currentRow(address));
      return null;
    }
    announce(claimed);
    return indexLiveWallet(address, token);
  });
  // The run reports its own failures through the wallet row. Only the claim can reject.
  owned.catch(fail).finally(() => inFlight.delete(address));
  let following: Promise<Wallet> | undefined;
  const finished = () => (following ??= owned.then((wallet) => wallet ?? followRun(address)));
  const entry = { started, finished };
  inFlight.set(address, entry);
  return entry;
}

/** Indexes a wallet from the chain and resolves with the finished ledger. Demo wallets load their script instead. */
export function indexWallet(address: string): Promise<Wallet> {
  assertAddress(address);
  if (isDemoId(address)) return loadDemoWallet(address);
  return launch(address).finished();
}

/**
 * Starts indexing in the background and resolves as soon as the wallet reads as indexing. The page
 * follows progress through the status route. A run already in flight is joined, not restarted.
 */
export function startIndexing(address: string): Promise<Wallet> {
  assertAddress(address);
  if (isDemoId(address)) return loadDemoWallet(address);
  return launch(address).started;
}

/** Thrown inside a run once another tab has taken the wallet over. The run then ends quietly. */
class RunTakenOver extends Error {
  constructor() {
    super("index run taken over by another tab");
  }
}

async function indexLiveWallet(address: string, token: string): Promise<Wallet> {
  const runStartedAt = Date.now();
  let lastProgressAt = runStartedAt;
  let latest = { signaturesScanned: 0, eventsIndexed: 0 };
  let progressWrite: Promise<unknown> = Promise.resolve();
  let takenOver = false;
  let finishing = false;
  const write = () => {
    if (finishing || takenOver) return;
    lastProgressAt = Date.now();
    // Writes queue behind each other and never fail the run; the final write carries the truth.
    // A write that finds the row owned by someone else stops the run at its next check.
    progressWrite = progressWrite
      .then(() => updateOwnedRun(address, token, { state: "indexing", ...latest }))
      .then((row) => {
        if (!row) takenOver = true;
      })
      .catch((err) => {
        logger.warn({ err, address }, "Indexing progress write failed");
      });
  };
  const progress = (signaturesScanned: number, eventsIndexed: number) => {
    if (takenOver) throw new RunTakenOver();
    latest = { signaturesScanned, eventsIndexed };
    if (Date.now() - lastProgressAt >= PROGRESS_WRITE_MS) write();
  };
  // A run that waits out a rate limit reports nothing for a while. The heartbeat keeps the row
  // fresh so the stale rule in ensureWalletRow never restarts a live run.
  const heartbeat = setInterval(() => {
    if (Date.now() - lastProgressAt >= HEARTBEAT_MS) write();
  }, HEARTBEAT_MS);
  // No progress write may land after the final row. Stops the heartbeat and drains the queue.
  const settle = async () => {
    finishing = true;
    clearInterval(heartbeat);
    await progressWrite;
  };
  try {
    await loadGatewayStatus();
    const client = rpc();
    const hardStop = runStartedAt + RUN_HARD_STOP_MS;
    const accounts = await client.getTokenAccountsByOwner(address, hardStop);
    const stockAccounts = accounts.filter((a) => getAsset(a.mint));
    const startedAt = Date.now();
    const deadline = Math.min(startedAt + indexTimeBudgetMs(), hardStop);
    const budgetSeconds = Math.round((deadline - startedAt) / 1000);
    const scan = await collectSignatures(
      address,
      stockAccounts.map((a) => ({ pubkey: a.pubkey, amount: a.amount })),
      deadline,
      (found) => progress(found, 0),
    );
    let { truncated } = scan;
    const { signatures } = scan;
    const events: LedgerEventInput[] = [];
    const warnings: string[] = [];
    const openingSymbols: string[] = [];
    const closingSymbols: string[] = [];
    if (scan.accountsSkipped > 0) {
      warnings.push(`${scan.accountsSkipped} token account${scan.accountsSkipped === 1 ? "" : "s"} could not be read within the time budget. Their history is summarized as opening balances.`);
    }
    let unknownCount = 0;
    let unreadableCount = 0;
    // Ten signatures per pass, so the counters a client polls move every couple of seconds at
    // the default provider pace instead of once per fifty.
    for (let i = 0; i < signatures.length; i += READ_SLICE) {
      if (Date.now() > deadline) {
        truncated = true;
        warnings.push(`Indexing stopped after ${budgetSeconds} seconds. Older activity is summarized as an opening balance.`);
        break;
      }
      // Newest first, so that a time budget cut drops the oldest history.
      const slice = signatures.slice(Math.max(0, signatures.length - i - READ_SLICE), signatures.length - i).reverse();
      const { transactions: txs, unreadable, attempted } = await client.getParsedTransactions(slice.map((s) => s.signature), deadline);
      unreadableCount += unreadable;
      txs.forEach((tx, j) => {
        if (!tx) return;
        if (!tx.meta) {
          unreadableCount += 1;
          return;
        }
        if (tx.meta.err) return;
        const c = classify(slice[j], tx, address);
        events.push(...c.events);
        if (c.unknown) unknownCount += 1;
      });
      progress(signatures.length, events.length);
      if (attempted < slice.length) {
        truncated = true;
        warnings.push(`Indexing stopped after ${budgetSeconds} seconds. Older activity is summarized as an opening balance.`);
        break;
      }
    }
    events.sort((a, b) => a.blockTime.getTime() - b.blockTime.getTime());

    // Reconcile indexed flows with the balances actually held.
    const indexedByMint = new Map<string, bigint>();
    for (const e of events) if (e.kind !== "unknown") indexedByMint.set(e.mint, (indexedByMint.get(e.mint) ?? 0n) + e.rawDelta);
    const heldByMint = new Map<string, bigint>();
    for (const a of stockAccounts) heldByMint.set(a.mint, (heldByMint.get(a.mint) ?? 0n) + BigInt(a.amount));
    const earliest = events.reduce<Date | null>((acc, e) => (!acc || e.blockTime < acc ? e.blockTime : acc), null) ?? new Date();
    const latest = events.reduce<Date | null>((acc, e) => (!acc || e.blockTime > acc ? e.blockTime : acc), null) ?? new Date();
    for (const mint of new Set([...heldByMint.keys(), ...indexedByMint.keys()])) {
      const held = heldByMint.get(mint) ?? 0n;
      const indexed = indexedByMint.get(mint) ?? 0n;
      const diff = held - indexed;
      if (diff === 0n) continue;
      const asset = getAsset(mint)!;
      if (diff > 0n) {
        events.push({
          id: `${address}:${mint}:opening`,
          signature: null,
          slot: null,
          blockTime: new Date(earliest.getTime() - 1000),
          kind: "transfer_in",
          mint,
          rawDelta: diff,
          grossUsd: null,
          feeUsd: null,
          counterAsset: null,
          counterAmount: null,
          multiplierAtEvent: null,
          referencePriceUsd: null,
          source: "live",
          venue: null,
          note: "Held before the indexed history begins. Cost basis unknown.",
        });
        openingSymbols.push(asset.symbol);
      } else {
        events.push({
          id: `${address}:${mint}:closing`,
          signature: null,
          slot: null,
          blockTime: new Date(latest.getTime() + 1000),
          kind: "transfer_out",
          mint,
          rawDelta: diff,
          grossUsd: null,
          feeUsd: null,
          counterAsset: null,
          counterAmount: null,
          multiplierAtEvent: null,
          referencePriceUsd: null,
          source: "live",
          venue: null,
          note: "Left the wallet in a transaction outside the indexed history.",
        });
        closingSymbols.push(asset.symbol);
      }
    }
    warnings.push(...summariseSymbols(openingSymbols, "part of the balance predates the indexed history. Its cost basis is unknown."));
    warnings.push(...summariseSymbols(closingSymbols, "some tokens left the wallet outside the indexed history. Recorded as a transfer out."));
    if (unreadableCount > 0) {
      warnings.push(`${unreadableCount} transaction${unreadableCount === 1 ? "" : "s"} could not be read from the RPC endpoint. Stock that moved in them is only covered by the balance reconciliation.`);
    }
    if (truncated && !warnings.some((w) => w.startsWith("Indexing stopped"))) warnings.push(`History capped at ${env.maxSignatures} signatures. Older activity is summarized as an opening balance.`);
    if (!scan.ownerHistoryRead) warnings.push("Only transactions touching the current tokenized stock accounts were read. Stocks held in closed token accounts are not included.");
    if (unknownCount > 0) warnings.push(`${unknownCount} transaction${unknownCount === 1 ? "" : "s"} could not be classified.`);
    if (!env.rpcConfigured) warnings.push("Indexed through the public RPC endpoint, which returns a shallower history than a configured provider.");

    await settle();
    if (takenOver) throw new RunTakenOver();
    const hasStocks = stockAccounts.length > 0 || events.length > 0;
    const state = !hasStocks ? "empty" : truncated || unknownCount > 0 || unreadableCount > 0 ? "partial" : "ready";
    const message = !hasStocks
      ? "No tokenized stocks found in this wallet."
      : state === "partial"
        ? "Indexed with gaps. See the warnings for what could not be reconstructed."
        : "Indexed from Solana mainnet.";
    // Ledger and final row land together, and only if this run still owns the wallet. Awaited
    // inside the try so a failed write still lands the wallet in the error state below.
    const finished = await finishOwnedRun(
      address,
      token,
      events,
      {
        state,
        source: "live",
        message,
        eventsIndexed: events.length,
        signaturesScanned: signatures.length,
        unknownTransactions: unknownCount,
        lastSignature: signatures.length ? signatures[signatures.length - 1].signature : null,
        lastIndexedAt: new Date(),
        warnings,
      },
      "simulated",
    );
    if (!finished) throw new RunTakenOver();
    return finished;
  } catch (err) {
    await settle();
    if (err instanceof RunTakenOver || takenOver) {
      return currentRow(address);
    }
    const message = err instanceof HttpError ? err.message : err instanceof Error ? err.message : "Indexing failed.";
    logger.warn({ err, address }, "Indexing failed");
    // If this write fails too the row stays "indexing" and the lost run rule in ensureWalletRow restarts it.
    return (await updateOwnedRun(address, token, { state: "error", source: "unavailable", message, lastIndexedAt: new Date(), warnings: [] })) ?? currentRow(address);
  }
}

/** Demo ledgers already written by this page. A new visit writes them again, so a changed script never leaves an old ledger behind. */
const demoLoaded = new Map<string, Promise<Wallet>>();

export function loadDemoWallet(id: string): Promise<Wallet> {
  const demo = getDemoWallet(id);
  if (!demo) throw badRequest("Unknown demo wallet.", { id });
  const load = putLedger(
    {
      address: id,
      isDemo: true,
      state: demo.events.length === 0 ? "empty" : "ready",
      source: "demo",
      message: demo.events.length === 0 ? "This demo wallet holds nothing." : `Demo ledger loaded. ${demo.description}`,
      eventsIndexed: demo.events.length,
      signaturesScanned: demo.events.length,
      unknownTransactions: 0,
      lastSignature: null,
      lastIndexedAt: new Date(),
      warnings: [],
    },
    demo.events,
    "simulated",
  );
  demoLoaded.set(id, load);
  load.catch(() => demoLoaded.delete(id));
  return load;
}

/**
 * Returns the wallet row, starting whatever work it needs. A live wallet that has never been seen,
 * was never indexed or whose last run was lost starts indexing in the background and comes back as
 * indexing. Demo wallets load in place because their script is local.
 */
export async function ensureWalletRow(address: string): Promise<Wallet> {
  assertAddress(address);
  if (isDemoId(address)) {
    await (demoLoaded.get(address) ?? loadDemoWallet(address));
    // Read again, so a page whose storage was cleared meanwhile gets its demo back.
    return (await getWallet(address)) ?? loadDemoWallet(address);
  }
  const wallet = await getWallet(address);
  // A failed read is kept so the page can show it, and tried again on a later visit.
  const failed = wallet?.state === "error" && Date.now() - wallet.updatedAt.getTime() > ERROR_RETRY_MS;
  if (!wallet || wallet.state === "not_indexed" || failed || (await runIsLost(wallet))) return startIndexing(address);
  return wallet;
}

/**
 * Returns the wallet and its events. While a first index runs the events are empty and the wallet
 * reads as indexing, so the page can say so instead of waiting on the chain.
 */
export async function ensureWallet(address: string): Promise<{ wallet: Wallet; events: LedgerEventInput[] }> {
  const wallet = await ensureWalletRow(address);
  const events = await listEvents(address);
  return { wallet, events };
}
