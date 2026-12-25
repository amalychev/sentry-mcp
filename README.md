# Sentry MCP

An MCP server for Sentry, self-hosted or sentry.io. An assistant connected to it can search issues,
read stack traces with source, search events and check releases.

It runs in two modes:

| Mode | Transport | Credentials come from |
|---|---|---|
| **Hosted** | Streamable HTTP on `/mcp` | an OAuth sign-in page, or request headers |
| **Local** | stdio | environment variables |

## Connecting

### claude.ai, Claude Desktop, mobile and cloud agents

1. In Sentry, open **User settings → Personal tokens** and create a token (scopes below).
2. In Claude, open **Settings → Connectors → Add custom connector** and paste
   `https://sentry-mcp.webapace.ink/mcp`. Leave the OAuth client ID and secret empty.
3. Press **Connect** and enter the Sentry address and the token. Tick **Read only** to rule out changes.

For two Sentry instances add two connectors with any query to tell them apart, such as `/mcp?n=work`
and `/mcp?n=home`. The instance is the one entered at sign-in.

### Claude Code

```bash
claude mcp add --transport http sentry https://sentry-mcp.webapace.ink/mcp
```

It opens the same sign-in page. With headers there is no sign-in, and the server stores nothing:

```json
{
  "mcpServers": {
    "sentry": {
      "type": "http",
      "url": "https://sentry-mcp.webapace.ink/mcp",
      "headers": {
        "X-Sentry-Url": "https://sentry.example.com",
        "X-Sentry-Token": "${SENTRY_TOKEN}"
      }
    }
  }
}
```

| Header | Meaning |
|---|---|
| `X-Sentry-Url` | instance address, `https://sentry.io` when absent |
| `X-Sentry-Token` | auth token; `Authorization: Bearer <token>` works too |
| `X-Sentry-Org` | default organization slug |
| `X-Sentry-Read-Only` | `true` refuses every change |

### Token scopes

| Scope | Needed for |
|---|---|
| `org:read`, `project:read`, `event:read` | everything read-only |
| `project:releases` | releases, if your Sentry refuses them with the scopes above |
| `event:write` | `sentry_update_issue` |

## Tools

| Tool | Description |
|---|---|
| `sentry_whoami` | Token owner, scopes, instance and its version |
| `sentry_list_organizations` | Organizations the token can see |
| `sentry_list_projects` / `sentry_get_project` | Projects; one project with environments and latest release |
| `sentry_search_issues` | Issues by Sentry query, project, environment, period |
| `sentry_get_issue` | An issue plus one event: exception chain, stack trace with source, request, breadcrumbs |
| `sentry_list_issue_events` | Events of one issue |
| `sentry_get_issue_tags` | How an issue spreads over browsers, releases, environments |
| `sentry_search_events` | Errors, transactions, spans or logs, with aggregates |
| `sentry_get_event` | One event in full, by id |
| `sentry_list_releases` / `sentry_get_release` | Releases; one release with commits and deploys |
| `sentry_update_issue` | Resolve, reopen, archive, assign, prioritise |
| `sentry_api_request` | Any other endpoint under `/api/0/`; only `GET` on a read-only connection |

- An issue is a numeric id, a short id (`WEB-1A2`) or its URL.
- `organization` can be left out when the token sees only one.
- Lists return `next_cursor`; pass it back as `cursor` for the next page.
- Local variables are left out of stack traces unless `include_vars` is set. Request cookies, headers
  and bodies are never shown by `sentry_get_issue` and `sentry_get_event`.

## Security

- **The token goes only to the Sentry address given with it.** Redirects are followed within that
  instance only; a redirect to another host, or of a write, is refused.
- **Internal addresses are refused** in hosted mode. The name is checked first, and the resolved IP
  again while connecting, so a public name pointing at an internal address does not get through.
  With `SENTRY_ALLOWED_INSTANCES` set, only the listed hosts are allowed and this check is skipped:
  the operator named them.
- **Storage:** one file per sign-in. The address and token are encrypted with AES-256-GCM, the tokens
  issued here are kept as hashes. The key lives in the environment. Whoever runs the host holds it.
- **Lifetime:** access tokens last an hour, refresh tokens 30 days from the last use and are replaced
  each time. An unused sign-in is deleted after that. Revoke the token in Sentry to cut access at once.
- **Redirect URIs:** only Claude's callback and localhost are accepted by default. PKCE is mandatory.
- **Event contents are untrusted.** Anyone who can trigger an error in your app can write text into
  Sentry. The assistant is told to treat it as data; a read-only connection limits what could go wrong.

## Running locally

Node.js 20.18.1 or newer.

```bash
npm install && npm run build
claude mcp add sentry \
  --env SENTRY_URL=https://sentry.example.com \
  --env SENTRY_TOKEN=... \
  -- node /absolute/path/sentry-mcp/dist/index.js
```

## Configuration

| Variable | Default | Description |
|---|---|---|
| `SENTRY_URL` | `https://sentry.io` | Instance address |
| `SENTRY_TOKEN` | — | Auth token (`SENTRY_AUTH_TOKEN` is read too). Leave it out in hosted mode: it would answer anonymous requests |
| `SENTRY_ORG` | — | Default organization slug |
| `SENTRY_READ_ONLY` | `false` | `true` refuses every change. In hosted mode callers cannot turn it off |
| `SENTRY_TLS_REJECT_UNAUTHORIZED` | `true` | `false` skips certificate verification, for a private CA |
| `SENTRY_TIMEOUT_MS` | `60000` | Per-request timeout |
| `MCP_TRANSPORT` | `stdio` | `http` starts the hosted mode |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Listen address |
| `SENTRY_ALLOWED_INSTANCES` | — | Comma-separated hosts that may be targeted |
| `OAUTH_ENCRYPTION_KEY` | — | 32 bytes, hex or base64. Without it the sign-in is off. Changing it signs everyone out |
| `OAUTH_DATA_DIR` | `./data`, `/data` in Docker | Where sign-ins are kept |
| `MCP_PUBLIC_URL` | from the request | Public origin of the deployment |
| `OAUTH_REDIRECT_URIS` | — | Extra redirect URIs, for clients other than Claude |

## Deploying

Docker Compose publishes the server on `127.0.0.1:8085` (`HOST_PORT` in `.env`); a reverse proxy
terminates TLS. First time:

1. Point the domain at the server.
2. Clone the repository there. Create `.env` with `OAUTH_ENCRYPTION_KEY` (`openssl rand -hex 32`) and
   `MCP_PUBLIC_URL`. Copy `deploy.env.example` to `deploy.env`.
3. Run `./deploy.sh`.
4. Issue a certificate and install [deploy/nginx.conf](deploy/nginx.conf).

Later deploys:

```bash
./deploy.sh                # pull, build, restart, health check; rolls back if it fails
./deploy.sh --page-only    # only replace landing.html
./deploy.sh --no-pull      # deploy the working tree as it is
```

## Development

```bash
npm test            # build, then everything against a fake Sentry
npm run start:http  # hosted mode
npm run assets      # re-render icons after editing favicon.svg or og-card.html
```

`src/http.ts` is the hosted mode, `src/oauth*.ts` the sign-in, `src/net-guard.ts` the internal
address check, `src/sentry-client.ts` the API client and `src/tools/` the tools. A new tool goes
through `defineTool`, which adds error handling and the read-only guard.
