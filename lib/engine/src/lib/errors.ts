import { ZodError } from "zod";
import { logger } from "./logger";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Name of the source behind a gateway path, for messages a visitor reads. */
export function sourceName(url: string): string {
  if (url.includes("/jupiter/")) return "Jupiter";
  if (url.includes("/prestocks")) return "PreStocks";
  if (url.includes("/pyth")) return "Pyth";
  if (url.includes("/rpc")) return "Solana RPC";
  return "The source";
}

export class UpstreamStatusError extends Error {
  public readonly host: string;
  constructor(
    public readonly url: string,
    public readonly status: number,
    public readonly bodyText: string,
  ) {
    super(`${sourceName(url)} returned ${status}`);
    this.host = sourceName(url);
  }
}

export const badRequest = (message: string, details?: Record<string, unknown>): HttpError =>
  new HttpError(400, "bad_request", message, details);
export const notFound = (message: string, details?: Record<string, unknown>): HttpError =>
  new HttpError(404, "not_found", message, details);
export const conflict = (message: string, details?: Record<string, unknown>): HttpError =>
  new HttpError(409, "conflict", message, details);
export const upstream = (message: string, details?: Record<string, unknown>): HttpError =>
  new HttpError(502, "upstream_error", message, details);

/** The JSON answer for a failed request, in the shape the API contract defines. */
export function errorResponse(err: unknown): Response {
  const send = (status: number, code: string, message: string, details?: Record<string, unknown>) => Response.json({ code, message, details }, { status });
  if (err instanceof HttpError) return send(err.status, err.code, err.message, err.details);
  if (err instanceof UpstreamStatusError) return send(502, "upstream_error", err.message, { upstream: err.host, status: err.status });
  if (err instanceof ZodError) return send(400, "validation_error", "Request failed validation.", { issues: err.issues });
  logger.warn({ err }, "Unhandled error");
  return send(500, "internal_error", "The request could not be completed.");
}
