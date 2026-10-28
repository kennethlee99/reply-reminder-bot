export type Status = "PENDING" | "ANSWERED" | "CLOSED";

export type CloseReason =
  | "message_deleted"
  | "bot_removed"
  | "channel_unavailable"
  | "user_deactivated";

export interface MentionKey {
  channelId: string;
  threadTs: string;
  userId: string;
}

export interface PendingMention extends MentionKey {
  mentionTs: string;
  authorId: string;
  permalink: string | null;
  createdAt: number;
  nextDueAt: number;
  remindersSent: number;
  /** Index into the gap pattern used for the next reminder after this one. */
  gapIndex: number;
  status: Status;
}

export type Activity =
  | { kind: "message"; user: string; channel: string; ts: string; threadTs?: string }
  | { kind: "reaction"; user: string; channel: string; itemTs: string; reaction: string };

export interface Schedule {
  timeZone: string;
  /** ISO weekdays, 1 = Monday ... 7 = Sunday. */
  workdays: ReadonlySet<number>;
  startMinute: number;
  /** Exclusive. */
  endMinute: number;
  gapMs: readonly [number, ...number[]];
}

export type Action = { kind: "wait" } | { kind: "remind" };

const MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

/** Distinct user ids mentioned directly in `text`, without the author. Usergroups and @here/@channel never match. */
export function extractMentions(text: string, authorId: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(MENTION_RE)) {
    const id = match[1];
    if (id !== undefined && id !== authorId) found.add(id);
  }
  return [...found];
}

/** Orders Slack message timestamps ("1700000000.000100") without losing microseconds to float rounding. */
export function compareSlackTs(a: string, b: string): number {
  const [aSec = "0", aMicro = "0"] = a.split(".");
  const [bSec = "0", bMicro = "0"] = b.split(".");
  const secDiff = Number(aSec) - Number(bSec);
  if (secDiff !== 0) return Math.sign(secDiff);
  return Math.sign(Number(aMicro.padEnd(6, "0")) - Number(bMicro.padEnd(6, "0")));
}

/**
 * Decides whether `activity` answers `mention`, so its reminders stop.
 *
 * Agreed rule: the activity must be by the mentioned user (`mention.userId`),
 * and be either
 *   - a message in the same channel posted after the mention (thread reply or
 *     top-level message, in any thread), or
 *   - a reaction with any emoji on the mention message itself.
 *
 * Inputs: `mention` carries `channelId`, `userId`, `mentionTs` and `threadTs`.
 * `activity` is a message (`user`, `channel`, `ts`, optional `threadTs`) or a
 * reaction (`user`, `channel`, `itemTs`, `reaction`). The store only passes
 * pending mentions of the same channel and user, but check anyway: callers
 * must not rely on that. `compareSlackTs` orders message timestamps.
 */
export function answers(mention: PendingMention, activity: Activity): boolean {
  if (activity.user !== mention.userId || activity.channel !== mention.channelId) return false;
  if (activity.kind === "message") return compareSlackTs(activity.ts, mention.mentionTs) > 0;
  return activity.itemTs === mention.mentionTs;
}

const localFormatters = new Map<string, Intl.DateTimeFormat>();

function localParts(ms: number, timeZone: string) {
  let formatter = localFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    localFormatters.set(timeZone, formatter);
  }
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(ms)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const year = parts.year ?? 0;
  const month = parts.month ?? 1;
  const day = parts.day ?? 1;
  const minuteOfDay = ((parts.hour ?? 0) % 24) * 60 + (parts.minute ?? 0);
  const isoWeekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay() || 7;
  return { year, month, day, minuteOfDay, isoWeekday };
}

/** UTC instant at which the wall clock in `timeZone` reads the given local date and minute of day. */
function zonedToUtc(year: number, month: number, day: number, minuteOfDay: number, timeZone: string): number {
  const wanted = Date.UTC(year, month - 1, day, 0, minuteOfDay);
  let guess = wanted;
  // Two passes settle the offset even when the first guess lands across a DST change.
  for (let pass = 0; pass < 2; pass++) {
    const p = localParts(guess, timeZone);
    guess += wanted - Date.UTC(p.year, p.month - 1, p.day, 0, p.minuteOfDay);
  }
  return guess;
}

export function inWindow(ms: number, schedule: Schedule): boolean {
  const p = localParts(ms, schedule.timeZone);
  return (
    schedule.workdays.has(p.isoWeekday) &&
    p.minuteOfDay >= schedule.startMinute &&
    p.minuteOfDay < schedule.endMinute
  );
}

function nextWindowStart(afterMs: number, schedule: Schedule): number {
  const p = localParts(afterMs, schedule.timeZone);
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
    if (!schedule.workdays.has(day.getUTCDay() || 7)) continue;
    const start = zonedToUtc(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      schedule.startMinute,
      schedule.timeZone,
    );
    if (start > afterMs) return start;
  }
  throw new Error("schedule has no workdays");
}

export interface NextDue {
  dueAt: number;
  nextGapIndex: number;
}

/**
 * A candidate inside the window keeps the gap cycle going. One outside it rolls
 * to the next window start and restarts the cycle from the first gap.
 */
export function nextDue(from: number, gapIndex: number, schedule: Schedule): NextDue {
  const gap = schedule.gapMs[gapIndex % schedule.gapMs.length] ?? schedule.gapMs[0];
  const candidate = from + gap;
  if (inWindow(candidate, schedule)) return { dueAt: candidate, nextGapIndex: gapIndex + 1 };
  return { dueAt: nextWindowStart(candidate, schedule), nextGapIndex: 0 };
}

const WAIT: Action = { kind: "wait" };
const REMIND: Action = { kind: "remind" };

type Rule = readonly [
  applies: (mention: PendingMention, now: number, schedule: Schedule) => boolean,
  action: Action,
];

// First match wins. A due row outside the window stays due, so a late cron run never sends after hours.
const RULES: readonly Rule[] = [
  [(m) => m.status !== "PENDING", WAIT],
  [(m, now) => now < m.nextDueAt, WAIT],
  [(_m, now, schedule) => !inWindow(now, schedule), WAIT],
];

export function decide(mention: PendingMention, now: number, schedule: Schedule): Action {
  for (const [applies, action] of RULES) {
    if (applies(mention, now, schedule)) return action;
  }
  return REMIND;
}

export function reminderText(args: {
  authorId: string;
  channelId: string;
  permalink: string;
  reminderNumber: number;
}): string {
  // A legacy app post has only a bot id (B...), which Slack cannot render as a mention.
  const author = /^[UW]/.test(args.authorId) ? `<@${args.authorId}>` : "an app";
  return (
    `You were mentioned by ${author} in <#${args.channelId}>: ${args.permalink}. ` +
    `Reply there or react with any emoji to stop these reminders. (Reminder #${args.reminderNumber})`
  );
}
