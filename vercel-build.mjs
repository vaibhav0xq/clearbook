// Produces the Vercel build output for the whole app: the web app as static files and the gateway
// as one small function under /api. Vercel runs this through vercel.json and picks
// up .vercel/output on its own. Run it locally to inspect the result.
import { execSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(root, ".vercel", "output");
const functionDir = path.join(out, "functions", "api.func");

function run(command, env = {}) {
  execSync(command, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
}

rmSync(out, { recursive: true, force: true });
mkdirSync(functionDir, { recursive: true });
run("pnpm --filter @workspace/clearbook run build", { BASE_PATH: "/", PORT: "5173" });
run("pnpm --filter @workspace/gateway run build", { GATEWAY_OUT_DIR: functionDir });

cpSync(path.join(root, "artifacts", "clearbook", "dist", "public"), path.join(out, "static"), { recursive: true });

// Every request forwards one read, with a provider and a public attempt of 15 seconds each at most.
writeFileSync(
  path.join(functionDir, ".vc-config.json"),
  JSON.stringify(
    {
      runtime: "nodejs22.x",
      handler: "handler.mjs",
      launcherType: "Nodejs",
      shouldAddHelpers: false,
      supportsResponseStreaming: true,
      maxDuration: 40,
    },
    null,
    2,
  ),
);

writeFileSync(
  path.join(out, "config.json"),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { src: "^/assets/(.*)$", headers: { "cache-control": "public, max-age=31536000, immutable" }, continue: true },
        { src: "^/api(?:/.*)?$", dest: "/api" },
        { handle: "filesystem" },
        { src: "^/.*$", dest: "/index.html" },
      ],
    },
    null,
    2,
  ),
);

console.log(`wrote ${path.relative(root, out)}`);
