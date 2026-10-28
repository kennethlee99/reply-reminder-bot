const API = "https://slack.com/api/";
const SIGNATURE_MAX_AGE_SEC = 5 * 60;

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`Slack ${method} failed: ${code}`);
    this.name = "SlackApiError";
  }
}

export interface SlackClient {
  getPermalink(channel: string, messageTs: string): Promise<string>;
  /** `channel` may be a user id, which posts into the app's DM with that user. */
  postMessage(channel: string, text: string): Promise<void>;
  isBotUser(userId: string): Promise<boolean>;
  botUserId(): Promise<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createSlackClient(token: string, fetchFn: typeof fetch = fetch): SlackClient {
  async function call(method: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetchFn(API + method, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    if (response.status === 429) throw new SlackApiError(method, "ratelimited");
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body)) throw new SlackApiError(method, `http_${response.status}`);
    if (body.ok !== true) {
      throw new SlackApiError(method, typeof body.error === "string" ? body.error : "unknown_error");
    }
    return body;
  }

  return {
    async getPermalink(channel, messageTs) {
      const body = await call("chat.getPermalink", { channel, message_ts: messageTs });
      if (typeof body.permalink !== "string") throw new SlackApiError("chat.getPermalink", "missing_permalink");
      return body.permalink;
    },

    async postMessage(channel, text) {
      await call("chat.postMessage", { channel, text, unfurl_links: "false" });
    },

    async isBotUser(userId) {
      const body = await call("users.info", { user: userId });
      const user = body.user;
      return userId === "USLACKBOT" || (isRecord(user) && user.is_bot === true);
    },

    async botUserId() {
      const body = await call("auth.test", {});
      if (typeof body.user_id !== "string") throw new SlackApiError("auth.test", "missing_user_id");
      return body.user_id;
    },
  };
}

export type SignatureVerdict = "valid" | "invalid" | "stale";

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** Verifies `v0=` HMAC-SHA256 over `v0:{timestamp}:{body}`. The compare inside subtle.verify is constant time. */
export async function verifySlackSignature(args: {
  secret: string;
  timestamp: string | null;
  signature: string | null;
  body: string;
  nowSec: number;
}): Promise<SignatureVerdict> {
  const { secret, timestamp, signature, body, nowSec } = args;
  const sentAt = Number(timestamp);
  if (timestamp === null || signature === null || !Number.isFinite(sentAt)) return "invalid";
  if (Math.abs(nowSec - sentAt) > SIGNATURE_MAX_AGE_SEC) return "stale";
  if (!signature.startsWith("v0=")) return "invalid";
  const expected = hexToBytes(signature.slice(3));
  if (expected === null) return "invalid";

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const ok = await crypto.subtle.verify("HMAC", key, expected, encoder.encode(`v0:${timestamp}:${body}`));
  return ok ? "valid" : "invalid";
}

/**
 * A message as posted. `author` is the poster's user id, or the bot id for a legacy app post that has no user.
 * `fromApp` marks posts by bots and integrations.
 */
export interface Post {
  author: string;
  fromApp: boolean;
  channel: string;
  ts: string;
  threadTs?: string;
  text: string;
}

export type SlackEvent =
  | ({ kind: "message" } & Post)
  | ({ kind: "message_edited"; previousText: string } & Post)
  | { kind: "message_deleted"; channel: string; deletedTs: string }
  | { kind: "reaction_added"; user: string; channel: string; itemTs: string; reaction: string }
  | { kind: "member_left_channel"; user: string; channel: string };

export type Envelope =
  | { kind: "url_verification"; challenge: string }
  | { kind: "event"; eventId: string; botUserId: string | null; event: SlackEvent | null };

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

const POST_SUBTYPES: ReadonlySet<unknown> = new Set([undefined, "thread_broadcast", "file_share", "bot_message"]);

function parsePost(raw: unknown, channel: string): Post | null {
  if (!isRecord(raw) || !POST_SUBTYPES.has(raw.subtype)) return null;
  const botId = str(raw.bot_id);
  const author = str(raw.user) ?? botId;
  const ts = str(raw.ts);
  if (author === undefined || ts === undefined) return null;
  const threadTs = str(raw.thread_ts);
  return {
    author,
    fromApp: botId !== undefined,
    channel,
    ts,
    text: typeof raw.text === "string" ? raw.text : "",
    ...(threadTs === undefined ? {} : { threadTs }),
  };
}

function parseEvent(raw: unknown): SlackEvent | null {
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case "message": {
      const channel = str(raw.channel);
      if (channel === undefined) return null;
      if (raw.subtype === "message_deleted") {
        const deletedTs = str(raw.deleted_ts);
        return deletedTs === undefined ? null : { kind: "message_deleted", channel, deletedTs };
      }
      if (raw.subtype === "message_changed") {
        const post = parsePost(raw.message, channel);
        if (post === null) return null;
        const previous = isRecord(raw.previous_message) ? raw.previous_message.text : undefined;
        return { kind: "message_edited", ...post, previousText: typeof previous === "string" ? previous : "" };
      }
      const post = parsePost(raw, channel);
      return post === null ? null : { kind: "message", ...post };
    }
    case "reaction_added": {
      const item = raw.item;
      const user = str(raw.user);
      const reaction = str(raw.reaction);
      if (!isRecord(item) || item.type !== "message" || user === undefined || reaction === undefined) return null;
      const channel = str(item.channel);
      const itemTs = str(item.ts);
      return channel === undefined || itemTs === undefined
        ? null
        : { kind: "reaction_added", user, channel, itemTs, reaction };
    }
    case "member_left_channel": {
      const user = str(raw.user);
      const channel = str(raw.channel);
      return user === undefined || channel === undefined ? null : { kind: "member_left_channel", user, channel };
    }
    default:
      return null;
  }
}

/** Parses a Slack request body. Returns null when it is not an Events API payload we understand. */
export function parseEnvelope(raw: unknown): Envelope | null {
  if (!isRecord(raw)) return null;
  if (raw.type === "url_verification") {
    const challenge = str(raw.challenge);
    return challenge === undefined ? null : { kind: "url_verification", challenge };
  }
  if (raw.type !== "event_callback") return null;
  const eventId = str(raw.event_id);
  if (eventId === undefined) return null;
  let botUserId: string | null = null;
  if (Array.isArray(raw.authorizations)) {
    for (const auth of raw.authorizations) {
      if (isRecord(auth) && auth.is_bot === true && str(auth.user_id) !== undefined) {
        botUserId = str(auth.user_id) ?? null;
        break;
      }
    }
  }
  return { kind: "event", eventId, botUserId, event: parseEvent(raw.event) };
}
