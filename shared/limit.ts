/**
 * Recognising a usage-limit stop, and reading the reset instant it states.
 *
 * Deliberately conservative: a false positive sends a prompt the user did not ask for, so a
 * notice must be short, must not be a billing or context stop, must not be quoted from a
 * document or a tool result, and must match a provider wording.
 */

/** Provider notices are short; longer text that merely mentions a limit is ordinary output. */
export const NOTICE_MAX_CHARS = 400;

const LIMIT_PATTERNS = [
  /(?:you(?:'|’)?ve|you have) (?:hit|reached) your [a-z0-9 -]{0,40}limit/i,
  /(?:usage|session|weekly|daily|5-hour|five-hour|rate) limit (?:has been )?(?:reached|exceeded|hit)/i,
  /usage_limit_(?:reached|exceeded)/i,
  /rate_limit_(?:exceeded|error)/i,
  /quota (?:has been )?(?:reached|exceeded|exhausted)/i,
  /too many requests/i,
];

/** Stops that never reopen on a clock. */
const NOT_A_LIMIT = [
  /context[ _-](?:length|window)/i,
  /(?:prompt|input) is too long/i,
  /maximum context/i,
  /too many (?:input )?tokens/i,
  /insufficient[_ ]quota|credit balance|billing|payment/i,
  /credit_balance_exhausted/i,
];

/**
 * A notice quoted from a document, a tool result or an inline code span is not this turn's
 * stop. Every fence style, blockquotes, indented code and backticks count as quoting.
 */
const QUOTED = /```|~~~|^\s*>|^\s{4,}\S|`/m;

/** A reset further out than this is not a real subscription window; it is a misparse. */
export const MAX_RESET_HORIZON_MS = 7 * 24 * 3_600_000;

/** Epoch values are only believed inside a plausible range (2024-01-01 .. 2032-01-01). */
const MIN_EPOCH_MS = Date.UTC(2024, 0, 1);
const MAX_EPOCH_MS = Date.UTC(2032, 0, 1);

const UNITS: Record<string, number> = {
  second: 1_000, seconds: 1_000, sec: 1_000, secs: 1_000, s: 1_000,
  minute: 60_000, minutes: 60_000, min: 60_000, mins: 60_000, m: 60_000,
  hour: 3_600_000, hours: 3_600_000, hr: 3_600_000, hrs: 3_600_000, h: 3_600_000,
  day: 86_400_000, days: 86_400_000, d: 86_400_000,
  week: 604_800_000, weeks: 604_800_000, w: 604_800_000,
};

const DURATION_UNIT = "(?:weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)";
const DURATION_TOKEN = `\\d+(?:\\.\\d+)?\\s*${DURATION_UNIT}(?![a-z_])`;
const RELATIVE_RESET = new RegExp(`\\b(?:within|in|after)\\s+((?:${DURATION_TOKEN}(?:[,\\s]+and\\s+|[,\\s]*))+)`, "gi");
const RESET_RELATIVE_RESET = new RegExp(
  `(?:resets?|renews?|available again)(?:\\s+(?:at|on|after))?[^.\\n]{0,40}\\b(?:within|in|after)\\s+((?:${DURATION_TOKEN}(?:[,\\s]+and\\s+|[,\\s]*))+)`,
  "gi",
);
const RELATIVE_PART = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${DURATION_UNIT})(?![a-z_])`, "gi");

const ANTIGRAVITY_PROVIDER = /^antigravity(?:[-_/:]|$)/i;
const ANTIGRAVITY_QUOTA_NOTICE = new RegExp(
  `^(?:⚠\\uFE0F?\\s*)?Individual quota reached\\. Please upgrade your subscription to increase your limits\\.(?:\\s*Resets in\\s+${DURATION_TOKEN}(?:[,\\s]*${DURATION_TOKEN})*)?\\.?$`,
  "i",
);
const ANTIGRAVITY_WINDOW_NOTICE = new RegExp(
  `^(?:⚠\\uFE0F?\\s*)?(?:5-hour|weekly) (?:third-party )?usage limit reached\\.?(?:\\s*Switch to [a-z0-9 .-]{1,40} models or wait for your limit to reset\\.)?(?:\\s*Resets in\\s+${DURATION_TOKEN}(?:[,\\s]*${DURATION_TOKEN})*)?\\.?$`,
  "i",
);

/**
 * Provider-synthetic quota notices emitted as normal assistant replies instead of failed turns.
 * Matched strictly (anchored, full-message) and only for known providers, so callers can treat a
 * turn that ends on one as a structured stop without trusting arbitrary prose.
 */
export function isSyntheticProviderLimit(provider: string, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > NOTICE_MAX_CHARS) return false;
  if (ANTIGRAVITY_PROVIDER.test(provider.trim())) {
    return ANTIGRAVITY_QUOTA_NOTICE.test(trimmed) || ANTIGRAVITY_WINDOW_NOTICE.test(trimmed);
  }
  return false;
}

/**
 * False when a stop covers only some of the account's models. Antigravity meters Claude and GPT
 * models ("third-party") apart from Gemini, so that stop must not park the whole account.
 */
export function coversWholeAccount(provider: string, scope: LimitScope): boolean {
  return !(scope === "model" && ANTIGRAVITY_PROVIDER.test(provider.trim()));
}

/** Billing, credit and context stops: no amount of waiting or retrying clears them. */
export function neverRenews(text: string): boolean {
  return NOT_A_LIMIT.some((pattern) => pattern.test(text));
}

function matchesLimitText(text: string, allowQuoted: boolean): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > NOTICE_MAX_CHARS) return false;
  if (!allowQuoted && QUOTED.test(text)) return false;
  if (neverRenews(trimmed)) return false;
  return LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isLimitNotice(text: string): boolean {
  return matchesLimitText(text, false);
}

/** Provider error codes that mean a renewable usage limit, not a billing or context stop. */
export const LIMIT_CODES = new Set([
  "rate_limit",
  "rate_limit_exceeded",
  "rate_limit_error",
  "usage_limit_reached",
  "usage_limit_exceeded",
]);

/**
 * A stop the provider itself reported, as opposed to prose that merely mentions a limit.
 * Only this kind is trusted to schedule or hand off without asking.
 */
export function isStructuredLimit(message: string, code?: string): boolean {
  if (code && LIMIT_CODES.has(code.toLowerCase())) return !neverRenews(message);
  return matchesLimitText(message, true);
}

/**
 * Wording that names a subscription window or quota, as opposed to a generic HTTP 429 such as
 * `Too many requests` or `rate_limit_error`, which usually clears in seconds.
 */
const SUBSCRIPTION_PATTERNS = [
  /(?:you(?:'|’)?ve|you have) (?:hit|reached) your [a-z0-9 -]{0,40}limit/i,
  /(?:usage|session|weekly|daily|5-hour|five-hour) limit/i,
  /usage_limit_/i,
  /quota (?:has been )?(?:reached|exceeded|exhausted)/i,
];

/**
 * A limit worth switching accounts for: the notice states a reset, or names a subscription
 * window. A bare rate limit is transient and only earns a short wait on the same agent.
 */
export function isSubscriptionLimit(message: string, code?: string, reset: Date | null = null): boolean {
  if (reset) return true;
  if (code && /^usage_limit_/i.test(code)) return true;
  return SUBSCRIPTION_PATTERNS.some((pattern) => pattern.test(message));
}

/** A limit notice also tells us what ran out: session window, weekly window, or one model. */
export type LimitScope = "session" | "weekly" | "daily" | "model" | "unknown";

/** Tokens that tie a usage window or model name to one model family. */
const MODEL_FAMILY_TOKEN = /opus|sonnet|haiku|fable|spark|flash/gi;

/** The model family names that appear in a window or notice, lowercased. */
export function modelFamilyNames(text: string): string[] {
  return (text.match(MODEL_FAMILY_TOKEN) ?? []).map((name) => name.toLowerCase());
}

/** True for a window or notice that names a model family (or the word model). */
export function isModelWindowName(text: string): boolean {
  return /opus|sonnet|haiku|fable|spark|flash|model/i.test(text);
}

export function limitScope(text: string): LimitScope {
  if (/\bthird-party usage limit\b/i.test(text)) return "model";
  if (/5-hour|five-hour|session|rolling/i.test(text)) return "session";
  if (/weekly/i.test(text)) return "weekly";
  if (/daily/i.test(text)) return "daily";
  if (isModelWindowName(text)) return "model";
  return "unknown";
}

function positive(date: Date | null, now: Date): Date | null {
  if (!date || Number.isNaN(date.getTime())) return null;
  // A stated instant already in the past cannot be the reset this turn is waiting for.
  return date.getTime() > now.getTime() ? date : null;
}

/** `2 hours 10 minutes`, `3 days`, `90 minutes`, `45s`, `49h49m16s`. */
function relativeMatches(pattern: RegExp, text: string, now: Date): Date | null {
  const parseMatch = (raw: string): Date | null => {
    let ms = 0;
    for (const part of raw.matchAll(RELATIVE_PART)) {
      const unit = UNITS[part[2].toLowerCase()];
      if (unit) ms += Number(part[1]) * unit;
    }
    if (ms <= 0 || ms > MAX_RESET_HORIZON_MS) return null;
    return positive(new Date(now.getTime() + ms), now);
  };
  for (const match of text.matchAll(pattern)) {
    const parsed = parseMatch(match[1]);
    if (parsed) return parsed;
  }
  return null;
}

function explicitRelative(text: string, now: Date): Date | null {
  return relativeMatches(RESET_RELATIVE_RESET, text, now);
}

function relative(text: string, now: Date): Date | null {
  return relativeMatches(RESET_RELATIVE_RESET, text, now) ?? relativeMatches(RELATIVE_RESET, text, now);
}

/** `2026-11-25T02:32:00Z`, `1776902400` (seconds or milliseconds). */
function absolute(text: string, now: Date): Date | null {
  const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})\b/i.exec(text);
  if (iso) return new Date(iso[0]);
  const epoch = /\b(\d{10,13})\b/.exec(text);
  if (epoch) {
    const value = Number(epoch[1]);
    // A trace id or request id that happens to be 10-13 digits is not a date.
    const ms = value > 1e12 ? value : value * 1_000;
    if (ms >= MIN_EPOCH_MS && ms <= MAX_EPOCH_MS) return new Date(ms);
  }
  return null;
}

function normalizeZone(raw: string): string | null {
  const value = raw.trim();
  const fixed = /^(UTC|GMT)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(value);
  if (fixed) {
    const base = fixed[1].toUpperCase();
    if (!fixed[2]) return base === "GMT" ? "UTC" : base;
    const hours = Number(fixed[3]);
    const minutes = Number(fixed[4] ?? "0");
    if (hours > 14 || minutes > 59) return null;
    return `${base}${fixed[2]}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return null;
  }
}

