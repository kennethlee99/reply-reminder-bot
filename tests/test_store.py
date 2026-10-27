from dataclasses import replace

import pytest

from reminder.core import Expire, MarkAnswered, Remind, Status, Wait
from reminder.store import Store

from .conftest import kl, make_mention


@pytest.fixture
def store(tmp_path):
    return Store(str(tmp_path / "nested" / "reminders.db"))


def test_add_is_idempotent(store):
    m = make_mention()
    assert store.add(m) is True
    assert store.add(m) is False
    assert store.add(replace(m, author_id="U9")) is False  # same key, ignored
    assert store.get("C1", m.message_ts, "U2") == m


def test_same_message_different_users_are_separate_rows(store):
    assert store.add(make_mention(mentioned_user_id="U2")) is True
    assert store.add(make_mention(mentioned_user_id="U3")) is True


def test_due_returns_only_pending_and_due(store):
    due = make_mention(mentioned_user_id="U2", next_due_at=kl(2026, 10, 28, 12, 0))
    later = make_mention(mentioned_user_id="U3", next_due_at=kl(2026, 10, 28, 15, 0))
    done = make_mention(mentioned_user_id="U4", next_due_at=kl(2026, 10, 28, 11, 0), status=Status.ANSWERED)
    for m in (due, later, done):
        store.add(m)
    assert store.due(kl(2026, 10, 28, 12, 0)) == [due]
    assert {m.mentioned_user_id for m in store.due(kl(2026, 10, 28, 15, 0))} == {"U2", "U3"}


def test_apply_remind_increments_and_reschedules(store):
    m = make_mention()
    store.add(m)
    assert store.apply(m, Remind(kl(2026, 10, 28, 14, 0))) is True
    stored = store.get("C1", m.message_ts, "U2")
    assert stored.reminders_sent == 1
    assert stored.next_due_at == kl(2026, 10, 28, 14, 0)
    assert stored.status is Status.PENDING


def test_apply_remind_twice_with_same_snapshot_counts_once(store):
    m = make_mention()
    store.add(m)
    assert store.apply(m, Remind(kl(2026, 10, 28, 14, 0))) is True
    assert store.apply(m, Remind(kl(2026, 10, 28, 14, 0))) is False
    assert store.get("C1", m.message_ts, "U2").reminders_sent == 1


@pytest.mark.parametrize(
    "action,expected",
    [(MarkAnswered(), Status.ANSWERED), (Expire(), Status.EXPIRED)],
)
def test_apply_terminal_actions_set_status(store, action, expected):
    m = make_mention()
    store.add(m)
    assert store.apply(m, action) is True
    assert store.get("C1", m.message_ts, "U2").status is expected
    assert store.due(kl(2026, 11, 30)) == []


def test_terminal_status_never_changes(store):
    m = make_mention()
    store.add(m)
    store.apply(m, MarkAnswered())
    assert store.apply(m, Expire()) is False
    assert store.apply(m, Remind(kl(2026, 10, 29, 9, 0))) is False
    stored = store.get("C1", m.message_ts, "U2")
    assert stored.status is Status.ANSWERED
    assert stored.reminders_sent == 0


def test_apply_wait_changes_nothing(store):
    m = make_mention()
    store.add(m)
    assert store.apply(m, Wait()) is False
    assert store.get("C1", m.message_ts, "U2") == m


def test_data_survives_reopen(tmp_path):
    path = str(tmp_path / "r.db")
    m = make_mention()
    Store(path).add(m)
    assert Store(path).get("C1", m.message_ts, "U2") == m
