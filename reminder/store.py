"""SQLite persistence for tracked mentions. Datetimes are stored as UTC epoch seconds."""

from __future__ import annotations

import os
import sqlite3
import threading
from datetime import datetime, timezone

from reminder.core import Action, Expire, MarkAnswered, Mention, Remind, Status, Wait

_SCHEMA = """
CREATE TABLE IF NOT EXISTS mentions (
    channel_id        TEXT    NOT NULL,
    message_ts        TEXT    NOT NULL,
    thread_ts         TEXT    NOT NULL,
    mentioned_user_id TEXT    NOT NULL,
    author_id         TEXT    NOT NULL,
    created_at        INTEGER NOT NULL,
    reminders_sent    INTEGER NOT NULL DEFAULT 0,
    next_due_at       INTEGER NOT NULL,
    status            TEXT    NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ANSWERED', 'EXPIRED')),
    PRIMARY KEY (channel_id, message_ts, mentioned_user_id)
);
CREATE INDEX IF NOT EXISTS mentions_due ON mentions (status, next_due_at);
"""

_COLUMNS = (
    "channel_id, message_ts, thread_ts, mentioned_user_id, author_id, "
    "created_at, reminders_sent, next_due_at, status"
)
_KEY = "channel_id = ? AND message_ts = ? AND mentioned_user_id = ?"


def _epoch(moment: datetime) -> int:
    return int(moment.timestamp())


def _from_epoch(seconds: int) -> datetime:
    return datetime.fromtimestamp(seconds, tz=timezone.utc)


def _row_to_mention(row: tuple) -> Mention:
    channel, ts, thread_ts, mentioned, author, created, sent, due, status = row
    return Mention(
        channel_id=channel,
        message_ts=ts,
        thread_ts=thread_ts,
        mentioned_user_id=mentioned,
        author_id=author,
        created_at=_from_epoch(created),
        reminders_sent=sent,
        next_due_at=_from_epoch(due),
        status=Status(status),
    )


class Store:
    def __init__(self, path: str) -> None:
        if path != ":memory:":
            directory = os.path.dirname(os.path.abspath(path))
            os.makedirs(directory, exist_ok=True)
        # Shared between the Bolt event threads and the poll loop.
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._lock = threading.Lock()
        with self._lock, self._conn:
            self._conn.executescript(_SCHEMA)

    def add(self, mention: Mention) -> bool:
        """Insert a mention. Returns False when it was already tracked (event retry)."""
        with self._lock, self._conn:
            cursor = self._conn.execute(
                f"INSERT OR IGNORE INTO mentions ({_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    mention.channel_id,
                    mention.message_ts,
                    mention.thread_ts,
                    mention.mentioned_user_id,
                    mention.author_id,
                    _epoch(mention.created_at),
                    mention.reminders_sent,
                    _epoch(mention.next_due_at),
                    mention.status.value,
                ),
            )
            return cursor.rowcount == 1

    def due(self, now: datetime) -> list[Mention]:
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {_COLUMNS} FROM mentions "
                "WHERE status = 'PENDING' AND next_due_at <= ? ORDER BY next_due_at",
                (_epoch(now),),
            ).fetchall()
        return [_row_to_mention(row) for row in rows]

    def get(self, channel_id: str, message_ts: str, mentioned_user_id: str) -> Mention | None:
        with self._lock:
            row = self._conn.execute(
                f"SELECT {_COLUMNS} FROM mentions WHERE {_KEY}",
                (channel_id, message_ts, mentioned_user_id),
            ).fetchone()
        return _row_to_mention(row) if row else None

    def apply(self, mention: Mention, action: Action) -> bool:
        """Persist `action` for `mention`. Returns whether a row changed.

        Every write is guarded by status = PENDING so terminal states never change.
        Remind also guards on the reminders_sent the caller saw, so re-applying the
        same Remind (a retry) cannot count a reminder twice.
        """
        key = (mention.channel_id, mention.message_ts, mention.mentioned_user_id)
        match action:
            case Wait():
                return False
            case MarkAnswered():
                sql, args = "SET status = 'ANSWERED'", ()
            case Expire():
                sql, args = "SET status = 'EXPIRED'", ()
            case Remind(next_due_at=due):
                sql = "SET reminders_sent = reminders_sent + 1, next_due_at = ?"
                args = (_epoch(due),)
        guard = f"{_KEY} AND status = 'PENDING' AND reminders_sent = ?"
        with self._lock, self._conn:
            cursor = self._conn.execute(
                f"UPDATE mentions {sql} WHERE {guard}",
                (*args, *key, mention.reminders_sent),
            )
            return cursor.rowcount == 1
