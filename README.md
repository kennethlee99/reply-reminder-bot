# Reply Reminder

A Slack bot that DMs people who were @mentioned in a channel and have not replied. It runs on Cloudflare Workers with a D1 database. It is its own Slack app and has no dependency on any AI service.

## What it does

- It tracks direct user mentions (`<@U...>`) in channels the bot is a member of. It ignores `@here`, `@channel` and usergroups.
- It tracks mentions in plain messages, thread broadcasts, messages with files attached, and posts by apps and integrations. An edit that adds a mention is tracked too. Mentions the message already had are not, since Slack also reports link previews as edits.
- It skips an author mentioning themself and mentioned bots (including Slackbot). A post by an app never counts as an answer.
- There is one pending record per channel, thread and mentioned user. Mentioning the same user again in the same thread restarts that record, even if it was answered or closed.
- It DMs the mentioned user a link to the message, then repeats on a cycle of gaps (default 2, 3, 4, 3 hours, then 2, 3, ...). There is no maximum count and no age cutoff.
- It only sends inside the working window: Monday to Friday, 09:00 to 23:00 (end exclusive) in the configured time zone. A reminder that would land outside the window moves to 09:00 on the next workday, and the gap cycle restarts from the first gap.
- A reminder is **answered** by event, not by polling. See `answers` in `src/core.ts`. The mentioned user answers by posting any later message in the same channel, including in another thread, or by reacting with any emoji to the mention message.
- A record is **closed** when the mention message is deleted (or the thread root is), when the bot is removed from the channel, or when the DM fails because the user is deactivated or unreachable.
- Mentions posted while the bot was down are not backfilled.
- If the Worker crashes between sending a DM and recording it, the user may get one duplicate reminder, never a missed one.

## Setup

You need a Cloudflare account and Node 20 or later.

1. `npm install`
2. `npx wrangler login`
3. `npx wrangler d1 create reply-reminder`, then paste the printed `database_id` into `wrangler.jsonc`.
4. `npx wrangler d1 migrations apply reply-reminder --remote`
5. `npx wrangler deploy`. Note the Worker URL it prints.
6. At https://api.slack.com/apps choose Create New App, then From a manifest, and paste `manifest.yml` with `request_url` set to `https://reply-reminder-bot.<your-subdomain>.workers.dev/slack/events`. Slack verifies that URL with a signed challenge, which the Worker can only answer once it has the signing secret. If Slack rejects the URL at creation, delete the `event_subscriptions` block, create the app, then add the URL and events under Event Subscriptions after step 7.
7. From the new app, copy the Signing Secret (Basic Information). Run `npx wrangler secret put SLACK_SIGNING_SECRET` and paste it. Install the app to your workspace, copy the Bot User OAuth Token (`xoxb-...`), and run `npx wrangler secret put SLACK_BOT_TOKEN`. Setting a secret takes effect without another deploy.
8. If Slack did not verify the request URL in step 6, retry it now from Event Subscriptions.
9. In each channel to cover, run `/invite @Reply Reminder`. The bot only receives events from channels it is in.

## Configuration

Plain values live in `vars` in `wrangler.jsonc`. Secrets are set with `wrangler secret put`. The Worker returns 500 and logs every invalid value when configuration is bad.

| Name | Default | Meaning |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | required secret | Bot token, `xoxb-...`. |
| `SLACK_SIGNING_SECRET` | required secret | Used to verify requests from Slack. |
| `TIMEZONE` | `Asia/Kuala_Lumpur` | IANA time zone for the window. |
| `WORKDAYS` | `Mon,Tue,Wed,Thu,Fri` | Days reminders may be sent. |
| `WORK_START` | `09:00` | Start of the daily window. |
| `WORK_END` | `23:00` | End of the daily window, exclusive. |
| `GAP_HOURS` | `2,3,4,3` | Hours between reminders, cycled. Also the delay before the first one. |

## Free plan notes

The Worker is built for the Workers and D1 free plans. The cron trigger runs every 5 minutes and handles at most 40 due records per run to stay under the 50 subrequests per invocation limit, so a large backlog drains over several runs. Check Cloudflare's current limits page for request, CPU and D1 quotas, since they change.

## Local development

```
npm test
npm run typecheck
npm run dev
```

Tests run in the Workers runtime against a local D1 with the real migrations. `npm run dev` runs `wrangler dev --test-scheduled`. Trigger the cron with `curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"`. Put the two secrets in a `.dev.vars` file for local runs. Slack cannot reach localhost, so use a tunnel if you want real events locally.
