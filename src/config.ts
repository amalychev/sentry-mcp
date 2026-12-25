/**
 * Configuration comes from the environment in stdio mode and from request headers
 * or the sign-in page in HTTP mode, so the same server works as a local process
 * and as a hosted multi-tenant endpoint against any Sentry instance.
 */
export interface Config {
  /** Instance base URL without trailing slash, e.g. https://sentry.example.com */
  baseUrl: string;
  /** API root, e.g. https://sentry.example.com/api/0 */
  apiUrl: string;
  token: string;
  /** Organization slug used when a tool omits `organization`. */
  defaultOrg?: string;
  /** Read-only mode: refuse every mutating tool. */
  readOnly: boolean;
  /** Reject self-signed certificates. Some self-hosted instances need this off. */
  rejectUnauthorized: boolean;
  timeoutMs: number;
  /**
   * Refuse to connect when the host resolves to an internal address. Set by the
   * hosted mode, where the address is picked by whoever calls.
   */
  publicOnly: boolean;
}

/** The raw values a caller supplies, before validation and normalisation. */
export interface RawConfig {
  url?: string;
  token?: string;
  org?: string;
  readOnly?: string;
  rejectUnauthorized?: string;
  timeoutMs?: string;
}

export class ConfigError extends Error {}

function isTrue(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function toNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Normalises a base URL: adds https://, drops a trailing /api/0 and slashes. */
export function normalizeBaseUrl(rawUrl: string): string {
  let baseUrl = rawUrl.trim().replace(/\/+$/, "").replace(/\/api\/\d+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) baseUrl = `https://${baseUrl}`;
  return baseUrl;
}

export function resolveConfig(raw: RawConfig): Config {
  const token = raw.token?.trim();
  if (!token) {
    throw new ConfigError(
      "No Sentry token supplied. Provide a personal or internal integration token " +
        "with the org:read, project:read and event:read scopes.",
    );
  }
  const baseUrl = normalizeBaseUrl(raw.url?.trim() || "https://sentry.io");
  if (!URL.canParse(baseUrl)) throw new ConfigError(`${baseUrl} is not a valid address.`);
  const { username, password, search, hash } = new URL(baseUrl);
  if (username || password || search || hash) {
    throw new ConfigError("Enter just the Sentry address, such as https://sentry.example.com.");
  }

  return {
    baseUrl,
    apiUrl: `${baseUrl}/api/0`,
    token,
    defaultOrg: raw.org?.trim() || undefined,
    readOnly: isTrue(raw.readOnly),
    rejectUnauthorized: raw.rejectUnauthorized?.trim().toLowerCase() !== "false",
    timeoutMs: toNumber(raw.timeoutMs, 60_000),
    publicOnly: false,
  };
}

/** Configuration for stdio mode, read from the process environment. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return resolveConfig({
    url: env.SENTRY_URL,
    token: env.SENTRY_TOKEN ?? env.SENTRY_AUTH_TOKEN,
    org: env.SENTRY_ORG,
    readOnly: env.SENTRY_READ_ONLY,
    rejectUnauthorized: env.SENTRY_TLS_REJECT_UNAUTHORIZED,
    timeoutMs: env.SENTRY_TIMEOUT_MS,
  });
}
