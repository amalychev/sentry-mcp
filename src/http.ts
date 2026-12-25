import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ConfigError, normalizeBaseUrl, resolveConfig, type Config, type RawConfig } from "./config.js";
import { SentryClient, SentryError } from "./sentry-client.js";
import { header, publicOrigin, readRaw, sendJson } from "./http-util.js";
import { isPrivateHost } from "./net-guard.js";
import { OAuthServer, oauthOptionsFromEnv, type OAuthOptions } from "./oauth.js";
import { isOwnToken, type SentryCredentials } from "./oauth-store.js";
import { buildServer } from "./server.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Someone is watching the sign-in page load, so give up sooner than a tool call would. */
const SIGN_IN_TIMEOUT_MS = 20_000;

/**
 * Files served next to the landing page: icons, the web manifest and the social
 * preview image. Everything is small, immutable and referenced by the page head,
 * so each entry carries its own content type and cache lifetime.
 */
const STATIC_ASSETS: Record<string, { file: string; type: string; maxAge: number }> = {
  "/favicon.ico": { file: "favicon.ico", type: "image/x-icon", maxAge: 604800 },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml", maxAge: 604800 },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png", maxAge: 604800 },
  "/icon-192.png": { file: "icon-192.png", type: "image/png", maxAge: 604800 },
  "/icon-512.png": { file: "icon-512.png", type: "image/png", maxAge: 604800 },
  "/og-image.png": { file: "og-image.png", type: "image/png", maxAge: 604800 },
  "/site.webmanifest": { file: "site.webmanifest", type: "application/manifest+json", maxAge: 86400 },
};

export interface HttpOptions {
  port: number;
  host: string;
  /** Absolute path of the landing page served at `/`. */
  landingPath: string;
  /** Directory holding the static assets referenced by the landing page. */
  assetsPath: string;
  /** When set, only these Sentry hosts may be targeted. */
  allowedInstances: string[];
  /** Fallbacks used when a request omits the corresponding header. */
  defaults: RawConfig;
  /** Sign-in for clients that cannot send headers. Off unless an encryption key is set. */
  oauth?: OAuthOptions;
}

export function httpOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): HttpOptions {
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? "0.0.0.0",
    landingPath: env.LANDING_PATH ?? resolve(here, "..", "landing.html"),
    assetsPath: env.ASSETS_PATH ?? resolve(here, "..", "assets"),
    allowedInstances: (env.SENTRY_ALLOWED_INSTANCES ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
    defaults: {
      url: env.SENTRY_URL,
      token: env.SENTRY_TOKEN ?? env.SENTRY_AUTH_TOKEN,
      org: env.SENTRY_ORG,
      readOnly: env.SENTRY_READ_ONLY,
      timeoutMs: env.SENTRY_TIMEOUT_MS,
      rejectUnauthorized: env.SENTRY_TLS_REJECT_UNAUTHORIZED,
    },
    oauth: oauthOptionsFromEnv(env),
  };
}

/**
 * A blank header counts as absent, so a configuration template shipped with
 * empty strings falls back to the deployment defaults instead of overriding
 * them with nothing.
 */
function configHeader(req: IncomingMessage, name: string): string | undefined {
  return header(req, name)?.trim() || undefined;
}

const isOn = (value: string | undefined) => value?.trim().toLowerCase() === "true";

/** Bearer tokens are accepted as an alternative to the X-Sentry-Token header. */
function bearerToken(req: IncomingMessage): string | undefined {
  const auth = header(req, "authorization");
  const match = auth && /^Bearer\s+(.+)$/i.exec(auth);
  return match ? match[1].trim() : undefined;
}

/**
 * Builds a per-request config from headers, falling back to deployment defaults.
 * The TLS setting is deliberately not header-controlled: it is process-wide.
 */
export function configFromRequest(req: IncomingMessage, options: HttpOptions): Config {
  const { defaults } = options;
  const config = resolveConfig({
    url: configHeader(req, "x-sentry-url") ?? defaults.url,
    token: configHeader(req, "x-sentry-token") ?? bearerToken(req) ?? defaults.token,
    org: configHeader(req, "x-sentry-org") ?? defaults.org,
    // Either side can narrow access, neither can widen what the other set.
    readOnly: String([configHeader(req, "x-sentry-read-only"), defaults.readOnly].some(isOn)),
    rejectUnauthorized: defaults.rejectUnauthorized,
    timeoutMs: defaults.timeoutMs,
  });

  return guarded(config, options);
}

/**
 * The same config from what the sign-in page stored. The instance always comes
 * from there, never from a header: the stored token must not be sent elsewhere.
 * The other headers may only narrow access further.
 */
