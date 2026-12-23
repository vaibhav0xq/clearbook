import { createServer } from "node:http";
import { configureEngine, handleApiRequest } from "@workspace/engine";
import { gateway } from "../src/gateway";

/**
 * Runs the ledger API as a local HTTP server, for `audit/`, `verifier/` and curl. The web app does
 * not need it, since it answers the same routes inside the page. Records last as long as the process.
 */
const port = Number(process.env.PORT ?? 8080);
const origin = `http://127.0.0.1:${port}`;
const GATEWAY_ROUTES = /^\/api\/(healthz|gateway|rpc|pyth|prestocks|jupiter\/)/;

configureEngine({ gatewayBase: `${origin}/api` });

// The gateway accepts writes only from its own site, so the engine names itself as that.
const plainFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (!String(input).startsWith(origin)) return plainFetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set("origin", origin);
  return plainFetch(input, { ...init, headers });
};

createServer(async (req, res) => {
  if (GATEWAY_ROUTES.test(req.url ?? "")) return gateway(req, res);
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const answer = await handleApiRequest(new Request(new URL(req.url ?? "/", origin), { method: req.method, body: chunks.length ? Buffer.concat(chunks) : undefined }));
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
}).listen(port, "127.0.0.1", () => console.log(`Clearbook API on ${origin}/api`));
