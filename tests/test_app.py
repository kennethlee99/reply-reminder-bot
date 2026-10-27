"""Shell behavior against a fake Slack client. Injects a stand-in for is_answered."""

from dataclasses import replace

import pytest
from slack_sdk.errors import SlackApiError

from reminder.app import UserDirectory, poll_once, track_mentions
from reminder.store import Store

from .conftest import kl

MENTION_AT = kl(2026, 10, 28, 10, 0)
TS = f"{int(MENTION_AT.timestamp())}.000100"


class FakeClient:
    def __init__(self, bots=(), thread=None, reactions=None, fail_channels=()):
        self.bots = set(bots)
        self.thread = thread or []
        self.reactions = reactions or []
        self.fail_channels = set(fail_channels)
        self.user_lookups: list[str] = []
        self.dms: list[dict] = []

    def users_info(self, user):
        self.user_lookups.append(user)
        return {"user": {"id": user, "is_bot": user in self.bots}}

    def conversations_replies(self, channel, ts, oldest, limit, cursor=None):
        if channel in self.fail_channels:
            raise SlackApiError("thread_not_found", {"ok": False, "error": "thread_not_found"})
        return {"messages": self.thread}

    def reactions_get(self, channel, timestamp, full):
        return {"message": {"reactions": self.reactions}}

    def chat_getPermalink(self, channel, message_ts):
        return {"permalink": f"https://example.slack.com/archives/{channel}/p{message_ts}"}

    def chat_postMessage(self, channel, text):
        self.dms.append({"channel": channel, "text": text})


def event(text, **overrides):
    return {"type": "message", "user": "U1", "channel": "C1", "ts": TS, "text": text, **overrides}


@pytest.fixture
def store():
    return Store(":memory:")


def tracked(store):
    return store.due(kl(2030, 1, 1))


def test_tracks_each_mentioned_human_once(store, schedule):
    client = FakeClient(bots={"U9"})
    users = UserDirectory(client)
    ev = event("hi <@U2> <@U3> <@U9> and me <@U1>")
    assert track_mentions(ev, store, schedule, users) == 2
    assert track_mentions(ev, store, schedule, users) == 0  # Slack event retry
    assert {m.mentioned_user_id for m in tracked(store)} == {"U2", "U3"}


def test_first_reminder_is_one_interval_after_the_mention(store, schedule):
    track_mentions(event("<@U2>"), store, schedule, UserDirectory(FakeClient()))
    (m,) = tracked(store)
    assert m.next_due_at == kl(2026, 10, 28, 12, 0)
    assert m.thread_ts == m.message_ts


def test_thread_reply_records_root_ts(store, schedule):
    track_mentions(event("<@U2>", thread_ts="1700000000.000001"), store, schedule, UserDirectory(FakeClient()))
    (m,) = tracked(store)
    assert m.thread_ts == "1700000000.000001"
    assert m.message_ts == TS


@pytest.mark.parametrize(
    "overrides",
    [
        {"subtype": "message_changed"},
        {"subtype": "message_deleted"},
        {"subtype": "channel_join"},
        {"bot_id": "B1"},
        {"user": None},
    ],
)
def test_ignores_non_plain_or_bot_messages(store, schedule, overrides):
    assert track_mentions(event("<@U2>", **overrides), store, schedule, UserDirectory(FakeClient())) == 0
    assert tracked(store) == []


def test_thread_broadcast_is_tracked(store, schedule):
    ev = event("<@U2>", subtype="thread_broadcast")
    assert track_mentions(ev, store, schedule, UserDirectory(FakeClient())) == 1


def test_bot_lookup_is_cached():
    client = FakeClient(bots={"U9"})
    users = UserDirectory(client)
    assert users.is_bot("U9") and users.is_bot("U9") and not users.is_bot("U2") and not users.is_bot("U2")
    assert client.user_lookups == ["U9", "U2"]


