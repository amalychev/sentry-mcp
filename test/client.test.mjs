import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { resolveConfig } from "../dist/config.js";
import { isPrivateAddress, isPrivateHost, publicLookup } from "../dist/net-guard.js";
import { nextCursor, SentryClient } from "../dist/sentry-client.js";
import { buildServer } from "../dist/server.js";

const TOKEN = "sntryu_secret-value";
const EVENT = "0123456789abcdef0123456789abcdef";
let sentry, stranger, sentryUrl, strangerUrl;
let requests = [];
const seenByStranger = [];
let orgs = [{ id: "1", slug: "acme" }];

const issue = {
  id: "42",
  shortId: "WEB-1A",
  title: "TypeError: x is undefined",
  status: "unresolved",
  count: "9",
  project: { slug: "web" },
  firstRelease: { version: "web@1.0" },
};
const event = {
  eventID: EVENT,
  title: issue.title,
  groupID: "42",
  release: { version: "web@1.1" },
  user: { id: "u1", email: null },
  tags: [{ key: "browser", value: "Chrome 140" }],
  contexts: { runtime: { name: "node", version: "22" } },
  entries: [
    {
      type: "exception",
      data: {
        values: [
          { type: "ConnectionError", value: "refused", stacktrace: { frames: [{ function: "dial", filename: "net.js", lineNo: 1 }] } },
          {
            type: "TypeError",
            value: "x is undefined",
            mechanism: { type: "onerror", handled: false },
            stacktrace: {
              frames: [
                { function: "main", filename: "app.js", lineNo: 5, inApp: true },
                {
                  function: "render",
                  filename: "view.js",
                  lineNo: 10,
                  colNo: 3,
                  inApp: true,
                  context: [[2, "far away"], [9, "before"], [10, "x.y()"], [11, null]],
                  vars: { x: "undefined" },
                },
              ],
            },
          },
        ],
      },
    },
    { type: "threads", data: { values: [{ id: 1, crashed: true, stacktrace: { frames: [{ function: "dup" }] } }] } },
    { type: "request", data: { method: "POST", url: "https://shop.test/cart", query: [["id", "1"]], cookies: [["sid", "hidden-cookie"]] } },
    { type: "breadcrumbs", data: { values: [{ category: "ui.click", message: "button#buy", level: "info" }] } },
  ],
};

const start = async (handler) => {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  return [server, `http://127.0.0.1:${server.address().port}`];
};

before(async () => {
  [stranger, strangerUrl] = await start((req, res) => {
    seenByStranger.push([req.method, req.url, req.headers]);
    res.end("{}");
  });
  [sentry, sentryUrl] = await start(async (req, res) => {
    const url = new URL(req.url, sentryUrl);
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: url.pathname, query: url.searchParams, body: body && JSON.parse(body) });
    const reply = (value, headers = {}) =>
      res.writeHead(200, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end("{}");
    const path = url.pathname.replace(/^\/api\/0/, "");
    const routes = {
      "/organizations/": () => reply(orgs),
      "/organizations/acme/issues/": () =>
        reply([issue], {
          Link:
            '<http://x/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", ' +
            '<http://x/?cursor=0:25:0>; rel="next"; results="true"; cursor="0:25:0"',
        }),
      "/organizations/acme/issues/42/": () => reply(issue),
      "/organizations/acme/issues/WEB-1A/": () => reply(issue),
      "/organizations/acme/issues/WEB-1A/events/recommended/": () => reply(event),
      [`/organizations/acme/issues/42/events/${EVENT}/`]: () => reply(event),
      [`/organizations/acme/eventids/${EVENT}/`]: () => reply({ projectSlug: "web" }),
      [`/projects/acme/web/events/${EVENT}/`]: () => reply(event),
      "/projects/acme/web/": () => reply({ id: "5", slug: "web" }),
      "/organizations/acme/events/": () => reply({ data: [{ id: EVENT }] }),
      "/organizations/acme/releases/": () => reply([{ version: "web@1.1", newGroups: 0, projects: [{ slug: "web" }] }]),
      "/organizations/acme/releases/web@1.1+7%2Fa/": () => reply({ version: "web@1.1+7/a" }),
      "/elsewhere/": () => res.writeHead(302, { Location: `${strangerUrl}/x` }).end(),
      "/nearby/": () => res.writeHead(301, { Location: "/api/0/organizations/" }).end(),
      "/loop/": () => res.writeHead(302, { Location: req.url }).end(),
    };
    if (routes[path]) return routes[path]();
    res.writeHead(404, { "Content-Type": "application/json" }).end('{"detail":"Not found"}');
  });
});

