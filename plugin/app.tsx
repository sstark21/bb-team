// bb-plugin-team: the «Команда» page. Channels and people on the left, the
// channel feed with a composer in the middle, a thread on the right.
// Data comes from the plugin server (local mirror); the server publishes
// "changed" and the page refetches. Components live in ui/.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { TeamState, rpcContract } from "./server";
import { AgentsPanel } from "./ui/agents";
import { btn, errText, type Mentionable } from "./ui/common";
import { CallWindow, StartCallButton } from "./ui/calls";
import { Composer } from "./ui/composer";
import { Feed } from "./ui/feed";
import { ThreadPanel } from "./ui/thread";
import { UpdateBanner, UpdateFooter } from "./ui/update";

function useTeamState(channel: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<TeamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      rpc.call("state", { channel }).then(
        (d) => (setData(d), setError(null)),
        (e) => setError(errText(e)),
      ),
    [rpc, channel],
  );
  useEffect(() => {
    void load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);
  useRealtime("changed", () => void load());
  return { data, error, load, rpc };
}


// ------------------------------------------------------------------ page

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-0.5">
      <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function NotConfigured({ data }: { data: TeamState }) {
  return (
    <div className="mx-auto max-w-2xl space-y-3 p-6 text-sm">
      <h2 className="text-base font-semibold">Подключите командный чат</h2>
      <p>{data.connection.error}</p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>Получите у администратора адрес и личный токен (он выдаётся командой team-admin member add).</li>
        <li>
          Попросите агента в любом треде: «подключи командный чат», или выполните сами:
          <pre className="mt-1 overflow-x-auto rounded-md bg-muted p-2 text-xs">bb secret request TEAM_URL TEAM_TOKEN --purpose "Командный чат" --write-env ~/.bb/plugins/team/team.env{"\n"}bb plugin reload team</pre>
        </li>
      </ol>
    </div>
  );
}