def test_failed_bot_lookup_treats_user_as_human_and_retries_later():
    class Flaky(FakeClient):
        def users_info(self, user):
            self.user_lookups.append(user)
            raise SlackApiError("ratelimited", {"ok": False, "error": "ratelimited"})

    client = Flaky()
    users = UserDirectory(client)
    assert users.is_bot("U2") is False
    users.is_bot("U2")
    assert len(client.user_lookups) == 2


def seed(store, schedule, **overrides):
    track_mentions(event("<@U2>", **overrides), store, schedule, UserDirectory(FakeClient()))
    return tracked(store)[0]


def test_due_unanswered_mention_gets_a_dm_and_is_rescheduled(store, schedule):
    m = seed(store, schedule)
    client = FakeClient()
    now = kl(2026, 10, 28, 12, 1)
    poll_once(client, store, schedule, now, answered_fn=lambda *a: False)

    (dm,) = client.dms
    assert dm["channel"] == "U2"
    assert dm["text"] == (
        f"You were mentioned by <@U1> in <#C1>: https://example.slack.com/archives/C1/p{TS}. "
        "Reply in the thread or react ✅ to stop these reminders."
    )
    stored = store.get("C1", TS, "U2")
    assert stored.reminders_sent == 1
    assert stored.next_due_at == kl(2026, 10, 28, 14, 1)
    assert m.reminders_sent == 0


def test_not_yet_due_mention_is_left_alone(store, schedule):
    seed(store, schedule)
    client = FakeClient()
    poll_once(client, store, schedule, kl(2026, 10, 28, 11, 0), answered_fn=lambda *a: False)
    assert client.dms == []


def test_answered_mention_is_closed_without_a_dm(store, schedule):
    seed(store, schedule)
    client = FakeClient()
    poll_once(client, store, schedule, kl(2026, 10, 28, 12, 1), answered_fn=lambda *a: True)
    assert client.dms == []
    assert store.get("C1", TS, "U2").status.value == "ANSWERED"


def test_three_reminders_then_expiry(store, schedule):
    seed(store, schedule)
    client = FakeClient()
    now = kl(2026, 10, 28, 12, 0)
    for _ in range(3):
        poll_once(client, store, schedule, now, answered_fn=lambda *a: False)
        now = store.get("C1", TS, "U2").next_due_at
    poll_once(client, store, schedule, now, answered_fn=lambda *a: False)
    assert len(client.dms) == 3
    assert store.get("C1", TS, "U2").status.value == "EXPIRED"


def test_answered_fn_receives_only_messages_after_the_mention_and_the_reactions(store, schedule):
    seed(store, schedule)
    root = {"user": "U1", "ts": TS}
    reply = {"user": "U2", "ts": f"{TS[:-1]}9"}
    reactions = [{"name": "white_check_mark", "users": ["U2"]}]
    client = FakeClient(thread=[root, reply], reactions=reactions)
    seen = []

    def spy(user_id, mention_ts, replies, reacts):
        seen.append((user_id, mention_ts, replies, reacts))
        return False

    poll_once(client, store, schedule, kl(2026, 10, 28, 12, 1), answered_fn=spy)
    assert seen == [("U2", TS, [reply], reactions)]


def test_slack_error_on_one_mention_does_not_block_the_others(store, schedule):
    store.add(replace(seed(store, schedule), channel_id="C_BAD"))
    client = FakeClient(fail_channels={"C_BAD"})
    poll_once(client, store, schedule, kl(2026, 10, 28, 12, 1), answered_fn=lambda *a: False)
    assert [dm["channel"] for dm in client.dms] == ["U2"]
    broken = store.get("C_BAD", TS, "U2")
    assert broken.reminders_sent == 0 and broken.status.value == "PENDING"


def test_failure_in_the_answer_rule_is_contained(store, schedule):
    seed(store, schedule)

    def boom(*args):
        raise NotImplementedError

    poll_once(FakeClient(), store, schedule, kl(2026, 10, 28, 12, 1), answered_fn=boom)
    assert store.get("C1", TS, "U2").reminders_sent == 0