after(() => {
  for (const server of [sentry, stranger]) {
    server.closeAllConnections();
    server.close();
  }
});

const config = (extra = {}) => resolveConfig({ url: sentryUrl, token: TOKEN, ...extra });
const call = async (name, args = {}, extra) => {
  requests = [];
  const { server } = buildServer(config(extra));
  const result = await server._registeredTools[name].handler(args, {});
  return { text: result.content[0].text, isError: result.isError ?? false };
};
const last = () => requests.at(-1);

test("the token and the body never leave the instance", async () => {
  const client = new SentryClient(config());
  await assert.rejects(client.fetchRaw(`${strangerUrl}/api/0/`), /only ever sent there/);
  await assert.rejects(client.get("/elsewhere/"), /only ever sent there/);
  await assert.rejects(client.request("POST", "/elsewhere/", {}, { secret: 1 }), /was redirected/);
  await assert.rejects(client.get("/loop/"), /Too many redirects/);
  assert.equal((await client.get("/nearby/")).length, 1);
  assert.deepEqual(seenByStranger, []);
});

test("the instance is matched by origin and path, not by prefix", () => {
  const under = new SentryClient(resolveConfig({ url: "https://example.com/sentry", token: TOKEN }));
  assert.equal(under.isInstanceUrl("https://example.com/sentry/api/0/"), true);
  for (const url of [
    "https://example.com/sentry-evil/",
    "https://example.com/sentry/../other",
    "https://example.com.evil.test/sentry/",
    "https://user@example.com/sentry/",
    "https://example.com:8443/sentry/",
    "http://example.com/sentry/",
    "nonsense",
  ]) {
    assert.equal(under.isInstanceUrl(url), false, url);
  }
});

test("raw paths stay inside /api/0/ and get their trailing slash", async () => {
  const client = new SentryClient(config());
  assert.equal(client.apiUrl("organizations?x=1", { y: [1, 2] }), `${sentryUrl}/api/0/organizations/?x=1&y=1&y=2`);
  for (const path of ["/../../auth/login/", "/%2e%2e/%2e%2e/x", "/organizations/../../../x"]) {
    assert.throws(() => client.apiUrl(path), /not a path inside/, path);
  }
  assert.equal(new URL(client.apiUrl("//evil.test/x")).origin, sentryUrl);
  assert.equal((await call("sentry_get_project", { project: ".." })).isError, true);
});

test("internal addresses are recognised, public ones are not", () => {
  for (const ip of ["127.0.0.1", "10.1.1.1", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.100.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:a00:1::"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2a01:4f8::1"]) assert.equal(isPrivateAddress(ip), false, ip);
  for (const host of ["localhost", "db", "a.local", "[::1]", "x.internal."]) assert.equal(isPrivateHost(host), true, host);
  assert.equal(isPrivateHost("sentry.example.com"), false);
});

test("a name that resolves to an internal address is refused while connecting", async () => {
  const error = await new Promise((done) => publicLookup("localhost", {}, done));
  assert.match(error.message, /private address/);
  const client = new SentryClient({ ...config(), publicOnly: true });
  requests = [];
  await assert.rejects(client.get("/organizations/"), /private address/);
  assert.equal(requests.length, 0);
});

test("the next page is offered only while there is one", () => {
  assert.equal(nextCursor('<u>; rel="next"; results="false"; cursor="0:25:0"'), undefined);
  assert.equal(nextCursor('<u?a=1,2>; rel="next"; results="true"; cursor="0:25:0"'), "0:25:0");
  assert.equal(nextCursor(null), undefined);
});

test("issue search: only organization, project slugs, defaults and paging", async () => {
  const { text } = await call("sentry_search_issues", { projects: ["web", "9"], environments: ["production"] });
  assert.equal(JSON.parse(text).next_cursor, "0:25:0");
  assert.equal(JSON.parse(text).items[0].shortId, "WEB-1A");
  assert.deepEqual(last().query.getAll("project"), ["5", "9"]);
  assert.equal(last().query.get("query"), "is:unresolved");
  assert.equal(last().query.get("statsPeriod"), "14d");

  const absolute = await call("sentry_search_issues", { query: "", start: "2026-01-01", end: "2026-01-02" });
  assert.equal(absolute.isError, false);
  assert.equal(last().query.get("query").trim(), "");
  assert.equal(last().query.has("statsPeriod"), false);
  assert.match((await call("sentry_search_issues", { start: "2026-01-01" })).text, /go together/);
  assert.equal((await call("sentry_search_issues", { projects: ["typo"] })).isError, true);
});