/** A fixed UTC/GMT offset in milliseconds, or null for a named IANA zone. */
function fixedOffsetMs(zone: string): number | null {
  const match = /^(?:UTC|GMT)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(zone.trim());
  if (!match) return null;
  if (!match[1]) return 0;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? "0");
  if (hours > 14 || minutes > 59) return null;
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

/** The IANA or fixed-offset zone a notice names, as in `resets 3pm (Asia/Tokyo)` or `3pm UTC+8`. */
export function statedZone(text: string, after = 0): string | null {
  const valid: Array<{ zone: string; index: number }> = [];
  for (const match of text.matchAll(/\(([^()]+)\)/g)) {
    const zone = normalizeZone(match[1]);
    if (zone) valid.push({ zone, index: match.index ?? 0 });
  }
  const afterParen = valid.find((entry) => entry.index >= after);
  if (afterParen) return afterParen.zone;
  const bare = /\b(?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?\b/i.exec(text.slice(after));
  if (bare) {
    const zone = normalizeZone(bare[0]);
    if (zone) return zone;
  }
  return valid[0]?.zone ?? null;
}

function offsetMs(zone: string, instant: Date): number {
  const fixed = fixedOffsetMs(zone);
  if (fixed !== null) return fixed;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const value = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(value("year"), value("month") - 1, value("day"), value("hour") % 24, value("minute"), value("second"));
  return asUtc - instant.getTime();
}

/** The wall-clock `hour:minute` on the current day in `zone`, as an instant. */
function zonedInstant(zone: string, hour: number, minute: number, now: Date): Date {
  const today = todayParts(zone, now);
  const first = wallTime(zone, today.year, today.month, today.day, hour, minute);
  return first.getTime() > now.getTime() ? first : wallTime(zone, today.year, today.month, today.day + 1, hour, minute);
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const WEEKDAYS: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

const EXPLICIT_RESET_PREFIX = "(?:resets?|renews?|available again)(?:\\s+(?:at|on|after))?\\s+";
const ANY_RESET_PREFIX = "(?:resets?|renews?|available again|try again|retry)(?:\\s+(?:at|on|after))?\\s+";
const MONTH_PAT = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAY_PAT = "(?:sun(?:day)?|mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thurs?(?:day)?|fri(?:day)?|sat(?:urday)?)";
const DATE_TIME_SEP = "(?:\\s*,\\s*|\\s+)(?:at\\s+)?";
const CLOCK_TAIL = "(?:(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)\\b|(\\d{1,2}):(\\d{2})\\b)";

function calendarPatterns(prefix: string) {
  return {
    monthDay: new RegExp(
      `${prefix}(?:${WEEKDAY_PAT},?\\s+)?(${MONTH_PAT})\\s+(\\d{1,2})(?:,\\s*(\\d{4}))?${DATE_TIME_SEP}${CLOCK_TAIL}`,
      "i",
    ),
    dayMonth: new RegExp(
      `${prefix}(?:${WEEKDAY_PAT},?\\s+)?(\\d{1,2})\\s+(${MONTH_PAT})(?:,?\\s+(\\d{4}))?${DATE_TIME_SEP}${CLOCK_TAIL}`,
      "i",
    ),
    weekday: new RegExp(`${prefix}(${WEEKDAY_PAT})${DATE_TIME_SEP}${CLOCK_TAIL}`, "i"),
  };
}

const EXPLICIT_CALENDAR = calendarPatterns(EXPLICIT_RESET_PREFIX);
const ANY_CALENDAR = calendarPatterns(ANY_RESET_PREFIX);

function clockPatterns(prefix: string): [RegExp, RegExp] {
  return [
    new RegExp(`${prefix}(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)\\b`, "i"),
    new RegExp(`${prefix}(\\d{1,2}):(\\d{2})\\b`, "i"),
  ];
}

const EXPLICIT_CLOCK = clockPatterns(EXPLICIT_RESET_PREFIX);
const ANY_CLOCK = clockPatterns(ANY_RESET_PREFIX);

function validCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function wallTime(zone: string | null, year: number, month: number, day: number, hour: number, minute: number): Date {
  if (zone) {
    const fixed = fixedOffsetMs(zone);
    if (fixed !== null) return new Date(Date.UTC(year, month - 1, day, hour, minute) - fixed);
    try {
      const guess = Date.UTC(year, month - 1, day, hour, minute);
      let candidate = new Date(guess - offsetMs(zone, new Date(guess)));
      // The offset at the candidate can differ across a DST boundary; one refinement is enough.
      candidate = new Date(guess - offsetMs(zone, candidate));
      return candidate;
    } catch {
      // An unusable zone falls back to local time below.
    }
  }
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function todayParts(zone: string | null, now: Date): { year: number; month: number; day: number; weekday: number } {
  if (zone) {
    const fixed = fixedOffsetMs(zone);
    if (fixed !== null) {
      const shifted = new Date(now.getTime() + fixed);
      return {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth() + 1,
        day: shifted.getUTCDate(),
        weekday: shifted.getUTCDay(),
      };
    }
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        weekday: "short",
      }).formatToParts(now);
      const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
      const weekday = WEEKDAYS[value("weekday").toLowerCase()];
      if (weekday !== undefined) {
        return { year: Number(value("year")), month: Number(value("month")), day: Number(value("day")), weekday };
      }
    } catch {
      // Fall back to local date parts.
    }
  }
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate(), weekday: now.getDay() };
}

