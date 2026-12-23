import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The engine runs here as it does in the page, with memory in place of IndexedDB. `fetch` stands in
 * for the gateway, so every test decides what the outside world answers.
 */

const WALLET = "89eKgf8u2B5yjU46N1gNQnE4a6Zu7PTCyWBoxZmYghw3";
const AAPLX = "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

type Outside = (path: string, init?: RequestInit) => unknown;

let api: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any; response: Response }>;
let calls: string[];

async function start(outside: Outside): Promise<void> {
  vi.resetModules();
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^.*?\/api/, "");
    calls.push(path);
    const answer = outside(path, init);
    if (answer === undefined) throw new TypeError("Failed to fetch");
    return answer instanceof Response ? answer : Response.json(answer);
  });
  const { handleApiRequest } = await import("../src/index");
  api = async (method, path, body) => {
    const response = await handleApiRequest(new Request(`https://clearbook.test/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }));
    const text = await response.clone().text();
    return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text, response };
  };
}

const offline: Outside = () => undefined;

/** Two buys of AAPLx for USDC, 5 tokens in all. */
function chain(path: string, init?: RequestInit): unknown {
  if (path === "/gateway") return { rpc: "provider", rpcRequestsPerSecond: 1000, pyth: false };
  if (path.startsWith("/jupiter/price")) return { [AAPLX]: { usdPrice: 250 } };
  if (path !== "/rpc") return undefined;
  const answer = ({ id, method, params }: { id: number; method: string; params: any[] }) => {
    const row = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (method === "getTokenAccountsByOwner") {
      const stock = params[1].programId.startsWith("Tokenz");
      return row({ value: stock ? [{ pubkey: "account", account: { data: { parsed: { info: { mint: AAPLX, owner: WALLET, tokenAmount: { amount: "500000000", decimals: 8 } } } } } }] : [] });
    }
    if (method === "getSignaturesForAddress") return row(["b", "a"].map((signature, i) => ({ signature, slot: 2 - i, blockTime: 1_770_000_000 - i * 86_400, err: null })));
    if (method === "getTransaction") {
      const first = params[0] === "a";
      const amount = (accountIndex: number, mint: string, value: number, decimals: number) => ({ accountIndex, mint, owner: WALLET, uiTokenAmount: { amount: String(value), decimals } });
      return row({
        slot: first ? 1 : 2,
        blockTime: first ? 1_769_913_600 : 1_770_000_000,
        meta: {
          err: null,
          fee: 5000,
          preBalances: [1e9],
          postBalances: [1e9 - 5000],
          preTokenBalances: [amount(1, AAPLX, first ? 0 : 2e8, 8), amount(2, USDC, first ? 2e9 : 1.6e9, 6)],
          postTokenBalances: [amount(1, AAPLX, first ? 2e8 : 5e8, 8), amount(2, USDC, first ? 1.6e9 : 0.9e9, 6)],
        },
        transaction: { signatures: [params[0]], message: { accountKeys: [{ pubkey: WALLET, signer: true, writable: true }], instructions: [] } },
      });
    }
    if (method === "getMultipleAccounts") return row({ value: params[0].map(() => null) });
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method" } };
  };
  const body = JSON.parse(String(init?.body));
  return Response.json(Array.isArray(body) ? body.map(answer) : answer(body), { headers: { "x-clearbook-rpc": "provider" } });
}

describe("demo ledgers with nothing outside answering", () => {
  beforeEach(() => start(offline));

  it("opens with snapshot prices that say so", async () => {
    const { status, body } = await api("GET", "/wallets/demo-holder/portfolio");
    expect(status).toBe(200);
    expect(body.positions.length).toBeGreaterThan(3);
    expect(body.totals.netValue).toBeGreaterThan(0);
    expect(body.pricing.mode).toBe("demo");
    expect(calls.some((path) => path === "/rpc")).toBe(false);
  });

  it("comes with one statement whose exports carry its hash", async () => {
    // Two reads at once must not generate it twice.
    const [first, second] = await Promise.all([api("GET", "/wallets/demo-trader/statements"), api("GET", "/wallets/demo-trader/statements")]);
    expect(first.body).toHaveLength(1);
    expect(second.body[0].id).toBe(first.body[0].id);
    const { id, hash } = first.body[0];
    const [csv, pdf, document] = await Promise.all(["csv", "pdf", "json"].map((format) => api("GET", `/statements/${id}/export.${format}`)));
    expect(csv.body).toContain(hash);
    expect(pdf.response.headers.get("content-type")).toBe("application/pdf");
    const { hashStatement } = await import("@workspace/ledger");
    const { id: _id, hash: _hash, proof: _proof, ownedByViewer: _owned, csvUrl: _csv, pdfUrl: _pdf, ...hashed } = document.body;
    expect(hashStatement(hashed)).toBe(hash);
  });

  it("prints every value as text", async () => {
    const { PDFFont } = await import("pdf-lib");
    const printed: string[] = [];
    const encode = PDFFont.prototype.encodeText;
    vi.spyOn(PDFFont.prototype, "encodeText").mockImplementation(function (this: InstanceType<typeof PDFFont>, value: string) {
      printed.push(value);
      return encode.call(this, value);
    });
    const { id } = (await api("GET", "/wallets/demo-trader/statements")).body[0];
    expect((await api("GET", `/statements/${id}/export.pdf`)).status).toBe(200);
    vi.restoreAllMocks();
    expect(printed.some((line) => line.includes("Scripted demo ledger"))).toBe(true);
    expect(printed.filter((line) => /object Object|undefined|NaN/.test(line))).toEqual([]);
  });

  it("records a simulated sale and clears it on reset", async () => {
    const lots = await api("GET", "/wallets/demo-trader/lots?status=open");
    const mint = lots.body[0].mint;
    const quote = await api("POST", "/wallets/demo-trader/trades/quote", { mint, quantity: 1 });
    expect(quote.body.mode).toBe("simulated");
    const sale = await api("POST", "/wallets/demo-trader/trades/simulate", { quoteId: quote.body.quoteId });
    expect(sale.body.status).toBe("simulated");
    expect((await api("GET", "/wallets/demo-trader/status")).body.simulatedTrades).toBe(1);
    const again = await api("POST", "/wallets/demo-trader/trades/simulate", { quoteId: quote.body.quoteId });
    expect(again.status).toBe(400);
    expect((await api("POST", "/wallets/demo-trader/reset")).body.simulatedTrades).toBe(0);
    expect((await api("GET", "/wallets/demo-trader/activity")).body.items.some((e: { source: string }) => e.source === "simulated")).toBe(false);
  });

  it("records a simulated proof and keeps it", async () => {
    const { id } = (await api("GET", "/wallets/demo-holder/statements")).body[0];
    expect((await api("GET", `/statements/${id}/notarization`)).body.mode).toBe("simulated");
    expect((await api("POST", `/statements/${id}/notarization`, { simulate: true })).body.status).toBe("simulated");
    expect((await api("GET", `/statements/${id}`)).body.proof.status).toBe("simulated");
  });
});

describe("live wallets", () => {
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      const { body } = await api("GET", `/wallets/${WALLET}/status`);
      if (body.state !== "indexing") return body;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("indexing did not finish");
  };

  it("rebuilds lots from the chain through the gateway", async () => {
    await start(chain);
    expect((await api("GET", `/wallets/${WALLET}/status`)).body.state).toBe("indexing");
    const status = await settled();
    expect(status).toMatchObject({ state: "ready", eventsIndexed: 2, signaturesScanned: 2 });
    const { body } = await api("GET", `/wallets/${WALLET}/portfolio`);
    expect(body.positions).toHaveLength(1);
    expect(body.totals).toMatchObject({ netValue: 1250, costBasis: 1100, unrealizedPnl: 150 });
  });

  it("says so when the chain cannot be read", async () => {
    await start(offline);
    await api("GET", `/wallets/${WALLET}/status`);
    const status = await settled();
    expect(status.state).toBe("error");
    expect(status.message).not.toBe("");
  });

  it("refuses a simulated proof for a real account", async () => {
    await start(chain);
    await api("POST", `/wallets/${WALLET}/index`);
    await settled();
    const statement = await api("POST", `/wallets/${WALLET}/statements`, { periodStart: "2026-01-01", periodEnd: "2026-03-31" });
    expect(statement.status).toBe(201);
    expect((await api("POST", `/statements/${statement.body.id}/notarization`, { simulate: true })).status).toBe(400);
  });
});

describe("requests that cannot be answered", () => {
  beforeEach(() => start(offline));

  it.each([
    ["GET", "/nope", 404],
    ["GET", "/wallets/not-an-address/status", 400],
    ["GET", "/statements/stmt_missing", 404],
    ["GET", "/wallets/demo-holder/tax-lots/export.csv", 400],
  ])("%s %s returns %i with a message", async (method, path, expected) => {
    const { status, body } = await api(method, path);
    expect(status).toBe(expected);
    expect(body.message).toBeTruthy();
  });
});
