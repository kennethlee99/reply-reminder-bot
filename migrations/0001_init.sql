CREATE TABLE mentions (
  channel_id TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  user_id TEXT NOT NULL,
  mention_ts TEXT NOT NULL,
  author_id TEXT NOT NULL,
  permalink TEXT,
  created_at INTEGER NOT NULL,
  next_due_at INTEGER NOT NULL,
  reminders_sent INTEGER NOT NULL DEFAULT 0,
  gap_index INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ANSWERED', 'CLOSED')),
  close_reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, thread_ts, user_id)
);

CREATE INDEX mentions_due ON mentions (next_due_at) WHERE status = 'PENDING';
CREATE INDEX mentions_pending_by_user ON mentions (channel_id, user_id) WHERE status = 'PENDING';
CREATE INDEX mentions_pending_by_user_only ON mentions (user_id) WHERE status = 'PENDING';

CREATE TABLE users (
  user_id TEXT PRIMARY KEY,
  is_bot INTEGER NOT NULL,
  checked_at INTEGER NOT NULL
);

CREATE TABLE seen_events (
  event_id TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);
CREATE INDEX seen_events_by_time ON seen_events (seen_at);
