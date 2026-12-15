// «Сделать PR»: the owner turns a guest call's patch into a branch and a pull request.
// The plugin does it after the owner's click; the guest gets no new rights.
import { execFile } from "node:child_process";
import { scrubSecrets } from "./agent";

/** `owner/repo` of a GitHub remote URL (https, ssh or git@), else null. */
export function githubRepo(url: string): string | null {
  const m = url.trim().match(/^(?:https:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** A branch name no one else is likely to have: `team/<agent>-<what>-<call id tail>`. */
export function prBranch(agent: string, title: string, invocationId: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30).replace(/-+$/, "");
  const tail = invocationId.replace(/[^A-Za-z0-9]/g, "").slice(-6) || "x";
  return `team/${agent.replace(/[^A-Za-z0-9_-]/g, "") || "agent"}-${slug ? `${slug}-` : ""}${tail}`;
}

export const defaultPrTitle = (reply: string, agent: string): string => {
  const first = reply.split("\n").map((l) => l.replace(/^[#>*\s_-]+/, "").trim()).find((l) => l && !l.startsWith("Вызов коллеги")) ?? "";
  return (first || `Патч от @${agent}`).slice(0, 100);
};

export const prBody = (o: { agent: string; owner: string; requester: string | null; channel: string; rootId: number; stat: string }): string =>
  [
    `Патч гостевого вызова агента @${o.agent} (владелец: ${o.owner}${o.requester ? `, просил: ${o.requester}` : ""}) в командном чате, #${o.channel}, ветка сообщения ${o.rootId}.`,
    "Гость не запускал тесты и не коммитил: владелец просмотрел diff и подтвердил PR в плагине.",
    "",
    "```",
    o.stat.trim(),
    "```",
  ].join("\n");

const GH = ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"];

/** `gh pr create` for a pushed branch; returns the PR URL. */
export async function ghPrCreate(o: { repo: string; head: string; base: string; title: string; body: string; cwd: string }): Promise<string> {
  const args = ["pr", "create", "--repo", o.repo, "--head", o.head, "--base", o.base, "--title", o.title, "--body", o.body];
  let last: unknown = null;
  for (const bin of GH) {
    try {
      const out = await new Promise<string>((ok, fail) => execFile(bin, args, { cwd: o.cwd, timeout: 60_000 }, (e, stdout, stderr) => (e ? fail(Object.assign(e, { stderr })) : ok(stdout))));
      const url = out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0];
      if (!url) throw new Error(`gh не вернул ссылку на PR: ${out.trim().slice(0, 200)}`);
      return url;
    } catch (e) {
      if ((e as { code?: unknown }).code === "ENOENT") {
        last = e;
        continue;
      }
      const err = e as { stderr?: string; message?: string };
      throw new Error(scrubSecrets((err.stderr || err.message || String(e)).trim()).slice(0, 500));
    }
  }
  throw new Error(`gh не найден (${(last as Error | null)?.message ?? ""}): установите GitHub CLI и войдите (gh auth login)`);
}
