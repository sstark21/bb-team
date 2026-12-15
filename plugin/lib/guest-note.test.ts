import { describe, expect, test } from "bun:test";
import { teamRules } from "./agent";

describe("guest rules say the result is a patch", () => {
  test("guest rules forbid commit, PR and tests and ask to say so; owner rules do not", () => {
    expect(teamRules("kot", "kot-dev", "guest")).toContain("патч");
    expect(teamRules("kot", "kot-dev", "guest")).toContain("ни открыть PR");
    expect(teamRules("kot", "kot-dev", "owner")).not.toContain("ни открыть PR");
  });
});

import { GUEST_RESULT_NOTE, guestReply, MAX_TEXT } from "./protocol";

describe("guest note", () => {
  test("a long answer is cut so the note always fits in a message", () => {
    const out = guestReply("x".repeat(MAX_TEXT + 500), true);
    expect(out.length).toBeLessThanOrEqual(MAX_TEXT);
    expect(out.endsWith(`_${GUEST_RESULT_NOTE}_`)).toBe(true);
    expect(guestReply("ok", false)).toBe("ok");
  });
});
