import assert from "node:assert/strict";
import { test } from "node:test";
import { isLimitNotice, isStructuredLimit, isSyntheticProviderLimit, limitScope, parseResetAt } from "../shared/limit";

const now = new Date("2026-11-25T02:00:00.000Z");

test("a provider usage-limit notice is recognised with its relative reset", () => {
  const text = "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 10 minutes.";
  assert.equal(isLimitNotice(text), true);
  assert.equal(parseResetAt(text, now)?.toISOString(), "2026-11-25T04:10:00.000Z");
});

test("relative resets in days and weeks parse instead of falling back to minutes", () => {
  assert.equal(
    parseResetAt("You've hit your weekly limit. Resets in 2 days.", now)?.toISOString(),
    "2026-11-27T02:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your limit. Try again in 1 week.", now)?.toISOString(),
    "2026-12-02T02:00:00.000Z",
  );
});

test("a quoted notice is not this turn's stop", () => {
  for (const text of [
    "> You've hit your usage limit. Try again in 2 hours.",
    "The message reads:\n```\nYou've hit your usage limit. Try again in 2 hours.\n```",
  ]) {
    assert.equal(isLimitNotice(text), false, text);
  }
});

test("billing, credit and context stops never renew on a clock", () => {
  for (const text of [
    "You've hit your usage limit. Check your billing settings.",
    "insufficient_quota: credit balance is too low",
    "Your prompt is too long for the context window",
  ]) {
    assert.equal(isLimitNotice(text), false, text);
  }
});

test("absolute resets parse, past ones do not", () => {
  assert.equal(
    parseResetAt("rate limit exceeded, retry after 2026-11-25T03:00:00Z", now)?.toISOString(),
    "2026-11-25T03:00:00.000Z",
  );
  assert.equal(parseResetAt("rate limit exceeded since 2026-11-24T03:00:00Z", now), null);
});

test("a clock reset is the next such local time", () => {
  const reset = parseResetAt("You've reached your session limit · resets 3pm", now);
  assert.ok(reset);
  assert.ok(reset.getTime() > now.getTime());
  assert.equal(reset.getHours(), 15);
});

test("a limit without a reset still counts, with no instant", () => {
  assert.equal(isLimitNotice("Too many requests."), true);
  assert.equal(parseResetAt("Too many requests.", now), null);
});

test("ordinary long output that mentions a limit is not a notice", () => {
  assert.equal(isLimitNotice(`Teammates often ask what a usage limit is. ${"Context. ".repeat(60)}`), false);
});

test("a named zone in the notice is honoured, not the daemon's local time", () => {
  // 02:00Z is 11:00 in Tokyo. 3pm Tokyo is 06:00Z, not 3pm in the daemon's zone.
  assert.equal(
    parseResetAt("You've hit your limit · resets 3pm (Asia/Tokyo)", now)?.toISOString(),
    "2026-11-25T06:00:00.000Z",
  );
});

test("a valid named zone after an unrelated parenthetical is still used", () => {
  assert.equal(
    parseResetAt("You've hit your limit (weekly) · resets 3pm (Asia/Tokyo)", now)?.toISOString(),
    "2026-11-25T06:00:00.000Z",
  );
});

test("a named IANA zone with a numeric offset name is accepted", () => {
  assert.equal(
    parseResetAt("You've hit your limit · resets 3pm (Etc/GMT+8)", new Date("2026-11-25T02:00:00.000Z"))?.toISOString(),
    "2026-11-25T23:00:00.000Z",
  );
});

test("a zone that crosses DST uses the offset in effect at the reset", () => {
  // 2026-03-08 is the US spring-forward day: 3pm New York is 19:00Z (EDT), not 20:00Z (EST).
  const beforeDst = new Date("2026-03-08T12:00:00.000Z");
  assert.equal(
    parseResetAt("You've hit your limit · resets 3pm (America/New_York)", beforeDst)?.toISOString(),
    "2026-03-08T19:00:00.000Z",
  );
});

