import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const realFetch = globalThis.fetch;
const MINT = "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp";
const READ = { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [] };

let server: Server;
let origin: string;
let outside: (url: string, init?: RequestInit) => Response;
let calls: string[];

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("HELIUS_API_KEY", "");
  vi.stubEnv("SOLANA_RPC_URL", "");
  vi.stubEnv("PYTH_API_KEY", "");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  calls = [];
  outside = () => Response.json({ ok: true });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(String(url));
    return outside(String(url), init);
  });
  const { gateway } = await import("../src/gateway");
  server = createServer((req, res) => void gateway(req, res)).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const get = (path: string) => realFetch(`${origin}/api${path}`);
const post = (path: string, body: unknown, from: string | null = origin) =>
  realFetch(`${origin}/api${path}`, { method: "POST", body: JSON.stringify(body), headers: from ? { origin: from } : {} });

describe("what it accepts", () => {
  it("answers posts from its own pages only", async () => {
    expect((await post("/rpc", READ)).status).toBe(200);
    expect((await post("/rpc", READ, "https://elsewhere.example")).status).toBe(403);
    expect((await post("/rpc", READ, null)).status).toBe(403);
  });

  it("forwards only the reads the ledger makes", async () => {
    expect((await post("/rpc", { ...READ, method: "sendTransaction" })).status).toBe(400);
    expect((await post("/rpc", [READ, { ...READ, method: "getProgramAccounts" }])).status).toBe(400);
    expect((await post("/rpc", Array.from({ length: 21 }, () => READ))).status).toBe(400);
    expect((await get(`/jupiter/price?ids=${MINT},../../x`)).status).toBe(400);
    expect((await get("/anything")).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("limits one visitor", async () => {
    const batch = Array.from({ length: 20 }, () => READ);
    const statuses = [];
    for (let i = 0; i < 31; i++) statuses.push((await post("/rpc", batch)).status);
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

describe("a provider key that stops working", () => {
  beforeEach(() => vi.stubEnv("HELIUS_API_KEY", "private-key"));

  it("moves to the public endpoint and stops asking the provider", async () => {
    outside = (url) => (url.includes("helius") ? Response.json({ error: "max usage reached" }, { status: 429 }) : Response.json({ result: 1 }));
    expect(await (await get("/gateway")).json()).toMatchObject({ rpc: "provider" });
    const first = await post("/rpc", READ);
    expect(first.status).toBe(200);
    expect(first.headers.get("x-clearbook-rpc")).toBe("public");
    await post("/rpc", READ);
    expect(calls.filter((url) => url.includes("helius"))).toHaveLength(1);
    expect(await (await get("/gateway")).json()).toMatchObject({ rpc: "public" });
  });

  it("passes a plain rate limit through, since that is only the pace", async () => {
    outside = () => Response.json({ error: "rate limited" }, { status: 429, headers: { "retry-after": "1" } });
    const res = await post("/rpc", READ);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(res.headers.get("x-clearbook-rpc")).toBe("provider");
  });

  it("never shows the key", async () => {
    outside = () => {
      throw new Error("connect failed https://mainnet.helius-rpc.com/?api-key=private-key");
    };
    const res = await post("/rpc", READ);
    expect(res.status).toBe(504);
    expect(await res.text()).not.toContain("private-key");
  });
});

describe("Pyth", () => {
  beforeEach(() => vi.stubEnv("PYTH_API_KEY", "private-key"));

  it("learns which feeds the plan refuses", async () => {
    outside = (_url, init) => {
      const { priceFeedIds } = JSON.parse(String(init?.body)) as { priceFeedIds: number[] };
      if (priceFeedIds.includes(7)) return new Response("Not entitled: feed 7", { status: 403 });
      return Response.json({ parsed: { timestampUs: "1770000000000000", priceFeeds: priceFeedIds.map((priceFeedId) => ({ priceFeedId, price: "25000", exponent: -2 })) } });
    };
    const answer = await (await post("/pyth", { feedIds: [7, 8] })).json();
    expect(answer).toMatchObject({ status: "live", prices: [{ id: 8, price: 25000, exponent: -2 }], deniedFeeds: 1 });
    calls = [];
    await post("/pyth", { feedIds: [7, 8] });
    expect(calls).toHaveLength(1);
  });

  it("rests after a refusal instead of failing every page", async () => {
    outside = () => new Response("", { status: 429 });
    for (let i = 0; i < 3; i++) {
      const res = await post("/pyth", { feedIds: [8] });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "unavailable", prices: [] });
    }
    expect(calls).toHaveLength(1);
  });
});
