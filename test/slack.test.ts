import { describe, expect, it } from "vitest";
import {
  createSlackClient,
  parseEnvelope,
  SlackApiError,
  verifySlackSignature,
} from "../src/slack";

const secret = "8f742231b10e8888abcd99yyyzzz85a5";

async function sign(body: string, timestamp: string, key = secret): Promise<string> {
  const encoder = new TextEncoder();
  const hmacKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(`v0:${timestamp}:${body}`));
  return "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("verifySlackSignature", () => {
  const body = '{"type":"event_callback"}';
  const timestamp = "1700000000";
  const nowSec = 1_700_000_100;

  it("accepts a correct signature", async () => {
    const signature = await sign(body, timestamp);
    expect(await verifySlackSignature({ secret, timestamp, signature, body, nowSec })).toBe("valid");
  });

  it("rejects a signature made with another secret", async () => {
    const signature = await sign(body, timestamp, "other");
    expect(await verifySlackSignature({ secret, timestamp, signature, body, nowSec })).toBe("invalid");
  });

  it("rejects a tampered body", async () => {
    const signature = await sign(body, timestamp);
    expect(await verifySlackSignature({ secret, timestamp, signature, body: body + " ", nowSec })).toBe("invalid");
  });

  it("rejects malformed or missing signature headers", async () => {
    for (const signature of [null, "", "v0=", "v0=zz", "v1=abcd", "abcd"]) {
      expect(await verifySlackSignature({ secret, timestamp, signature, body, nowSec })).toBe("invalid");
    }
    expect(await verifySlackSignature({ secret, timestamp: null, signature: "v0=ab", body, nowSec })).toBe("invalid");
  });

  it("rejects a valid signature older than five minutes, or from the future", async () => {
    const signature = await sign(body, timestamp);
    expect(await verifySlackSignature({ secret, timestamp, signature, body, nowSec: 1_700_000_301 })).toBe("stale");
    expect(await verifySlackSignature({ secret, timestamp, signature, body, nowSec: 1_699_999_699 })).toBe("stale");
    expect(await verifySlackSignature({ secret, timestamp, signature, body, nowSec: 1_700_000_300 })).toBe("valid");
  });
});

describe("parseEnvelope", () => {
  const wrap = (event: unknown) => ({
    type: "event_callback",
    event_id: "Ev1",
    authorizations: [{ user_id: "UBOT", is_bot: true }],
    event,
  });

  it("reads the url_verification challenge", () => {
    expect(parseEnvelope({ type: "url_verification", challenge: "abc" })).toEqual({
      kind: "url_verification",
      challenge: "abc",
    });
  });

  it("reads user messages, thread broadcasts and file shares", () => {
    expect(
      parseEnvelope(wrap({ type: "message", user: "U1", channel: "C1", ts: "1.1", text: "hi <@U2>", thread_ts: "1.0" })),
    ).toEqual({
      kind: "event",
      eventId: "Ev1",
      botUserId: "UBOT",
      event: { kind: "message", author: "U1", fromApp: false, channel: "C1", ts: "1.1", text: "hi <@U2>", threadTs: "1.0" },
    });
    const broadcast = parseEnvelope(
      wrap({ type: "message", subtype: "thread_broadcast", user: "U1", channel: "C1", ts: "1.2", text: "x" }),
    );
    expect(broadcast).toMatchObject({ event: { kind: "message", ts: "1.2" } });
    const fileShare = parseEnvelope(
      wrap({ type: "message", subtype: "file_share", user: "U1", channel: "C1", ts: "1.3", text: "<@U2> see file" }),
    );
    expect(fileShare).toMatchObject({ event: { kind: "message", author: "U1", ts: "1.3", text: "<@U2> see file" } });
  });

  it("reads app posts, using the bot id when there is no user", () => {
    expect(
      parseEnvelope(wrap({ type: "message", bot_id: "B1", user: "UAPP", channel: "C1", ts: "1.1", text: "<@U2>" })),
    ).toMatchObject({ event: { kind: "message", author: "UAPP", fromApp: true } });
    expect(
      parseEnvelope(wrap({ type: "message", subtype: "bot_message", bot_id: "B1", channel: "C1", ts: "1.2", text: "<@U2>" })),
    ).toMatchObject({ event: { kind: "message", author: "B1", fromApp: true } });
  });

  it("reads an edit as the edited message plus its previous text", () => {
    expect(
      parseEnvelope(
        wrap({
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          ts: "2.0",
          message: { type: "message", user: "U1", ts: "1.1", thread_ts: "1.0", text: "<@U2> <@U3>" },
          previous_message: { type: "message", user: "U1", ts: "1.1", text: "<@U2>" },
        }),
      ),
    ).toMatchObject({
      event: { kind: "message_edited", author: "U1", channel: "C1", ts: "1.1", threadTs: "1.0", text: "<@U2> <@U3>", previousText: "<@U2>" },
    });
  });

  it("ignores messages with no author, system subtypes and unrelated events", () => {
    const ignored = [
      { type: "message", channel: "C1", ts: "1.1", text: "x" },
      { type: "message", subtype: "message_changed", channel: "C1", ts: "1.1" },
      { type: "message", subtype: "channel_join", user: "U1", channel: "C1", ts: "1.1" },
      { type: "app_mention", user: "U1", channel: "C1", ts: "1.1" },
      { type: "reaction_added", user: "U1", reaction: "x", item: { type: "file", file: "F1" } },
    ];
    for (const event of ignored) expect(parseEnvelope(wrap(event))).toMatchObject({ kind: "event", event: null });
  });

  it("reads deletes, reactions and member_left_channel", () => {
    expect(
      parseEnvelope(wrap({ type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: "1.1", ts: "2.2" })),
    ).toMatchObject({ event: { kind: "message_deleted", channel: "C1", deletedTs: "1.1" } });
    expect(
      parseEnvelope(
        wrap({ type: "reaction_added", user: "U1", reaction: "eyes", item: { type: "message", channel: "C1", ts: "1.1" } }),
      ),
    ).toMatchObject({ event: { kind: "reaction_added", user: "U1", channel: "C1", itemTs: "1.1", reaction: "eyes" } });
    expect(parseEnvelope(wrap({ type: "member_left_channel", user: "U9", channel: "C1" }))).toMatchObject({
      event: { kind: "member_left_channel", user: "U9", channel: "C1" },
    });
  });

  it("rejects payloads it does not understand", () => {
    expect(parseEnvelope(null)).toBeNull();
    expect(parseEnvelope({ type: "event_callback" })).toBeNull();
    expect(parseEnvelope({ type: "something_else" })).toBeNull();
  });
});

