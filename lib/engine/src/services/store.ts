import type { LedgerEventInput, MultiplierObservation } from "@workspace/ledger";
import { transact, type Tx } from "./database";
import type { StatementRow, TradeQuoteRow, Wallet } from "./rows";

/** Persistence helpers. Everything about a wallet is keyed by its base58 address or demo id. */

function blankWallet(address: string): Wallet {
  const now = new Date();
  return {
    address,
    isDemo: false,
    state: "not_indexed",
    runToken: null,
    source: "live",
    message: "",
    eventsIndexed: 0,
    signaturesScanned: 0,
    unknownTransactions: 0,
    lastSignature: null,
    lastIndexedAt: null,
    warnings: [],
    createdAt: now,
    updatedAt: now,
  };
}

/** Writes a wallet row over the stored one, inside the caller's transaction. */
function putWallet(tx: Tx, stored: Wallet | undefined, values: Partial<Wallet> & { address: string }): Wallet {
  const row: Wallet = { ...(stored ?? blankWallet(values.address)), ...values, updatedAt: new Date() };
  tx.put("wallets", row);
  return row;
}

export function getWallet(address: string): Promise<Wallet | undefined> {
  return transact(["wallets"], "readonly", (tx) => tx.get("wallets", address));
}

/**
 * Marks a wallet as indexing and returns the row when this caller now owns the run. The write
 * applies only while no run is in flight or the last one was lost, and it happens in one
 * transaction, so two tabs that open the same wallet at the same time cannot both win. Returns
 * undefined when another run owns it.
 */
export function claimIndexRun(values: Partial<Wallet> & { address: string }, isLost: (wallet: Wallet) => boolean): Promise<Wallet | undefined> {
  return transact(["wallets"], "readwrite", async (tx) => {
    const stored = await tx.get("wallets", values.address);
    if (stored?.state === "indexing" && !isLost(stored)) return undefined;
    return putWallet(tx, stored, values);
  });
}

const byTime = (a: LedgerEventInput, b: LedgerEventInput): number => a.blockTime.getTime() - b.blockTime.getTime();

/** Events in time order. Events of the same moment keep the order they were recorded in. */
export async function listEvents(address: string): Promise<LedgerEventInput[]> {
  const row = await transact(["ledgers"], "readonly", (tx) => tx.get("ledgers", address));
  return [...(row?.events ?? [])].sort(byTime);
}

export async function countEvents(address: string, source?: string): Promise<number> {
  const events = await listEvents(address);
  return source ? events.filter((e) => e.source === source).length : events.length;
}

/** Replaces a ledger and keeps the events of one source, such as the visitor's simulated sales. */
async function replaceEventsIn(tx: Tx, address: string, events: LedgerEventInput[], keepSource: string): Promise<void> {
  const stored = await tx.get("ledgers", address);
  const kept = (stored?.events ?? []).filter((e) => e.source === keepSource);
  const seen = new Set(kept.map((e) => e.id));
  const fresh = events.filter((e) => !seen.has(e.id) && seen.add(e.id));
  tx.put("ledgers", { address, events: [...fresh, ...kept] });
}

/** Lands a ledger and its wallet row together. */
export function putLedger(values: Partial<Wallet> & { address: string }, events: LedgerEventInput[], keepSource: string): Promise<Wallet> {
  return transact(["wallets", "ledgers"], "readwrite", async (tx) => {
    const stored = await tx.get("wallets", values.address);
    await replaceEventsIn(tx, values.address, events, keepSource);
    return putWallet(tx, stored, values);
  });
}

/**
 * Writes progress for the run identified by `token`. Returns the row, or undefined when the run
 * has been taken over, in which case the caller must stop writing.
 */
export function updateOwnedRun(address: string, token: string, values: Partial<Wallet>): Promise<Wallet | undefined> {
  return transact(["wallets"], "readwrite", async (tx) => {
    const stored = await tx.get("wallets", address);
    if (!stored || stored.runToken !== token) return undefined;
    return putWallet(tx, stored, { ...values, address });
  });
}

/**
 * Lands the result of an index run: the ledger and the final wallet row in one transaction, only
 * if the run still owns the wallet. A run that lost the wallet to a takeover gets undefined and
 * leaves the ledger untouched.
 */
