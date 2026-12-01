// Cards from GitHub and Linear through a fake network: what is read, cached,
// refreshed, and what an agent gets in a call from the owner or a colleague.
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { EMPTY_INTEGRATIONS, type Integrations } from "./protocol";
import { findRefs } from "./refs";
import type { Db } from "./runs";
import { isShared, linkData, ttl, Unfurler, type Card, type GithubAuth } from "./unfurl";

type Route = (req: { url: string; init: RequestInit; body: Record<string, unknown> | null }) => Response | Promise<Response>;
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });

let calls: string[];
let routes: Record<string, Route>;
let db: Database;
let now: number;
let gh: GithubAuth;
let linearKey: string | null;

const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = String(input);
  const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
  const key = url.startsWith("https://api.linear.app") ? `linear:${String(body?.query).match(/\b(issue|teams|issueCreate|viewer)\b/)?.[1]}` : url.replace("https://api.github.com", "");
  calls.push(key);
  const r = routes[key];
  return r ? r({ url, init, body }) : json({ message: "Not Found" }, 404);
}) as typeof fetch;

const make = () => new Unfurler({ db: db as unknown as Db, fetch: fakeFetch, github: async () => gh, linearKey: () => linearKey, now: () => now });

const PR = {
  html_url: "https://github.com/kot/web/pull/12",
  title: "Оплата: новая кнопка",
  state: "open",
  draft: false,
  merged_at: null,
  user: { login: "vasya" },
  assignees: [{ login: "petya" }],
  labels: [{ name: "frontend" }],
  body: "Что сделано: кнопка.",
  head: { sha: "abc123", ref: "feat/pay" },
  base: { ref: "main", repo: { private: true } },
  changed_files: 3,
  additions: 40,
  deletions: 2,
};

beforeEach(() => {
  calls = [];
  db = new Database(":memory:");
  now = 1_780_000_000_000;
  gh = { token: "t", source: "team.env" };
  linearKey = "lin_api_x";
  routes = {
    "/repos/kot/web/issues/12": () => json({ pull_request: {}, title: "x" }),
    "/repos/kot/web/pulls/12": () => json(PR),
    "/repos/kot/web/commits/abc123/check-runs?per_page=100": () =>
      json({ check_runs: [{ name: "build", status: "completed", conclusion: "success" }, { name: "e2e", status: "completed", conclusion: "failure" }] }),
    "/repos/kot/web/commits/abc123/status": () => json({ state: "success", statuses: [] }),
    "/repos/kot/web/issues/5": () => json({ html_url: "https://github.com/kot/web/issues/5", title: "Баг", state: "closed", state_reason: "completed", user: { login: "kot" }, labels: ["bug"], assignees: [], body: "шаги" }),
    "/repos/kot/web": () => json({ private: true }),
    "linear:issue": ({ body }) =>
      (body?.variables as { id: string }).id === "FE-1"
        ? json({
            data: {
              issue: {
                identifier: "FE-1",
                title: "Экран оплаты",
                url: "https://linear.app/kot/issue/FE-1/x",
                description: "Сделать экран",
                priorityLabel: "High",
                state: { name: "In Progress", type: "started" },
                assignee: { name: "Petya", displayName: "petya" },
                creator: { name: "Kot" },
                team: { key: "FE" },
                project: { name: "Checkout" },
                labels: { nodes: [{ name: "ui" }] },
              },
            },
          })
        : json({ errors: [{ message: "Entity not found: Issue" }] }),
    "linear:teams": () => json({ data: { teams: { nodes: [{ id: "t1", key: "FE", name: "Frontend" }] } } }),
    "linear:issueCreate": ({ body }) => json({ data: { issueCreate: { success: true, issue: { identifier: "FE-2", title: (body?.variables as { input: { title: string } }).input.title, url: "https://linear.app/kot/issue/FE-2/y" } } } }),
  };
});

const one = async (text: string, teams: string[] = []) => (await make().resolve(findRefs(text, new Set(teams))))[0]!;

describe("GitHub", () => {
  test("a PR: state, author, CI with failing checks, private from the base repo", async () => {
    const c = await one("kot/web#12");
    expect(c).toMatchObject({ kind: "pr", status: "ok", title: "Оплата: новая кнопка", state: "open", tone: "open", author: "vasya", assignee: "petya", ci: "failure", ci_failed: ["e2e"], private: true });
    expect(c.branch).toContain("feat/pay → main");
    expect(calls[0]).toBe("/repos/kot/web/issues/12"); // owner/repo#N may be an issue
    calls = [];
    await one("https://github.com/kot/web/pull/12"); // cached: no network
    expect(calls).toEqual([]);
  });

  test("an issue; a /pull/ URL goes straight to pulls", async () => {
    const c = await one("https://github.com/kot/web/issues/5");
    expect(c).toMatchObject({ kind: "issue", state: "closed", tone: "done", labels: ["bug"], private: true });
    db.exec("DELETE FROM link_cache");
    calls = [];
    await one("https://github.com/kot/web/pull/12");
    expect(calls[0]).toBe("/repos/kot/web/pulls/12");
  });

  test("no access: 404 with and without a token, explained; rate limit blocks further reads", async () => {
    expect(await one("kot/secret#1")).toMatchObject({ status: "no_access", error: "нет доступа или не найдено" });
    gh = { token: null, source: "none" };
    expect((await one("kot/secret#2")).error).toContain("токена GitHub нет");
    routes["/repos/a/b/issues/1"] = () => json({ message: "rate" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 600) });
    const u = make();
    const [c] = await u.resolve(findRefs("a/b#1"));
    expect(c!.status).toBe("error");
    calls = [];
    const [d] = await u.resolve(findRefs("a/b#9"));
    expect(d!.error).toContain("лимит GitHub API");
    expect(calls).toEqual([]); // blocked until reset, no request made
  });

  test("ttl: pending CI and errors are re-read sooner than merged PRs", () => {
    const base = { status: "ok", kind: "pr", tone: "merged", ci: null } as unknown as Card;
    expect(ttl(base)).toBe(60 * 60_000);
    expect(ttl({ ...base, tone: "open", ci: "pending" })).toBe(2 * 60_000);
    expect(ttl({ ...base, status: "error" })).toBe(2 * 60_000);
  });
});

