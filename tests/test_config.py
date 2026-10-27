from datetime import time, timedelta

import pytest

from reminder.config import ConfigError, load_settings

REQUIRED = {"SLACK_BOT_TOKEN": "xoxb-test", "SLACK_APP_TOKEN": "xapp-test"}


def test_defaults():
    s = load_settings(REQUIRED)
    assert s.db_path == "./data/reminders.db"
    assert s.poll_seconds == 300
    assert s.schedule.interval == timedelta(hours=2)
    assert s.schedule.workdays == frozenset({0, 1, 2, 3, 4})
    assert (s.schedule.start, s.schedule.end) == (time(9), time(18))
    assert s.schedule.max_reminders == 3
    assert str(s.schedule.tz) == "Asia/Kuala_Lumpur"


def test_overrides():
    s = load_settings(
        {
            **REQUIRED,
            "REMINDER_INTERVAL_MINUTES": "30",
            "WORKDAYS": "mon, wed ,Sun",
            "WORK_START": "08:30",
            "WORK_END": "17:00",
            "MAX_REMINDERS": "5",
            "TIMEZONE": "UTC",
            "POLL_SECONDS": "60",
            "DB_PATH": "/data/r.db",
        }
    )
    assert s.schedule.interval == timedelta(minutes=30)
    assert s.schedule.workdays == frozenset({0, 2, 6})
    assert (s.schedule.start, s.schedule.end) == (time(8, 30), time(17))
    assert s.schedule.max_reminders == 5
    assert s.poll_seconds == 60
    assert s.db_path == "/data/r.db"


def test_missing_tokens_fail_fast_naming_both():
    with pytest.raises(ConfigError) as error:
        load_settings({})
    assert "SLACK_BOT_TOKEN is required" in str(error.value)
    assert "SLACK_APP_TOKEN is required" in str(error.value)


def test_bad_values_are_all_reported_together():
    with pytest.raises(ConfigError) as error:
        load_settings(
            {
                **REQUIRED,
                "REMINDER_INTERVAL_MINUTES": "soon",
                "WORKDAYS": "Funday",
                "TIMEZONE": "Mars/Olympus",
                "WORK_START": "25:00",
            }
        )
    message = str(error.value)
    for name in ("REMINDER_INTERVAL_MINUTES", "WORKDAYS", "TIMEZONE", "WORK_START"):
        assert name in message


def test_window_must_not_be_empty_or_inverted():
    with pytest.raises(ConfigError, match="WORK_START"):
        load_settings({**REQUIRED, "WORK_START": "18:00", "WORK_END": "09:00"})


def test_zero_is_rejected():
    with pytest.raises(ConfigError, match="MAX_REMINDERS"):
        load_settings({**REQUIRED, "MAX_REMINDERS": "0"})


def test_clock_with_offset_is_rejected():
    with pytest.raises(ConfigError, match="WORK_START"):
        load_settings({**REQUIRED, "WORK_START": "09:00+08:00"})


def test_swapped_token_types_are_caught():
    with pytest.raises(ConfigError, match="xapp-"):
        load_settings({"SLACK_BOT_TOKEN": "xoxb-ok", "SLACK_APP_TOKEN": "xoxb-wrong"})
