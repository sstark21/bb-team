import { describe, expect, test } from "bun:test";
import { dayLabel, nameHue, seriesPositions, SERIES_GAP_MS } from "./bubbles";

const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo, d, h, mi).getTime();
const m = (author_id: string, created_at: number, author_kind = "member") => ({ author_kind, author_id, created_at });

describe("seriesPositions", () => {
  test("one author in a row: first, middle, last", () => {
    const t = at(2026, 11, 15);
    const p = seriesPositions([m("a", t), m("a", t + 60_000), m("a", t + 120_000)]);
    expect(p.map((x) => [x.first, x.last])).toEqual([
      [true, false],
      [false, false],
      [false, true],
    ]);
  });
  test("another author or a long pause breaks the series", () => {
    const t = at(2026, 11, 15);
    const p = seriesPositions([m("a", t), m("b", t + 1000), m("b", t + 1000 + SERIES_GAP_MS + 1)]);
    expect(p.map((x) => [x.first, x.last])).toEqual([
      [true, true],
      [true, true],
      [true, true],
    ]);
  });
  test("a person and an agent with the same id are different authors", () => {
    const t = at(2026, 11, 15);
    expect(seriesPositions([m("x", t), m("x", t + 1, "agent")]).map((x) => x.first)).toEqual([true, true]);
  });
  test("a new day separates and breaks the series", () => {
    const p = seriesPositions([m("a", at(2026, 11, 14, 23, 59)), m("a", at(2026, 11, 15, 0, 1))]);
    expect(p.map((x) => x.newDay)).toEqual([true, true]);
    expect(p[0]!.last).toBe(true);
  });
  test("empty list", () => expect(seriesPositions([])).toEqual([]));
});

describe("dayLabel", () => {
  const now = at(2026, 11, 15);
  test("today, yesterday, date", () => {
    expect(dayLabel(at(2026, 11, 15, 3), now)).toBe("Сегодня");
    expect(dayLabel(at(2026, 11, 14, 23), now)).toBe("Вчера");
    expect(dayLabel(at(2026, 11, 12), now)).toBe("12 декабря");
  });
  test("another year is spelled out", () => expect(dayLabel(at(2025, 11, 12), now)).toBe("12 декабря 2025"));
  test("yesterday across a month boundary", () => expect(dayLabel(at(2026, 10, 30), at(2026, 11, 1))).toBe("Вчера"));
});

test("nameHue is stable and in range", () => {
  expect(nameHue("m_1")).toBe(nameHue("m_1"));
  expect(nameHue("m_1")).toBeGreaterThanOrEqual(0);
  expect(nameHue("m_1")).toBeLessThan(360);
  expect(nameHue("m_1")).not.toBe(nameHue("m_2"));
});
