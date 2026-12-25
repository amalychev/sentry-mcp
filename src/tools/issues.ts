import { z } from "zod";
import { segment, SentryError, type SentryClient } from "../sentry-client.js";
import { formatEvent } from "./event-format.js";
import { eventFormat, formatShape } from "./events.js";
import {
  defineTool,
  filterShape,
  json,
  orgShape,
  page,
  pagingShape,
  periodShape,
  pick,
  text,
  timeRange,
  type ToolContext,
} from "./helpers.js";

type Json = Record<string, any>;

const issueShape = {
  issue: z.string().describe("Numeric id, short id such as `WEB-1A2`, or the issue's URL"),
  ...orgShape,
};

const summary = (issue: Json) => ({
  ...pick(issue, "id", "shortId", "title", "culprit", "level", "status", "substatus", "priority"),
  ...pick(issue, "isUnhandled", "count", "userCount", "firstSeen", "lastSeen"),
  project: issue.project?.slug,
  assigned_to: issue.assignedTo?.name,
  url: issue.permalink,
});

/** Takes an issue the way people refer to it. A URL is only read here, never requested. */
export function parseIssue(client: SentryClient, value: string): { id: string; org?: string; eventId?: string } {
  const reference = value.trim();
  if (/^https?:\/\//i.test(reference)) {
    const found = /^(?:.*\/organizations\/([^/]+))?.*?\/issues\/([\w-]+)(?:\/events\/([0-9a-f]{32}))?/i.exec(
      client.isInstanceUrl(reference) ? new URL(reference).pathname : "",
    );
    if (!found) throw new Error(`This is not the URL of an issue on ${client.config.baseUrl}.`);
    return { org: found[1], id: found[2], eventId: found[3] };
  }
  if (!/^(\d+|[\w-]+-[a-z0-9]+)$/i.test(reference)) {
    throw new Error(`\`${reference}\` is neither an issue id, a short id nor a URL.`);
  }
  return { id: reference };
}

