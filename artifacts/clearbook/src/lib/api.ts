import { setTransport } from "@workspace/api-client-react";

/** Absolute path of an API route under the app's base path. */
export function apiUrl(path: string): string {
  return `${import.meta.env.BASE_URL.replace(/\/$/, "")}${path}`;
}

/**
 * Answers an API request inside the page. The ledger engine is its own chunk, so the first paint
 * does not wait for it. The engine talks to the gateway on this host for prices and chain reads.
 */
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const { configureEngine, handleApiRequest } = await import("@workspace/engine");
  configureEngine({ gatewayBase: apiUrl("/api"), appUrl: window.location.origin });
  const request = input instanceof Request ? new Request(input, init) : new Request(new URL(input, window.location.origin), init);
  return handleApiRequest(request);
}

/** Sends every generated query to the engine. Called once at startup, which also starts loading it. */
export function installLocalApi(): void {
  setTransport(apiFetch);
  void import("@workspace/engine").catch(() => undefined);
}
