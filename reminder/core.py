"""Pure reminder logic: types, mention parsing, scheduling and the decision table.

No Slack or sqlite imports here, so everything is testable with plain values.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, time, timedelta, timezone
from enum import Enum
from zoneinfo import ZoneInfo

_MENTION_RE = re.compile(r"<@([UW][A-Z0-9]+)(?:\|[^>]*)?>")


@dataclass(frozen=True)
class Schedule:
    interval: timedelta
    workdays: frozenset[int]  # Monday = 0
    start: time
    end: time  # exclusive; windows never span midnight
    tz: ZoneInfo
    max_reminders: int


class Status(Enum):
    """PENDING -> ANSWERED | EXPIRED. Terminal states never change."""

    PENDING = "PENDING"
    ANSWERED = "ANSWERED"
    EXPIRED = "EXPIRED"


@dataclass(frozen=True)
class Mention:
    channel_id: str
    message_ts: str
    thread_ts: str  # root ts; equals message_ts outside a thread
    mentioned_user_id: str
    author_id: str
    created_at: datetime
    reminders_sent: int
    next_due_at: datetime
    status: Status


@dataclass(frozen=True)
class MarkAnswered:
    pass


@dataclass(frozen=True)
class Remind:
    next_due_at: datetime


@dataclass(frozen=True)
class Expire:
    pass


@dataclass(frozen=True)
class Wait:
    pass


Action = MarkAnswered | Remind | Expire | Wait


def extract_mentions(text: str, author_id: str) -> set[str]:
    """User ids mentioned in `text`, excluding the author mentioning themself."""
    return set(_MENTION_RE.findall(text)) - {author_id}


def in_window(at: datetime, schedule: Schedule) -> bool:
    local = at.astimezone(schedule.tz)
    return local.weekday() in schedule.workdays and schedule.start <= local.time() < schedule.end


def _next_window_start(after_local: datetime, schedule: Schedule) -> datetime:
    for offset in range(8):
        day = after_local.date() + timedelta(days=offset)
        if day.weekday() not in schedule.workdays:
            continue
        start = datetime.combine(day, schedule.start, tzinfo=schedule.tz)
        if start > after_local:
            return start
    raise ValueError("schedule has no working days")


def next_due(after: datetime, schedule: Schedule) -> datetime:
    """Earliest instant >= after + interval inside a working window."""
    # Add the interval in UTC so it is an absolute duration, not wall-clock time.
    candidate = (after.astimezone(timezone.utc) + schedule.interval).astimezone(schedule.tz)
    if in_window(candidate, schedule):
        return candidate
    return _next_window_start(candidate, schedule)


def decide(mention: Mention, now: datetime, answered: bool, schedule: Schedule) -> Action:
    """Next step for a mention. First matching rule wins."""
    rules = (
        (mention.status is not Status.PENDING, Wait()),
        (answered, MarkAnswered()),
        (now < mention.next_due_at, Wait()),
        (mention.reminders_sent >= schedule.max_reminders, Expire()),
        # A late poll must not DM people after hours; the mention stays due until the next window.
        (not in_window(now, schedule), Wait()),
    )
    for matched, action in rules:
        if matched:
            return action
    return Remind(next_due(now, schedule))


def is_answered(
    mentioned_user_id: str,
    mention_ts: str,
    thread_replies: list[dict],
    reactions: list[dict],
) -> bool:
    """Whether the mentioned user has dealt with the mention, so reminders stop.

    Inputs:
        mentioned_user_id: Slack user id of the person being reminded.
        mention_ts: `ts` of the message that mentioned them.
        thread_replies: Slack message dicts from conversations.replies, each with
            at least `user` and `ts`. The app passes only messages posted after
            `mention_ts`; the root message and the mention itself are excluded.
        reactions: the `reactions` list from reactions.get on the mentioning
            message, e.g. `[{"name": "white_check_mark", "users": ["U123"]}]`.
            Empty when nobody reacted.

    Trade-offs for whoever fills this in:
        - A reply by the mentioned user is the strongest signal, but a reply in
          the channel outside the thread is invisible here, so those users keep
          getting reminders.
        - Counting only the white_check_mark reaction matches what the reminder
          text promises. Accepting any reaction by the mentioned user stops
          reminders sooner, but an eyes or thumbs-up emoji may not mean done.
        - A white_check_mark from someone other than the mentioned user
          (for example the author) may or may not count. Decide whether
          `users` must contain `mentioned_user_id`.
    """
    # TODO(human): decide what counts as "answered" (thread reply after the mention? ✅ reaction? any reaction?)
    raise NotImplementedError
