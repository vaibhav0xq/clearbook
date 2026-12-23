import { settings } from "./settings";
import { ask, problem, type Answer } from "./upstream";

/** Reads the ledger needs. Anything else is refused, so the provider key cannot be spent on other work. */
const METHODS = new Set([
  "getLatestBlockhash",
  "getMultipleAccounts",
  "getSignaturesForAddress",
  "getTokenAccountsByOwner",
  "getTransaction",
]);
/** Largest batch the engine sends. */
const MAX_ROWS = 20;

/** How long a provider that refused a request is left alone before it is tried again. */
const PROVIDER_REST_MS = 10 * 60_000;
let providerRestUntil = 0;

export const providerReady = (): boolean => !!settings.providerRpc && Date.now() >= providerRestUntil;

/** A provider is out when it rejects the key or says the plan is used up. A plain 429 is only its pace. */
function providerIsOut(status: number, body: string): boolean {
  if (status === 401 || status === 402 || status === 403) return true;
  return status === 429 && /max usage|quota|credit|exceeded.*(month|plan)/i.test(body);
}

/** The rows of a request, or null when it holds anything but allowed reads. */
export function rpcRows(payload: unknown): number | null {
  const rows = Array.isArray(payload) ? payload : [payload];
  if (rows.length === 0 || rows.length > MAX_ROWS) return null;
  const allowed = rows.every((row) => typeof row === "object" && row !== null && METHODS.has((row as { method?: string }).method ?? ""));
  return allowed ? rows.length : null;
}

export async function forwardRpc(payload: unknown): Promise<Answer> {
  const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) };
  const provider = settings.providerRpc;
  if (provider && providerReady()) {
    const res = await ask(provider, init, 15_000);
    if (res && !providerIsOut(res.status, res.body)) return answer(res, "provider");
    providerRestUntil = Date.now() + PROVIDER_REST_MS;
    console.warn(`RPC provider ${res ? `returned ${res.status}` : "did not answer"}. Using the public endpoint.`);
  }
  const res = await ask(settings.publicRpc, init, 15_000);
  return res ? answer(res, "public") : problem(504, "upstream_error", "The Solana RPC did not answer.", { "x-clearbook-rpc": "public" });
}

function answer(res: { status: number; body: string; retryAfter: string | null }, source: "provider" | "public"): Answer {
  return { status: res.status, body: res.body, headers: { "x-clearbook-rpc": source, ...(res.retryAfter ? { "retry-after": res.retryAfter } : {}) } };
}
