/** Every key is optional. Without any the gateway forwards to public endpoints only. */

const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";

function read(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export const settings = {
  publicRpc: PUBLIC_RPC,
  /** URL of the deployment's own RPC, key included. Never leaves this process. */
  get providerRpc(): string | undefined {
    const helius = read("HELIUS_API_KEY");
    return read("SOLANA_RPC_URL") ?? (helius ? `https://mainnet.helius-rpc.com/?api-key=${helius}` : undefined);
  },
  /**
   * Requests per second the provider sustains, counting every row of a batch. The Helius free plan
   * advertises 10 but in measurement sustains 5 without a 429.
   */
  get rpcRequestsPerSecond(): number {
    const value = Number(read("RPC_REQUESTS_PER_SECOND"));
    return Number.isFinite(value) && value > 0 ? value : 5;
  },
  get pythKey(): string | undefined {
    return read("PYTH_API_KEY");
  },
  get pythUrl(): string {
    return read("PYTH_LAZER_URL") ?? "https://pyth-lazer.dourolabs.app";
  },
};
