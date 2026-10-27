import type { CloseReason, MentionKey, PendingMention, Status } from "./core";

export interface NewMention extends MentionKey {
  mentionTs: string;
  authorId: string;
  permalink: string | null;
  createdAt: number;
  nextDueAt: number;
  gapIndex: number;
}

export interface ReminderRecord {
  nextDueAt: number;
  gapIndex: number;
  permalink: string;
}

/** Every mutation is guarded by status = 'PENDING'. Reopening happens only through upsertMention. */
export interface Store {
  upsertMention(mention: NewMention): Promise<void>;
  pendingFor(channelId: string, userId: string): Promise<PendingMention[]>;
  markAnswered(mentions: readonly PendingMention[]): Promise<void>;
  closeByMessageTs(channelId: string, ts: string): Promise<void>;
  closeChannel(channelId: string, reason: CloseReason): Promise<void>;
  closeUser(userId: string, reason: CloseReason): Promise<void>;
  dueMentions(now: number, limit: number): Promise<PendingMention[]>;
  recordReminder(mention: PendingMention, record: ReminderRecord): Promise<void>;
  isBotUser(userId: string): Promise<boolean | null>;
  rememberBotUser(userId: string, isBot: boolean): Promise<void>;
  /** True the first time an event id is seen. */
  claimEvent(eventId: string): Promise<boolean>;
  pruneEvents(olderThan: number): Promise<void>;
}

interface MentionRow {
  channel_id: string;
  thread_ts: string;
  user_id: string;
  mention_ts: string;
  author_id: string;
  permalink: string | null;
  created_at: number;
  next_due_at: number;
  reminders_sent: number;
  gap_index: number;
  status: Status;
}

function toMention(row: MentionRow): PendingMention {
  return {
    channelId: row.channel_id,
    threadTs: row.thread_ts,
    userId: row.user_id,
    mentionTs: row.mention_ts,
    authorId: row.author_id,
    permalink: row.permalink,
    createdAt: row.created_at,
    nextDueAt: row.next_due_at,
    remindersSent: row.reminders_sent,
    gapIndex: row.gap_index,
    status: row.status,
  };
}

export function createStore(db: D1Database, clock: () => number): Store {
  const closePending = (reason: CloseReason, where: string, ...binds: unknown[]) =>
    db
      .prepare(
        `UPDATE mentions SET status = 'CLOSED', close_reason = ?, updated_at = ?
         WHERE status = 'PENDING' AND ${where}`,
      )
      .bind(reason, clock(), ...binds)
      .run();

  return {
    async upsertMention(m) {
      await db
        .prepare(
          `INSERT INTO mentions
             (channel_id, thread_ts, user_id, mention_ts, author_id, permalink,
              created_at, next_due_at, reminders_sent, gap_index, status, close_reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'PENDING', NULL, ?)
           ON CONFLICT (channel_id, thread_ts, user_id) DO UPDATE SET
             mention_ts = excluded.mention_ts,
             author_id = excluded.author_id,
             permalink = excluded.permalink,
             created_at = excluded.created_at,
             next_due_at = excluded.next_due_at,
             reminders_sent = 0,
             gap_index = excluded.gap_index,
             status = 'PENDING',
             close_reason = NULL,
             updated_at = excluded.updated_at`,
        )
        .bind(
          m.channelId,
          m.threadTs,
          m.userId,
          m.mentionTs,
          m.authorId,
          m.permalink,
          m.createdAt,
          m.nextDueAt,
          m.gapIndex,
          clock(),
        )
        .run();
    },

    async pendingFor(channelId, userId) {
      const { results } = await db
        .prepare("SELECT * FROM mentions WHERE status = 'PENDING' AND channel_id = ? AND user_id = ?")
        .bind(channelId, userId)
        .all<MentionRow>();
      return results.map(toMention);
    },

    async markAnswered(mentions) {
      if (mentions.length === 0) return;
      const now = clock();
      await db.batch(
        mentions.map((m) =>
          db
            .prepare(
              `UPDATE mentions SET status = 'ANSWERED', updated_at = ?
               WHERE status = 'PENDING' AND channel_id = ? AND thread_ts = ? AND user_id = ? AND mention_ts = ?`,
            )
            .bind(now, m.channelId, m.threadTs, m.userId, m.mentionTs),
        ),
      );
    },

    async closeByMessageTs(channelId, ts) {
      // A row's thread_ts equals ts when the deleted message is that thread's root.
      await closePending("message_deleted", "channel_id = ? AND (mention_ts = ? OR thread_ts = ?)", channelId, ts, ts);
    },

    async closeChannel(channelId, reason) {
      await closePending(reason, "channel_id = ?", channelId);
    },

    async closeUser(userId, reason) {
      await closePending(reason, "user_id = ?", userId);
    },

    async dueMentions(now, limit) {
      const { results } = await db
        .prepare("SELECT * FROM mentions WHERE status = 'PENDING' AND next_due_at <= ? ORDER BY next_due_at LIMIT ?")
        .bind(now, limit)
        .all<MentionRow>();
      return results.map(toMention);
    },

    async recordReminder(m, record) {
      // mention_ts guards against a new mention that reopened the row while the DM was in flight.
      await db
        .prepare(
          `UPDATE mentions
           SET reminders_sent = reminders_sent + 1, next_due_at = ?, gap_index = ?, permalink = ?, updated_at = ?
           WHERE status = 'PENDING' AND channel_id = ? AND thread_ts = ? AND user_id = ? AND mention_ts = ?`,
        )
        .bind(record.nextDueAt, record.gapIndex, record.permalink, clock(), m.channelId, m.threadTs, m.userId, m.mentionTs)
        .run();
    },

    async isBotUser(userId) {
      const row = await db.prepare("SELECT is_bot FROM users WHERE user_id = ?").bind(userId).first<{ is_bot: number }>();
      return row === null ? null : row.is_bot === 1;
    },

    async rememberBotUser(userId, isBot) {
      await db
        .prepare(
          `INSERT INTO users (user_id, is_bot, checked_at) VALUES (?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET is_bot = excluded.is_bot, checked_at = excluded.checked_at`,
        )
        .bind(userId, isBot ? 1 : 0, clock())
        .run();
    },

    async claimEvent(eventId) {
      const result = await db
        .prepare("INSERT OR IGNORE INTO seen_events (event_id, seen_at) VALUES (?, ?)")
        .bind(eventId, clock())
        .run();
      return result.meta.changes > 0;
    },

    async pruneEvents(olderThan) {
      await db.prepare("DELETE FROM seen_events WHERE seen_at < ?").bind(olderThan).run();
    },
  };
}
