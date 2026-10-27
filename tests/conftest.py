from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

import pytest

from reminder.core import Mention, Schedule, Status

KL = ZoneInfo("Asia/Kuala_Lumpur")


@pytest.fixture
def schedule() -> Schedule:
    return Schedule(
        interval=timedelta(hours=2),
        workdays=frozenset({0, 1, 2, 3, 4}),
        start=time(9, 0),
        end=time(18, 0),
        tz=KL,
        max_reminders=3,
    )


def kl(year, month, day, hour=0, minute=0) -> datetime:
    return datetime(year, month, day, hour, minute, tzinfo=KL)


def make_mention(**overrides) -> Mention:
    base = dict(
        channel_id="C1",
        message_ts="1700000000.000100",
        thread_ts="1700000000.000100",
        mentioned_user_id="U2",
        author_id="U1",
        created_at=kl(2026, 10, 28, 10, 0),  # a Wednesday
        reminders_sent=0,
        next_due_at=kl(2026, 10, 28, 12, 0),
        status=Status.PENDING,
    )
    base.update(overrides)
    return Mention(**base)