test("several organizations have to be told apart", async () => {
  const before = orgs;
  orgs = [...orgs, { id: "2", slug: "other" }];
  try {
    assert.match((await call("sentry_search_issues")).text, /acme, other/);
    assert.equal((await call("sentry_search_issues", { organization: "acme" })).isError, false);
    assert.equal((await call("sentry_search_issues", {}, { org: "acme" })).isError, false);
  } finally {
    orgs = before;
  }
});

test("an issue comes with a readable stack trace", async () => {
  const { text } = await call("sentry_get_issue", { issue: "WEB-1A" });
  assert.match(text, /"first_release": "web@1.0"/);
  // Outermost exception first, failing frame first, then the cause.
  const order = ["Exception: TypeError", "at render (view.js:10:3) [in app]", "> 10 | x.y()", "at main (app.js:5)", "Caused by: ConnectionError"];
  const positions = order.map((part) => text.indexOf(part));
  assert.ok(positions.every((at, index) => at >= 0 && (index === 0 || at > positions[index - 1])), text);
  assert.match(text, /handled: false/);
  assert.match(text, /POST https:\/\/shop\.test\/cart\?id=1/);
  assert.match(text, /button#buy/);
  for (const absent of ["far away", "hidden-cookie", "x = undefined", "dup"]) assert.ok(!text.includes(absent), absent);
  assert.match((await call("sentry_get_issue", { issue: "WEB-1A", include_vars: true })).text, /x = undefined/);
  assert.match((await call("sentry_get_issue", { issue: "WEB-1A", max_frames: 1 })).text, /1 more frames/);
});

test("an issue is found by URL; one without events is still shown", async () => {
  const url = `${sentryUrl}/organizations/acme/issues/42/events/${EVENT}/?project=5`;
  assert.match((await call("sentry_get_issue", { issue: url })).text, /# Event 0123/);
  assert.match((await call("sentry_get_issue", { issue: `${sentryUrl}/issues/42/` })).text, /No such event/);
  for (const bad of [`${strangerUrl}/organizations/acme/issues/42/`, "../projects", "42/../7", "what?"]) {
    assert.equal((await call("sentry_get_issue", { issue: bad })).isError, true, bad);
  }
  assert.deepEqual(seenByStranger, []);
});

test("events are searched, and fetched by id alone", async () => {
  await call("sentry_search_events", { fields: ["release", "count()"], sort: "-count()" });
  assert.deepEqual(last().query.getAll("field"), ["release", "count()"]);
  assert.equal(last().query.get("sort"), "-count()");
  assert.equal(last().query.get("dataset"), "errors");
  assert.match((await call("sentry_get_event", { event_id: EVENT })).text, /^project: web, issue id: 42/);
});

test("releases: list, and a version with special characters", async () => {
  const list = JSON.parse((await call("sentry_list_releases")).text);
  assert.deepEqual(list.items[0], { version: "web@1.1", newGroups: 0, projects: ["web"] });
  // The fake keeps "@" and "+" readable, so compare what the server received.
  await call("sentry_get_release", { version: "web@1.1+7/a" });
  assert.ok(requests.some(({ path }) => path.endsWith("/releases/web%401.1%2B7%2Fa/")));
});

test("issues are updated, unless the connection is read-only", async () => {
  await call("sentry_update_issue", { issue: "42", status: "resolved", in_release: "web@1.2", assigned_to: "" });
  assert.deepEqual(requests.find(({ method }) => method === "PUT").body, {
    status: "resolved",
    statusDetails: { inRelease: "web@1.2" },
    assignedTo: "",
  });
  assert.equal((await call("sentry_update_issue", { issue: "42" })).isError, true);

  const readOnly = { readOnly: "true" };
  assert.match((await call("sentry_update_issue", { issue: "42", status: "resolved" }, readOnly)).text, /read-only/);
  for (const method of ["POST", "PUT", "DELETE"]) {
    assert.match((await call("sentry_api_request", { method, path: "/organizations/acme/issues/" }, readOnly)).text, /read-only/);
  }
  assert.equal(requests.length, 0);
  assert.equal((await call("sentry_api_request", { method: "GET", path: "/organizations/" }, readOnly)).isError, false);
});

test("an error never shows the token", async () => {
  const { text, isError } = await call("sentry_list_projects", { organization: "nope" });
  assert.equal(isError, true);
  assert.match(text, /404/);
  assert.ok(!text.includes(TOKEN));
});
