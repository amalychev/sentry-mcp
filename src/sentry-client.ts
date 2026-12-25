import { fetch, type Response } from "undici";
import type { Config } from "./config.js";
import { isPrivateHost, plainAgent, publicAgent } from "./net-guard.js";

export class SentryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
  ) {
    super(message);
    this.name = "SentryError";
  }
}

const MAX_REDIRECTS = 5;
/** Enough for any event; protects the shared process from an endless answer. */
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

export type QueryValue = string | number | boolean | undefined | (string | number)[];
export type Query = Record<string, QueryValue>;

export interface Reply<T> {
  status: number;
  data: T;
  /** Cursor of the next page, absent on the last one. */
  nextCursor?: string;
}

/**
 * One path segment. Encoding leaves dots alone, and `..` would climb out of the
 * endpoint a tool meant to call.
 */
export function segment(value: string | number): string {
  const text = String(value).trim();
  if (!text || text === "." || text === "..") throw new Error(`\`${text}\` is not a valid identifier.`);
  return encodeURIComponent(text);
}

/** Sentry paginates with `Link: <…>; rel="next"; results="true"; cursor="…"`. */
export function nextCursor(link: string | null): string | undefined {
  for (const part of (link ?? "").split(/,\s*(?=<)/)) {
    if (/rel="next"/.test(part) && /results="true"/.test(part)) return /cursor="([^"]+)"/.exec(part)?.[1];
  }
  return undefined;
}

export class SentryClient {
  private onlyOrg?: Promise<string>;

  constructor(readonly config: Config) {}

  /**
   * Whether a URL belongs to the configured instance, the only place the token
   * may go. An instance configured as http:// may answer over https:// too.
   */
  isInstanceUrl(url: string): boolean {
    if (!URL.canParse(url)) return false;
    const base = new URL(this.config.baseUrl);
    const target = new URL(url);
    if (target.username || target.password) return false;
    const upgraded =
      base.protocol === "http:" &&
      target.protocol === "https:" &&
      base.hostname === target.hostname &&
      !base.port &&
      !target.port;
    if (target.origin !== base.origin && !upgraded) return false;
    // An instance under a path (https://example.com/sentry) shares its host with others.
    const root = base.pathname.replace(/\/+$/, "");
    return target.pathname === root || target.pathname.startsWith(`${root}/`);
  }

  /** Absolute URL for an API path such as `/organizations/`; never leaves /api/0/. */
  apiUrl(path: string, query: Query = {}): string {
    const url = new URL(`${this.config.apiUrl}/${path.replace(/^\/+/, "")}`);
    const root = `${new URL(this.config.apiUrl).pathname}/`;
    if (!this.isInstanceUrl(url.href) || !url.pathname.startsWith(root)) {
      throw new Error(`\`${path}\` is not a path inside /api/0/.`);
    }
    // Django routes end with a slash, and a write to an address without one fails.
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === "") continue;
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
    }
    return url.href;
  }

  /**
   * Authenticated request. Redirects are followed by hand and only within the
   * instance, so neither the token nor a request body can end up elsewhere.
   */
  async fetchRaw(url: string, init: { method?: string; body?: unknown; follow?: boolean } = {}): Promise<{
    response: Response;
    text: string;
  }> {
    const { method = "GET", body, follow = true } = init;
    const signal = AbortSignal.timeout(this.config.timeoutMs);
    let target = url;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!this.isInstanceUrl(target)) {
          throw new SentryError(
            `Refused: ${new URL(target).host} is not ${this.config.baseUrl}, and the Sentry token is only ever sent there.`,
            400,
            url,
          );
        }
        if (this.config.publicOnly && isPrivateHost(new URL(target).hostname)) {
          throw new SentryError("Refused: the instance is on a private address.", 400, url);
        }
        const response = await fetch(target, {
          method,
          redirect: "manual",
          signal,
          dispatcher: this.config.publicOnly ? publicAgent : plainAgent,
          headers: {
            Accept: "application/json",
            "User-Agent": "sentry-mcp",
            Authorization: `Bearer ${this.config.token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const location = response.headers.get("location");
        if (!follow || !location || response.status < 300 || response.status >= 400) {
          return { response, text: await this.readText(response, url) };
        }
        void response.body?.cancel();
        if (method !== "GET") {
          throw new SentryError(`Refused: ${method} was redirected. Check the instance address.`, 400, url);
        }
        target = new URL(location, target).href;
      }
      throw new SentryError("Too many redirects", 508, url);
    } catch (error) {
      if (error instanceof SentryError) throw error;
      if ((error as Error).name === "TimeoutError") {
        throw new SentryError(`Request timed out after ${this.config.timeoutMs}ms`, 408, url);
      }
      const cause = (error as { cause?: Error }).cause?.message;
      throw new SentryError(`Network error: ${cause || (error as Error).message}`, 0, url);
    }
  }

  private async readText(response: Response, url: string): Promise<string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += (chunk as Uint8Array).byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new SentryError("The answer is too large; narrow the request.", 413, url);
      chunks.push(chunk as Uint8Array);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async request<T = unknown>(method: string, path: string, query?: Query, body?: unknown): Promise<Reply<T>> {
    const url = this.apiUrl(path, query);
    const { response, text } = await this.fetchRaw(url, { method, body });
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : { ok: response.ok };
    } catch {
      // Not JSON: an error page of a proxy, or a plain text answer.
    }
    if (!response.ok) throw this.toError(response, data, url);
    return { status: response.status, data: data as T, nextCursor: nextCursor(response.headers.get("link")) };
  }

  private toError(response: Response, data: unknown, url: string): SentryError {
    const detail = (typeof data === "string" ? data : JSON.stringify(data)).slice(0, 800);
    const hint: Record<number, string> = {
      401: " (the token is invalid, expired or from another instance)",
      403: " (the token lacks the required scope, or its owner has no access)",
      404: " (wrong organization, project or id, or the token cannot see it)",
      429: " (rate limited by Sentry, retry later)",
    };
    return new SentryError(`Sentry API ${response.status}${hint[response.status] ?? ""}: ${detail}`, response.status, url);
  }

  async get<T = unknown>(path: string, query?: Query): Promise<T> {
    return (await this.request<T>("GET", path, query)).data;
  }

  /** Encoded organization slug: the argument, the default, or the only one there is. */
  async org(slug?: string): Promise<string> {
    const chosen = slug?.trim() || this.config.defaultOrg;
    if (chosen) return segment(chosen);
    this.onlyOrg ??= this.get<{ slug: string }[]>("/organizations/").then((orgs) => {
      if (orgs.length === 1) return segment(orgs[0].slug);
      throw new Error(
        orgs.length
          ? `Several organizations are available, pass \`organization\`: ${orgs.map((org) => org.slug).join(", ")}`
          : "This token sees no organization.",
      );
    });
    return this.onlyOrg;
  }

  /**
   * Numeric project ids for the `project` filter. Slugs are resolved here, so a
   * mistyped one is an error rather than a filter Sentry quietly ignores.
   */
  async projectIds(org: string, projects: string[] | undefined): Promise<string[] | undefined> {
    if (!projects?.length) return undefined;
    return Promise.all(
      projects.map(async (project) =>
        /^\d+$/.test(project)
          ? project
          : String((await this.get<{ id: string }>(`/projects/${org}/${segment(project)}/`)).id),
      ),
    );
  }
}
