import { badRequest, errorResponse, notFound } from "./lib/errors";
import { routes, type Route } from "./routes";

export { configureEngine } from "./lib/env";

const compiled = routes.map((route) => ({ route, segments: route.path.slice(1).split("/") }));

function match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
  const parts = path.replace(/^\/|\/$/g, "").split("/");
  for (const { route, segments } of compiled) {
    if (route.method !== method || segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const hit = segments.every((segment, i) => {
      if (!segment.startsWith(":")) return segment === parts[i];
      params[segment.slice(1)] = decodeURIComponent(parts[i]);
      return true;
    });
    if (hit) return { route, params };
  }
  return null;
}

/**
 * Answers one request of the Clearbook API. The web app calls it instead of a server, so the whole
 * ledger is computed and kept in the visitor's browser. Paths are read from the last `/api` segment.
 */
export async function handleApiRequest(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const path = url.pathname.slice(url.pathname.lastIndexOf("/api/") + 4);
    const found = match(request.method, path);
    if (!found) throw notFound("No such API route.", { method: request.method, path });
    let body: unknown = {};
    if (request.method === "POST") {
      const text = await request.text();
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        throw badRequest("The request body is not valid JSON.");
      }
    }
    return await found.route.handle({ params: found.params, query: Object.fromEntries(url.searchParams), body });
  } catch (err) {
    return errorResponse(err);
  }
}
