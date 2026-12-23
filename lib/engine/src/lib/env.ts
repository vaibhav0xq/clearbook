/**
 * Runtime settings of the engine. It runs in the visitor's browser, so nothing here is secret. The
 * few facts that depend on the deployment come from the gateway's status answer.
 */

export interface GatewayStatus {
  /** "provider" when the deployment has its own Solana RPC, "public" when it uses the shared endpoint. */
  rpc: "provider" | "public";
  /** Rows per second the provider sustains. */
  rpcRequestsPerSecond: number;
  /** True when the deployment has a Pyth key. Whether Pyth answers is learned per request. */
  pyth: boolean;
}

const DEFAULT_STATUS: GatewayStatus = { rpc: "public", rpcRequestsPerSecond: 5, pyth: false };

let base = "/api";
let appUrl = "https://clearbook.bond";
let status: GatewayStatus = DEFAULT_STATUS;
let loaded: Promise<void> | null = null;

/** Where the gateway answers and which address the app is served from. Called once by the host page. */
export function configureEngine(options: { gatewayBase?: string; appUrl?: string }): void {
  if (options.gatewayBase !== undefined) base = options.gatewayBase.replace(/\/$/, "");
  if (options.appUrl !== undefined) appUrl = options.appUrl;
}

export function gatewayUrl(path: string): string {
  return `${base}${path}`;
}

/**
 * Asks the gateway once what it can do. A deployment that cannot answer is treated as one without
 * keys, which is the slowest pacing and always safe, and is asked again on the next call.
 */
export function loadGatewayStatus(): Promise<void> {
  loaded ??= (async () => {
    try {
      const res = await fetch(gatewayUrl("/gateway"), { signal: AbortSignal.timeout(6_000) });
      if (!res.ok) throw new Error(`Gateway returned ${res.status}`);
      status = { ...DEFAULT_STATUS, ...((await res.json()) as Partial<GatewayStatus>) };
    } catch {
      loaded = null;
    }
  })();
  return loaded;
}

/** The gateway names the endpoint that answered each request, so a provider that stops answering is noticed at once. */
export function noteRpcSource(source: string | null): void {
  if (source === "provider" || source === "public") status = { ...status, rpc: source };
}

export const env = {
  cluster: "mainnet-beta",
  maxSignatures: 400,
  /** Keyless RPC used to send signed transactions when the wallet cannot send them itself. */
  rpcUrlPublic: "https://api.mainnet-beta.solana.com",
  get appUrl(): string {
    return appUrl;
  },
  /** True when requests go to a provider rather than the public endpoint. */
  get rpcConfigured(): boolean {
    return status.rpc === "provider";
  },
  get rpcRequestsPerSecond(): number {
    return status.rpcRequestsPerSecond;
  },
  get pythConfigured(): boolean {
    return status.pyth;
  },
};
