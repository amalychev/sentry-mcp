import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape } from "zod";
import type { Config } from "../config.js";
import { SentryError, type Reply, type SentryClient } from "../sentry-client.js";

export interface ToolContext {
  server: McpServer;
  client: SentryClient;
  config: Config;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  [key: string]: unknown;
}

/** Sentry answers run to megabytes; past this the rest is cut with a notice. */
const MAX_TEXT = 100_000;

export function text(value: string): ToolResult {
  const cut =
    value.length > MAX_TEXT
      ? `${value.slice(0, MAX_TEXT)}\n\n[cut: ${value.length - MAX_TEXT} more characters; narrow the request]`
      : value;
  return { content: [{ type: "text", text: cut }] };
}

export function json(value: unknown): ToolResult {
  return text(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

/** One page of a list, each item reduced to what is worth reading. */
export function page<T>(reply: Reply<T[]>, summarize: (item: T) => unknown): ToolResult {
  return json({ count: reply.data.length, next_cursor: reply.nextCursor, items: reply.data.map(summarize) });
}

export function pick(source: Record<string, any>, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => source?.[key] != null).map((key) => [key, source[key]]));
}

export const orgShape = {
  organization: z
    .string()
    .optional()
    .describe("Organization slug. Optional when the token sees only one, or a default is configured"),
};

export const pagingShape = {
  limit: z.number().int().min(1).max(100).optional().describe("Items per page, max 100 (default 25)"),
  cursor: z.string().optional().describe("`next_cursor` of the previous page"),
};

export const filterShape = {
  projects: z.array(z.string()).optional().describe("Project slugs or numeric ids; all accessible projects when omitted"),
  environments: z.array(z.string()).optional().describe("Environment names, e.g. production"),
};

export const periodShape = {
  period: z
    .string()
    .regex(/^\d+[smhdw]$/)
    .optional()
    .describe("Relative time range: 24h, 7d, 2w. Ignored when `start` and `end` are given"),
  start: z.string().optional().describe("Absolute start, ISO 8601 in UTC; needs `end`"),
  end: z.string().optional().describe("Absolute end, ISO 8601 in UTC; needs `start`"),
};

export function timeRange(args: { period?: string; start?: string; end?: string }, fallback: string) {
  if (args.start && args.end) return { start: args.start, end: args.end };
  if (args.start || args.end) throw new Error("`start` and `end` go together.");
  return { statsPeriod: args.period ?? fallback };
}

interface DefineOptions {
  title: string;
  description: string;
  /** Anything not marked read-only is blocked in read-only mode. */
  readOnly?: boolean;
  destructive?: boolean;
}

/** Registers a tool with uniform error handling and the read-only guard. */
export function defineTool<S extends ZodRawShape>(
  ctx: ToolContext,
  name: string,
  schema: S,
  options: DefineOptions,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<ToolResult>,
): void {
  const fail = (message: string): ToolResult => ({ ...text(message), isError: true });
  ctx.server.registerTool(
    name,
    {
      title: options.title,
      description: options.description,
      inputSchema: schema,
      annotations: {
        title: options.title,
        readOnlyHint: options.readOnly ?? false,
        destructiveHint: options.destructive ?? false,
      },
    },
    (async (args: z.infer<z.ZodObject<S>>) => {
      if (ctx.config.readOnly && !options.readOnly) return fail(refusal(name));
      try {
        return await handler(args);
      } catch (error) {
        const where = error instanceof SentryError ? `\n\nRequest: ${error.url}` : "";
        return fail(`Error in ${name}: ${(error as Error).message}${where}`);
      }
    }) as never,
  );
}

export const refusal = (what: string) => `Refused: \`${what}\` modifies Sentry and this connection is read-only.`;
