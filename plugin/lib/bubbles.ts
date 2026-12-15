// Pure helpers of the chat bubbles: series grouping, date labels, stable name colours.

/** Messages of one author closer than this form one series. */
export const SERIES_GAP_MS = 5 * 60_000;

export type SeriesItem = { author_kind: string; author_id: string; created_at: number };
export type Position = { /** first bubble of a series: the name goes here */ first: boolean; /** last bubble: the tail and the avatar go here */ last: boolean; /** a date separator goes before this message */ newDay: boolean };

const dayKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

const sameSeries = (a: SeriesItem, b: SeriesItem, gap: number) => a.author_kind === b.author_kind && a.author_id === b.author_id && dayKey(a.created_at) === dayKey(b.created_at) && Math.abs(b.created_at - a.created_at) <= gap;

/** Where each message sits in its series. A new day always starts a new series. */
export function seriesPositions(items: SeriesItem[], gap = SERIES_GAP_MS): Position[] {
  return items.map((m, i) => {
    const prev = items[i - 1];
    const next = items[i + 1];
    return {
      first: !prev || !sameSeries(prev, m, gap),
      last: !next || !sameSeries(m, next, gap),
      newDay: !prev || dayKey(prev.created_at) !== dayKey(m.created_at),
    };
  });
}

const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

/** «Сегодня», «Вчера», «12 декабря» (with the year when it is not this one). */
export function dayLabel(ms: number, now = Date.now()): string {
  if (dayKey(ms) === dayKey(now)) return "Сегодня";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(ms) === dayKey(yesterday.getTime())) return "Вчера";
  const d = new Date(ms);
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date(now).getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** Same person, same hue: the name colour does not depend on the order of messages. */
export function nameHue(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0) % 360;
}
