import type { LedgerEventInput, MultiplierObservation } from "@workspace/ledger";

/** What the engine keeps for one wallet, keyed by its base58 address or demo id. */
export interface Wallet {
  address: string;
  isDemo: boolean;
  state: string;
  /** Identifies the page that owns the current index run. Its writes must carry the same token. */
  runToken: string | null;
  source: string;
  message: string;
  eventsIndexed: number;
  signaturesScanned: number;
  unknownTransactions: number;
  lastSignature: string | null;
  lastIndexedAt: Date | null;
  warnings: string[];
  createdAt: Date;
  updatedAt: Date;
}

/** Every ledger event of a wallet in one record, so a ledger is always replaced as a whole. */
export interface LedgerRow {
  address: string;
  events: LedgerEventInput[];
}

export interface MultiplierRow {
  mint: string;
  observations: MultiplierObservation[];
}

export interface StatementRow {
  id: string;
  address: string;
  title: string;
  periodStart: Date;
  periodEnd: Date;
  method: string;
  generatedAt: Date;
  hash: string;
  body: Record<string, unknown>;
  proof: Record<string, unknown> | null;
}

export interface TradeQuoteRow {
  id: string;
  address: string;
  mint: string;
  rawAmount: string;
  quantity: number;
  quote: Record<string, unknown>;
  routeQuote: Record<string, unknown> | null;
  status: string;
  /** Signature of the first transaction sent for this quote. Set once and never replaced. */
  signature: string | null;
  createdAt: Date;
  expiresAt: Date;
}

export interface Tables {
  wallets: Wallet;
  ledgers: LedgerRow;
  multipliers: MultiplierRow;
  statements: StatementRow;
  quotes: TradeQuoteRow;
}

export type TableName = keyof Tables;

/** Key of each table. */
export const TABLE_KEYS: Record<TableName, string> = {
  wallets: "address",
  ledgers: "address",
  multipliers: "mint",
  statements: "id",
  quotes: "id",
};