export function configFromCredentials(
  credentials: SentryCredentials,
  options: HttpOptions,
  req?: IncomingMessage,
): Config {
  const { defaults } = options;
  const fromHeader = (name: string) => req && configHeader(req, name);
  const config = resolveConfig({
    url: credentials.url,
    token: credentials.token,
    org: fromHeader("x-sentry-org") ?? defaults.org,
    readOnly: String(credentials.readOnly || [defaults.readOnly, fromHeader("x-sentry-read-only")].some(isOn)),
    rejectUnauthorized: defaults.rejectUnauthorized,
    timeoutMs: defaults.timeoutMs,
  });

  return guarded(config, options);
}

/** Bearer token issued by the sign-in page, unless the request brings a Sentry token in its header. */
function oauthToken(req: IncomingMessage): string | undefined {
  if (configHeader(req, "x-sentry-token")) return undefined;
  const token = bearerToken(req);
  return token && isOwnToken(token) ? token : undefined;
}

/**
 * Proves the address and token from the sign-in page. Whatever the address
 * answers is described, never quoted: anyone can open that page, and it must
 * not become a way to read other sites through this server.
 */
async function verifyLogin(credentials: SentryCredentials, options: HttpOptions): Promise<void> {
  const config = configFromCredentials(credentials, options);
  const { host } = new URL(config.baseUrl);
  const client = new SentryClient({ ...config, timeoutMs: Math.min(config.timeoutMs, SIGN_IN_TIMEOUT_MS) });
  const { response, text } = await client
    // The API root answers any token with its scopes, whatever kind it is.
    .fetchRaw(client.apiUrl("/"), { follow: false })
    .catch((error: unknown) => {
      if (!(error instanceof SentryError)) throw error;
      throw new ConfigError(`Could not reach ${host}. Check the address, and that it is open to the internet.`);
    });

  const { status } = response;
  if (status >= 300 && status < 400) {
    throw new ConfigError(`${host} redirects elsewhere. Enter the address the browser ends up on, with https://.`);
  }
  if (status === 401 || status === 403) {
    throw new ConfigError(`${host} did not accept this token. It may be mistyped, expired or from another instance.`);
  }
  let index: { version?: unknown; auth?: { scopes?: unknown } | null } | null = null;
  try {
    index = JSON.parse(text);
  } catch {
    // Not a Sentry; reported below.
  }
  if (!response.ok || index?.version !== "0") {
    throw new ConfigError(`${host} did not answer like a Sentry instance (HTTP ${status}). Check the address.`);
  }
  const scopes = index.auth?.scopes;
  if (!Array.isArray(scopes)) throw new ConfigError(`${host} did not accept this token.`);
  if (!scopes.some((scope) => /^event:(read|write|admin)$/.test(String(scope)))) {
    throw new ConfigError("This token cannot read issues. Create one with org:read, project:read and event:read.");
  }
}

/** Applies the deployment's rules on where callers may connect. */
function guarded(config: Config, options: HttpOptions): Config {
  const host = new URL(config.baseUrl).hostname.toLowerCase().replace(/\.$/, "");

  if (options.allowedInstances.length > 0) {
    const allowed = options.allowedInstances.some((entry) => host === new URL(normalizeBaseUrl(entry)).hostname);
    if (!allowed) throw new ConfigError(`This deployment does not serve ${host}.`);
    // Named by the operator, so it may well be internal.
    return config;
  }

  // Without an explicit allowlist, keep the public endpoint away from internal networks.
  if (isPrivateHost(host)) {
    throw new ConfigError(
      `Refusing to connect to the private address ${host}. ` +
        "Run the server locally over stdio to reach an instance on a private network.",
    );
  }
  return { ...config, publicOnly: true };
}

/** Date of the last landing page change, for <lastmod> in the sitemap. */
async function landingModified(landingPath: string): Promise<string> {
  try {
    const { mtime } = await stat(landingPath);
    return mtime.toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRaw(req, MAX_BODY_BYTES);
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendText(
  req: IncomingMessage,
  res: ServerResponse,
  type: string,
  body: string | Buffer,
  maxAge: number,
): void {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": payload.byteLength,
    "Cache-Control": `public, max-age=${maxAge}`,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(req.method === "HEAD" ? undefined : payload);
}

/** JSON-RPC shaped error so MCP clients surface the reason instead of "connection failed". */
function sendRpcError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, {
    jsonrpc: "2.0",
    error: { code: status === 401 ? -32001 : -32000, message },
    id: null,
  });
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", header(req, "origin") ?? "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version, " +
      "X-Sentry-Url, X-Sentry-Token, X-Sentry-Org, X-Sentry-Read-Only",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
  res.setHeader("Access-Control-Max-Age", "86400");
}

/**
 * Starts the hosted endpoint: the landing page on `/` and a stateless MCP
 * endpoint on `/mcp`, where every request carries its own Sentry credentials
 * or a token from the OAuth sign-in that stands for them.
 */
