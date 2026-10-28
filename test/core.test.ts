import { describe, expect, it } from "vitest";
import {
  compareSlackTs,
  decide,
  extractMentions,
  inWindow,
  nextDue,
  reminderText,
  type PendingMention,
  type Schedule,
} from "../src/core";

const HOUR = 3_600_000;

const schedule: Schedule = {
  timeZone: "Asia/Kuala_Lumpur",
  workdays: new Set([1, 2, 3, 4, 5]),
  startMinute: 9 * 60,
  endMinute: 23 * 60,
  gapMs: [2 * HOUR, 3 * HOUR, 4 * HOUR, 3 * HOUR],
};

// 2026-10-26 is a Monday.
const kl = (iso: string) => Date.parse(`${iso}+08:00`);

describe("extractMentions", () => {
  it("returns each directly mentioned user once", () => {
    expect(extractMentions("hi <@U111> and <@W222>, again <@U111>", "UAUTHOR")).toEqual(["U111", "W222"]);
  });

  it("accepts the labelled form", () => {
    expect(extractMentions("<@U111|alice> look", "UAUTHOR")).toEqual(["U111"]);
  });

  it("skips the author mentioning themself", () => {
    expect(extractMentions("note to self <@UAUTHOR> cc <@U111>", "UAUTHOR")).toEqual(["U111"]);
  });

  it("ignores usergroups, @here, @channel and channel links", () => {
    expect(extractMentions("<!subteam^S123|@eng> <!here> <!channel> <#C123|general>", "UAUTHOR")).toEqual([]);
  });
});

describe("compareSlackTs", () => {
  it("orders by seconds then microseconds", () => {
    expect(compareSlackTs("1700000000.000200", "1700000000.000100")).toBe(1);
    expect(compareSlackTs("1700000000.000100", "1700000001.000000")).toBe(-1);
    expect(compareSlackTs("1700000000.000100", "1700000000.000100")).toBe(0);
  });
});

describe("inWindow", () => {
  it("includes the start and excludes the end", () => {
    expect(inWindow(kl("2026-10-26T09:00:00"), schedule)).toBe(true);
    expect(inWindow(kl("2026-10-26T08:59:59"), schedule)).toBe(false);
    expect(inWindow(kl("2026-10-26T22:59:59"), schedule)).toBe(true);
    expect(inWindow(kl("2026-10-26T23:00:00"), schedule)).toBe(false);
  });

  it("excludes weekends", () => {
    expect(inWindow(kl("2026-10-31T12:00:00"), schedule)).toBe(false);
  });
});

describe("nextDue", () => {
  it("adds the first gap when the candidate is inside the window", () => {
    expect(nextDue(kl("2026-10-26T10:00:00"), 0, schedule)).toEqual({
      dueAt: kl("2026-10-26T12:00:00"),
      nextGapIndex: 1,
    });
  });

  it("rolls an after-hours candidate to 09:00 the next workday and restarts the gaps", () => {
    expect(nextDue(kl("2026-10-26T21:30:00"), 2, schedule)).toEqual({
      dueAt: kl("2026-10-27T09:00:00"),
      nextGapIndex: 0,
    });
  });

  it("treats a candidate at exactly the window end as after hours", () => {
    expect(nextDue(kl("2026-10-26T21:00:00"), 0, schedule)).toEqual({
      dueAt: kl("2026-10-27T09:00:00"),
      nextGapIndex: 0,
    });
  });

  it("rolls Friday 22:30 to Monday 09:00", () => {
    expect(nextDue(kl("2026-10-30T22:30:00"), 1, schedule)).toEqual({
      dueAt: kl("2026-11-02T09:00:00"),
      nextGapIndex: 0,
    });
  });

  it("rolls an early-morning candidate to 09:00 the same day", () => {
    const overnight: Schedule = { ...schedule, gapMs: [4 * HOUR] };
    expect(nextDue(kl("2026-10-27T01:00:00"), 0, overnight).dueAt).toBe(kl("2026-10-27T09:00:00"));
  });

  it("cycles the gaps 2,3,4,3,2", () => {
    const allDay: Schedule = { ...schedule, startMinute: 0, endMinute: 24 * 60 };
    let at = kl("2026-10-26T00:00:00");
    let index = 0;
    const gapsHours: number[] = [];
    for (let i = 0; i < 5; i++) {
      const next = nextDue(at, index, allDay);
      gapsHours.push((next.dueAt - at) / HOUR);
      at = next.dueAt;
      index = next.nextGapIndex;
    }
    expect(gapsHours).toEqual([2, 3, 4, 3, 2]);
  });

  it("converts local time correctly across a DST change", () => {
    const newYork: Schedule = { ...schedule, timeZone: "America/New_York" };
    // US clocks fall back on 2026-11-01, so 09:00 on Monday 2026-11-02 is 14:00Z.
    expect(nextDue(Date.parse("2026-10-30T23:00:00-04:00"), 0, newYork).dueAt).toBe(
      Date.parse("2026-11-02T14:00:00Z"),
    );
  });
});

describe("decide", () => {
  const pending: PendingMention = {
    channelId: "C1",
    threadTs: "1.0",
    userId: "U1",
    mentionTs: "1.0",
    authorId: "U2",
    permalink: "https://example.slack.com/archives/C1/p1",
    createdAt: kl("2026-10-26T10:00:00"),
    nextDueAt: kl("2026-10-26T12:00:00"),
    remindersSent: 0,
    gapIndex: 1,
    status: "PENDING",
  };

  it("reminds when due inside the window", () => {
    expect(decide(pending, kl("2026-10-26T12:00:00"), schedule)).toEqual({ kind: "remind" });
  });

  it("waits before the due time", () => {
    expect(decide(pending, kl("2026-10-26T11:59:59"), schedule)).toEqual({ kind: "wait" });
  });

  it("waits when due but outside the window, so a late cron never DMs after hours", () => {
    expect(decide(pending, kl("2026-10-26T23:05:00"), schedule)).toEqual({ kind: "wait" });
    expect(decide(pending, kl("2026-10-31T12:00:00"), schedule)).toEqual({ kind: "wait" });
  });

  it("waits for anything that is not pending", () => {
    for (const status of ["ANSWERED", "CLOSED"] as const) {
      expect(decide({ ...pending, status }, kl("2026-10-26T13:00:00"), schedule)).toEqual({ kind: "wait" });
    }
  });
});

describe("reminderText", () => {
  it("names the author, channel, permalink and reminder number", () => {
    expect(
      reminderText({ authorId: "U2", channelId: "C1", permalink: "https://x.test/p", reminderNumber: 3 }),
    ).toBe(
      "You were mentioned by <@U2> in <#C1>: https://x.test/p. Reply there or react with any emoji to stop these reminders. (Reminder #3)",
    );
  });

  it("names an app that has only a bot id as an app", () => {
    expect(
      reminderText({ authorId: "B9", channelId: "C1", permalink: "https://x.test/p", reminderNumber: 1 }),
    ).toMatch(/^You were mentioned by an app in <#C1>/);
  });
});
