// Cards for GitHub and Linear refs, resolved with THIS bb owner's credentials
// and cached in the plugin's SQLite.
//
// Who sees what: every bb resolves the refs it shows with its own person's
// GitHub token (team.env GITHUB_TOKEN, else `gh auth token`, else anonymous —
// public repos only) and Linear key (team.env LINEAR_API_KEY). Cards are never
// sent to the room, so a colleague without access to a private repo sees only
// the link. An agent gets cards resolved by its owner's bb; in a call from a
// colleague only shared content goes in full (see isShared / linkData).
import type { Db } from "./runs";
import type { Integrations } from "./protocol";
import { parseRefKey, type Ref } from "./refs";

export type Tone = "open" | "progress" | "done" | "merged" | "closed" | "draft" | "neutral";
export type CardStatus = "ok" | "no_access" | "error" | "unconfigured";
export type Card = {
  key: string;
  kind: "pr" | "issue" | "commit" | "linear";
  status: CardStatus;
  /** Why there is no card (for the page and the agent). */
  error: string | null;
  url: string | null;
  /** o/r#12, o/r@abc1234, FE-123 */
  label: string;
  title: string | null;
  state: string | null;
  tone: Tone | null;
  author: string | null;
  assignee: string | null;
  ci: "success" | "failure" | "pending" | null;
  ci_failed: string[];
  /** Not public: a GitHub repo that is private, any Linear issue. */
  private: boolean;
  /** owner/repo in lower case (GitHub). */
  repo: string | null;
  /** Linear team key. */
  team: string | null;
  project: string | null;
  labels: string[];
  /** For agents only; the page does not get it. */
  body: string | null;
  branch: string | null;
  priority: string | null;
  fetched_at: number;
};
export type PageCard = Omit<Card, "body">;
export const pageCard = ({ body: _b, ...rest }: Card): PageCard => rest;

export type GithubAuth = { token: string | null; source: "team.env" | "gh" | "none" };
export type UnfurlDeps = {
  db: Db;
  fetch?: typeof fetch;
  github: () => Promise<GithubAuth>;
  linearKey: () => string | null;
  now?: () => number;
  log?: (kind: string, text: string) => void;
};

export const UNFURL_SCHEMA = [`CREATE TABLE IF NOT EXISTS link_cache (key TEXT PRIMARY KEY, card TEXT NOT NULL, fetched_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`];

const MIN = 60_000;
const BODY_MAX = 3000;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cut = (s: string | null | undefined, n: number) => (!s ? null : s.length > n ? `${s.slice(0, n - 1)}…` : s);

class NoAccess extends Error {}
class Unconfigured extends Error {}

/** How long a card stays fresh. Things that change (open PRs, pending CI) are re-read sooner. */
export function ttl(c: Card): number {
  if (c.status === "error") return 2 * MIN;
  if (c.status === "unconfigured") return 10 * MIN;
  if (c.status === "no_access") return 30 * MIN;
  if (c.ci === "pending") return 2 * MIN;
  if (c.kind === "linear") return 10 * MIN;
  if (c.kind === "commit") return 60 * MIN;
  return c.tone === "merged" || c.tone === "closed" ? 60 * MIN : 5 * MIN;
}

const blank = (ref: Ref, now: number): Card => ({
  key: ref.key,
  kind: ref.kind === "linear" ? "linear" : ref.kind === "commit" ? "commit" : "issue",
  status: "ok",
  error: null,
  url: null,
  label: ref.kind === "linear" ? ref.identifier : ref.kind === "commit" ? `${ref.owner}/${ref.repo}@${ref.sha.slice(0, 7)}` : `${ref.owner}/${ref.repo}#${ref.number}`,
  title: null,
  state: null,
  tone: null,
  author: null,
  assignee: null,
  ci: null,
  ci_failed: [],
  private: ref.kind === "linear",
  repo: ref.kind === "linear" ? null : `${ref.owner}/${ref.repo}`.toLowerCase(),
  team: ref.kind === "linear" ? ref.team : null,
  project: null,
  labels: [],
  body: null,
  branch: null,
  priority: null,
  fetched_at: now,
});

