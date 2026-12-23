export interface Answer {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

export const json = (status: number, body: unknown, headers?: Record<string, string>): Answer => ({ status, body: JSON.stringify(body), headers });

export const problem = (status: number, code: string, message: string, headers?: Record<string, string>): Answer => json(status, { code, message }, headers);

/** One request to a source, with a time limit. Returns null when the source could not be reached. */
export async function ask(url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; body: string; retryAfter: string | null } | null> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.text(), retryAfter: res.headers.get("retry-after") };
  } catch {
    // The reason can carry the URL and with it a key, so it goes nowhere.
    return null;
  }
}
