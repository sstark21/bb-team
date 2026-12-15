// «Мои агенты»: register own agents (handle → bb project and preset), channels, policy.
import { useEffect, useState } from "react";
import { DEFAULT_AGENT_POLICY } from "../lib/protocol";
import type { TeamState } from "../server";
import { btn, btnPrimary, errText, type Rpc } from "./common";

export function AgentsPanel({ data, rpc, onClose }: { data: TeamState; rpc: Rpc; onClose: () => void }) {
  const [lists, setLists] = useState<{ projects: { id: string; name: string }[]; presets: { name: string; label: string }[] } | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  useEffect(() => {
    rpc.call("projects", {}).then(setLists, (e) => setMsg({ text: errText(e), bad: true }));
  }, [rpc]);
  const mine = data.agents.filter((a) => a.mine);
  const others = data.agents.filter((a) => !a.mine);
  const blank = { handle: "", title: "", projectId: "", extraProjectIds: [] as string[], preset: "", policy: DEFAULT_AGENT_POLICY, channels: ["general"] };
  const [form, setForm] = useState(blank);
  const editing = mine.some((a) => a.handle === form.handle);
  const edit = (a: TeamState["agents"][number]) =>
    setForm({ handle: a.handle, title: a.title, projectId: a.local?.project_id ?? "", extraProjectIds: a.local?.extra_project_ids ?? [], preset: a.local?.preset ?? "", policy: a.policy, channels: data.channels.filter((c) => c.agent_ids.includes(a.id)).map((c) => c.name) });
  const save = async () => {
    try {
      const r = await rpc.call("saveAgent", { handle: form.handle, title: form.title, projectId: form.projectId, extraProjectIds: form.extraProjectIds, preset: form.preset || null, policy: form.policy, channels: form.channels });
      setMsg({ text: r.message, bad: false });
      setForm(blank);
    } catch (e) {
      setMsg({ text: errText(e), bad: true });
    }
  };
  const remove = async (handle: string) => {
    try {
      setMsg({ text: (await rpc.call("removeAgent", { handle })).message, bad: false });
    } catch (e) {
      setMsg({ text: errText(e), bad: true });
    }
  };
  const project = (id?: string) => lists?.projects.find((p) => p.id === id)?.name ?? id ?? "-";
  const input = "w-full rounded-md border border-border bg-background px-2 py-1 text-sm";
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-3xl space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">Мои агенты</h2>
          <button type="button" className={btn} onClick={onClose}>
            К каналу
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          Агент запускается только в вашем bb и по вашей подписке. В канал его добавляете только вы. Вызов не от вас идёт в отдельной копии репозитория: агент читает и правит только её, без команд, веба и коннекторов; push, мерж и удаление — только после
          вашего «да» в «Решениях».
        </p>
        {mine.length ? (
          <div className="divide-y divide-border rounded-md border border-border">
            {mine.map((a) => (
              <div key={a.id} className="flex items-center gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    @{a.handle} <span className="font-normal text-muted-foreground">{a.title}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    проект {project(a.local?.project_id)}
                    {a.local?.extra_project_ids.length ? ` (ещё: ${a.local.extra_project_ids.map(project).join(", ")})` : ""}
                    {a.local?.preset ? ` · пресет ${a.local.preset}` : ""} · {a.policy === "owner" ? "отвечает только мне" : "отвечает всем в канале"} ·{" "}
                    {data.channels.filter((c) => c.agent_ids.includes(a.id)).map((c) => `#${c.name}`).join(" ") || "ни в одном канале"}
                    {!a.local ? <span className="text-destructive"> · не настроен в этом bb</span> : null}
                  </div>
                </div>
                <button type="button" className={btn} onClick={() => edit(a)}>
                  Изменить
                </button>
                <button type="button" className={btn} onClick={() => void remove(a.handle)}>
                  Удалить
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-sm text-muted-foreground">У вас пока нет агентов в команде.</div>
        )}
        <div className="space-y-3 rounded-md border border-border p-3">
          <div className="text-sm font-medium">{editing ? `Изменить @${form.handle}` : "Новый агент"}</div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Имя для @ (латиница, цифры, - _ .)</span>
              <input className={input} value={form.handle} disabled={editing} onChange={(e) => setForm({ ...form, handle: e.target.value.toLowerCase() })} placeholder="kot-dev" />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Описание для коллег</span>
              <input className={input} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="ревью и правки в репо сайта" />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Проект bb, где запускать</span>
              <select className={input} value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })}>
                <option value="">— выберите —</option>
                {lists?.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Пресет (провайдер, модель, разрешения)</span>
              <select className={input} value={form.preset} onChange={(e) => setForm({ ...form, preset: e.target.value })}>
                <option value="">по умолчанию проекта</option>
                {lists?.presets.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.label} ({p.name})
                  </option>
                ))}
              </select>
            </label>
            <div className="space-y-1 text-xs md:col-span-2">
              <span className="text-muted-foreground">Другие репозитории агента. Вызов идёт в основной проект; в другой — если в сообщении есть repo:имя-проекта. Открытый для команды агент открывает все отмеченные.</span>
              <div className="flex max-h-32 flex-wrap gap-3 overflow-y-auto pt-1">
                {lists?.projects
                  .filter((p) => p.id !== form.projectId)
                  .map((p) => (
                    <label key={p.id} className="flex items-center gap-1 text-sm">
                      <input type="checkbox" checked={form.extraProjectIds.includes(p.id)} onChange={(e) => setForm({ ...form, extraProjectIds: e.target.checked ? [...form.extraProjectIds, p.id] : form.extraProjectIds.filter((x) => x !== p.id) })} />
                      {p.name}
                    </label>
                  ))}
              </div>
            </div>
            <div className="space-y-1 text-xs">
              <span className="text-muted-foreground">Кто может вызывать</span>
              <label className="flex items-start gap-2 pt-1 text-sm">
                <input type="checkbox" className="mt-1" checked={form.policy === "all"} onChange={(e) => setForm({ ...form, policy: e.target.checked ? "all" : "owner" })} />
                <span>
                  Открыть для команды: вызывать могут все в канале
                  <span className="block text-xs text-muted-foreground">Без галки агент отвечает только вам, а коллега, который его позвал, увидит кнопку «Попросить доступ» (вам придёт сообщение в канал). Вызов коллеги идёт в отдельном клоне репозитория: без команд и веба, читать и править можно только файлы клона. Гость видит ваши глобальные инструкции (CLAUDE.md, AGENTS.md).</span>
                </span>
              </label>
            </div>
            <div className="space-y-1 text-xs">
              <span className="text-muted-foreground">Каналы</span>
              <div className="flex flex-wrap gap-3 pt-1">
                {data.channels.map((c) => (
                  <label key={c.id} className="flex items-center gap-1 text-sm">
                    <input type="checkbox" checked={form.channels.includes(c.name)} onChange={(e) => setForm({ ...form, channels: e.target.checked ? [...form.channels, c.name] : form.channels.filter((x) => x !== c.name) })} />#
                    {c.name}
                  </label>
                ))}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className={btnPrimary} disabled={!form.handle || !form.projectId} onClick={() => void save()}>
              Сохранить
            </button>
            {editing ? (
              <button type="button" className={btn} onClick={() => setForm(blank)}>
                Отмена
              </button>
            ) : null}
            {msg ? <span className={`text-xs ${msg.bad ? "text-destructive" : "text-muted-foreground"}`}>{msg.text}</span> : null}
          </div>
        </div>
        {others.length ? (
          <div className="space-y-1">
            <div className="text-sm font-medium">Агенты коллег</div>
            {others.map((a) => (
              <div key={a.id} className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">@{a.handle}</span> — хозяин @{a.owner}
                {a.title ? ` · ${a.title}` : ""}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

