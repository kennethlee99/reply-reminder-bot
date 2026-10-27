import { ConfigError, parseConfig, type Env } from "./config";
import { answers } from "./core";
import { handleSlackRequest, runCron, type App, type Logger } from "./handlers";
import { createSlackClient } from "./slack";
import { createStore } from "./store";

const log: Logger = {
  warn: (message, fields) => console.warn(JSON.stringify({ message, ...fields })),
  error: (message, fields) => console.error(JSON.stringify({ message, ...fields })),
};

function buildApp(env: Env): App {
  const config = parseConfig(env);
  const now = () => Date.now();
  return {
    store: createStore(env.DB, now),
    slack: createSlackClient(config.botToken),
    schedule: config.schedule,
    signingSecret: config.signingSecret,
    answersFn: answers,
    now,
    log,
  };
}

function buildAppOrLog(env: Env): App | null {
  try {
    return buildApp(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    log.error("invalid configuration", { problems: error.problems });
    return null;
  }
}

export default {
  async fetch(request, env, ctx) {
    const app = buildAppOrLog(env);
    if (app === null) return new Response("Server misconfigured", { status: 500 });
    return handleSlackRequest(request, app, (work) => ctx.waitUntil(work));
  },

  async scheduled(_controller, env) {
    const app = buildAppOrLog(env);
    if (app === null) throw new Error("invalid configuration");
    await runCron(app);
  },
} satisfies ExportedHandler<Env>;
