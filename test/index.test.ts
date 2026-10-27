import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/config";
import worker from "../src/index";

const SECRET = "wiring-secret";
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const configured: Env = { DB: env.DB, SLACK_BOT_TOKEN: "xoxb-test", SLACK_SIGNING_SECRET: SECRET };

async function signedChallenge() {
  const body = JSON.stringify({ type: "url_verification", challenge: "hello" });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`v0:${timestamp}:${body}`));
  const signature = "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new IncomingRequest("https://worker.test/slack/events", {
    method: "POST",
    headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": signature },
    body,
  });
}

describe("Worker entry", () => {
  it("serves the Slack URL verification through the real wiring", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(await signedChallenge(), configured, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
  });

  it("returns 500 when secrets are missing", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(await signedChallenge(), { DB: env.DB } as Env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(500);
  });

  it("returns 404 for unknown paths", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new IncomingRequest("https://worker.test/"), configured, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(404);
  });

  it("runs the scheduled handler on an empty database", async () => {
    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), configured);
  });
});
