import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createStore, type NewMention } from "../src/store";

let clock = 1_000;
const store = createStore(env.DB, () => clock);

const mention = (overrides: Partial<NewMention> = {}): NewMention => ({
  channelId: "C1",
  threadTs: "100.000100",
  userId: "U1",
  mentionTs: "100.000100",
  authorId: "UA",
  permalink: "https://example.slack.com/p1",
  createdAt: 1_000,
  nextDueAt: 5_000,
  gapIndex: 1,
  ...overrides,
});

describe("store", () => {
  it("keeps one pending row per channel, thread and user", async () => {
    await store.upsertMention(mention());
    await store.upsertMention(mention({ userId: "U2" }));
    await store.upsertMention(mention({ threadTs: "200.000100", mentionTs: "200.000100" }));
    await store.upsertMention(mention({ channelId: "C2" }));
    expect(await store.pendingFor("C1", "U1")).toHaveLength(2);
    expect(await store.pendingFor("C1", "U2")).toHaveLength(1);
    expect(await store.pendingFor("C2", "U1")).toHaveLength(1);
  });

  it("restarts the row when the same user is mentioned again in the thread", async () => {
    await store.upsertMention(mention());
    const [first] = await store.pendingFor("C1", "U1");
    await store.recordReminder(first!, { nextDueAt: 9_000, gapIndex: 2, permalink: "https://example.slack.com/p1" });

    await store.upsertMention(
      mention({ mentionTs: "150.000100", authorId: "UB", createdAt: 2_000, nextDueAt: 7_000, gapIndex: 1 }),
    );

    const rows = await store.pendingFor("C1", "U1");
    expect(rows).toEqual([
      {
        channelId: "C1",
        threadTs: "100.000100",
        userId: "U1",
        mentionTs: "150.000100",
        authorId: "UB",
        permalink: "https://example.slack.com/p1",
        createdAt: 2_000,
        nextDueAt: 7_000,
        remindersSent: 0,
        gapIndex: 1,
        status: "PENDING",
      },
    ]);
  });

  it("reopens an answered or closed row on a new mention", async () => {
    await store.upsertMention(mention());
    await store.markAnswered(await store.pendingFor("C1", "U1"));
    expect(await store.pendingFor("C1", "U1")).toEqual([]);

    await store.upsertMention(mention({ mentionTs: "300.000100" }));
    expect(await store.pendingFor("C1", "U1")).toHaveLength(1);

    await store.closeChannel("C1", "bot_removed");
    expect(await store.pendingFor("C1", "U1")).toEqual([]);
    await store.upsertMention(mention({ mentionTs: "400.000100" }));
    expect(await store.pendingFor("C1", "U1")).toHaveLength(1);
  });

  it("never revives a terminal row except through upsertMention", async () => {
    await store.upsertMention(mention());
    const [row] = await store.pendingFor("C1", "U1");
    await store.markAnswered([row!]);
    await store.recordReminder(row!, { nextDueAt: 9_000, gapIndex: 2, permalink: "x" });
    await store.closeChannel("C1", "bot_removed");
    const { results } = await env.DB.prepare("SELECT status, reminders_sent, close_reason FROM mentions").all();
    expect(results).toEqual([{ status: "ANSWERED", reminders_sent: 0, close_reason: null }]);
  });

  it("lists only pending rows that are due, oldest first, up to the limit", async () => {
    await store.upsertMention(mention({ userId: "U1", nextDueAt: 3_000 }));
    await store.upsertMention(mention({ userId: "U2", nextDueAt: 2_000 }));
    await store.upsertMention(mention({ userId: "U3", nextDueAt: 9_000 }));
    expect((await store.dueMentions(5_000, 10)).map((m) => m.userId)).toEqual(["U2", "U1"]);
    expect((await store.dueMentions(5_000, 1)).map((m) => m.userId)).toEqual(["U2"]);
  });

  it("records a reminder against the mention it was sent for only", async () => {
    await store.upsertMention(mention());
    const [sent] = await store.pendingFor("C1", "U1");
    await store.upsertMention(mention({ mentionTs: "150.000100" }));
    await store.recordReminder(sent!, { nextDueAt: 9_000, gapIndex: 3, permalink: "stale" });
    const [row] = await store.pendingFor("C1", "U1");
    expect(row).toMatchObject({ remindersSent: 0, gapIndex: 1, permalink: "https://example.slack.com/p1" });

    await store.recordReminder(row!, { nextDueAt: 9_000, gapIndex: 2, permalink: "fresh" });
    expect((await store.pendingFor("C1", "U1"))[0]).toMatchObject({
      remindersSent: 1,
      nextDueAt: 9_000,
      gapIndex: 2,
      permalink: "fresh",
    });
  });

  it("closes by deleted message ts, including the whole thread when the root is deleted", async () => {
    await store.upsertMention(mention({ userId: "U1", threadTs: "100.000100", mentionTs: "100.000100" }));
    await store.upsertMention(mention({ userId: "U2", threadTs: "100.000100", mentionTs: "110.000100" }));
    await store.upsertMention(mention({ userId: "U1", threadTs: "500.000100", mentionTs: "510.000100" }));

    await store.closeByMessageTs("C1", "510.000100");
    expect(await store.pendingFor("C1", "U1")).toHaveLength(1);

    await store.closeByMessageTs("C1", "100.000100");
    expect(await store.pendingFor("C1", "U1")).toEqual([]);
    expect(await store.pendingFor("C1", "U2")).toEqual([]);
  });

  it("closes every pending row of a channel or a user", async () => {
    await store.upsertMention(mention({ userId: "U1" }));
    await store.upsertMention(mention({ userId: "U2" }));
    await store.upsertMention(mention({ channelId: "C2", userId: "U1" }));
    await store.closeUser("U1", "user_deactivated");
    expect(await store.pendingFor("C1", "U1")).toEqual([]);
    expect(await store.pendingFor("C2", "U1")).toEqual([]);
    expect(await store.pendingFor("C1", "U2")).toHaveLength(1);
    await store.closeChannel("C1", "bot_removed");
    expect(await store.pendingFor("C1", "U2")).toEqual([]);
  });

  it("remembers whether a user is a bot", async () => {
    expect(await store.isBotUser("UX")).toBeNull();
    await store.rememberBotUser("UX", true);
    await store.rememberBotUser("UY", false);
    expect(await store.isBotUser("UX")).toBe(true);
    expect(await store.isBotUser("UY")).toBe(false);
  });

  it("claims an event id once and prunes old ones", async () => {
    clock = 1_000;
    expect(await store.claimEvent("Ev1")).toBe(true);
    expect(await store.claimEvent("Ev1")).toBe(false);
    clock = 90_000;
    expect(await store.claimEvent("Ev2")).toBe(true);
    await store.pruneEvents(50_000);
    expect(await store.claimEvent("Ev1")).toBe(true);
    expect(await store.claimEvent("Ev2")).toBe(false);
  });
});
