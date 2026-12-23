import type { IncomingMessage, ServerResponse } from "node:http";
import { readPyth } from "./pyth";
import { forwardRpc, providerReady, rpcRows } from "./rpc";
import { settings } from "./settings";
import { ask, json, problem, type Answer } from "./upstream";

/**
 * The only server side code of Clearbook. It keeps no data. The ledger runs in the visitor's
 * browser and this forwards the few outside reads a browser cannot make itself, because the source
 * allows no cross origin requests or needs a key. Each route accepts only what the ledger asks for.
 */

const JUPITER = "https://lite-api.jup.ag";
const PRESTOCKS = "https://prestocks.com/api/prestocks";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_BODY_BYTES = 64 * 1024;

/** Answers shared by every visitor for a few seconds, so a busy moment does not multiply the calls. */
const SHARED = { "cache-control": "public, max-age=0, s-maxage=15, stale-while-revalidate=45" };

async function forwardRead(url: string, headers: Record<string, string> = {}, init: RequestInit = {}): Promise<Answer> {
  const res = await ask(url, { ...init, headers: { accept: "application/json", ...init.headers } }, 7_000);
  if (!res) return problem(504, "upstream_error", "The source did not answer.");
  // The source's own words help the page explain a missing route. Nothing in these requests is secret.
  if (res.status < 200 || res.status > 299) return problem(res.status === 429 ? 503 : 502, "upstream_error", res.body.slice(0, 300));
  return { status: 200, body: res.body, headers };
}

function jupiterPrice(query: URLSearchParams): Promise<Answer> | Answer {
  const ids = (query.get("ids") ?? "").split(",");
  if (ids.length > 50 || !ids.every((id) => ADDRESS.test(id))) return problem(400, "bad_request", "ids must be up to 50 mint addresses.");
  return forwardRead(`${JUPITER}/price/v3?ids=${ids.join(",")}`, SHARED);
}

function jupiterQuote(query: URLSearchParams): Promise<Answer> | Answer {
  const inputMint = query.get("inputMint") ?? "";
  const outputMint = query.get("outputMint") ?? "";
  const amount = query.get("amount") ?? "";
  const slippageBps = query.get("slippageBps") ?? "";
  if (!ADDRESS.test(inputMint) || !ADDRESS.test(outputMint) || !/^\d{1,20}$/.test(amount) || !/^\d{1,4}$/.test(slippageBps)) {
    return problem(400, "bad_request", "The quote request is not valid.");
  }
  return forwardRead(`${JUPITER}/swap/v1/quote?${new URLSearchParams({ inputMint, outputMint, amount, slippageBps, swapMode: "ExactIn" })}`);
}

function jupiterSwap(payload: unknown): Promise<Answer> | Answer {
  const { quoteResponse, userPublicKey } = (payload ?? {}) as { quoteResponse?: unknown; userPublicKey?: unknown };
  if (typeof quoteResponse !== "object" || quoteResponse === null || typeof userPublicKey !== "string" || !ADDRESS.test(userPublicKey)) {
    return problem(400, "bad_request", "The swap request is not valid.");
  }
  return forwardRead(
    `${JUPITER}/swap/v1/swap`,
    {},
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse, userPublicKey, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
    },
  );
}

/** Per visitor allowance. An index of a long history sends about 300 rows a minute, prices only a few. */
const WINDOW_MS = 60_000;
const ROWS_PER_WINDOW = 600;
const windows = new Map<string, { start: number; rows: number }>();

function overLimit(visitor: string, rows: number): number | null {
  const now = Date.now();
  if (windows.size > 5_000) for (const [key, w] of windows) if (now - w.start >= WINDOW_MS) windows.delete(key);
  const current = windows.get(visitor);
  const window = !current || now - current.start >= WINDOW_MS ? { start: now, rows: 0 } : current;
  window.rows += rows;
  windows.set(visitor, window);
  return window.rows > ROWS_PER_WINDOW ? Math.ceil((window.start + WINDOW_MS - now) / 1000) : null;
}

const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value)?.split(",")[0].trim();

/** Writes come only from this site's own pages. Browsers send Origin with every POST and pages cannot change it. */
function sameSite(req: IncomingMessage): boolean {
  const origin = first(req.headers.origin);
  if (!origin) return false;
  try {
    const host = new URL(origin).host;
    return host === first(req.headers["x-forwarded-host"]) || host === req.headers.host;
  } catch {
    return false;
  }
}

async function readBody(req: IncomingMessage): Promise<{ payload: unknown } | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    return { payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return null;
  }
}

async function route(req: IncomingMessage): Promise<Answer> {
  const url = new URL(req.url ?? "/", "http://gateway");
  const path = url.pathname.replace(/^\/api(?=\/)/, "");
  const visitor = first(req.headers["x-forwarded-for"]) ?? req.socket?.remoteAddress ?? "unknown";
  const busy = (rows: number): Answer | null => {
    const wait = overLimit(visitor, rows);
    return wait === null ? null : problem(429, "rate_limited", "Too many requests. Try again shortly.", { "retry-after": String(wait) });
  };

  if (req.method === "GET") {
    if (path === "/healthz") return json(200, { status: "ok" });
    if (path === "/gateway") {
      return json(200, { rpc: providerReady() ? "provider" : "public", rpcRequestsPerSecond: settings.rpcRequestsPerSecond, pyth: !!settings.pythKey });
    }
    const read = { "/jupiter/price": () => jupiterPrice(url.searchParams), "/jupiter/quote": () => jupiterQuote(url.searchParams), "/prestocks": () => forwardRead(PRESTOCKS, SHARED) }[path];
    if (read) return busy(1) ?? read();
  }
  if (req.method === "POST" && (path === "/rpc" || path === "/pyth" || path === "/jupiter/swap")) {
    if (!sameSite(req)) return problem(403, "forbidden", "This origin is not allowed.");
    const body = await readBody(req);
    if (!body) return problem(400, "bad_request", "The request body is not valid JSON or is too large.");
    if (path === "/pyth") return busy(1) ?? readPyth(body.payload);
    if (path === "/jupiter/swap") return busy(1) ?? jupiterSwap(body.payload);
    const rows = rpcRows(body.payload);
    if (rows === null) return problem(400, "bad_request", "This RPC request is not one the ledger makes.");
    return busy(rows) ?? forwardRpc(body.payload);
  }
  return problem(404, "not_found", "No such route.");
}

export async function gateway(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let answer: Answer;
  try {
    answer = await route(req);
  } catch (err) {
    console.error("Gateway request failed", err instanceof Error ? err.name : "unknown");
    answer = problem(500, "internal_error", "The request could not be completed.");
  }
  res.writeHead(answer.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...answer.headers });
  res.end(answer.body);
}
