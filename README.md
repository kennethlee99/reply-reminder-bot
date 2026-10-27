# Reply Reminder

A standalone Slack bot that nudges people who were @mentioned and have not replied.

When someone mentions you in a channel the bot is in, the bot tracks that mention. If you have not answered, it DMs you a reminder with a link to the message. The first reminder comes one interval after the mention. Then it repeats every interval, only inside working hours, up to a maximum count. After that it gives up.

The bot is its own Slack app with its own tokens. It has no dependency on any AI service. It connects over Socket Mode, so it needs no public URL.

## What counts as answered

The rule lives in one function, `is_answered` in `reminder/core.py`. It is deliberately left unimplemented, and the bot cannot send reminders until you write it. Its docstring lists the inputs and the trade-offs. Until then every due mention logs a `NotImplementedError` and stays pending.

## Create the Slack app

1. Go to https://api.slack.com/apps, choose Create New App, then From a manifest.
2. Pick your workspace and paste `manifest.yml`.
3. Install the app to the workspace. Copy the Bot User OAuth Token (`xoxb-...`) from OAuth & Permissions.
4. Under Basic Information, App-Level Tokens, generate a token with the `connections:write` scope. Copy it (`xapp-...`).
5. In each channel you want covered, run `/invite @Reply Reminder`. The bot only sees channels it is a member of.

## Run locally

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
copy .env.example .env      # then fill in the two tokens
.venv\Scripts\python -m reminder.app
```

On macOS or Linux use `python3 -m venv .venv` and `.venv/bin/python`. Run the tests with `.venv\Scripts\python -m pytest`.

## Deploy on Railway

1. Create a Railway project from this repository. The `Procfile` defines a `worker` process, so Railway runs it as a worker with no port.
2. Add a volume and mount it at `/data`.
3. Set the variables `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` and `DB_PATH=/data/reminders.db`. Add any other variable from the table below to change the schedule.
4. Run a single replica. The database is a local SQLite file, and two instances would send duplicate reminders.

## Configuration

All settings come from environment variables. A `.env` file in the working directory is loaded for local runs. The bot exits at startup with a list of every invalid value.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | required | Bot token, starts with `xoxb-`. |
| `SLACK_APP_TOKEN` | required | App-level token with `connections:write`, starts with `xapp-`. |
| `DB_PATH` | `./data/reminders.db` | SQLite file. Its folder is created if missing. |
| `POLL_SECONDS` | `300` | How often the bot checks for due mentions. |
| `REMINDER_INTERVAL_MINUTES` | `120` | Time before the first reminder and between reminders. |
| `MAX_REMINDERS` | `3` | Reminders sent before the mention expires. |
| `WORKDAYS` | `Mon,Tue,Wed,Thu,Fri` | Days reminders may be sent. |
| `WORK_START` | `09:00` | Start of the daily window, local time. |
| `WORK_END` | `18:00` | End of the daily window, local time. Exclusive. |
| `TIMEZONE` | `Asia/Kuala_Lumpur` | IANA timezone for the window. |

## Behavior notes

- A mention is tracked per message and per mentioned user. Self-mentions, mentions of bots, bot-authored messages, edits and deletes are ignored.
- A reminder that falls due outside working hours waits for the next window. If the due time is after hours, the next reminder moves to the next working morning.
- After the last reminder the bot waits one more interval, checks once more, then marks the mention expired.
- If the bot crashes between sending a DM and recording it, you may get one duplicate reminder after restart.
- Messages posted while the bot was offline are not backfilled.
