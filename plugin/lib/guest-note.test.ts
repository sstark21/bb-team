import { describe, expect, test } from "bun:test";
import { teamRules } from "./agent";

describe("guest rules say the result is a patch", () => {
  test("guest rules forbid commit, PR and tests and ask to say so; owner rules do not", () => {
    expect(teamRules("kot", "kot-dev", "guest")).toContain("патч");
    expect(teamRules("kot", "kot-dev", "guest")).toContain("ни открыть PR");
    expect(teamRules("kot", "kot-dev", "owner")).not.toContain("ни открыть PR");
  });
});
