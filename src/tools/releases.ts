import { z } from "zod";
import { segment } from "../sentry-client.js";
import {
  defineTool,
  filterShape,
  json,
  orgShape,
  page,
  pagingShape,
  pick,
  type ToolContext,
} from "./helpers.js";

type Json = Record<string, any>;

const summary = (release: Json) => ({
  ...pick(release, "version", "ref", "url", "dateCreated", "dateReleased", "firstEvent", "lastEvent"),
  ...pick(release, "newGroups", "commitCount", "deployCount"),
  projects: release.projects?.map((project: Json) => project.slug),
  last_deploy: release.lastDeploy && pick(release.lastDeploy, "environment", "dateFinished"),
});

const optional = (request: Promise<Json[]>) => request.catch(() => undefined);

export function registerReleaseTools(ctx: ToolContext): void {
  const { client } = ctx;

  defineTool(
    ctx,
    "sentry_list_releases",
    {
      ...orgShape,
      projects: filterShape.projects,
      environments: filterShape.environments,
      query: z.string().optional().describe("Part of a version"),
      ...pagingShape,
    },
    {
      title: "List releases",
      description: "Releases, newest first, with the number of new issues, commits and deploys in each.",
      readOnly: true,
    },
    async (args) => {
      const org = await client.org(args.organization);
      return page(
        await client.request<Json[]>("GET", `/organizations/${org}/releases/`, {
          query: args.query,
          project: await client.projectIds(org, args.projects),
          environment: args.environments,
          per_page: args.limit ?? 25,
          cursor: args.cursor,
        }),
        summary,
      );
    },
  );

  defineTool(
    ctx,
    "sentry_get_release",
    { ...orgShape, version: z.string().describe("Full version as Sentry shows it, e.g. `web@1.4.2`") },
    {
      title: "Get release",
      description:
        "One release with its commits and deploys. For the issues it introduced use sentry_search_issues with `firstRelease:<version>`.",
      readOnly: true,
    },
    async ({ organization, version }) => {
      const path = `/organizations/${await client.org(organization)}/releases/${segment(version)}/`;
      const [release, commits, deploys] = await Promise.all([
        client.get<Json>(path),
        optional(client.get<Json[]>(`${path}commits/`)),
        optional(client.get<Json[]>(`${path}deploys/`)),
      ]);
      return json({
        ...summary(release),
        commits: commits?.map((commit) => ({
          ...pick(commit, "id", "message", "dateCreated"),
          author: commit.author?.name ?? commit.author?.email,
          repository: commit.repository?.name,
        })),
        deploys: deploys?.map((deploy) => pick(deploy, "environment", "name", "url", "dateStarted", "dateFinished")),
      });
    },
  );
}
