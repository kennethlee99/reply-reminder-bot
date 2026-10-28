import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { compareSlackTs, type Activity, type PendingMention, type Schedule } from "../src/core";
import { CRON_BATCH_SIZE, handleSlackRequest, runCron, type App } from "../src/handlers";
import { SlackApiError, type SlackClient } from "../src/slack";
import { createStore } from "../src/store";

const HOUR = 3_600_000;
const SECRET = "test-signing-secret";

const schedule: Schedule = {
  timeZone: "Asia/Kuala_Lumpur",
  workdays: new Set([1, 2, 3, 4, 5]),
  startMinute: 9 * 60,
  endMinute: 23 * 60,
  gapMs: [2 * HOUR, 3 * HOUR, 4 * HOUR, 3 * HOUR],
};

// 2026-10-26 is a Monday.
const kl = (iso: string) => Date.parse(`${iso}+08:00`);
const msgTs = (n: number) => `${1_700_000_000 + n}.000100`;

let now = kl("2026-10-26T10:00:00");

interface FakeSlack extends SlackClient {
  sent: { channel: string; text: string }[];
  permalinkCalls: string[];
  userLookups: string[];
  bots: Set<string>;
  failPermalink: string | null;
  failPost: Map<string, string>;
}

function fakeSlack(): FakeSlack {
  const slack: FakeSlack = {
    sent: [],
    permalinkCalls: [],
    userLookups: [],
    bots: new Set(["UBOTAPP"]),
    failPermalink: null,
    failPost: new Map(),
    async getPermalink(channel, messageTs) {
      slack.permalinkCalls.push(`${channel}/${messageTs}`);
      if (slack.failPermalink !== null) throw new SlackApiError("chat.getPermalink", slack.failPermalink);
      return `https://example.slack.com/archives/${channel}/p${messageTs.replace(".", "")}`;
    },
    async postMessage(channel, text) {
      const code = slack.failPost.get(channel);
      if (code !== undefined) throw new SlackApiError("chat.postMessage", code);
      slack.sent.push({ channel, text });
    },
    async isBotUser(userId) {
      slack.userLookups.push(userId);
      return slack.bots.has(userId);
    },
    async botUserId() {
      return "UBOT";
    },
  };
  return slack;
}

// Test-only stand-in for the human-written predicate, so the real `answers` is never called here.
const stubAnswers = (mention: PendingMention, activity: Activity): boolean =>
  mention.userId === activity.user &&
  mention.channelId === activity.channel &&
  (activity.kind === "reaction"
    ? activity.itemTs === mention.mentionTs
    : compareSlackTs(activity.ts, mention.mentionTs) > 0);

let slack: FakeSlack;
let answersFn: (mention: PendingMention, activity: Activity) => boolean;
let app: App;
let logged: { level: string; message: string }[];
const store = createStore(env.DB, () => now);
let eventSeq = 0;

beforeEach(() => {
  now = kl("2026-10-26T10:00:00");
  slack = fakeSlack();
  answersFn = vi.fn(stubAnswers);
  logged = [];
  app = {
    store,
    slack,
    schedule,
    signingSecret: SECRET,
    answersFn: (m, a) => answersFn(m, a),
    now: () => now,
    log: {
      warn: (message) => logged.push({ level: "warn", message }),
      error: (message) => logged.push({ level: "error", message }),
    },
  };
});

async function sign(body: string, timestamp: string, secret = SECRET): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`));
  return "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function post(rawBody: string, opts: { timestamp?: string; secret?: string; path?: string } = {}) {
  const timestamp = opts.timestamp ?? String(Math.floor(now / 1000));
  const request = new Request(`https://worker.test${opts.path ?? "/slack/events"}`, {
    method: "POST",
    headers: {
      "X-Slack-Request-Timestamp": timestamp,
      "X-Slack-Signature": await sign(rawBody, timestamp, opts.secret),
    },
    body: rawBody,
  });
  const work: Promise<unknown>[] = [];
  const response = await handleSlackRequest(request, app, (p) => work.push(p));
  await Promise.all(work);
  return response;
}

