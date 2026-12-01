// References to GitHub and Linear in chat text.
//
//   https://github.com/o/r/pull/12, …/issues/12, …/commit/<sha>, o/r#12
//   https://linear.app/<ws>/issue/FE-123/…, FE-123 (only for known team keys)
//
// A ref has a canonical key: gh:o/r#12 (an issue or a PR, GitHub numbers them
// together), gh:o/r@<sha> (a commit), lin:FE-123. Fenced code blocks are skipped.

export type Ref =
  | { kind: "github"; key: string; owner: string; repo: string; number: number; hint: "pull" | "issue" | null }
  | { kind: "commit"; key: string; owner: string; repo: string; sha: string }
  | { kind: "linear"; key: string; identifier: string; team: string };

/** At most this many refs of one message become cards. */
export const MAX_REFS_PER_MESSAGE = 5;

const OWNER = String.raw`[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})`;
const REPO = String.raw`[A-Za-z0-9._-]{1,100}`;
const GH_URL = new RegExp(String.raw`https?://(?:www\.)?github\.com/(${OWNER})/(${REPO})/(pull|issues|commit)/([0-9a-f]{7,40}|\d{1,7})(?![\w-])`, "gi");
// o/r#12 not inside a URL or a path: no / . or word char right before
const GH_SHORT = new RegExp(String.raw`(?<![\w./-])(${OWNER})/(${REPO})#(\d{1,7})\b`, "g");
const LINEAR_URL = /https?:\/\/linear\.app\/[A-Za-z0-9_-]+\/issue\/([A-Z][A-Z0-9]{0,9})-(\d{1,7})\b/g;
// FE-123 as a word: not in a URL, path, version or another identifier
const LINEAR_KEY = /(?<![\w./#-])([A-Z][A-Z0-9]{0,9})-(\d{1,7})(?![\w-]|\.\d)/g;

const repoName = (r: string) => r.replace(/\.git$/i, "");

/** Text with fenced code blocks blanked out (positions kept). */
function withoutFences(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, (m) => " ".repeat(m.length));
}

export function githubKey(owner: string, repo: string, number: number) {
  return `gh:${owner.toLowerCase()}/${repoName(repo).toLowerCase()}#${number}`;
}

/**
 * Refs in a message, in order of appearance, unique by key.
 * `linearTeams`: team keys a bare FE-123 may use (the viewer's Linear teams and
 * the room's routed teams); without it only Linear URLs count.
 */
export function findRefs(text: string, linearTeams: ReadonlySet<string> = new Set(), limit = MAX_REFS_PER_MESSAGE): Ref[] {
  const src = withoutFences(text);
  const found: { at: number; ref: Ref }[] = [];
  for (const m of src.matchAll(GH_URL)) {
    const [, owner, repoRaw, type, id] = m;
    const repo = repoName(repoRaw!);
    if (type!.toLowerCase() === "commit") {
      if (!/^[0-9a-f]{7,40}$/i.test(id!)) continue;
      found.push({ at: m.index!, ref: { kind: "commit", key: `gh:${owner!.toLowerCase()}/${repo.toLowerCase()}@${id!.toLowerCase()}`, owner: owner!, repo, sha: id!.toLowerCase() } });
    } else {
      if (!/^\d+$/.test(id!)) continue;
      const n = Number(id);
      found.push({ at: m.index!, ref: { kind: "github", key: githubKey(owner!, repo, n), owner: owner!, repo, number: n, hint: type!.toLowerCase() === "pull" ? "pull" : "issue" } });
    }
  }
  for (const m of src.matchAll(GH_SHORT)) {
    const [, owner, repo, num] = m;
    const n = Number(num);
    found.push({ at: m.index!, ref: { kind: "github", key: githubKey(owner!, repo!, n), owner: owner!, repo: repoName(repo!), number: n, hint: null } });
  }
  for (const m of src.matchAll(LINEAR_URL)) {
    const id = `${m[1]}-${Number(m[2])}`;
    found.push({ at: m.index!, ref: { kind: "linear", key: `lin:${id}`, identifier: id, team: m[1]! } });
  }
  if (linearTeams.size)
    for (const m of src.matchAll(LINEAR_KEY)) {
      if (!linearTeams.has(m[1]!)) continue;
      const id = `${m[1]}-${Number(m[2])}`;
      found.push({ at: m.index!, ref: { kind: "linear", key: `lin:${id}`, identifier: id, team: m[1]! } });
    }
  found.sort((a, b) => a.at - b.at);
  const out: Ref[] = [];
  const seen = new Set<string>();
  for (const { ref } of found) {
    if (seen.has(ref.key)) continue;
    seen.add(ref.key);
    out.push(ref);
    if (out.length >= limit) break;
  }
  return out;
}

/** Rebuild a ref from its key (the page asks for cards by key). */
export function parseRefKey(key: string): Ref | null {
  let m = key.match(/^gh:([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9._-]{1,100})#(\d{1,7})$/);
  if (m) return { kind: "github", key, owner: m[1]!, repo: m[2]!, number: Number(m[3]), hint: null };
  m = key.match(/^gh:([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9._-]{1,100})@([0-9a-f]{7,40})$/);
  if (m) return { kind: "commit", key, owner: m[1]!, repo: m[2]!, sha: m[3]! };
  m = key.match(/^lin:([A-Z][A-Z0-9]{0,9})-(\d{1,7})$/);
  if (m) return { kind: "linear", key, identifier: `${m[1]}-${m[2]}`, team: m[1]! };
  return null;
}
