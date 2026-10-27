import type { Schedule } from "./core";

export interface Env {
  DB: D1Database;
  SLACK_BOT_TOKEN: string;
  SLACK_SIGNING_SECRET: string;
  WORKDAYS?: string;
  WORK_START?: string;
  WORK_END?: string;
  TIMEZONE?: string;
  GAP_HOURS?: string;
}

export interface Config {
  botToken: string;
  signingSecret: string;
  schedule: Schedule;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

const DEFAULTS = {
  WORKDAYS: "Mon,Tue,Wed,Thu,Fri",
  WORK_START: "09:00",
  WORK_END: "23:00",
  TIMEZONE: "Asia/Kuala_Lumpur",
  GAP_HOURS: "2,3,4,3",
} as const;

const ISO_WEEKDAY: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };

function text(env: Readonly<Record<string, unknown>>, key: keyof typeof DEFAULTS): string {
  const value = env[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : DEFAULTS[key];
}

function parseMinuteOfDay(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (match === null) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (minutes > 59) return null;
  if (hours > 24 || (hours === 24 && minutes > 0)) return null;
  return hours * 60 + minutes;
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Reads the Worker env into a validated config, or throws a ConfigError naming every bad value. */
export function parseConfig(env: Readonly<Record<string, unknown>>): Config {
  const problems: string[] = [];

  const botToken = typeof env.SLACK_BOT_TOKEN === "string" ? env.SLACK_BOT_TOKEN.trim() : "";
  if (botToken === "") problems.push("SLACK_BOT_TOKEN is required");
  const signingSecret = typeof env.SLACK_SIGNING_SECRET === "string" ? env.SLACK_SIGNING_SECRET.trim() : "";
  if (signingSecret === "") problems.push("SLACK_SIGNING_SECRET is required");

  const workdays = new Set<number>();
  for (const name of text(env, "WORKDAYS").split(",")) {
    const day = ISO_WEEKDAY[name.trim().slice(0, 3).toLowerCase()];
    if (day === undefined) problems.push(`WORKDAYS has unknown day "${name.trim()}"`);
    else workdays.add(day);
  }

  const startMinute = parseMinuteOfDay(text(env, "WORK_START"));
  if (startMinute === null) problems.push('WORK_START must look like "09:00"');
  const endMinute = parseMinuteOfDay(text(env, "WORK_END"));
  if (endMinute === null) problems.push('WORK_END must look like "23:00"');
  if (startMinute !== null && endMinute !== null && endMinute <= startMinute) {
    problems.push("WORK_END must be later than WORK_START");
  }

  const timeZone = text(env, "TIMEZONE");
  if (!isValidTimeZone(timeZone)) problems.push(`TIMEZONE "${timeZone}" is not an IANA zone`);

  const gapHours = text(env, "GAP_HOURS")
    .split(",")
    .map((part) => Number(part.trim()));
  if (gapHours.some((hours) => !Number.isFinite(hours) || hours <= 0)) {
    problems.push("GAP_HOURS must be a comma-separated list of positive numbers");
  }

  const [firstGap, ...restGaps] = gapHours.map((hours) => Math.round(hours * 3_600_000));
  if (problems.length > 0 || firstGap === undefined || startMinute === null || endMinute === null) {
    throw new ConfigError(problems);
  }

  return {
    botToken,
    signingSecret,
    schedule: {
      timeZone,
      workdays,
      startMinute,
      endMinute,
      gapMs: [firstGap, ...restGaps],
    },
  };
}