function deliver(event: Record<string, unknown>, opts: { eventId?: string; botUserId?: string } = {}) {
  return post(
    JSON.stringify({
      type: "event_callback",
      event_id: opts.eventId ?? `Ev${++eventSeq}`,
      authorizations: [{ user_id: opts.botUserId ?? "UBOT", is_bot: true }],
      event,
    }),
  );
}

const message = (user: string, ts: string, text: string, extra: Record<string, unknown> = {}) =>
  deliver({ type: "message", channel: "C1", user, ts, text, ...extra });

const pending = async (channel: string, user: string) => store.pendingFor(channel, user);

async function statuses() {
  const { results } = await env.DB.prepare(
    "SELECT user_id, thread_ts, status, close_reason FROM mentions ORDER BY user_id, thread_ts",
  ).all<{ user_id: string; thread_ts: string; status: string; close_reason: string | null }>();
  return results;
}

describe("HTTP boundary", () => {
  it("answers the url_verification challenge", async () => {
    const response = await post(JSON.stringify({ type: "url_verification", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P");
  });

  it("rejects a bad signature and does no work", async () => {
    const response = await post(
      JSON.stringify({ type: "event_callback", event_id: "Ev1", event: { type: "message", channel: "C1", user: "UA", ts: msgTs(1), text: "<@U1>" } }),
      { secret: "wrong" },
    );
    expect(response.status).toBe(401);
    expect(await pending("C1", "U1")).toEqual([]);
  });

  it("rejects a stale timestamp", async () => {
    const stale = String(Math.floor(now / 1000) - 301);
    const response = await post(JSON.stringify({ type: "url_verification", challenge: "x" }), { timestamp: stale });
    expect(response.status).toBe(401);
  });

  it("returns 404 for any other path or method", async () => {
    expect((await post("{}", { path: "/" })).status).toBe(404);
    const get = await handleSlackRequest(new Request("https://worker.test/slack/events"), app, () => {});
    expect(get.status).toBe(404);
  });

  it("acks before the work finishes", async () => {
    const body = JSON.stringify({
      type: "event_callback",
      event_id: "EvAck",
      event: { type: "message", channel: "C1", user: "UA", ts: msgTs(1), text: "<@U1>" },
    });
    const timestamp = String(Math.floor(now / 1000));
    const work: Promise<unknown>[] = [];
    const response = await handleSlackRequest(
      new Request("https://worker.test/slack/events", {
        method: "POST",
        headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": await sign(body, timestamp) },
        body,
      }),
      app,
      (p) => work.push(p),
    );
    expect(response.status).toBe(200);
    expect(work).toHaveLength(1);
    await Promise.all(work);
    expect(await pending("C1", "U1")).toHaveLength(1);
  });

  it("processes an event id once", async () => {
    await message("UA", msgTs(1), "hi <@U1>", {});
    const event = { type: "message", channel: "C1", user: "UA", ts: msgTs(2), text: "hi <@U2>" };
    await deliver(event, { eventId: "EvSame" });
    await deliver(event, { eventId: "EvSame" });
    expect(slack.permalinkCalls).toEqual([`C1/${msgTs(1)}`, `C1/${msgTs(2)}`]);
    expect(await pending("C1", "U2")).toHaveLength(1);
  });
});

describe("tracking mentions", () => {
  it("tracks each directly mentioned user, due after the first gap, with the permalink stored", async () => {
    await message("UA", msgTs(1), "<@U1> and <@W2> please look");
    const [first] = await pending("C1", "U1");
    expect(first).toMatchObject({
      channelId: "C1",
      threadTs: msgTs(1),
      mentionTs: msgTs(1),
      authorId: "UA",
      createdAt: now,
      nextDueAt: now + 2 * HOUR,
      gapIndex: 1,
      remindersSent: 0,
      permalink: `https://example.slack.com/archives/C1/p${msgTs(1).replace(".", "")}`,
    });
    expect(await pending("C1", "W2")).toHaveLength(1);
    expect(slack.permalinkCalls).toHaveLength(1);
  });

  it("does not track the author, usergroups, @here or @channel", async () => {
    await message("UA", msgTs(1), "<@UA> <!subteam^S1|@eng> <!here> <!channel>");
    expect(await statuses()).toEqual([]);
    expect(slack.permalinkCalls).toEqual([]);
  });

  it("skips bots and remembers the lookup", async () => {
    await message("UA", msgTs(1), "<@UBOTAPP> <@USLACKBOT> <@U1>");
    await message("UA", msgTs(2), "<@UBOTAPP> again");
    expect((await statuses()).map((r) => r.user_id)).toEqual(["U1"]);
    expect(slack.userLookups.filter((id) => id === "UBOTAPP")).toHaveLength(1);
    expect(slack.userLookups).not.toContain("USLACKBOT");
  });

  it("ignores messages with no author and system subtype messages", async () => {
    await deliver({ type: "message", channel: "C1", ts: msgTs(2), text: "<@U1>" });
    await deliver({ type: "message", subtype: "message_changed", channel: "C1", ts: msgTs(3) });
    await deliver({ type: "message", subtype: "channel_join", channel: "C1", user: "UA", ts: msgTs(4), text: "<@U1>" });
    expect(await statuses()).toEqual([]);
  });

  it("tracks a mention sent with files, and a reply sent with files answers it", async () => {
    await deliver({ type: "message", subtype: "file_share", channel: "C1", user: "UA", ts: msgTs(1), text: "<@U1> see attached" });
    expect(await pending("C1", "U1")).toMatchObject([{ mentionTs: msgTs(1), authorId: "UA" }]);
    await deliver({ type: "message", subtype: "file_share", channel: "C1", user: "U1", ts: msgTs(2), text: "" });
    expect(await pending("C1", "U1")).toEqual([]);
  });

  it("tracks mentions posted by apps, and an app post never answers", async () => {
    await deliver({ type: "message", channel: "C1", bot_id: "B1", user: "UAPP", ts: msgTs(1), text: "<@U1> build failed" });
    await deliver({ type: "message", subtype: "bot_message", channel: "C1", bot_id: "B2", ts: msgTs(2), text: "<@U2> alert" });
    expect(await pending("C1", "U1")).toMatchObject([{ authorId: "UAPP" }]);
    expect(await pending("C1", "U2")).toMatchObject([{ authorId: "B2" }]);
    expect(answersFn).not.toHaveBeenCalled();
  });

  it("tracks a mention added by an edit, but not mentions the message already had", async () => {
    await message("UA", msgTs(1), "<@U1> please check");
    await message("U1", msgTs(2), "done");
    const edit = (text: string, previous: string) =>
      deliver({
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        ts: msgTs(3),
        message: { type: "message", user: "UA", ts: msgTs(1), text },
        previous_message: { type: "message", user: "UA", ts: msgTs(1), text: previous },
      });

    await edit("<@U1> please check", "<@U1> please check");
    expect(await pending("C1", "U1")).toEqual([]);

    await edit("<@U1> <@U2> please check", "<@U1> please check");
    expect(await pending("C1", "U1")).toEqual([]);
    expect(await pending("C1", "U2")).toMatchObject([{ mentionTs: msgTs(1), authorId: "UA" }]);
  });

  it("keys a thread reply by its thread root and tracks thread broadcasts", async () => {
    await message("UA", msgTs(5), "<@U1> in thread", { thread_ts: msgTs(1) });
    await deliver({ type: "message", subtype: "thread_broadcast", channel: "C1", user: "UA", ts: msgTs(6), thread_ts: msgTs(1), text: "<@U2>" });
    expect(await pending("C1", "U1")).toMatchObject([{ threadTs: msgTs(1), mentionTs: msgTs(5) }]);
    expect(await pending("C1", "U2")).toMatchObject([{ threadTs: msgTs(1), mentionTs: msgTs(6) }]);
  });

  it("restarts the one record when the same user is mentioned again in the thread", async () => {
    await message("UA", msgTs(1), "<@U1> first");
    now = kl("2026-10-26T12:00:00");
    await runCron(app);
    expect((await pending("C1", "U1"))[0]).toMatchObject({ remindersSent: 1, gapIndex: 2 });

    now = kl("2026-10-26T13:00:00");
    await message("UB", msgTs(9), "<@U1> again", { thread_ts: msgTs(1) });
    expect(await pending("C1", "U1")).toMatchObject([
      { threadTs: msgTs(1), mentionTs: msgTs(9), authorId: "UB", remindersSent: 0, gapIndex: 1, nextDueAt: kl("2026-10-26T15:00:00") },
    ]);
  });

  it("reopens an answered record on a new mention", async () => {
    await message("UA", msgTs(1), "<@U1>");
    await message("U1", msgTs(2), "on it");
    expect(await pending("C1", "U1")).toEqual([]);
    await message("UA", msgTs(3), "<@U1> more", { thread_ts: msgTs(1) });
    expect(await pending("C1", "U1")).toHaveLength(1);
  });

  it("still records the mention when the permalink lookup fails, and fetches it with the first reminder", async () => {
    slack.failPermalink = "internal_error";
    await message("UA", msgTs(1), "<@U1>");
    expect((await pending("C1", "U1"))[0]?.permalink).toBeNull();

    slack.failPermalink = null;
    now = kl("2026-10-26T12:00:00");
    await runCron(app);
    expect(slack.sent[0]?.text).toContain(`https://example.slack.com/archives/C1/p${msgTs(1).replace(".", "")}`);
  });

  it("an after-hours mention first falls due at 09:00 the next workday", async () => {
    now = kl("2026-10-26T22:30:00");
    await message("UA", msgTs(1), "<@U1>");
    expect((await pending("C1", "U1"))[0]).toMatchObject({ nextDueAt: kl("2026-10-27T09:00:00"), gapIndex: 0 });
  });
});

describe("answered", () => {
  beforeEach(async () => {
    await message("UA", msgTs(10), "<@U1> and <@U2>");
  });

  it("marks the mentioned user's pending record answered on their later message, in any thread", async () => {
    await message("U1", msgTs(20), "top-level reply, different thread", { thread_ts: msgTs(3) });
    expect(await pending("C1", "U1")).toEqual([]);
    expect(await pending("C1", "U2")).toHaveLength(1);
    expect(await statuses()).toContainEqual({ user_id: "U1", thread_ts: msgTs(10), status: "ANSWERED", close_reason: null });
  });

  it("leaves records alone for a message that does not answer them", async () => {
    await message("U1", msgTs(5), "older than the mention");
    await deliver({ type: "message", channel: "C2", user: "U1", ts: msgTs(30), text: "other channel" });
    expect(await pending("C1", "U1")).toHaveLength(1);
  });

  it("marks answered on a reaction on the mention message, with any emoji", async () => {
    await deliver({ type: "reaction_added", user: "U1", reaction: "eyes", item: { type: "message", channel: "C1", ts: msgTs(10) } });
    expect(await pending("C1", "U1")).toEqual([]);
  });

  it("ignores reactions on other messages, by other users, or on files", async () => {
    await deliver({ type: "reaction_added", user: "U1", reaction: "eyes", item: { type: "message", channel: "C1", ts: msgTs(11) } });
    await deliver({ type: "reaction_added", user: "U3", reaction: "eyes", item: { type: "message", channel: "C1", ts: msgTs(10) } });
    await deliver({ type: "reaction_added", user: "U1", reaction: "eyes", item: { type: "file", file: "F1" } });
    expect(await pending("C1", "U1")).toHaveLength(1);
  });

  it("passes only same-channel, same-user candidates to the predicate", async () => {
    await message("U1", msgTs(20), "reply");
    const seen = (answersFn as ReturnType<typeof vi.fn>).mock.calls.map(([m, a]) => [m.userId, m.channelId, a.kind]);
    expect(seen).toEqual([["U1", "C1", "message"]]);
  });

  it("keeps tracking mentions when the predicate throws", async () => {
    answersFn = () => {
      throw new Error("not implemented");
    };
    await message("U1", msgTs(20), "<@U3> over to you");
    expect(await pending("C1", "U3")).toHaveLength(1);
    expect(await pending("C1", "U1")).toHaveLength(1);
    expect(logged).toContainEqual({ level: "error", message: "answer check failed" });
  });
});

describe("closing", () => {
  beforeEach(async () => {
    await message("UA", msgTs(1), "<@U1>");
    await message("UA", msgTs(2), "<@U2>", { thread_ts: msgTs(1) });
    await message("UA", msgTs(50), "<@U1> elsewhere");
  });

  it("closes the record when the mention message is deleted", async () => {
    await deliver({ type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: msgTs(50), ts: msgTs(60) });
    expect((await statuses()).filter((r) => r.status === "CLOSED")).toEqual([
      { user_id: "U1", thread_ts: msgTs(50), status: "CLOSED", close_reason: "message_deleted" },
    ]);
  });

  it("closes the whole thread when its root is deleted", async () => {
    await deliver({ type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: msgTs(1), ts: msgTs(60) });
    expect((await statuses()).map((r) => `${r.user_id}:${r.status}`)).toEqual(["U1:CLOSED", "U1:PENDING", "U2:CLOSED"].sort());
  });

  it("closes every record in a channel when the bot is removed from it", async () => {
    await deliver({ type: "member_left_channel", user: "UBOT", channel: "C1" });
    expect((await statuses()).every((r) => r.status === "CLOSED" && r.close_reason === "bot_removed")).toBe(true);
  });

  it("keeps records when someone else leaves the channel", async () => {
    await deliver({ type: "member_left_channel", user: "UOTHER", channel: "C1" });
    expect((await statuses()).every((r) => r.status === "PENDING")).toBe(true);
  });

  it("closes the channel's records when the permalink lookup says the bot is not in it", async () => {
    slack.failPermalink = "not_in_channel";
    await message("UA", msgTs(70), "<@U9>");
    expect(await pending("C1", "U9")).toEqual([]);
    expect(await pending("C1", "U1")).toEqual([]);
  });

  it("closes a deactivated user's records when the reminder DM fails", async () => {
    for (const code of ["user_not_found", "account_inactive", "user_disabled", "cannot_dm_bot"]) {
      await env.DB.prepare("DELETE FROM mentions").run();
      now = kl("2026-10-26T10:00:00");
      await message("UA", msgTs(1), "<@U1> <@U2>");
      slack.failPost = new Map([["U1", code]]);
      now = kl("2026-10-26T12:00:00");
      await runCron(app);
      expect(await pending("C1", "U1")).toEqual([]);
      expect((await pending("C1", "U2"))[0]?.remindersSent).toBe(1);
    }
    expect((await statuses()).find((r) => r.user_id === "U1")?.close_reason).toBe("user_deactivated");
  });
});

describe("cron", () => {
  it("sends the reminder text with its number and advances the 2,3,4,3 gap cycle", async () => {
    await message("UA", msgTs(1), "<@U1> ping");
    const link = `https://example.slack.com/archives/C1/p${msgTs(1).replace(".", "")}`;
    const dueTimes = ["12:00", "15:00", "19:00", "22:00"];
    for (const [i, time] of dueTimes.entries()) {
      now = kl(`2026-10-26T${time}:00`);
      await runCron(app);
      expect(slack.sent[i]).toEqual({
        channel: "U1",
        text: `You were mentioned by <@UA> in <#C1>: ${link}. Reply there or react with any emoji to stop these reminders. (Reminder #${i + 1})`,
      });
    }
    // 22:00 + 2h is 24:00, outside the window: next is 09:00 with the cycle restarted.
    expect((await pending("C1", "U1"))[0]).toMatchObject({ remindersSent: 4, nextDueAt: kl("2026-10-27T09:00:00"), gapIndex: 0 });
    now = kl("2026-10-27T09:00:00");
    await runCron(app);
    expect(slack.sent[4]?.text).toContain("(Reminder #5)");
    expect((await pending("C1", "U1"))[0]?.nextDueAt).toBe(kl("2026-10-27T11:00:00"));
  });

  it("sends nothing before the due time", async () => {
    await message("UA", msgTs(1), "<@U1>");
    now = kl("2026-10-26T11:59:00");
    await runCron(app);
    expect(slack.sent).toEqual([]);
  });

  it("does not DM after hours when the cron runs late, and sends at the next window", async () => {
    await message("UA", msgTs(1), "<@U1>");
    now = kl("2026-10-26T23:10:00");
    await runCron(app);
    expect(slack.sent).toEqual([]);
    expect(await pending("C1", "U1")).toHaveLength(1);

    now = kl("2026-10-27T09:05:00");
    await runCron(app);
    expect(slack.sent).toHaveLength(1);
  });

  it("does not remind about answered or closed records", async () => {
    await message("UA", msgTs(1), "<@U1> <@U2> <@U3>");
    await message("U1", msgTs(2), "done");
    await deliver({ type: "member_left_channel", user: "UBOT", channel: "C1" });
    now = kl("2026-10-26T12:00:00");
    await runCron(app);
    expect(slack.sent).toEqual([]);
  });

  it("logs a failing row and carries on with the rest", async () => {
    await message("UA", msgTs(1), "<@U1> <@U2>");
    slack.failPost = new Map([["U1", "internal_error"]]);
    now = kl("2026-10-26T12:00:00");
    await runCron(app);
    expect(slack.sent.map((m) => m.channel)).toEqual(["U2"]);
    expect(logged.filter((l) => l.level === "error")).toHaveLength(1);
    expect((await pending("C1", "U1"))[0]).toMatchObject({ remindersSent: 0, nextDueAt: kl("2026-10-26T12:00:00") });
  });

  it("stops the run on rate limiting and retries on the next one", async () => {
    await message("UA", msgTs(1), "<@U1> <@U2>");
    slack.failPost = new Map([["U1", "ratelimited"]]);
    now = kl("2026-10-26T12:00:00");
    await runCron(app);
    expect(slack.sent).toEqual([]);

    slack.failPost = new Map();
    await runCron(app);
    expect(slack.sent).toHaveLength(2);
  });

  it("handles at most one batch of due rows per run, oldest first", async () => {
    const users = Array.from({ length: CRON_BATCH_SIZE + 5 }, (_, i) => `U${String(i).padStart(3, "0")}`);
    for (const [i, user] of users.entries()) {
      await store.upsertMention({
        channelId: "C1",
        threadTs: msgTs(1),
        userId: user,
        mentionTs: msgTs(1),
        authorId: "UA",
        permalink: "https://example.slack.com/p",
        createdAt: now,
        nextDueAt: kl("2026-10-26T11:00:00") + i,
        gapIndex: 1,
      });
    }
    now = kl("2026-10-26T12:00:00");
    await runCron(app);
    expect(slack.sent).toHaveLength(CRON_BATCH_SIZE);
    expect(slack.sent[0]?.channel).toBe(users[0]);
    await runCron(app);
    expect(slack.sent).toHaveLength(CRON_BATCH_SIZE + 5);
  });

  it("prunes seen events older than 24 hours", async () => {
    await deliver({ type: "message", channel: "C1", user: "UA", ts: msgTs(1), text: "hi" }, { eventId: "EvOld" });
    now += 25 * HOUR;
    await runCron(app);
    expect(await store.claimEvent("EvOld")).toBe(true);
  });
});