function parseClockTime(
  hour12: string | undefined,
  minute12: string | undefined,
  meridiemText: string | undefined,
  hour24: string | undefined,
  minute24: string | undefined,
): { hour: number; minute: number } | null {
  if (meridiemText && hour12 !== undefined) {
    let hour = Number(hour12);
    const minute = minute12 ? Number(minute12) : 0;
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const meridiem = meridiemText.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    return { hour, minute };
  }
  if (hour24 === undefined || minute24 === undefined) return null;
  const hour = Number(hour24);
  const minute = Number(minute24);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/**
 * Date- and weekday-qualified clock times such as `resets Jan 6, 10am (Asia/Shanghai)`,
 * `resets 6 Jan at 14:00`, `resets Tue, Jan 6 at 10am`, or `resets Mon 10am`.
 */
function calendarClock(
  text: string,
  now: Date,
  patterns: ReturnType<typeof calendarPatterns>,
): Date | null {
  const monthDay = patterns.monthDay.exec(text);
  const dayMonth = monthDay ? null : patterns.dayMonth.exec(text);
  const dateMatch = monthDay ?? dayMonth;
  if (dateMatch) {
    const monthText = (monthDay ? dateMatch[1] : dateMatch[2]).toLowerCase();
    const dayText = monthDay ? dateMatch[2] : dateMatch[1];
    const month = MONTHS[monthText];
    const day = Number(dayText);
    const explicitYear = dateMatch[3] ? Number(dateMatch[3]) : null;
    const time = parseClockTime(dateMatch[4], dateMatch[5], dateMatch[6], dateMatch[7], dateMatch[8]);
    if (!month || !time) return null;
    const zone = statedZone(text, (dateMatch.index ?? 0) + dateMatch[0].length);
    if (explicitYear !== null) {
      return validCalendarDate(explicitYear, month, day)
        ? wallTime(zone, explicitYear, month, day, time.hour, time.minute)
        : null;
    }
    const today = todayParts(zone, now);
    if (validCalendarDate(today.year, month, day)) {
      const candidate = wallTime(zone, today.year, month, day, time.hour, time.minute);
      if (candidate.getTime() > now.getTime()) return candidate;
    }
    return validCalendarDate(today.year + 1, month, day)
      ? wallTime(zone, today.year + 1, month, day, time.hour, time.minute)
      : null;
  }

  const weekdayMatch = patterns.weekday.exec(text);
  if (weekdayMatch) {
    const weekday = WEEKDAYS[weekdayMatch[1].toLowerCase()];
    const time = parseClockTime(weekdayMatch[2], weekdayMatch[3], weekdayMatch[4], weekdayMatch[5], weekdayMatch[6]);
    if (weekday === undefined || !time) return null;
    const zone = statedZone(text, (weekdayMatch.index ?? 0) + weekdayMatch[0].length);
    const today = todayParts(zone, now);
    let delta = (weekday - today.weekday + 7) % 7;
    let candidate = wallTime(zone, today.year, today.month, today.day + delta, time.hour, time.minute);
    if (delta === 0 && candidate.getTime() <= now.getTime()) {
      delta = 7;
      candidate = wallTime(zone, today.year, today.month, today.day + delta, time.hour, time.minute);
    }
    return candidate;
  }
  return null;
}

/**
 * `resets at 15:30`, `resets 3pm`, `resets 3pm (Asia/Tokyo)`. A named zone is honoured; without
 * one the daemon's local time applies, as before.
 */
function clock(text: string, now: Date, patterns: readonly RegExp[]): Date | null {
  const match = patterns.map((pattern) => pattern.exec(text)).find((found) => found !== null) ?? null;
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  const meridiem = match[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;

  const zone = statedZone(text, (match.index ?? 0) + match[0].length);
  if (zone) {
    try {
      return zonedInstant(zone, hour, minute, now);
    } catch {
      // An unusable zone falls back to local time below.
    }
  }
  const date = new Date(now);
  date.setHours(hour, minute, 0, 0);
  if (date.getTime() <= now.getTime()) date.setDate(date.getDate() + 1);
  return date;
}

/** The instant a notice states, or null when it states none this parser understands. */
export function parseResetAt(text: string, now: Date = new Date()): Date | null {
  const parsers: Array<(value: string, at: Date) => Date | null> = [
    absolute,
    (value, at) => calendarClock(value, at, EXPLICIT_CALENDAR),
    (value, at) => clock(value, at, EXPLICIT_CLOCK),
    explicitRelative,
    // Retry hints are a fallback only; an explicit reset clause always wins over them.
    (value, at) => calendarClock(value, at, ANY_CALENDAR),
    (value, at) => clock(value, at, ANY_CLOCK),
    relative,
  ];
  for (const parse of parsers) {
    const parsed = positive(parse(text, now), now);
    if (!parsed) continue;
    // A reset months or years away would park the account forever; try the other formats so a
    // stray epoch or id cannot hide a later clock or relative reset.
    if (parsed.getTime() - now.getTime() > MAX_RESET_HORIZON_MS) continue;
    return parsed;
  }
  return null;
}
