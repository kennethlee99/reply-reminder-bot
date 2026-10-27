from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

from reminder.core import (
    Expire,
    MarkAnswered,
    Remind,
    Schedule,
    Status,
    Wait,
    decide,
    extract_mentions,
    next_due,
)

from .conftest import KL, kl, make_mention


def test_extract_mentions_finds_multiple_users():
    assert extract_mentions("hey <@U2> and <@U3>, ping <@U2> again", "U1") == {"U2", "U3"}


def test_extract_mentions_excludes_author_self_mention():
    assert extract_mentions("note to self <@U1>, cc <@U2>", "U1") == {"U2"}


def test_extract_mentions_none():
    assert extract_mentions("no one here, <!here> and <#C1|general> only", "U1") == set()


def test_extract_mentions_handles_label_form():
    assert extract_mentions("<@U2|alice> please look", "U1") == {"U2"}


def test_next_due_inside_window(schedule):
    assert next_due(kl(2026, 10, 28, 10, 0), schedule) == kl(2026, 10, 28, 12, 0)


def test_next_due_after_hours_rolls_to_next_morning(schedule):
    assert next_due(kl(2026, 10, 28, 17, 30), schedule) == kl(2026, 10, 29, 9, 0)


def test_next_due_end_of_window_is_exclusive(schedule):
    assert next_due(kl(2026, 10, 28, 16, 0), schedule) == kl(2026, 10, 29, 9, 0)


def test_next_due_friday_evening_rolls_to_monday(schedule):
    assert kl(2026, 10, 30).weekday() == 4
    assert next_due(kl(2026, 10, 30, 17, 30), schedule) == kl(2026, 11, 2, 9, 0)


def test_next_due_early_morning_mention_waits_for_window_start(schedule):
    # 05:00 + 2h = 07:00, before the window opens
    assert next_due(kl(2026, 10, 28, 5, 0), schedule) == kl(2026, 10, 28, 9, 0)


def test_next_due_saturday_candidate_rolls_to_monday(schedule):
    assert next_due(kl(2026, 10, 31, 10, 0), schedule) == kl(2026, 11, 2, 9, 0)


def test_next_due_respects_timezone(schedule):
    # 03:00 UTC is 11:00 in Kuala Lumpur, so +2h lands at 13:00 local, inside the window.
    after = datetime(2026, 10, 28, 3, 0, tzinfo=timezone.utc)
    assert next_due(after, schedule) == kl(2026, 10, 28, 13, 0)
    # 10:30 UTC is 18:30 local, already after hours.
    after = datetime(2026, 10, 28, 10, 30, tzinfo=timezone.utc)
    assert next_due(after, schedule) == kl(2026, 10, 29, 9, 0)


def test_next_due_uses_schedule_timezone_not_utc_clock():
    ny = Schedule(
        interval=timedelta(hours=2),
        workdays=frozenset({0, 1, 2, 3, 4}),
        start=time(9, 0),
        end=time(18, 0),
        tz=ZoneInfo("America/New_York"),
        max_reminders=3,
    )
    # 14:00 UTC is 10:00 in New York (EDT), so the reminder is due 12:00 New York time.
    after = datetime(2026, 10, 28, 14, 0, tzinfo=timezone.utc)
    assert next_due(after, ny) == datetime(2026, 10, 28, 12, 0, tzinfo=ny.tz)


def test_decide_not_due_waits(schedule):
    m = make_mention()
    assert decide(m, kl(2026, 10, 28, 11, 0), False, schedule) == Wait()


def test_decide_due_reminds_with_next_due(schedule):
    m = make_mention()
    now = kl(2026, 10, 28, 12, 1)
    assert decide(m, now, False, schedule) == Remind(kl(2026, 10, 28, 14, 1))


def test_decide_last_reminder_rolls_next_due_to_morning(schedule):
    m = make_mention(reminders_sent=1, next_due_at=kl(2026, 10, 28, 16, 30))
    assert decide(m, kl(2026, 10, 28, 16, 30), False, schedule) == Remind(kl(2026, 10, 29, 9, 0))


def test_decide_max_reminders_expires(schedule):
    m = make_mention(reminders_sent=3, next_due_at=kl(2026, 10, 28, 12, 0))
    assert decide(m, kl(2026, 10, 28, 12, 0), False, schedule) == Expire()


def test_decide_answered_marks_answered_even_when_not_due(schedule):
    m = make_mention()
    assert decide(m, kl(2026, 10, 28, 10, 30), True, schedule) == MarkAnswered()


def test_decide_answered_beats_expiry(schedule):
    m = make_mention(reminders_sent=3, next_due_at=kl(2026, 10, 28, 12, 0))
    assert decide(m, kl(2026, 10, 28, 12, 0), True, schedule) == MarkAnswered()


def test_decide_due_outside_working_hours_waits(schedule):
    m = make_mention(next_due_at=kl(2026, 10, 28, 17, 58))
    assert decide(m, kl(2026, 10, 28, 18, 2), False, schedule) == Wait()


def test_decide_due_on_weekend_waits(schedule):
    m = make_mention(next_due_at=kl(2026, 10, 30, 17, 58))
    assert decide(m, kl(2026, 10, 31, 10, 0), False, schedule) == Wait()


def test_decide_terminal_status_never_changes(schedule):
    for status in (Status.ANSWERED, Status.EXPIRED):
        m = make_mention(status=status, reminders_sent=3)
        for answered in (True, False):
            assert decide(m, kl(2026, 10, 29, 12, 0), answered, schedule) == Wait()
