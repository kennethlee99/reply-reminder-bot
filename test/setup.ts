import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM mentions"),
    env.DB.prepare("DELETE FROM users"),
    env.DB.prepare("DELETE FROM seen_events"),
  ]);
});
