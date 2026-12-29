#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function help() {
  console.log(`swarm-dashboard ${pkg.version}

Real-time control room for Paperclip agent swarms.

Usage:
  swarm-dashboard [options]

Options:
  --port <n>              HTTP port (default 3000, or PORT)
  --demo                  Force the zero-config sandbox
  --paperclip-url <url>   Paperclip HTTP API (sets PAPERCLIP_API_URL)
  --database-url <url>    Paperclip Postgres URL (sets DATABASE_URL)
  --help, -h              Show this help
  --version, -v           Print version

With no database the sandbox starts on its own.
DASHBOARD_PASSWORD is required unless DASHBOARD_ALLOW_EMPTY_PASSWORD=1, which listens on 127.0.0.1 only.
`);
}

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const value = () => {
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      console.error("Missing value for " + arg);
      process.exit(1);
    }
    i += 1;
    return next;
  };
  if (arg === "--help" || arg === "-h") { help(); process.exit(0); }
  else if (arg === "--version" || arg === "-v") { console.log(pkg.version); process.exit(0); }
  else if (arg === "--demo") process.env.SWARM_FORCE_DEMO = "1";
  else if (arg === "--port" || arg === "-p") process.env.PORT = value();
  else if (arg.startsWith("--port=")) process.env.PORT = arg.slice("--port=".length);
  else if (arg === "--paperclip-url") process.env.PAPERCLIP_API_URL = value();
  else if (arg.startsWith("--paperclip-url=")) process.env.PAPERCLIP_API_URL = arg.slice("--paperclip-url=".length);
  else if (arg === "--database-url") process.env.DATABASE_URL = value();
  else if (arg.startsWith("--database-url=")) process.env.DATABASE_URL = arg.slice("--database-url=".length);
  else {
    console.error("Unknown option: " + arg);
    help();
    process.exit(1);
  }
}

if (process.env.SWARM_FORCE_DEMO === "1") delete process.env.DATABASE_URL;

if (!existsSync(join(root, "web", "dist", "index.html"))) {
  console.error("web/dist is missing. From a git checkout run: npm install && npm run build");
  process.exit(1);
}

await import(pathToFileURL(join(root, "server", "index.js")).href);
