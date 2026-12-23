import {
  ConfirmTradeBody,
  ConfirmTradeResponse,
  CreateStatementBody,
  CreateStatementResponse,
  ExportTaxLotsCsvQueryParams,
  GetAppConfigResponse,
  GetPortfolioQueryParams,
  GetPortfolioResponse,
  GetPricingStatusResponse,
  GetStatementResponse,
  GetTaxLotsQueryParams,
  GetTaxLotsResponse,
  GetWalletStatusResponse,
  IndexWalletResponse,
  ListActivityQueryParams,
  ListActivityResponse,
  ListAssetsResponse,
  ListCorporateActionsResponse,
  ListIssuersResponse,
  ListLotsQueryParams,
  ListLotsResponse,
  ListStatementsResponse,
  PrepareNotarizationQueryParams,
  PrepareNotarizationResponse,
  PrepareTradeBody,
  PrepareTradeResponse,
  QuoteTradeBody,
  QuoteTradeResponse,
  ResetWalletResponse,
  SimulateTradeBody,
  SimulateTradeResponse,
  SubmitNotarizationBody,
  SubmitNotarizationResponse,
} from "@workspace/api-zod";
import { ISSUERS, isDemoId, listAssets, listDemoWallets } from "@workspace/ledger";
import { env, loadGatewayStatus } from "./lib/env";
import { assertAddress, ensureWalletRow, loadDemoWallet, startIndexing } from "./services/indexer";
import {
  activityView,
  corporateActionView,
  corporateActionsForContext,
  loadContext,
  lotsView,
  portfolioView,
  pricingStatusView,
  walletStatusView,
} from "./services/portfolio";
import { probeSources, pythState, sourceHealth, type SourceHealth } from "./services/pricing";
import {
  createStatement,
  listStatementSummaries,
  prepareNotarization,
  refreshPendingProof,
  requireStatement,
  statementCsv,
  statementFileName,
  statementView,
  submitNotarization,
} from "./services/statements";
import { countEvents, deleteEventsBySource, getWallet } from "./services/store";
import { taxLotReportView, taxLotsCsv } from "./services/tax";
import { confirmTrade, prepareTrade, quoteTrade, simulateTrade } from "./services/trades";

/** The routes of the API contract in `lib/api-spec/openapi.yaml`, answered inside the page. */

export interface RouteRequest {
  /** Named path segments, already decoded. */
  params: Record<string, string>;
  query: Record<string, string>;
  /** The parsed JSON body, or an empty object. */
  body: unknown;
}