test("an unusable zone falls back to local time", () => {
  const reset = parseResetAt("rate limit · resets 3pm (Nowhere/Land)", now);
  assert.ok(reset);
  assert.equal(reset.getHours(), 15);
});

test("the limit scope is read from the notice", () => {
  assert.equal(limitScope("You've hit your 5-hour limit"), "session");
  assert.equal(limitScope("Your weekly limit has been reached"), "weekly");
  assert.equal(limitScope("You've hit your Opus limit"), "model");
  assert.equal(limitScope("Too many requests"), "unknown");
});

test("a reset beyond the horizon is not believed", () => {
  assert.equal(parseResetAt("resets at 2099-01-01T00:00:00Z", now), null);
});

test("a stray far-future token does not hide a later clock reset", () => {
  const reset = parseResetAt("rate limit exceeded. Request 1900000000. Resets 3pm", now);
  assert.ok(reset);
  assert.equal(reset.getHours(), 15);
});

test("a long number that is not an epoch is not a date", () => {
  assert.equal(parseResetAt("request 123456789012 failed", now), null);
});

test("inline code and tilde fences are treated as quoting", () => {
  assert.equal(isLimitNotice("The docs say `You've hit your usage limit. Try again in 2 hours.`"), false);
  assert.equal(isLimitNotice("~~~\nYou've hit your usage limit. Try again in 2 hours.\n~~~"), false);
});

test("compact Go-style durations parse cleanly with safe boundaries", () => {
  const antigravity =
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 49h49m16s.";
  assert.equal(isLimitNotice(antigravity), true);
  assert.equal(parseResetAt(antigravity, now)?.toISOString(), "2026-11-27T03:49:16.000Z");

  assert.equal(parseResetAt("Resets in 2h30m", now)?.toISOString(), "2026-11-25T04:30:00.000Z");
  assert.equal(parseResetAt("Resets in 90s", now)?.toISOString(), "2026-11-25T02:01:30.000Z");
  assert.equal(parseResetAt("Resets in 5m", now)?.toISOString(), "2026-11-25T02:05:00.000Z");
  assert.equal(parseResetAt("Resets in 1d12h30m15s", now)?.toISOString(), "2026-11-26T14:30:15.000Z");
  assert.equal(parseResetAt("Resets within 15m", now)?.toISOString(), "2026-11-25T02:15:00.000Z");

  assert.equal(parseResetAt("Retry after 500ms", now), null);
  assert.equal(parseResetAt("Try again in 3 months", now), null);
  assert.equal(parseResetAt("Resets in 1st place", now), null);
  assert.equal(
    parseResetAt("Your limit in 3 months. Resets in 2h30m.", now)?.toISOString(),
    "2026-11-25T04:30:00.000Z",
  );
});

test("synthetic provider limit matching is strict and scoped to antigravity", () => {
  const exact =
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 49h49m16s.";
  assert.equal(isSyntheticProviderLimit("antigravity", exact), true);
  assert.equal(isSyntheticProviderLimit("antigravity/gemini-pro", exact), true);
  assert.equal(isSyntheticProviderLimit("antigravity-work", exact), true);
  assert.equal(
    isSyntheticProviderLimit(
      "antigravity",
      "Individual quota reached. Please upgrade your subscription to increase your limits.",
    ),
    true,
  );
  assert.equal(isSyntheticProviderLimit("claude", exact), false);
  assert.equal(isSyntheticProviderLimit("antigravityx", exact), false);
  assert.equal(isSyntheticProviderLimit("antigravity", `Note: ${exact}`), false);
  assert.equal(isSyntheticProviderLimit("antigravity", `${exact}\nHere is the next step.`), false);
});

