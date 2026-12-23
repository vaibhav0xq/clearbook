import { settings } from "./settings";
import { ask, json, type Answer } from "./upstream";

/**
 * Pyth Pro prices for the feeds the plan covers. Pyth answers a request that names one feed
 * outside the plan with 403 "Not entitled: feed <id>" for the whole batch, so refused feeds are
 * remembered and left out of later requests.
 */

interface LazerResponse {
  parsed?: { timestampUs?: string | number; priceFeeds?: Array<{ priceFeedId: number; price?: string | number | null; exponent?: number | null }> };
}

interface Price {
  id: number;
  price: number;
  exponent: number | null;
  publishTime: string;
}

type Outcome = { kind: "ok"; prices: Price[] } | { kind: "denied"; feed: number } | { kind: "rejected" } | { kind: "failed" };

const DENIED_TTL_MS = 6 * 60 * 60_000;
/** How long Pyth is left alone after it refused the key or a rate. */
const REST_MS = 10 * 60_000;
const MAX_FEEDS = 100;

const denied = new Map<number, number>();
const covered = new Set<number>();
let restUntil = 0;
let lastFailure: "rejected" | "unavailable" = "unavailable";

async function latest(feedIds: number[]): Promise<Outcome> {
  const res = await ask(
    `${settings.pythUrl}/v1/latest_price`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${settings.pythKey}` },
      body: JSON.stringify({ priceFeedIds: feedIds, properties: ["price", "exponent"], formats: [], channel: "fixed_rate@200ms" }),
    },
    5_000,
  );
  if (!res) return { kind: "failed" };
  const refused = res.status === 403 ? /Not entitled: feed (\d+)/.exec(res.body) : null;
  if (refused) return { kind: "denied", feed: Number(refused[1]) };
  if (res.status === 401 || res.status === 403) return { kind: "rejected" };
  if (res.status !== 200) return { kind: "failed" };
  let body: LazerResponse;
  try {
    body = JSON.parse(res.body) as LazerResponse;
  } catch {
    return { kind: "failed" };
  }
  const publishTime = (body.parsed?.timestampUs ? new Date(Number(body.parsed.timestampUs) / 1000) : new Date()).toISOString();
  const prices: Price[] = [];
  for (const feed of body.parsed?.priceFeeds ?? []) {
    covered.add(feed.priceFeedId);
    if (feed.price != null) prices.push({ id: feed.priceFeedId, price: Number(feed.price), exponent: feed.exponent ?? null, publishTime });
  }
  return { kind: "ok", prices };
}

function respond(status: "live" | "rejected" | "unavailable", prices: Price[]): Answer {
  const now = Date.now();
  const deniedFeeds = [...denied.values()].filter((until) => until > now).length;
  return json(200, { status, prices, coveredFeeds: covered.size, deniedFeeds });
}

export async function readPyth(payload: unknown): Promise<Answer> {
  const ids = (payload as { feedIds?: unknown } | null)?.feedIds;
  if (!Array.isArray(ids) || ids.length > MAX_FEEDS || !ids.every((id) => Number.isInteger(id))) return json(400, { code: "bad_request", message: "feedIds must be a list of feed ids." });
  if (!settings.pythKey || Date.now() < restUntil) return respond(lastFailure, []);
  const prices: Price[] = [];
  let pending = [...new Set(ids as number[])];
  const allowed = () => pending.filter((id) => (denied.get(id) ?? 0) <= Date.now());
  const note = (outcome: Outcome): boolean => {
    if (outcome.kind === "ok") prices.push(...outcome.prices);
    else if (outcome.kind === "denied") denied.set(outcome.feed, Date.now() + DENIED_TTL_MS);
    else {
      lastFailure = outcome.kind === "rejected" ? "rejected" : "unavailable";
      restUntil = Date.now() + REST_MS;
      return false;
    }
    return true;
  };
  pending = allowed();
  if (pending.length === 0) return respond("live", []);
  const first = await latest(pending);
  if (!note(first)) return respond(lastFailure, []);
  if (first.kind === "denied") {
    // Ask for the rest one feed at a time so every refusal is learned at once. The next request batches the covered feeds again.
    pending = allowed();
    for (let i = 0; i < pending.length; i += 6) {
      const outcomes = await Promise.all(pending.slice(i, i + 6).map((id) => latest([id])));
      if (!outcomes.map(note).every(Boolean)) return respond(prices.length > 0 ? "live" : lastFailure, prices);
    }
  }
  return respond("live", prices);
}
