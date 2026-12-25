import { z } from "zod";
import { segment } from "../sentry-client.js";
import { defineTool, json, orgShape, page, pagingShape, pick, refusal, type ToolContext } from "./helpers.js";

type Json = Record<string, any>;

/** Identity, organizations, projects and the raw API escape hatch. */
export function registerCoreTools(ctx: ToolContext): void {
  const { client, config } = ctx;

  defineTool(
    ctx,
    "sentry_whoami",
    {},
    {
      title: "Current user & instance",
      description: "The token's owner and scopes, the Sentry instance and its version. Use it to check the connection.",
      readOnly: true,
    },
    async () => {
      const index = await client.get<Json>("/");
      const version = await client
        .fetchRaw(`${config.baseUrl}/api/client-config/`)
        .then(({ text }) => JSON.parse(text).version?.current)
        .catch(() => undefined);
      return json({
        instance: config.baseUrl,
        version: version ?? "unknown",
        read_only: config.readOnly,
        default_organization: config.defaultOrg,
        scopes: index.auth?.scopes,
        user: index.user && pick(index.user, "id", "name", "username", "email"),
      });
    },
  );

  defineTool(
    ctx,
    "sentry_list_organizations",
    { ...pagingShape },
    { title: "List organizations", description: "Organizations the token can see.", readOnly: true },
    async ({ limit, cursor }) =>
      page(await client.request<Json[]>("GET", "/organizations/", { per_page: limit ?? 25, cursor }), (org) => ({
        ...pick(org, "id", "slug", "name", "dateCreated"),
        status: org.status?.id,
      })),
  );

  defineTool(
    ctx,
    "sentry_list_projects",
    { ...orgShape, query: z.string().optional().describe("Part of a name or slug"), ...pagingShape },
    { title: "List projects", description: "Projects of an organization: slug, id, platform, teams.", readOnly: true },
    async ({ organization, query, limit, cursor }) =>
      page(
        await client.request<Json[]>("GET", `/organizations/${await client.org(organization)}/projects/`, {
          query,
          per_page: limit ?? 100,
          cursor,
        }),
        (project) => ({
          ...pick(project, "id", "slug", "name", "platform", "dateCreated", "firstEvent"),
          teams: project.teams?.map((team: Json) => team.slug),
        }),
      ),
  );

  defineTool(
    ctx,
    "sentry_get_project",
    { ...orgShape, project: z.string().describe("Project slug or id") },
    { title: "Get project", description: "One project with its environments and latest release.", readOnly: true },
    async ({ organization, project }) => {
      const path = `/projects/${await client.org(organization)}/${segment(project)}/`;
      const [details, environments] = await Promise.all([
        client.get<Json>(path),
        client.get<Json[]>(`${path}environments/`).catch(() => undefined),
      ]);
      return json({
        ...pick(details, "id", "slug", "name", "platform", "status", "dateCreated", "firstEvent", "resolveAge"),
        teams: details.teams?.map((team: Json) => team.slug),
        latest_release: details.latestRelease?.version,
        environments: environments?.map((environment) => environment.name),
      });
    },
  );

  defineTool(
    ctx,
    "sentry_api_request",
    {
      method: z.enum(["GET", "POST", "PUT", "DELETE"]).default("GET"),
      path: z.string().describe("Path after /api/0, e.g. /organizations/acme/stats_v2/"),
      query: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]))
        .optional()
        .describe("Query parameters; an array repeats the parameter"),
      body: z.unknown().optional().describe("JSON body for POST and PUT"),
    },
    {
      title: "Raw API request",
      description:
        "Any Sentry API endpoint without a tool of its own: comments, alerts, monitors, replays, statistics. " +
        "Only GET works on a read-only connection.",
      // The method decides, so the guard is below rather than on the whole tool.
      readOnly: true,
      destructive: true,
    },
    async ({ method, path, query, body }) => {
      if (config.readOnly && method !== "GET") throw new Error(refusal(`${method} ${path}`));
      const reply = await client.request(method, path, query, method === "GET" ? undefined : body);
      return json({ status: reply.status, next_cursor: reply.nextCursor, data: reply.data });
    },
  );
}