export interface Route {
  method: "GET" | "POST";
  /** Path under /api, with `:name` for a segment that is passed to the handler. */
  path: string;
  handle: (request: RouteRequest) => Promise<Response>;
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

function file(body: BodyInit, type: string, name: string): Response {
  return new Response(body, { headers: { "content-type": type, "content-disposition": `attachment; filename="${name}"` } });
}

/** Probe budget for `?probe=true`. Long enough for one round trip to each source. */
const PROBE_BUDGET_MS = 3_500;

/**
 * Status of a keyless source from what this page has observed. A failure newer than the last good
 * answer reports unavailable; nothing observed yet says so instead of guessing.
 */
function keylessSource(id: string, label: string, role: string, health: SourceHealth) {
  // A good answer clears the error, so a present error is the latest observation.
  if (health.lastError !== null) {
    return { id, label, mode: "unavailable", detail: `${role} The latest request failed. Recent prices serve until it answers again.` };
  }
  if (health.lastOkAt === null) return { id, label, mode: "unknown", detail: `${role} Not asked yet.` };
  return { id, label, mode: "live", detail: role };
}

function pythSource() {
  const pyth = pythState();
  // A deployment without a key does not use Pyth, so there is nothing to report.
  if (!pyth.configured) return [];
  const [mode, detail] = pyth.lastError
    ? ["fallback", "Not answering at the moment. Marks come from Jupiter and PreStocks."]
    : pyth.authorized
      ? [
          "live",
          pyth.deniedFeeds > 0
            ? `Pyth Pro key active. The plan covers ${pyth.coveredFeeds} of the ${pyth.coveredFeeds + pyth.deniedFeeds} feeds requested so far; the rest fall back to Jupiter and PreStocks.`
            : "Pyth Pro feeds for wrapper tokens and reference equities.",
        ]
      : ["unknown", "Not asked yet."];
  return [{ id: "pyth", label: "Pyth", mode, detail }];
}

async function appConfig(probe: boolean) {
  await loadGatewayStatus();
  // A status page asks for observed state; other callers get the cheap answer.
  if (probe) await probeSources(PROBE_BUDGET_MS);
  const health = sourceHealth();
  return {
    appName: "Clearbook",
    cluster: env.cluster,
    appUrl: env.appUrl,
    rpcUrlPublic: env.rpcUrlPublic,
    sources: [
      {
        id: "solana_rpc",
        label: "Solana RPC",
        mode: env.rpcConfigured ? "live" : "fallback",
        detail: env.rpcConfigured ? "Dedicated RPC provider." : "Public mainnet endpoint. Rate limited and shallow history.",
      },
      ...pythSource(),
      keylessSource("jupiter", "Jupiter", "Keyless price and swap API. Prices tokens and reference shares, also read for multipliers and sell routes.", health.jupiter),
      keylessSource("prestocks", "PreStocks", "Keyless mark and token prices for pre IPO tokens, used for PreStocks mints.", health.prestocks),
      { id: "notary", label: "Notarization", mode: "live", detail: "Your wallet signs a memo transaction with the statement hash. Clearbook holds no key." },
    ],
    demoWallets: listDemoWallets().map(({ id, label, description, holdingsPreview }) => ({ id, label, description, holdingsPreview })),
    defaultMethod: "fifo",
    walletConnectEnabled: true,
  };
}

const day = (value: string | Date): string => (typeof value === "string" ? value : value.toISOString().slice(0, 10));

export const routes: Route[] = [
  { method: "GET", path: "/config", handle: async ({ query }) => json(GetAppConfigResponse.parse(await appConfig(query.probe === "true"))) },
  {
    method: "GET",
    path: "/issuers",
    handle: async () => {
      const assets = listAssets();
      return json(ListIssuersResponse.parse(ISSUERS.map((issuer) => ({ ...issuer, assetCount: assets.filter((a) => a.issuer === issuer.id).length }))));
    },
  },
  { method: "GET", path: "/assets", handle: async () => json(ListAssetsResponse.parse(listAssets().filter((a) => a.verified))) },

  // Indexing runs in the background. The answer shows the wallet as indexing and the page polls the
  // status route until the run has finished.
  {
    method: "POST",
    path: "/wallets/:address/index",
    handle: async ({ params: { address } }) => {
      const wallet = await startIndexing(address);
      return json(IndexWalletResponse.parse(walletStatusView(wallet, await countEvents(address, "simulated"))));
    },
  },
  {
    method: "POST",
    path: "/wallets/:address/reset",
    handle: async ({ params: { address } }) => {
      assertAddress(address);
      await deleteEventsBySource(address, "simulated");
      const wallet = isDemoId(address) ? await loadDemoWallet(address) : ((await getWallet(address)) ?? (await startIndexing(address)));
      return json(ResetWalletResponse.parse(walletStatusView(wallet, 0)));
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/status",
    handle: async ({ params: { address } }) => {
      // Opening a live wallet is the request to index it, whichever page asks first. The same rule
      // restarts a run that was lost to a closed tab, so a poll here never waits on a dead run.
      const wallet = await ensureWalletRow(address);
      return json(GetWalletStatusResponse.parse(walletStatusView(wallet, await countEvents(address, "simulated"))));
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/portfolio",
    handle: async ({ params: { address }, query }) => {
      const { method } = GetPortfolioQueryParams.parse(query);
      return json(GetPortfolioResponse.parse(portfolioView(await loadContext(address, method ?? "fifo"))));
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/lots",
    handle: async ({ params: { address }, query }) => {
      const { method, mint, status } = ListLotsQueryParams.parse(query);
      return json(ListLotsResponse.parse(lotsView(await loadContext(address, method ?? "fifo"), { mint, status })));
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/tax-lots",
    handle: async ({ params: { address }, query }) => {
      const { method } = GetTaxLotsQueryParams.parse(query);
      return json(GetTaxLotsResponse.parse(taxLotReportView(await loadContext(address, method ?? "fifo"))));
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/tax-lots/export.csv",
    handle: async ({ params: { address }, query }) => {
      const { method, year } = ExportTaxLotsCsvQueryParams.parse(query);
      const csv = taxLotsCsv(await loadContext(address, method ?? "fifo"), year);
      return file(csv.body, "text/csv; charset=utf-8", csv.fileName);
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/activity",
    handle: async ({ params: { address }, query }) => {
      const { method, mint, limit, cursor } = ListActivityQueryParams.parse(query);
      return json(ListActivityResponse.parse(activityView(await loadContext(address, method ?? "fifo"), { mint, limit, cursor })));
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/events",
    handle: async ({ params: { address } }) => {
      const ctx = await loadContext(address, "fifo");
      const actions = await corporateActionsForContext(ctx);
      return json(ListCorporateActionsResponse.parse(actions.map((a) => corporateActionView(a, ctx))));
    },
  },
  {
    method: "GET",
    path: "/wallets/:address/pricing",
    handle: async ({ params: { address } }) => json(GetPricingStatusResponse.parse(pricingStatusView(await loadContext(address, "fifo")))),
  },

  {
    method: "GET",
    path: "/wallets/:address/statements",
    handle: async ({ params: { address } }) => {
      assertAddress(address);
      return json(ListStatementsResponse.parse(await listStatementSummaries(address)));
    },
  },
  {
    method: "POST",
    path: "/wallets/:address/statements",
    handle: async ({ params: { address }, body }) => {
      const input = CreateStatementBody.parse(body);
      const statement = await createStatement(address, {
        periodStart: day(input.periodStart),
        periodEnd: day(input.periodEnd),
        method: input.method,
        title: input.title,
      });
      return json(CreateStatementResponse.parse(statement), 201);
    },
  },
  {
    method: "GET",
    path: "/statements/:id",
    handle: async ({ params: { id } }) => json(GetStatementResponse.parse(statementView(await refreshPendingProof(await requireStatement(id))))),
  },
  {
    method: "GET",
    path: "/statements/:id/export.csv",
    handle: async ({ params: { id } }) => {
      const row = await requireStatement(id);
      return file(statementCsv(row), "text/csv; charset=utf-8", statementFileName(row, "csv"));
    },
  },
  {
    method: "GET",
    path: "/statements/:id/export.pdf",
    handle: async ({ params: { id } }) => {
      const row = await requireStatement(id);
      // Loaded on the first export, since the library is large and most visits never print.
      const { renderStatementPdf } = await import("./services/pdf");
      return file((await renderStatementPdf(row)) as Uint8Array<ArrayBuffer>, "application/pdf", statementFileName(row, "pdf"));
    },
  },
  {
    // The document the hash covers, for `verifier/`. Outside the contract because no generated client reads it.
    method: "GET",
    path: "/statements/:id/export.json",
    handle: async ({ params: { id } }) => {
      const row = await requireStatement(id);
      return file(JSON.stringify(statementView(row), null, 2), "application/json", statementFileName(row, "json"));
    },
  },
  {
    method: "GET",
    path: "/statements/:id/notarization",
    handle: async ({ params: { id }, query }) => {
      const { payer } = PrepareNotarizationQueryParams.parse(query);
      return json(PrepareNotarizationResponse.parse(await prepareNotarization(id, payer)));
    },
  },
  {
    method: "POST",
    path: "/statements/:id/notarization",
    handle: async ({ params: { id }, body }) => {
      const input = SubmitNotarizationBody.parse(body);
      return json(SubmitNotarizationResponse.parse(await submitNotarization(id, { signature: input.signature ?? null, simulate: input.simulate }, { wait: true })));
    },
  },

  {
    method: "POST",
    path: "/wallets/:address/trades/quote",
    handle: async ({ params: { address }, body }) => json(QuoteTradeResponse.parse(await quoteTrade(address, QuoteTradeBody.parse(body)))),
  },
  {
    method: "POST",
    path: "/wallets/:address/trades/prepare",
    handle: async ({ params: { address }, body }) => json(PrepareTradeResponse.parse(await prepareTrade(address, PrepareTradeBody.parse(body)))),
  },
  {
    method: "POST",
    path: "/wallets/:address/trades/confirm",
    handle: async ({ params: { address }, body }) => json(ConfirmTradeResponse.parse(await confirmTrade(address, ConfirmTradeBody.parse(body)))),
  },
  {
    method: "POST",
    path: "/wallets/:address/trades/simulate",
    handle: async ({ params: { address }, body }) => json(SimulateTradeResponse.parse(await simulateTrade(address, SimulateTradeBody.parse(body)))),
  },
];
