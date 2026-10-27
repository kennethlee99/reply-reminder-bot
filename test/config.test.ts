import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "../src/config";

const secrets = { SLACK_BOT_TOKEN: "xoxb-test", SLACK_SIGNING_SECRET: "shh" };

describe("parseConfig", () => {
  it("applies the agreed defaults", () => {
    const config = parseConfig(secrets);
    expect(config.schedule).toEqual({
      timeZone: "Asia/Kuala_Lumpur",
      workdays: new Set([1, 2, 3, 4, 5]),
      startMinute: 540,
      endMinute: 1380,
      gapMs: [7_200_000, 10_800_000, 14_400_000, 10_800_000],
    });
  });

  it("reads overrides", () => {
    const config = parseConfig({
      ...secrets,
      WORKDAYS: "Mon, Wed",
      WORK_START: "8:30",
      WORK_END: "17:00",
      TIMEZONE: "Europe/London",
      GAP_HOURS: "1.5,6",
    });
    expect(config.schedule).toEqual({
      timeZone: "Europe/London",
      workdays: new Set([1, 3]),
      startMinute: 510,
      endMinute: 1020,
      gapMs: [5_400_000, 21_600_000],
    });
  });

  it("lists every problem at once", () => {
    const failure = (() => {
      try {
        parseConfig({ WORKDAYS: "Mon,Funday", WORK_START: "9am", TIMEZONE: "Mars/Olympus", GAP_HOURS: "2,0" });
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(ConfigError);
    const problems = (failure as ConfigError).problems.join("\n");
    for (const expected of ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "Funday", "WORK_START", "Mars/Olympus", "GAP_HOURS"]) {
      expect(problems).toContain(expected);
    }
  });

  it("rejects a window that ends before it starts", () => {
    expect(() => parseConfig({ ...secrets, WORK_START: "18:00", WORK_END: "09:00" })).toThrow(/WORK_END/);
  });
});
