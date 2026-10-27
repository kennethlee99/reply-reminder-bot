"""Slack shell: event handler, poll loop and entry point. Logic lives in core and store."""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Callable
from datetime import datetime, timezone
from decimal import Decimal

from dotenv import load_dotenv
from slack_bolt import App
from slack_bolt.adapter.socket_mode import SocketModeHandler
from slack_sdk.errors import SlackApiError

from reminder.config import ConfigError, load_settings
from reminder.core import (
    Mention,
    Remind,
    Schedule,
    Status,
    decide,
    extract_mentions,
    is_answered,
    next_due,
)
from reminder.store import Store

log = logging.getLogger("reminder")

# Plain messages have no subtype; thread_broadcast is a thread reply also posted to the channel.
_TRACKED_SUBTYPES = {None, "thread_broadcast"}
_SLACKBOT_ID = "USLACKBOT"


class UserDirectory:
    """Caches whether a Slack user is a bot, so each user costs one users.info call."""

    def __init__(self, client) -> None:
        self._client = client
        self._is_bot: dict[str, bool] = {}

    def is_bot(self, user_id: str) -> bool:
        if user_id == _SLACKBOT_ID:
            return True
        if user_id not in self._is_bot:
            try:
                self._is_bot[user_id] = bool(self._client.users_info(user=user_id)["user"].get("is_bot"))
            except SlackApiError:
                # Fail open and don't cache: a missed reminder is worse than one pointless DM.
                log.warning("users.info failed for %s, treating as human", user_id, exc_info=True)
                return False
        return self._is_bot[user_id]


def track_mentions(event: dict, store: Store, schedule: Schedule, users: UserDirectory) -> int:
    """Store one pending mention per mentioned human. Returns how many were new."""
    if event.get("subtype") not in _TRACKED_SUBTYPES:
        return 0
    author = event.get("user")
    if not author or event.get("bot_id"):
        return 0
    mentioned = {u for u in extract_mentions(event.get("text", ""), author) if not users.is_bot(u)}
    if not mentioned:
        return 0

    ts = event["ts"]
    created_at = datetime.fromtimestamp(float(ts), tz=timezone.utc)
    first_due = next_due(created_at, schedule)
    added = 0
    for user_id in sorted(mentioned):
        mention = Mention(
            channel_id=event["channel"],
            message_ts=ts,
            thread_ts=event.get("thread_ts") or ts,
            mentioned_user_id=user_id,
            author_id=author,
            created_at=created_at,
            reminders_sent=0,
            next_due_at=first_due,
            status=Status.PENDING,
        )
        added += store.add(mention)
    return added


def _pages(call: Callable[..., dict], key: str, **params) -> list[dict]:
    items: list[dict] = []
    cursor = None
    while True:
        response = call(**params, **({"cursor": cursor} if cursor else {}))
        items.extend(response.get(key, []))
        cursor = (response.get("response_metadata") or {}).get("next_cursor")
        if not cursor:
            return items


def fetch_replies_after(client, mention: Mention) -> list[dict]:
    messages = _pages(
        client.conversations_replies,
        "messages",
        channel=mention.channel_id,
        ts=mention.thread_ts,
        oldest=mention.message_ts,
        limit=200,
    )
    # Decimal, because a float cannot hold a 16-digit Slack ts exactly.
    after = Decimal(mention.message_ts)
    return [m for m in messages if Decimal(m["ts"]) > after]


def fetch_reactions(client, mention: Mention) -> list[dict]:
    response = client.reactions_get(channel=mention.channel_id, timestamp=mention.message_ts, full=True)
    return response.get("message", {}).get("reactions", [])


def reminder_text(mention: Mention, permalink: str) -> str:
    return (
        f"You were mentioned by <@{mention.author_id}> in <#{mention.channel_id}>: {permalink}. "
        "Reply in the thread or react ✅ to stop these reminders."
    )


def process_mention(
    client,
    store: Store,
    schedule: Schedule,
    mention: Mention,
    now: datetime,
    answered_fn: Callable[[str, str, list[dict], list[dict]], bool],
) -> None:
    replies = fetch_replies_after(client, mention)
    reactions = fetch_reactions(client, mention)
    answered = answered_fn(mention.mentioned_user_id, mention.message_ts, replies, reactions)
    action = decide(mention, now, answered, schedule)
    if isinstance(action, Remind):
        permalink = client.chat_getPermalink(channel=mention.channel_id, message_ts=mention.message_ts)[
            "permalink"
        ]
        client.chat_postMessage(channel=mention.mentioned_user_id, text=reminder_text(mention, permalink))
    # A crash between the DM and this write sends one duplicate reminder on restart, never none.
    store.apply(mention, action)


def poll_once(
    client,
    store: Store,
    schedule: Schedule,
    now: datetime,
    answered_fn: Callable[[str, str, list[dict], list[dict]], bool] = is_answered,
) -> None:
    for mention in store.due(now):
        try:
            process_mention(client, store, schedule, mention, now, answered_fn)
        except Exception:
            # One broken mention (deleted message, revoked access) must not block the rest.
            log.exception(
                "Failed to process mention %s/%s for %s",
                mention.channel_id,
                mention.message_ts,
                mention.mentioned_user_id,
            )


def poll_loop(client, store: Store, schedule: Schedule, poll_seconds: int, stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            poll_once(client, store, schedule, datetime.now(timezone.utc))
        except Exception:
            log.exception("Poll failed")
        stop.wait(poll_seconds)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    load_dotenv()
    try:
        settings = load_settings(os.environ)
    except ConfigError as error:
        raise SystemExit(str(error)) from None

    store = Store(settings.db_path)
    app = App(token=settings.bot_token)
    users = UserDirectory(app.client)

    @app.event("message")
    def on_message(event: dict) -> None:
        added = track_mentions(event, store, settings.schedule, users)
        if added:
            log.info("Tracking %d mention(s) in %s", added, event.get("channel"))

    stop = threading.Event()
    threading.Thread(
        target=poll_loop,
        args=(app.client, store, settings.schedule, settings.poll_seconds, stop),
        daemon=True,
    ).start()
    try:
        SocketModeHandler(app, settings.app_token).start()
    finally:
        stop.set()


if __name__ == "__main__":
    main()