export function registerIssueTools(ctx: ToolContext): void {
  const { client } = ctx;

  const locate = async (args: { issue: string; organization?: string }) => {
    const { id, org, eventId } = parseIssue(client, args.issue);
    const path = `/organizations/${await client.org(args.organization ?? org)}/issues/${segment(id)}/`;
    return { path, eventId };
  };

  defineTool(
    ctx,
    "sentry_search_issues",
    {
      ...orgShape,
      query: z
        .string()
        .optional()
        .describe(
          "Sentry search, default `is:unresolved`. E.g. `is:unresolved is:unassigned level:error firstRelease:latest`, " +
            "`TypeError`, `assigned:me`. An empty string searches every status",
        ),
      sort: z
        .enum(["date", "new", "freq", "user", "trends"])
        .optional()
        .describe("date = last seen (default), new = first seen, freq = events, user = users affected"),
      ...filterShape,
      ...periodShape,
      ...pagingShape,
    },
    {
      title: "Search issues",
      description: "Searches issues (errors grouped by cause) across projects. Default range 14d.",
      readOnly: true,
    },
    async (args) => {
      const org = await client.org(args.organization);
      // An empty query would be dropped, and Sentry then applies its own default filter.
      const query = args.query === undefined ? "is:unresolved" : args.query.trim() || " ";
      return page(
        await client.request<Json[]>("GET", `/organizations/${org}/issues/`, {
          query,
          sort: args.sort ?? "date",
          project: await client.projectIds(org, args.projects),
          environment: args.environments,
          ...timeRange(args, "14d"),
          limit: args.limit ?? 25,
          cursor: args.cursor,
        }),
        summary,
      );
    },
  );

  defineTool(
    ctx,
    "sentry_get_issue",
    {
      ...issueShape,
      event: z
        .string()
        .regex(/^(latest|oldest|recommended|[0-9a-f]{32})$/i)
        .optional()
        .describe("Which event to show: recommended (default), latest, oldest or an event id"),
      ...formatShape,
    },
    {
      title: "Get issue with stack trace",
      description:
        "An issue with its counters, releases and assignee, plus one event in full: exception chain, " +
        "stack trace with source, request and breadcrumbs. The starting point for any investigation.",
      readOnly: true,
    },
    async (args) => {
      const { path, eventId } = await locate(args);
      const [issue, event] = await Promise.all([
        client.get<Json>(path),
        client.get<Json>(`${path}events/${args.event ?? eventId ?? "recommended"}/`).catch((error: unknown) => {
          // Events expire before their issue does; the issue is still worth showing.
          if (error instanceof SentryError && error.status === 404) return undefined;
          throw error;
        }),
      ]);
      const details = {
        ...summary(issue),
        first_release: issue.firstRelease?.version,
        last_release: issue.lastRelease?.version,
        status_details: Object.keys(issue.statusDetails ?? {}).length ? issue.statusDetails : undefined,
        linked: issue.annotations?.length ? issue.annotations : undefined,
        comments: issue.numComments || undefined,
      };
      return text(
        `${JSON.stringify(details, null, 2)}\n\n` +
          (event ? formatEvent(event, eventFormat(args)) : "No such event is stored any more."),
      );
    },
  );

  defineTool(
    ctx,
    "sentry_list_issue_events",
    { ...issueShape, query: z.string().optional().describe("Event search, e.g. `environment:production`"), ...pagingShape },
    { title: "List issue events", description: "Events of one issue, newest first, without stack traces.", readOnly: true },
    async (args) => {
      const { path } = await locate(args);
      return page(
        await client.request<Json[]>("GET", `${path}events/`, {
          query: args.query,
          per_page: args.limit ?? 25,
          cursor: args.cursor,
        }),
        (event) => ({
          ...pick(event, "eventID", "dateCreated", "title", "message", "platform"),
          user: event.user?.email ?? event.user?.username ?? event.user?.id,
          tags: Object.fromEntries((event.tags ?? []).map((tag: Json) => [tag.key, tag.value])),
        }),
      );
    },
  );

  defineTool(
    ctx,
    "sentry_get_issue_tags",
    { ...issueShape },
    {
      title: "Issue tag distribution",
      description: "How an issue spreads over browsers, releases, environments, URLs and other tags.",
      readOnly: true,
    },
    async (args) => {
      const { path } = await locate(args);
      const tags = await client.get<Json[]>(`${path}tags/`);
      return json(
        tags.map((tag) => ({
          ...pick(tag, "key", "totalValues", "uniqueValues"),
          top: tag.topValues?.map((value: Json) => ({ value: value.name ?? value.value, count: value.count })),
        })),
      );
    },
  );

  defineTool(
    ctx,
    "sentry_update_issue",
    {
      ...issueShape,
      status: z
        .enum(["resolved", "resolved_in_next_release", "unresolved", "archived"])
        .optional()
        .describe("archived hides the issue until it escalates"),
      in_release: z.string().optional().describe("With status=resolved: the version that contains the fix"),
      assigned_to: z
        .string()
        .optional()
        .describe("Email or username, `user:<id>` or `team:<id>`; an empty string removes the assignee"),
      priority: z.enum(["high", "medium", "low"]).optional(),
    },
    {
      title: "Update issue",
      description: "Resolves, reopens, archives, assigns or prioritises an issue. Needs the event:write scope.",
    },
    async (args) => {
      if (args.in_release && args.status !== "resolved") throw new Error("`in_release` needs status=resolved.");
      const statuses = {
        resolved: { status: "resolved", statusDetails: args.in_release ? { inRelease: args.in_release } : {} },
        resolved_in_next_release: { status: "resolved", statusDetails: { inNextRelease: true } },
        unresolved: { status: "unresolved" },
        archived: { status: "ignored", statusDetails: {}, substatus: "archived_until_escalating" },
      };
      const changes = {
        ...(args.status ? statuses[args.status] : {}),
        ...(args.assigned_to !== undefined ? { assignedTo: args.assigned_to } : {}),
        ...(args.priority ? { priority: args.priority } : {}),
      };
      if (!Object.keys(changes).length) throw new Error("Nothing to change: pass status, assigned_to or priority.");
      const { path } = await locate(args);
      await client.request("PUT", path, undefined, changes);
      return json(summary(await client.get<Json>(path)));
    },
  );
}
