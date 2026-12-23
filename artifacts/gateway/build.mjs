import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));

// One file with no dependencies. GATEWAY_OUT_DIR lets the deployment build write into its function directory.
await build({
  entryPoints: [path.join(root, "src", "handler.ts")],
  outfile: path.join(process.env.GATEWAY_OUT_DIR ?? path.join(root, "dist"), "handler.mjs"),
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  logLevel: "info",
});