export function finishOwnedRun(address: string, token: string, events: LedgerEventInput[], values: Partial<Wallet>, keepSource: string): Promise<Wallet | undefined> {
  return transact(["wallets", "ledgers"], "readwrite", async (tx) => {
    const stored = await tx.get("wallets", address);
    if (stored?.runToken !== token) return undefined;
    await replaceEventsIn(tx, address, events, keepSource);
    return putWallet(tx, stored, { ...values, address, runToken: null });
  });
}

/** Records one event. An event that is already there is left as it is. */
export function insertEvent(address: string, e: LedgerEventInput): Promise<void> {
  return transact(["ledgers"], "readwrite", async (tx) => {
    const events = (await tx.get("ledgers", address))?.events ?? [];
    if (!events.some((x) => x.id === e.id)) tx.put("ledgers", { address, events: [...events, e] });
  });
}

/** Deletes a wallet's events of one source. Used to clear simulated sales. */
export function deleteEventsBySource(address: string, source: string): Promise<void> {
  return transact(["ledgers"], "readwrite", async (tx) => {
    const stored = await tx.get("ledgers", address);
    if (stored) tx.put("ledgers", { address, events: stored.events.filter((e) => e.source !== source) });
  });
}

export async function listMultiplierObservations(mints: string[]): Promise<MultiplierObservation[]> {
  if (mints.length === 0) return [];
  const rows = await transact(["multipliers"], "readonly", (tx) => Promise.all(mints.map((mint) => tx.get("multipliers", mint))));
  return rows.flatMap((r) => r?.observations ?? []).sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
}

/** Records a multiplier when it differs from the latest stored value for the mint. */
export function recordMultiplier(obs: MultiplierObservation): Promise<void> {
  return transact(["multipliers"], "readwrite", async (tx) => {
    const observations = (await tx.get("multipliers", obs.mint))?.observations ?? [];
    const last = observations[observations.length - 1];
    if (last && last.multiplier === obs.multiplier && (last.pendingMultiplier ?? null) === (obs.pendingMultiplier ?? null)) return;
    tx.put("multipliers", { mint: obs.mint, observations: [...observations, obs] });
  });
}

export async function insertStatement(row: StatementRow): Promise<StatementRow> {
  await transact(["statements"], "readwrite", async (tx) => tx.put("statements", row));
  return row;
}

export function getStatement(id: string): Promise<StatementRow | undefined> {
  return transact(["statements"], "readonly", (tx) => tx.get("statements", id));
}

/** Statements generated in this browser for a wallet, newest first. */
export async function listStatements(address: string): Promise<StatementRow[]> {
  const rows = await transact(["statements"], "readonly", (tx) => tx.all("statements"));
  return rows.filter((r) => r.address === address).sort((a, b) => b.generatedAt.getTime() - a.generatedAt.getTime());
}

export function updateStatementProof(id: string, proof: Record<string, unknown>): Promise<void> {
  return transact(["statements"], "readwrite", async (tx) => {
    const row = await tx.get("statements", id);
    if (row) tx.put("statements", { ...row, proof });
  });
}

/** A quote lives for a minute and a half. One that was never sent is dropped a day later. */
const QUOTE_KEEP_MS = 24 * 60 * 60 * 1000;

export function insertTradeQuote(values: Omit<TradeQuoteRow, "createdAt" | "signature">): Promise<TradeQuoteRow> {
  return transact(["quotes"], "readwrite", async (tx) => {
    const now = new Date();
    for (const old of await tx.all("quotes")) {
      if (!old.signature && now.getTime() - old.expiresAt.getTime() > QUOTE_KEEP_MS) tx.delete("quotes", old.id);
    }
    const row: TradeQuoteRow = { ...values, signature: null, createdAt: now };
    tx.put("quotes", row);
    return row;
  });
}

export function getTradeQuote(id: string): Promise<TradeQuoteRow | undefined> {
  return transact(["quotes"], "readonly", (tx) => tx.get("quotes", id));
}

export function updateTradeQuoteStatus(id: string, status: string): Promise<void> {
  return transact(["quotes"], "readwrite", async (tx) => {
    const row = await tx.get("quotes", id);
    if (row) tx.put("quotes", { ...row, status });
  });
}

/** Records the first signature sent for a quote. Returns false when a different signature is already bound. */
export function bindTradeQuoteSignature(id: string, signature: string): Promise<boolean> {
  return transact(["quotes"], "readwrite", async (tx) => {
    const row = await tx.get("quotes", id);
    if (!row || (row.signature && row.signature !== signature)) return false;
    tx.put("quotes", { ...row, status: "submitted", signature });
    return true;
  });
}