test("date- and weekday-qualified resets parse with rollover and validation", () => {
  const janNow = new Date("2027-01-02T00:00:00.000Z"); // Saturday
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Jan 6, 10am (Asia/Shanghai)", janNow)?.toISOString(),
    "2027-01-06T02:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Jan 6 at 10:30pm (UTC)", janNow)?.toISOString(),
    "2027-01-06T22:30:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets 6 Jan at 14:00 (UTC)", janNow)?.toISOString(),
    "2027-01-06T14:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Tue, Jan 5 at 10am (UTC)", janNow)?.toISOString(),
    "2027-01-05T10:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Jan 4, 10am (UTC)", new Date("2026-12-31T10:00:00.000Z"))?.toISOString(),
    "2027-01-04T10:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Mon 10am (UTC)", janNow)?.toISOString(),
    "2027-01-04T10:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Friday at 14:00 (UTC)", janNow)?.toISOString(),
    "2027-01-08T14:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Sat 00:00 (UTC)", janNow)?.toISOString(),
    "2027-01-09T00:00:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Feb 30, 10am (UTC)", new Date("2027-02-26T00:00:00.000Z")),
    null,
  );
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Jan 6, 2099, 10am (UTC)", janNow),
    null,
  );
});

test("bare UTC/GMT zones, reset-prefixed relative clauses, and quoted structured errors", () => {
  const now = new Date("2027-01-02T00:00:00.000Z");
  assert.equal(
    parseResetAt("You've hit your session limit. Resets at 03:30 UTC", now)?.toISOString(),
    "2027-01-02T03:30:00.000Z",
  );
  assert.equal(
    parseResetAt("You've hit your session limit. Resets at 04:00 GMT", now)?.toISOString(),
    "2027-01-02T04:00:00.000Z",
  );
  assert.equal(
    parseResetAt("Rate limit: 60 requests in 1 minute. Resets in 2 hours.", now)?.toISOString(),
    "2027-01-02T02:00:00.000Z",
  );
  assert.equal(isLimitNotice("```json\n{\"error\":\"usage_limit_reached\"}\n```"), false);
  assert.equal(isStructuredLimit("```json\n{\"error\":\"usage_limit_reached\"}\n```"), true);
  assert.equal(isLimitNotice("    Rate limit exceeded"), false);
  assert.equal(isStructuredLimit("    Rate limit exceeded"), true);
});

test("explicit reset clauses outrank retry hints, and fixed UTC/GMT offsets are honoured", () => {
  const now = new Date("2027-01-02T00:00:00.000Z");
  assert.equal(
    parseResetAt("Retry in 1 minute. Resets in 2 hours.", now)?.toISOString(),
    "2027-01-02T02:00:00.000Z",
  );
  assert.equal(
    parseResetAt("Retry after 60 seconds. Resets 3pm (UTC)", now)?.toISOString(),
    "2027-01-02T15:00:00.000Z",
  );
  assert.equal(
    parseResetAt("Rate limit: 60 requests in 1 minute. Resets at 03:30 UTC", now)?.toISOString(),
    "2027-01-02T03:30:00.000Z",
  );
  assert.equal(
    parseResetAt("resets at 3pm (UTC), try again in 2 hours", now)?.toISOString(),
    "2027-01-02T15:00:00.000Z",
  );
  assert.equal(parseResetAt("resets 3pm utc", now)?.toISOString(), "2027-01-02T15:00:00.000Z");
  assert.equal(parseResetAt("resets 3pm GMT+8", now)?.toISOString(), "2027-01-02T07:00:00.000Z");
  assert.equal(parseResetAt("resets 3pm (UTC-5)", now)?.toISOString(), "2027-01-02T20:00:00.000Z");
});

test("a retry clock never outranks an explicit reset duration or clock", () => {
  const now = new Date("2027-01-02T00:00:00.000Z");
  assert.equal(
    parseResetAt("Try again at 10am. Resets in 2 hours.", now)?.toISOString(),
    "2027-01-02T02:00:00.000Z",
  );
  assert.equal(
    parseResetAt("Resets in 2 hours. Try again at 10am.", now)?.toISOString(),
    "2027-01-02T02:00:00.000Z",
  );
  assert.equal(
    parseResetAt("Try again at 10am. Resets at 3pm (UTC).", now)?.toISOString(),
    "2027-01-02T15:00:00.000Z",
  );
  assert.equal(
    parseResetAt("Try again at 10am (UTC).", now)?.toISOString(),
    "2027-01-02T10:00:00.000Z",
  );
});
