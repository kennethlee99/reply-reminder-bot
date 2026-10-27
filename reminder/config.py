"""Environment parsing. Everything is validated here so the rest of the code trusts its inputs."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import time, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from reminder.core import Schedule

_DAY_NAMES = {name: index for index, name in enumerate(("mon", "tue", "wed", "thu", "fri", "sat", "sun"))}


class ConfigError(Exception):
    """Raised with one message listing every problem found."""


@dataclass(frozen=True)
class Settings:
    bot_token: str
    app_token: str
    db_path: str
    poll_seconds: int
    schedule: Schedule


def _positive_int(raw: str) -> int:
    value = int(raw)
    if value <= 0:
        raise ValueError("must be greater than 0")
    return value


def _clock(raw: str) -> time:
    value = time.fromisoformat(raw)
    if value.tzinfo is not None:
        raise ValueError("give a local time like 09:00, the zone comes from TIMEZONE")
    return value


def _workdays(raw: str) -> frozenset[int]:
    days = set()
    for name in raw.split(","):
        key = name.strip().lower()[:3]
        if key not in _DAY_NAMES:
            raise ValueError(f"unknown day {name.strip()!r}, use Mon,Tue,Wed,Thu,Fri,Sat,Sun")
        days.add(_DAY_NAMES[key])
    return frozenset(days)


def _timezone(raw: str) -> ZoneInfo:
    try:
        return ZoneInfo(raw)
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise ValueError(f"unknown timezone {raw!r}") from error


def load_settings(env: Mapping[str, str]) -> Settings:
    problems: list[str] = []

    def read(name: str, parse: Callable[[str], object], default: str | None = None):
        raw = env.get(name, "").strip() or default
        if raw is None:
            problems.append(f"{name} is required")
            return None
        try:
            return parse(raw)
        except ValueError as error:
            problems.append(f"{name}={raw!r}: {error}")
            return None

    bot_token = read("SLACK_BOT_TOKEN", str)
    app_token = read("SLACK_APP_TOKEN", str)
    db_path = read("DB_PATH", str, "./data/reminders.db")
    poll_seconds = read("POLL_SECONDS", _positive_int, "300")
    interval_minutes = read("REMINDER_INTERVAL_MINUTES", _positive_int, "120")
    max_reminders = read("MAX_REMINDERS", _positive_int, "3")
    workdays = read("WORKDAYS", _workdays, "Mon,Tue,Wed,Thu,Fri")
    start = read("WORK_START", _clock, "09:00")
    end = read("WORK_END", _clock, "18:00")
    tz = read("TIMEZONE", _timezone, "Asia/Kuala_Lumpur")

    if bot_token and not bot_token.startswith("xoxb-"):
        problems.append("SLACK_BOT_TOKEN should start with xoxb-")
    if app_token and not app_token.startswith("xapp-"):
        problems.append("SLACK_APP_TOKEN should start with xapp-")
    if start is not None and end is not None and start >= end:
        problems.append(f"WORK_START ({start}) must be earlier than WORK_END ({end})")

    if problems:
        raise ConfigError("Invalid configuration:\n  " + "\n  ".join(problems))

    return Settings(
        bot_token=bot_token,
        app_token=app_token,
        db_path=db_path,
        poll_seconds=poll_seconds,
        schedule=Schedule(
            interval=timedelta(minutes=interval_minutes),
            workdays=workdays,
            start=start,
            end=end,
            tz=tz,
            max_reminders=max_reminders,
        ),
    )
