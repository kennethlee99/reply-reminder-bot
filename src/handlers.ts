import {
  decide,
  extractMentions,
  nextDue,
  reminderText,
  type Activity,
  type PendingMention,
  type Schedule,
} from "./core";
import {
  parseEnvelope,
  SlackApiError,
  verifySlackSignature,
  type Post,
  type SlackClient,
  type SlackEvent,
} from "./slack";
import type { Store } from "./store";

/** Keeps one cron run under the free plan's 50 subrequests: one DM per row plus a few D1 calls. */
export const CRON_BATCH_SIZE = 40;
const EVENT_RETENTION_MS = 24 * 60 * 60 * 1000;

const CHANNEL_GONE = new Set(["channel_not_found", "not_in_channel"]);
const USER_UNREACHABLE = new Set(["user_not_found", "account_inactive", "user_disabled", "cannot_dm_bot"]);

export interface Logger {
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface App {
  store: Store;
  slack: SlackClient;
  schedule: Schedule;
  signingSecret: string;
  answersFn: (mention: PendingMention, activity: Activity) => boolean;
  now: () => number;
  log: Logger;
}

function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof SlackApiError) return { method: error.method, code: error.code };
  return { error: error instanceof Error ? error.message : String(error) };
}

function hasCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof SlackApiError && codes.has(error.code);
}

export async function handleSlackRequest(
  request: Request,
  app: App,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/slack/events") {
    return new Response("Not found", { status: 404 });
  }

  const body = await request.text();
  const verdict = await verifySlackSignature({
    secret: app.signingSecret,
    timestamp: request.headers.get("X-Slack-Request-Timestamp"),
    signature: request.headers.get("X-Slack-Signature"),
    body,
    nowSec: Math.floor(app.now() / 1000),
  });
  if (verdict !== "valid") return new Response("Unauthorized", { status: 401 });

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const envelope = parseEnvelope(payload);
  if (envelope === null) return new Response(null, { status: 200 });
  if (envelope.kind === "url_verification") return new Response(envelope.challenge, { status: 200 });

  waitUntil(
    processEvent(app, envelope.eventId, envelope.botUserId, envelope.event).catch((error) =>
      app.log.error("event handling failed", { eventId: envelope.eventId, ...errorFields(error) }),
    ),
  );
  return new Response(null, { status: 200 });
}

async function processEvent(
  app: App,
  eventId: string,
  botUserId: string | null,
  event: SlackEvent | null,
): Promise<void> {
  if (event === null) return;
  if (!(await app.store.claimEvent(eventId))) return;
  await handleEvent(app, event, botUserId);
}