export function startHttpServer(
  options: HttpOptions,
  log: (message: string) => void,
): ReturnType<typeof createServer> {
  const oauth =
    options.oauth && new OAuthServer(options.oauth, (credentials) => verifyLogin(credentials, options), log);

  const server = createServer((req, res) => {
    void handle(req, res, options, oauth, log).catch((error: unknown) => {
      log(`unhandled: ${(error as Error).message}`);
      if (!res.headersSent) sendRpcError(res, 500, "Internal server error");
    });
  });

  server.listen(options.port, options.host, () => {
    log(`listening on http://${options.host}:${options.port} (landing on /, MCP on /mcp)`);
  });
  return server;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: HttpOptions,
  oauth: OAuthServer | undefined,
  log: (message: string) => void,
): Promise<void> {
  applyCors(req, res);
  const url = new URL(req.url ?? "/", `http://${header(req, "host") ?? "localhost"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  if (oauth && (await oauth.handle(req, res, url))) return;

  if (url.pathname === "/health") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    const asset = STATIC_ASSETS[url.pathname];
    if (asset) {
      try {
        const body = await readFile(resolve(options.assetsPath, asset.file));
        sendText(req, res, asset.type, body, asset.maxAge);
      } catch {
        sendJson(res, 404, { error: `Asset ${asset.file} not found` });
      }
      return;
    }

    if (url.pathname === "/robots.txt") {
      const origin = publicOrigin(req);
      // The MCP endpoint holds nothing for a crawler, and /health would only
      // add a duplicate JSON page to the index.
      sendText(
        req,
        res,
        "text/plain; charset=utf-8",
        [
          "User-agent: *",
          "Disallow: /mcp",
          "Disallow: /oauth/",
          "Disallow: /health",
          "",
          `Sitemap: ${origin}/sitemap.xml`,
          "",
        ].join("\n"),
        86400,
      );
      return;
    }

    if (url.pathname === "/sitemap.xml") {
      const origin = publicOrigin(req);
      sendText(
        req,
        res,
        "application/xml; charset=utf-8",
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
          `  <url>\n    <loc>${origin}/</loc>\n` +
          `    <lastmod>${await landingModified(options.landingPath)}</lastmod>\n` +
          "    <changefreq>weekly</changefreq>\n    <priority>1.0</priority>\n  </url>\n" +
          "</urlset>\n",
        3600,
      );
      return;
    }
  }

  // One canonical address for the page, so crawlers never see it twice.
  if (url.pathname === "/index.html") {
    res.writeHead(301, { Location: "/" }).end();
    return;
  }

  if (url.pathname === "/") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendRpcError(res, 405, "Method not allowed");
      return;
    }
    try {
      const page = await readFile(options.landingPath);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": page.byteLength,
        // Short and revalidated: the page is small, and a stale copy behind a CDN
        // hides a redeploy for as long as it lives.
        "Cache-Control": "public, max-age=60, must-revalidate",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
      });
      res.end(req.method === "HEAD" ? undefined : page);
    } catch {
      sendJson(res, 404, { error: "Landing page not found" });
    }
    return;
  }

  if (url.pathname !== "/mcp") {
    sendJson(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
    return;
  }

  // Stateless transport: no session to resume, so only POST carries meaning.
  if (req.method !== "POST") {
    sendRpcError(res, 405, "Method not allowed. This endpoint is stateless; use POST.");
    return;
  }

  const unauthorized = (message: string, invalidToken = false) => {
    if (oauth) res.setHeader("WWW-Authenticate", oauth.challenge(req, invalidToken));
    sendRpcError(res, 401, message);
  };

  const token = oauth && oauthToken(req);
  const credentials = token ? await oauth.credentialsFor(token) : undefined;
  if (token && !credentials) {
    unauthorized("The access token is invalid or has expired. Sign in again.", true);
    return;
  }

  let config: Config;
  try {
    config = credentials ? configFromCredentials(credentials, options, req) : configFromRequest(req, options);
  } catch (error) {
    const message =
      error instanceof ConfigError
        ? error.message
        : `Invalid configuration: ${(error as Error).message}`;
    if (error instanceof ConfigError) unauthorized(message);
    else sendRpcError(res, 400, message);
    return;
  }

  let body: unknown;
  try {
    body = await readBody(req);
  } catch (error) {
    sendRpcError(res, 400, `Invalid request body: ${(error as Error).message}`);
    return;
  }

  const { server: mcpServer } = buildServer(config);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // Plain JSON replies rather than SSE: every tool here is a single request/response,
    // and buffering proxies in front of the deployment cannot break them.
    enableJsonResponse: true,
  });

  res.on("close", () => {
    void transport.close();
    void mcpServer.close();
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    log(`request failed: ${(error as Error).message}`);
    if (!res.headersSent) sendRpcError(res, 502, (error as Error).message);
  }
}
