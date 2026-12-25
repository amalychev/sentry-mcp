import { z } from "zod";
import { segment } from "../sentry-client.js";
import { formatEvent } from "./event-format.js";
import {
  defineTool,
  filterShape,
  json,
  orgShape,
  pagingShape,
  periodShape,
  text,
  timeRange,
  type ToolContext,
} from "./helpers.js";

type Json = Record<string, any>;

const DEFAULT_FIELDS = {
  errors: ["id", "timestamp", "title", "project", "issue", "release", "environment"],
  transactions: ["id", "timestamp", "transaction", "project", "transaction.duration"],
  spans: ["id", "timestamp", "span.op", "span.description", "span.duration", "transaction", "project", "trace"],
  logs: ["timestamp", "severity", "message", "project", "trace"],
};

export const formatShape = {
  max_frames: z.number().int().min(1).max(250).optional().describe("Stack frames per exception (default 40)"),
  include_vars: z.boolean().optional().describe("Also show local variables of in-app frames, when recorded"),
};

export const eventFormat = (args: { max_frames?: number; include_vars?: boolean }) => ({
  maxFrames: args.max_frames ?? 40,
  includeVars: args.include_vars ?? false,
});

export function registerEventTools(ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(
    ctx,
    "sentry_search_events",
    {
      ...orgShape,
      query: z.string().optional().describe("Sentry search, e.g. `level:error url:*checkout* user.email:a@b.c`"),
      dataset: z.enum(["errors", "transactions", "spans", "logs"]).optional().describe("Default errors"),
      fields: z
        .array(z.string())
        .optional()
        .describe("Columns. Aggregates group by the others: [`release`, `count()`, `count_unique(user)`]"),
      sort: z.string().optional().describe("One of `fields`, `-` for descending: `-timestamp`, `-count()`"),
      ...filterShape,
      ...periodShape,
      ...pagingShape,
    },
    {
      title: "Search events",
      description:
        "Searches individual events (errors, transactions, spans, logs) or aggregates them. " +
        "For grouped problems use sentry_search_issues. Default range 7d.",
      readOnly: true,
    },
    async (args) => {
      const org = await client.org(args.organization);
      const dataset = args.dataset ?? "errors";
      const fields = args.fields?.length ? args.fields : DEFAULT_FIELDS[dataset];
      const reply = await client.request<{ data: Json[] }>("GET", `/organizations/${org}/events/`, {
        dataset,
        field: fields,
        query: args.query,
        sort: args.sort ?? (fields.includes("timestamp") ? "-timestamp" : undefined),
        project: await client.projectIds(org, args.projects),
        environment: args.environments,
        ...timeRange(args, "7d"),
        per_page: args.limit ?? 25,
        cursor: args.cursor,
      });
      return json({ count: reply.data.data.length, next_cursor: reply.nextCursor, items: reply.data.data });
    },
  );

  defineTool(
    ctx,
    "sentry_get_event",
    {
      ...orgShape,
      event_id: z
        .string()
        .regex(/^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i)
        .describe("32-character event id"),
      project: z.string().optional().describe("Project slug; looked up from the event id when omitted"),
      ...formatShape,
    },
    {
      title: "Get event",
      description: "One event in full: exception chain with stack trace and source, request, breadcrumbs, tags.",
      readOnly: true,
    },
    async (args) => {
      const org = await client.org(args.organization);
      const id = args.event_id.replaceAll("-", "").toLowerCase();
      const project =
        args.project ?? (await client.get<Json>(`/organizations/${org}/eventids/${id}/`)).projectSlug;
      const event = await client.get<Json>(`/projects/${org}/${segment(project)}/events/${id}/`);
      return text(
        `project: ${project}${event.groupID ? `, issue id: ${event.groupID}` : ""}\n${formatEvent(event, eventFormat(args))}`,
      );
    },
  );
}