type Json = Record<string, unknown>;
const o = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const s = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export class Unfurler {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private inflight = new Map<string, Promise<Card>>();
  private repoPrivate = new Map<string, { value: boolean; at: number }>();
  private githubBlockedUntil = 0;
  private running = 0;
  private waiters: (() => void)[] = [];

  constructor(private readonly d: UnfurlDeps) {
    for (const q of UNFURL_SCHEMA) d.db.exec(q);
    this.fetch = d.fetch ?? fetch;
    this.now = d.now ?? Date.now;
  }

  // ------------------------------------------------------------ cache

  /** Cached cards (fresh or not) for these keys. */
  cached(keys: string[]): Map<string, Card> {
    const out = new Map<string, Card>();
    const q = this.d.db.prepare(`SELECT card FROM link_cache WHERE key = ?`);
    for (const k of new Set(keys)) {
      const r = q.get(k) as { card: string } | undefined;
      if (r) out.set(k, JSON.parse(r.card) as Card);
    }
    return out;
  }
  /** Keys with no card or a stale one. */
  stale(keys: string[]): string[] {
    const q = this.d.db.prepare(`SELECT expires_at FROM link_cache WHERE key = ?`);
    return [...new Set(keys)].filter((k) => {
      const r = q.get(k) as { expires_at: number } | undefined;
      return !r || r.expires_at <= this.now();
    });
  }
  invalidate(key: string) {
    this.d.db.prepare(`UPDATE link_cache SET expires_at = 0 WHERE key = ?`).run(key);
  }
  /** Credentials changed: cards that failed for lack of access are read again. */
  invalidateFailures() {
    this.d.db.prepare(`UPDATE link_cache SET expires_at = 0 WHERE json_extract(card, '$.status') != 'ok'`).run();
  }
  prune() {
    this.d.db.prepare(`DELETE FROM link_cache WHERE fetched_at < ?`).run(this.now() - 14 * 86400_000);
  }
  private store(c: Card) {
    this.d.db
      .prepare(`INSERT INTO link_cache (key, card, fetched_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET card = excluded.card, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`)
      .run(c.key, JSON.stringify(c), c.fetched_at, c.fetched_at + ttl(c));
  }

  // ------------------------------------------------------------ resolve

  /** Fresh cards for these refs: cached if fresh, otherwise read now (at most `timeoutMs`, then the cached one). */
  async resolve(refs: Ref[], timeoutMs = 8000): Promise<Card[]> {
    const staleKeys = new Set(this.stale(refs.map((r) => r.key)));
    const cached = this.cached(refs.map((r) => r.key));
    return Promise.all(
      refs.map(async (ref) => {
        if (!staleKeys.has(ref.key) && cached.has(ref.key)) return cached.get(ref.key)!;
        const timeout = new Promise<null>((ok) => setTimeout(() => ok(null), timeoutMs));
        const got = await Promise.race([this.load(ref), timeout]);
        return got ?? cached.get(ref.key) ?? { ...blank(ref, this.now()), status: "error" as const, error: "не успел получить данные" };
      }),
    );
  }

  /** Read stale keys in the background; `done` runs once after all of them. */
  refresh(keys: string[], done: () => void) {
    const todo = this.stale(keys)
      .filter((k) => !this.inflight.has(k))
      .map(parseRefKey)
      .filter((r): r is Ref => !!r);
    if (!todo.length) return;
    void Promise.allSettled(todo.map((r) => this.load(r))).then(done);
  }

  /** One read per key at a time; four reads at once at most. */
  load(ref: Ref): Promise<Card> {
    const running = this.inflight.get(ref.key);
    if (running) return running;
    const p = (async () => {
      await this.slot();
      try {
        const card = await this.read(ref);
        this.store(card);
        return card;
      } finally {
        this.release();
        this.inflight.delete(ref.key);
      }
    })();
    this.inflight.set(ref.key, p);
    return p;
  }
  private async slot() {
    if (this.running < 4) {
      this.running++;
      return;
    }
    await new Promise<void>((ok) => this.waiters.push(ok));
    this.running++;
  }
  private release() {
    this.running--;
    this.waiters.shift()?.();
  }

  private async read(ref: Ref): Promise<Card> {
    const card = blank(ref, this.now());
    try {
      if (ref.kind === "linear") await this.readLinear(ref, card);
      else if (ref.kind === "commit") await this.readCommit(ref, card);
      else await this.readIssueOrPull(ref, card);
    } catch (e) {
      card.status = e instanceof NoAccess ? "no_access" : e instanceof Unconfigured ? "unconfigured" : "error";
      card.error = cut(errText(e), 200);
      if (card.status === "error") this.d.log?.("unfurl", `${ref.key}: ${card.error}`);
    }
    return card;
  }

  // ------------------------------------------------------------ GitHub

  private async gh(path: string): Promise<Json> {
    if (this.githubBlockedUntil > this.now()) throw new Error(`лимит GitHub API до ${new Date(this.githubBlockedUntil).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`);
    const auth = await this.d.github();
    const headers: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "bb-team-plugin" };
    if (auth.token) headers.authorization = `Bearer ${auth.token}`;
    const res = await this.fetch(`https://api.github.com${path}`, { headers, signal: AbortSignal.timeout(10_000) });
    if (res.ok) return (await res.json()) as Json;
    if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(res.headers.get("x-ratelimit-reset") ?? "0") * 1000;
      this.githubBlockedUntil = reset > this.now() ? reset : this.now() + 10 * MIN;
      throw new Error(auth.token ? "лимит GitHub API" : "лимит GitHub API без токена (60 в час): добавьте GITHUB_TOKEN или войдите в gh");
    }
    if (res.status === 404 || res.status === 403)
      throw new NoAccess(auth.token ? "нет доступа или не найдено" : "нет доступа: это не публичный репозиторий, а токена GitHub нет (GITHUB_TOKEN в team.env или gh auth login)");
    if (res.status === 401) throw new Error(`токен GitHub (${auth.source}) не подошёл`);
    throw new Error(`GitHub HTTP ${res.status}`);
  }

  private async isPrivate(owner: string, repo: string): Promise<boolean> {
    const k = `${owner}/${repo}`.toLowerCase();
    const hit = this.repoPrivate.get(k);
    if (hit && this.now() - hit.at < 60 * MIN) return hit.value;
    const r = await this.gh(`/repos/${owner}/${repo}`);
    const value = r.private !== false || r.visibility === "internal";
    this.repoPrivate.set(k, { value, at: this.now() });
    return value;
  }

  private async ci(owner: string, repo: string, sha: string): Promise<{ ci: Card["ci"]; failed: string[] }> {
    const [runs, status] = await Promise.all([
      this.gh(`/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`).catch(() => ({}) as Json),
      this.gh(`/repos/${owner}/${repo}/commits/${sha}/status`).catch(() => ({}) as Json),
    ]);
    const failed: string[] = [];
    let pending = false;
    let total = 0;
    for (const r of (runs.check_runs as Json[] | undefined) ?? []) {
      total++;
      if (r.status !== "completed") pending = true;
      else if (["failure", "timed_out", "startup_failure", "action_required"].includes(String(r.conclusion))) failed.push(String(r.name));
    }
    for (const st of (status.statuses as Json[] | undefined) ?? []) {
      total++;
      if (st.state === "pending") pending = true;
      else if (st.state === "failure" || st.state === "error") failed.push(String(st.context));
    }
    return { ci: failed.length ? "failure" : pending ? "pending" : total ? "success" : null, failed: [...new Set(failed)].slice(0, 10) };
  }

  private async readIssueOrPull(ref: Extract<Ref, { kind: "github" }>, card: Card) {
    const { owner, repo, number } = ref;
    if (ref.hint !== "pull") {
      const issue = await this.gh(`/repos/${owner}/${repo}/issues/${number}`);
      if (!issue.pull_request) {
        card.kind = "issue";
        card.url = s(issue.html_url);
        const full = s(issue.repository_url)?.match(/\/repos\/([^/]+\/[^/]+)$/)?.[1];
        if (full) card.label = `${full}#${number}`;
        card.title = s(issue.title);
        card.state = issue.state === "open" ? "open" : issue.state_reason === "not_planned" ? "closed: not planned" : "closed";
        card.tone = issue.state === "open" ? "open" : issue.state_reason === "not_planned" ? "closed" : "done";
        card.author = s(o(issue.user).login);
        card.assignee = ((issue.assignees as Json[] | undefined) ?? []).map((a) => String(a.login)).join(", ") || null;
        card.labels = ((issue.labels as Json[] | undefined) ?? []).map((l) => String(typeof l === "string" ? l : l.name)).slice(0, 8);
        card.body = cut(s(issue.body), BODY_MAX);
        card.private = await this.isPrivate(owner, repo);
        return;
      }
    }
    const pr = await this.gh(`/repos/${owner}/${repo}/pulls/${number}`);
    card.kind = "pr";
    card.url = s(pr.html_url);
    const full = s(o(o(pr.base).repo).full_name);
    if (full) card.label = `${full}#${number}`;
    card.title = s(pr.title);
    const merged = !!pr.merged_at;
    card.state = merged ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open";
    card.tone = card.state as Tone;
    card.author = s(o(pr.user).login);
    card.assignee = ((pr.assignees as Json[] | undefined) ?? []).map((a) => String(a.login)).join(", ") || null;
    card.labels = ((pr.labels as Json[] | undefined) ?? []).map((l) => String(l.name)).slice(0, 8);
    card.body = cut(s(pr.body), BODY_MAX);
    card.branch = `${s(o(pr.head).ref) ?? "?"} → ${s(o(pr.base).ref) ?? "?"}${typeof pr.changed_files === "number" ? ` · ${pr.changed_files} файлов, +${pr.additions} −${pr.deletions}` : ""}`;
    card.private = o(o(pr.base).repo).private !== false;
    const sha = s(o(pr.head).sha);
    if (sha && !merged && pr.state === "open") Object.assign(card, (({ ci, failed }) => ({ ci, ci_failed: failed }))(await this.ci(owner, repo, sha)));
  }

  private async readCommit(ref: Extract<Ref, { kind: "commit" }>, card: Card) {
    const c = await this.gh(`/repos/${ref.owner}/${ref.repo}/commits/${ref.sha}`);
    const sha = s(c.sha) ?? ref.sha;
    const message = s(o(c.commit).message) ?? "";
    const [title, ...rest] = message.split("\n");
    card.url = s(c.html_url);
    card.title = cut(title ?? null, 200);
    card.body = cut(rest.join("\n").trim() || null, BODY_MAX);
    card.author = s(o(c.author).login) ?? s(o(o(c.commit).author).name);
    card.label = `${s(c.html_url)?.match(/github\.com\/([^/]+\/[^/]+)\//)?.[1] ?? `${ref.owner}/${ref.repo}`}@${sha.slice(0, 7)}`;
    card.private = await this.isPrivate(ref.owner, ref.repo);
    const { ci, failed } = await this.ci(ref.owner, ref.repo, sha);
    card.ci = ci;
    card.ci_failed = failed;
    card.state = ci === "failure" ? "CI упал" : ci === "pending" ? "CI идёт" : ci === "success" ? "CI зелёный" : null;
    card.tone = ci === "failure" ? "closed" : ci === "pending" ? "progress" : ci === "success" ? "open" : "neutral";
  }

  // ------------------------------------------------------------ Linear

  async linearGql<T = Json>(query: string, variables: Json = {}): Promise<T> {
    const key = this.d.linearKey();
    if (!key) throw new Unconfigured("нет ключа Linear (LINEAR_API_KEY в team.env)");
    const res = await this.fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: key, "user-agent": "bb-team-plugin" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = o(await res.json().catch(() => ({})));
    const errors = (body.errors as Json[] | undefined) ?? [];
    if (res.status === 401 || errors.some((e) => o(e.extensions).code === "AUTHENTICATION_ERROR")) throw new Error("ключ Linear не подошёл");
    if (errors.length) {
      const msg = String(errors[0]!.message ?? "ошибка Linear");
      if (/not found|could not find|entity not found/i.test(msg)) throw new NoAccess("нет доступа или не найдено");
      throw new Error(`Linear: ${msg}`);
    }
    if (!res.ok) throw new Error(`Linear HTTP ${res.status}`);
    return o(body.data) as T;
  }

  private async readLinear(ref: Extract<Ref, { kind: "linear" }>, card: Card) {
    const data = await this.linearGql(
      `query($id: String!) { issue(id: $id) { identifier title url description priorityLabel state { name type } assignee { name displayName } creator { name } team { key } project { name } labels { nodes { name } } } }`,
      { id: ref.identifier },
    );
    const i = o(data.issue);
    if (!i.identifier) throw new NoAccess("нет доступа или не найдено");
    const st = o(i.state);
    card.label = String(i.identifier);
    card.url = s(i.url);
    card.title = s(i.title);
    card.state = s(st.name);
    card.tone = st.type === "started" ? "progress" : st.type === "completed" ? "done" : st.type === "canceled" ? "closed" : "neutral";
    card.assignee = s(o(i.assignee).displayName) ?? s(o(i.assignee).name);
    card.author = s(o(i.creator).name);
    card.team = s(o(i.team).key) ?? ref.team;
    card.project = s(o(i.project).name);
    card.labels = ((o(i.labels).nodes as Json[] | undefined) ?? []).map((l) => String(l.name)).slice(0, 8);
    card.priority = s(i.priorityLabel);
    card.body = cut(s(i.description), BODY_MAX);
  }

  /** Teams the Linear key can see (for bare FE-123 and the «create issue» form). Cached 6 h. */
  async linearTeams(force = false): Promise<{ id: string; key: string; name: string }[]> {
    if (!this.d.linearKey()) return [];
    const row = this.d.db.prepare(`SELECT card, expires_at FROM link_cache WHERE key = 'linear:teams'`).get() as { card: string; expires_at: number } | undefined;
    if (row && !force && row.expires_at > this.now()) return JSON.parse(row.card);
    try {
      const data = await this.linearGql<{ teams: { nodes: { id: string; key: string; name: string }[] } }>(`query { teams(first: 100) { nodes { id key name } } }`);
      const teams = data.teams.nodes.map((t) => ({ id: t.id, key: t.key, name: t.name }));
      this.d.db
        .prepare(`INSERT INTO link_cache (key, card, fetched_at, expires_at) VALUES ('linear:teams', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET card = excluded.card, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`)
        .run(JSON.stringify(teams), this.now(), this.now() + 360 * MIN);
      return teams;
    } catch (e) {
      this.d.log?.("unfurl", `linear teams: ${errText(e)}`);
      return row ? JSON.parse(row.card) : [];
    }
  }
  /** Team keys from the cache only (sync, for parsing messages). */
  linearTeamKeysCached(): string[] {
    const row = this.d.db.prepare(`SELECT card FROM link_cache WHERE key = 'linear:teams'`).get() as { card: string } | undefined;
    return row ? (JSON.parse(row.card) as { key: string }[]).map((t) => t.key) : [];
  }

  async createLinearIssue(input: { teamId: string; title: string; description: string }): Promise<{ identifier: string; title: string; url: string }> {
    const data = await this.linearGql<{ issueCreate: { success: boolean; issue: { identifier: string; title: string; url: string } | null } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier title url } } }`,
      { input },
    );
    if (!data.issueCreate?.success || !data.issueCreate.issue) throw new Error("Linear не создал задачу");
    return data.issueCreate.issue;
  }

  async linearViewer(): Promise<string | null> {
    const data = await this.linearGql<{ viewer: { name: string } }>(`query { viewer { name } }`);
    return data.viewer?.name ?? null;
  }
}

// ------------------------------------------------------------------ agents

/** Content the team shares: public GitHub, repos and Linear teams the room admin listed or routed. */
export function isShared(c: Card, i: Integrations): boolean {
  if (c.kind === "linear") {
    const team = (c.team ?? "").toUpperCase();
    const project = (c.project ?? "").toLowerCase();
    return (
      i.shared.some((x) => x.kind === "linear" && x.key === team) ||
      i.linear_routes.some((r) => (r.kind === "team" && r.key === team) || (r.kind === "project" && !!project && r.key === project))
    );
  }
  if (!c.private) return true;
  const repo = c.repo ?? "";
  const owner = repo.split("/")[0];
  return i.shared.some((x) => x.kind === "github" && (x.key === repo || x.key === `${owner}/*`));
}

export const WITHHELD =
  "приватное: хозяин видит, но в вызове не от хозяина содержимое не передаётся. Не открывай это сам (gh, Linear, браузер) и не пересказывай без «да» хозяина через ask_owner.";

/** One ref as data for the agent's prompt. Guest calls get full content only for shared sources. */
export function linkData(c: Card, opts: { guest: boolean; integrations: Integrations }) {
  const base = { ref: c.label, kind: c.kind, url: c.url };
  if (c.status !== "ok") return { ...base, unavailable: c.error ?? c.status };
  if (opts.guest && !isShared(c, opts.integrations)) return { ...base, withheld: WITHHELD };
  return {
    ...base,
    title: c.title,
    state: c.state,
    ...(c.author ? { author: c.author } : {}),
    ...(c.assignee ? { assignee: c.assignee } : {}),
    ...(c.ci ? { ci: c.ci } : {}),
    ...(c.ci_failed.length ? { failing_checks: c.ci_failed } : {}),
    ...(c.branch ? { branch: c.branch } : {}),
    ...(c.priority ? { priority: c.priority } : {}),
    ...(c.project ? { project: c.project } : {}),
    ...(c.labels.length ? { labels: c.labels } : {}),
    ...(c.body ? { body: c.body } : {}),
  };
}
export type LinkData = ReturnType<typeof linkData>;