function TeamPage({ subPath }: { subPath: string }) {
  const nav = useBbNavigate();
  const channel = decodeURIComponent(subPath.split("/")[0] || "general");
  const { data, error, rpc, load } = useTeamState(channel);
  const [threadId, setThreadId] = useState<number | null>(null);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [version, setVersion] = useState(0);
  useRealtime("changed", () => {
    setVersion((v) => v + 1);
  });

  const lastId = data?.messages.at(-1)?.id ?? 0;
  useEffect(() => {
    if (data?.channel && document.visibilityState === "visible") void rpc.call("markRead", { channel: data.channel });
  }, [rpc, data?.channel, lastId]);

  const mentionables = useMemo<Mentionable[]>(
    () => [
      ...(data?.members ?? []).filter((m) => !m.revoked && m.id !== data?.me?.id).map((m) => ({ handle: m.name, hint: m.online ? "в сети" : "человек" })),
      ...(data?.agents ?? [])
        .filter((a) => data?.channels.find((c) => c.name === data.channel)?.agent_ids.includes(a.id))
        .map((a) => ({ handle: a.handle, hint: `агент @${a.owner}${a.title ? ` · ${a.title}` : ""}` })),
    ],
    [data],
  );

  if (!data) return <div className="p-6 text-sm text-muted-foreground">{error ?? "Загружаю…"}</div>;
  if (!data.configured) return <NotConfigured data={data} />;
  const ch = data.channels.find((c) => c.name === data.channel);
  const conn = data.connection;
  const disabled = !data.me;
  const myAgents = data.agents.filter((a) => a.mine && a.local).map((a) => a.handle);

  return (
    <div className="flex h-full min-h-0">
      <CallWindow />
      <aside className="flex w-56 shrink-0 flex-col gap-4 overflow-y-auto border-r border-border p-2 pt-3">
        <Section title="Каналы">
          {data.channels.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => (setAgentsOpen(false), setThreadId(null), nav.toPluginPanel("team", { subPath: c.name }))}
              className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-sm ${c.name === data.channel && !agentsOpen ? "bg-muted font-medium" : "hover:bg-muted/60"}`}
            >
              <span># {c.name}</span>
              {c.unread ? <span className="rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground">{c.unread}</span> : null}
            </button>
          ))}
        </Section>
        <Section title="Люди">
          {data.members
            .filter((m) => !m.revoked)
            .map((m) => (
              <div key={m.id} className="flex items-center gap-2 px-2 py-0.5 text-sm">
                <span className={`size-2 rounded-full ${m.online ? "bg-green-500" : "bg-muted-foreground/40"}`} title={m.online ? "в сети" : "не в сети"} />
                <span className={m.online ? "" : "text-muted-foreground"}>
                  {m.name}
                  {m.id === data.me?.id ? " (вы)" : ""}
                </span>
              </div>
            ))}
        </Section>
        <Section title="Агенты">
          {data.agents.map((a) => (
            <div key={a.id} className="px-2 py-0.5 text-sm" title={a.title}>
              <span className="text-primary">✦</span> {a.handle} <span className="text-xs text-muted-foreground">· {a.owner}</span>
            </div>
          ))}
          <button type="button" className="mt-1 w-full rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground" onClick={() => setAgentsOpen(true)}>
            ⚙ Мои агенты
          </button>
        </Section>
        <UpdateFooter update={data.update} rpc={rpc} reload={load} />
      </aside>

      {agentsOpen ? (
        <AgentsPanel data={data} rpc={rpc} onClose={() => setAgentsOpen(false)} />
      ) : (
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-3 border-b border-border px-4 py-2">
            <div className="text-sm font-semibold"># {data.channel}</div>
            {ch?.topic ? <div className="truncate text-xs text-muted-foreground">{ch.topic}</div> : null}
            <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
              <StartCallButton rpc={rpc} channel={data.channel} disabled={disabled} />
              <span className={`size-2 rounded-full ${conn.state === "online" ? "bg-green-500" : conn.state === "connecting" ? "bg-yellow-500" : "bg-red-500"}`} />
              {conn.state === "online" ? `в сети как @${data.me?.name}` : conn.state === "connecting" ? "подключаюсь…" : `нет связи${conn.error ? `: ${conn.error}` : ""}`}
              {conn.state !== "online" ? (
                <button type="button" className={btn} onClick={() => void rpc.call("reconnect", {}).then(load)}>
                  Переподключить
                </button>
              ) : null}
            </div>
          </div>
          <UpdateBanner update={data.update} upgradeNeeded={data.upgradeNeeded} minVersion={data.server?.minPluginVersion ?? null} rpc={rpc} reload={load} />
          <div className="min-h-0 flex-1 overflow-y-auto px-2">
            <Feed messages={data.messages} invocations={data.invocations} cards={data.cards} rpc={rpc} onOpenThread={setThreadId} tasks={data.tasks} calls={data.calls} agents={myAgents} linear={data.linear} meId={data.me?.id} />
          </div>
          <Composer rpc={rpc} channel={data.channel} rootId={null} mentionables={mentionables} disabled={disabled} placeholder={`Написать в #${data.channel}… (@ — упомянуть человека или агента)`} />
        </main>
      )}
      {threadId !== null && !agentsOpen ? (
        <ThreadPanel rpc={rpc} rootId={threadId} channel={data.channel} mentionables={mentionables} disabled={disabled} onClose={() => setThreadId(null)} version={version} agents={myAgents} linear={data.linear} meId={data.me?.id} />
      ) : null}
    </div>
  );
}

function useTeamBadge() {
  const rpc = useRpc<typeof rpcContract>();
  const [n, setN] = useState(0);
  const load = useCallback(() => {
    rpc.call("unread", {}).then((r) => setN(r.total), () => {});
  }, [rpc]);
  useEffect(() => {
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);
  useRealtime("changed", () => {
    load();
  });
  if (!n) return null;
  return { text: String(n), tone: "neutral" as const, label: `Команда: непрочитанных ${n}` };
}

function TeamIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z" />
      <circle cx="9" cy="12" r="0.8" fill="currentColor" />
      <circle cx="12.5" cy="12" r="0.8" fill="currentColor" />
      <circle cx="16" cy="12" r="0.8" fill="currentColor" />
    </svg>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: "team/team", component: TeamIcon });
  app.slots.navPanel({ id: "team", title: "Команда", icon: "team/team", path: "team", component: TeamPage, experimental_useBadge: useTeamBadge });
});