export async function handleEvent(app: App, event: SlackEvent, botUserId: string | null): Promise<void> {
  switch (event.kind) {
    case "message":
      return onMessage(app, event);
    case "message_edited": {
      // Link previews also arrive as edits, so only mentions new in this edit count.
      const before = new Set(extractMentions(event.previousText, event.author));
      const added = extractMentions(event.text, event.author).filter((id) => !before.has(id));
      return trackMentions(app, event, added);
    }
    case "message_deleted":
      return app.store.closeByMessageTs(event.channel, event.deletedTs);
    case "reaction_added":
      return onActivity(app, event.channel, event.user, {
        kind: "reaction",
        user: event.user,
        channel: event.channel,
        itemTs: event.itemTs,
        reaction: event.reaction,
      });
    case "member_left_channel": {
      const botId = botUserId ?? (await app.slack.botUserId());
      if (event.user === botId) await app.store.closeChannel(event.channel, "bot_removed");
      return;
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

async function onActivity(app: App, channel: string, user: string, activity: Activity): Promise<void> {
  const candidates = await app.store.pendingFor(channel, user);
  await app.store.markAnswered(candidates.filter((mention) => app.answersFn(mention, activity)));
}

async function onMessage(app: App, post: Post): Promise<void> {
  if (!post.fromApp) {
    try {
      await onActivity(app, post.channel, post.author, {
        kind: "message",
        user: post.author,
        channel: post.channel,
        ts: post.ts,
        ...(post.threadTs === undefined ? {} : { threadTs: post.threadTs }),
      });
    } catch (error) {
      // A failure here must not stop the message's own mentions from being tracked.
      app.log.error("answer check failed", { channel: post.channel, user: post.author, ...errorFields(error) });
    }
  }
  await trackMentions(app, post, extractMentions(post.text, post.author));
}

async function isBot(app: App, userId: string): Promise<boolean | null> {
  if (userId === "USLACKBOT") return true;
  const cached = await app.store.isBotUser(userId);
  if (cached !== null) return cached;
  try {
    const bot = await app.slack.isBotUser(userId);
    await app.store.rememberBotUser(userId, bot);
    return bot;
  } catch (error) {
    app.log.warn("could not look up mentioned user", { userId, ...errorFields(error) });
    return null;
  }
}

async function trackMentions(app: App, post: Post, mentioned: readonly string[]): Promise<void> {
  const humans: string[] = [];
  for (const userId of mentioned) {
    if ((await isBot(app, userId)) === false) humans.push(userId);
  }
  if (humans.length === 0) return;

  let permalink: string | null = null;
  try {
    permalink = await app.slack.getPermalink(post.channel, post.ts);
  } catch (error) {
    if (hasCode(error, CHANNEL_GONE)) {
      await app.store.closeChannel(post.channel, "channel_unavailable");
      return;
    }
    // The cron fetches it again when the first reminder is due.
    app.log.warn("could not fetch permalink", { channel: post.channel, ts: post.ts, ...errorFields(error) });
  }

  const now = app.now();
  const { dueAt, nextGapIndex } = nextDue(now, 0, app.schedule);
  const threadTs = post.threadTs ?? post.ts;
  for (const userId of humans) {
    await app.store.upsertMention({
      channelId: post.channel,
      threadTs,
      userId,
      mentionTs: post.ts,
      authorId: post.author,
      permalink,
      createdAt: now,
      nextDueAt: dueAt,
      gapIndex: nextGapIndex,
    });
  }
}

export async function runCron(app: App): Promise<void> {
  try {
    await app.store.pruneEvents(app.now() - EVENT_RETENTION_MS);
  } catch (error) {
    app.log.error("pruning seen events failed", errorFields(error));
  }

  const due = await app.store.dueMentions(app.now(), CRON_BATCH_SIZE);
  for (const mention of due) {
    try {
      await remind(app, mention);
    } catch (error) {
      app.log.error("reminder failed", {
        channel: mention.channelId,
        thread: mention.threadTs,
        user: mention.userId,
        ...errorFields(error),
      });
      if (error instanceof SlackApiError && error.code === "ratelimited") return;
    }
  }
}

async function remind(app: App, mention: PendingMention): Promise<void> {
  const now = app.now();
  if (decide(mention, now, app.schedule).kind === "wait") return;

  let permalink = mention.permalink;
  if (permalink === null) {
    try {
      permalink = await app.slack.getPermalink(mention.channelId, mention.mentionTs);
    } catch (error) {
      if (!hasCode(error, CHANNEL_GONE)) throw error;
      await app.store.closeChannel(mention.channelId, "channel_unavailable");
      return;
    }
  }

  try {
    await app.slack.postMessage(
      mention.userId,
      reminderText({
        authorId: mention.authorId,
        channelId: mention.channelId,
        permalink,
        reminderNumber: mention.remindersSent + 1,
      }),
    );
  } catch (error) {
    if (!hasCode(error, USER_UNREACHABLE)) throw error;
    await app.store.closeUser(mention.userId, "user_deactivated");
    return;
  }

  // A crash before this write repeats the DM next run, never skips it.
  const next = nextDue(now, mention.gapIndex, app.schedule);
  await app.store.recordReminder(mention, {
    nextDueAt: next.dueAt,
    gapIndex: next.nextGapIndex,
    permalink,
  });
}