describe("Linear", () => {
  test("an issue by key; not found is no access; no key is unconfigured", async () => {
    expect(await one("FE-1", ["FE"])).toMatchObject({ kind: "linear", label: "FE-1", state: "In Progress", tone: "progress", assignee: "petya", project: "Checkout", priority: "High", private: true });
    expect((await one("FE-9", ["FE"])).status).toBe("no_access");
    linearKey = null;
    expect((await one("https://linear.app/kot/issue/FE-3/z")).status).toBe("unconfigured");
  });

  test("teams are cached; issues are created with the person's key", async () => {
    const u = make();
    expect(await u.linearTeams()).toEqual([{ id: "t1", key: "FE", name: "Frontend" }]);
    calls = [];
    await u.linearTeams();
    expect(calls).toEqual([]);
    expect(u.linearTeamKeysCached()).toEqual(["FE"]);
    expect(await u.createLinearIssue({ teamId: "t1", title: "Кнопка", description: "d" })).toEqual({ identifier: "FE-2", title: "Кнопка", url: "https://linear.app/kot/issue/FE-2/y" });
  });

  test("a webhook invalidates the card; failures are re-read after credentials change", async () => {
    const u = make();
    await u.resolve(findRefs("FE-1", new Set(["FE"])));
    expect(u.stale(["lin:FE-1"])).toEqual([]);
    u.invalidate("lin:FE-1");
    expect(u.stale(["lin:FE-1"])).toEqual(["lin:FE-1"]);
    await u.resolve(findRefs("kot/secret#1"));
    u.invalidateFailures();
    expect(u.stale(["gh:kot/secret#1"])).toEqual(["gh:kot/secret#1"]);
  });

  test("refresh reads stale keys once in the background and calls back", async () => {
    const u = make();
    let done = 0;
    u.refresh(["lin:FE-1", "gh:kot/web#12", "lin:FE-1"], () => done++);
    u.refresh(["lin:FE-1"], () => done++); // already in flight: nothing new
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBe(1);
    expect(calls.filter((c) => c === "linear:issue")).toHaveLength(1);
    expect(u.cached(["lin:FE-1", "gh:kot/web#12"]).size).toBe(2);
  });
});

describe("what an agent gets", () => {
  const integ = (over: Partial<Integrations> = {}): Integrations => ({ ...EMPTY_INTEGRATIONS, ...over });

  test("owner: everything the owner sees; guest: only shared sources, the rest withheld", async () => {
    const [pr, issue] = await make().resolve(findRefs("kot/web#12 FE-1", new Set(["FE"])));
    const owner = linkData(pr!, { guest: false, integrations: integ() });
    expect(owner).toMatchObject({ ref: "kot/web#12", title: "Оплата: новая кнопка", ci: "failure", failing_checks: ["e2e"], body: "Что сделано: кнопка." });
    const guest = linkData(pr!, { guest: true, integrations: integ() });
    expect(guest).toEqual({ ref: "kot/web#12", kind: "pr", url: "https://github.com/kot/web/pull/12", withheld: expect.stringContaining("ask_owner") });
    expect(JSON.stringify(guest)).not.toContain("Оплата");
    // the admin shared the repo (or the whole owner), or routed the Linear team to a channel
    expect(isShared(pr!, integ({ shared: [{ kind: "github", key: "kot/web" }] }))).toBe(true);
    expect(isShared(pr!, integ({ shared: [{ kind: "github", key: "kot/*" }] }))).toBe(true);
    expect(isShared(pr!, integ({ shared: [{ kind: "github", key: "kot/web-old" }] }))).toBe(false);
    expect(linkData(issue!, { guest: true, integrations: integ() })).toHaveProperty("withheld");
    expect(linkData(issue!, { guest: true, integrations: integ({ linear_routes: [{ kind: "team", key: "FE", channel_id: "ch" }] }) })).toHaveProperty("title", "Экран оплаты");
    expect(linkData(issue!, { guest: true, integrations: integ({ linear_routes: [{ kind: "project", key: "checkout", channel_id: "ch" }] }) })).toHaveProperty("title");
  });

  test("public repos go to guests in full; failures say why", async () => {
    routes["/repos/pub/lib/issues/1"] = () => json({ html_url: "https://github.com/pub/lib/issues/1", title: "Публичный", state: "open", user: { login: "x" }, labels: [], assignees: [] });
    routes["/repos/pub/lib"] = () => json({ private: false });
    const [c, d] = await make().resolve(findRefs("pub/lib#1 kot/secret#3"));
    expect(linkData(c!, { guest: true, integrations: EMPTY_INTEGRATIONS })).toHaveProperty("title", "Публичный");
    expect(linkData(d!, { guest: false, integrations: EMPTY_INTEGRATIONS })).toMatchObject({ unavailable: "нет доступа или не найдено" });
  });
});