describe("createSlackClient", () => {
  function client(reply: (url: string, init: RequestInit) => unknown, status = 200) {
    const calls: { url: string; params: URLSearchParams; auth: string | null }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({
        url: String(input),
        params: new URLSearchParams(init.body as URLSearchParams),
        auth: new Headers(init.headers).get("Authorization"),
      });
      return new Response(JSON.stringify(reply(String(input), init)), { status });
    }) as typeof fetch;
    return { slack: createSlackClient("xoxb-t", fetchFn), calls };
  }

  it("posts a DM to the user id with the bot token", async () => {
    const { slack, calls } = client(() => ({ ok: true }));
    await slack.postMessage("U1", "hello");
    expect(calls[0]).toMatchObject({ url: "https://slack.com/api/chat.postMessage", auth: "Bearer xoxb-t" });
    expect(Object.fromEntries(calls[0]!.params)).toMatchObject({ channel: "U1", text: "hello" });
  });

  it("surfaces Slack error codes", async () => {
    const { slack } = client(() => ({ ok: false, error: "user_disabled" }));
    await expect(slack.postMessage("U1", "x")).rejects.toMatchObject({ code: "user_disabled" });
    await expect(slack.postMessage("U1", "x")).rejects.toBeInstanceOf(SlackApiError);
  });

  it("reports rate limiting", async () => {
    const { slack } = client(() => ({}), 429);
    await expect(slack.getPermalink("C1", "1.1")).rejects.toMatchObject({ code: "ratelimited" });
  });

  it("returns the permalink", async () => {
    const { slack, calls } = client(() => ({ ok: true, permalink: "https://x.slack.com/archives/C1/p11" }));
    expect(await slack.getPermalink("C1", "1.1")).toBe("https://x.slack.com/archives/C1/p11");
    expect(Object.fromEntries(calls[0]!.params)).toEqual({ channel: "C1", message_ts: "1.1" });
  });

  it("treats is_bot users and Slackbot as bots", async () => {
    const { slack } = client((_url, init) => {
      const user = new URLSearchParams(init.body as URLSearchParams).get("user");
      return { ok: true, user: { is_bot: user === "UB" } };
    });
    expect(await slack.isBotUser("UB")).toBe(true);
    expect(await slack.isBotUser("UH")).toBe(false);
    expect(await slack.isBotUser("USLACKBOT")).toBe(true);
  });

  it("reads the bot user id from auth.test", async () => {
    const { slack } = client(() => ({ ok: true, user_id: "UBOT" }));
    expect(await slack.botUserId()).toBe("UBOT");
  });
});
