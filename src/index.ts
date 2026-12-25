#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.js";
import { httpOptionsFromEnv, startHttpServer } from "./http.js";
import { buildServer } from "./server.js";

// stdout is the MCP channel in stdio mode — everything human-readable goes to stderr.
const log = (message: string) => process.stderr.write(`[sentry-mcp] ${message}\n`);

function wantsHttp(): boolean {
  const transport = (process.env.MCP_TRANSPORT ?? "").toLowerCase();
  if (transport === "http" || transport === "streamable-http") return true;
  if (transport === "stdio") return false;
  return process.argv.includes("--http");
}

async function runStdio(): Promise<void> {
  const config = loadConfig();

  if (!config.rejectUnauthorized) {
    // Self-hosted instances behind a private CA; opt-in via SENTRY_TLS_REJECT_UNAUTHORIZED=false.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    log("TLS certificate verification disabled (SENTRY_TLS_REJECT_UNAUTHORIZED=false)");
  }

  const { server } = buildServer(config);
  await server.connect(new StdioServerTransport());
  log(
    `ready — instance ${config.baseUrl}` +
      (config.defaultOrg ? `, organization ${config.defaultOrg}` : "") +
      (config.readOnly ? ", read-only" : ""),
  );
}

function runHttp(): void {
  const options = httpOptionsFromEnv();

  if (process.env.SENTRY_TLS_REJECT_UNAUTHORIZED === "false") {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    log("TLS certificate verification disabled for the whole process");
  }

  startHttpServer(options, log);
  log(
    options.allowedInstances.length
      ? `restricted to instances: ${options.allowedInstances.join(", ")}`
      : "any public Sentry instance may be targeted; private addresses are refused",
  );
  log(
    options.oauth
      ? `OAuth sign-in enabled, Sentry tokens stored encrypted in ${options.oauth.dataDir}`
      : "OAuth sign-in disabled: OAUTH_ENCRYPTION_KEY is not set",
  );
}

async function main(): Promise<void> {
  if (wantsHttp()) {
    runHttp();
    return;
  }
  await runStdio();
}

main().catch((error: unknown) => {
  const message = error instanceof ConfigError ? error.message : (error as Error).message;
  log(`fatal: ${message}`);
  process.exit(1);
});
