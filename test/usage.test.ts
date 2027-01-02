import assert from "node:assert/strict";
import { test } from "node:test";
import { rankTargets, targetHeadroom } from "../shared/headroom";
import { parseUsage, reconcileAccountsWithUsage } from "../shared/usage";

const payload = {
  fetchedAt: "2026-11-25T03:00:00.000Z",
  providers: [
    { providerId: "claude", status: "available", windows: [{ id: "5h", label: "5-hour", summary: true, remainingPct: 20, resetsAt: "2026-11-25T05:00:00.000Z" }] },
    { providerId: "codex", status: "available", windows: [{ id: "5h", label: "5-hour", remainingPct: 80 }] },
    { providerId: "deepseek", status: "available", windows: [{ id: "w", label: "weekly", usedPct: 40 }] },
    { providerId: "broken", status: "error", windows: [] },
  ],
};

test("usage is read per provider from Paseo's usage sources", () => {
  const usage = parseUsage(payload);
  assert.equal(usage.get("claude")?.remainingPct, 20);
  assert.equal(usage.get("codex")?.remainingPct, 80);
  assert.equal(usage.get("deepseek")?.remainingPct, 60, "usedPct is inverted");
  assert.equal(usage.get("broken")?.remainingPct, null);
});

test("the healthiest eligible account wins, unknown usage keeps chain order", () => {
  const usage = parseUsage(payload);
  const { eligible: ranked } = rankTargets(
    [
      { provider: "claude", model: null },
      { provider: "codex", model: null },
      { provider: "unknown", model: null },
    ],
    usage,
    { mostQuotaFirst: true, now: new Date("2026-11-25T03:00:00.000Z") },
  );
  assert.deepEqual(ranked.map((target) => target.provider), ["codex", "claude", "unknown"]);
});

test("with no usage data the chain order is preserved", () => {
  const chain = [
    { provider: "claude-work", model: null },
    { provider: "claude-personal", model: null },
  ];
  assert.deepEqual(rankTargets(chain, new Map(), { mostQuotaFirst: true }).eligible, chain);
});

test("a malformed payload is ignored rather than trusted", () => {
  assert.equal(parseUsage(null).size, 0);
  assert.equal(parseUsage({ providers: "nope" }).size, 0);
});

test("a summary window without a percentage falls back to a window that reports one", () => {
  const usage = parseUsage({
    providers: [
      {
        providerId: "relay",
        status: "available",
        windows: [
          { id: "summary", label: "Summary", summary: true },
          { id: "5h", label: "5-hour", remainingPct: 65 },
        ],
      },
    ],
  });
  assert.equal(usage.get("relay")?.remainingPct, 65);
});

test("a window with no percentage is unknown usage, not zero taken", () => {
  const usage = parseUsage({
    providers: [{ providerId: "relay", status: "available", windows: [{ id: "summary", label: "Summary", summary: true }] }],
  });
  assert.equal(usage.get("relay")?.remainingPct, null);
  assert.equal(targetHeadroom(usage, { provider: "relay", model: null }).state, "unknown");
});

test("a spent window blocks selection until its reset passes", () => {
  const now = new Date("2026-11-25T03:00:00.000Z");
  const usage = new Map([
    ["spent", { remainingPct: 0, resetsAt: "2026-11-25T05:00:00.000Z" }],
    ["refilled", { remainingPct: 0, resetsAt: "2026-11-25T02:00:00.000Z" }],
    ["empty", { remainingPct: 0, resetsAt: null }],
    ["unknown", { remainingPct: null, resetsAt: null }],
    ["healthy", { remainingPct: 42, resetsAt: "2026-11-25T05:00:00.000Z" }],
  ]);

  const state = (reports: Parameters<typeof targetHeadroom>[0], provider: string) =>
    targetHeadroom(reports, { provider, model: null }, { now }).state;
  assert.equal(state(usage, "spent"), "spent");
  assert.equal(state(usage, "refilled"), "room", "a passed reset is stale, not spent");
  assert.equal(state(usage, "empty"), "spent", "a zero balance without a reset stays spent");
  assert.equal(state(usage, "unknown"), "unknown");
  assert.equal(state(usage, "healthy"), "room");
  assert.equal(state(new Map(), "missing"), "unknown");
});

test("parseUsage captures provider status, fetchedAt, and window metadata", () => {
  const usage = parseUsage(payload);
  const claude = usage.get("claude");
  assert.equal(claude?.status, "available");
  assert.equal(claude?.fetchedAt, "2026-11-25T03:00:00.000Z");
  assert.deepEqual(claude?.windows, [
    { id: "5h", label: "5-hour", summary: true, remainingPct: 20, resetsAt: "2026-11-25T05:00:00.000Z" },
  ]);
  assert.equal(usage.get("broken")?.status, "error");
});

test("reconcileAccountsWithUsage clears stale cooldowns only from fresh refilled reports", () => {
  const now = new Date("2026-12-23T14:00:00.000Z");
  const updatedAt = "2026-12-23T13:50:00.000Z";
  const resetAt = "2026-12-23T17:20:00.000Z";
  const base = { claude: { resetAt, scope: "session" as const, updatedAt } };

  // Fresh refill clears session cooldown.
  const freshRefill = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [
      {
        providerId: "claude",
        status: "available",
        windows: [
          { id: "five_hour", label: "5-hour", remainingPct: 100, resetsAt: "2026-12-23T18:55:00.000Z" },
          { id: "seven_day", label: "Weekly", remainingPct: 60, resetsAt: "2026-12-28T00:00:00.000Z" },
        ],
      },
    ],
  });
  assert.deepEqual(reconcileAccountsWithUsage(base, freshRefill, now), {});

  // Stale fetchedAt <= updatedAt keeps cooldown.
  const stale = parseUsage({
    fetchedAt: updatedAt,
    providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 100 }] }],
  });
  assert.equal(reconcileAccountsWithUsage(base, stale, now), base);

  // Missing fetchedAt keeps cooldown.
  const noFetchTime = parseUsage({
    providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 100 }] }],
  });
  assert.equal(reconcileAccountsWithUsage(base, noFetchTime, now), base);

  // Non-available status keeps cooldown.
  const unavailable = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [{ providerId: "claude", status: "error", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 100 }] }],
  });
  assert.equal(reconcileAccountsWithUsage(base, unavailable, now), base);

  // Small rounding lag (2% < 5%) keeps cooldown.
  const tiny = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 2 }] }],
  });
  assert.deepEqual(reconcileAccountsWithUsage(base, tiny, now), { claude: { ...base.claude, seenSpent: true } });

  // Weekly spent blocks clearing a session cooldown.
  const weeklySpent = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [
      {
        providerId: "claude",
        status: "available",
        windows: [
          { id: "five_hour", label: "5-hour", remainingPct: 100 },
          { id: "seven_day", label: "Weekly", remainingPct: 0, resetsAt: "2026-12-25T00:00:00.000Z" },
        ],
      },
    ],
  });
  const shifted = reconcileAccountsWithUsage(base, weeklySpent, now);
  assert.equal(shifted.claude.resetAt, "2026-12-25T00:00:00.000Z");

  // Spent model sub-window does not block clearing a session cooldown.
  const opusSpent = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [
      {
        providerId: "claude",
        status: "available",
        windows: [
          { id: "five_hour", label: "5-hour", remainingPct: 90 },
          { id: "seven_day_opus", label: "Opus", remainingPct: 0, resetsAt: "2026-12-25T00:00:00.000Z" },
        ],
      },
    ],
  });
  assert.deepEqual(reconcileAccountsWithUsage(base, opusSpent, now), {});

  // Model-scoped cooldown requires the model window itself to refill.
  const modelBase = { claude: { resetAt, scope: "model" as const, updatedAt } };
  assert.equal(reconcileAccountsWithUsage(modelBase, opusSpent, now).claude.resetAt, "2026-12-25T00:00:00.000Z");
  const opusRefilled = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [
      {
        providerId: "claude",
        status: "available",
        windows: [{ id: "seven_day_opus", label: "Opus", remainingPct: 50 }],
      },
    ],
  });
  assert.deepEqual(reconcileAccountsWithUsage(modelBase, opusRefilled, now), {});

  // Shifted resetsAt while still spent updates the stored cooldown.
  const shiftedSpent = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [
      {
        providerId: "claude",
        status: "available",
        windows: [{ id: "five_hour", label: "5-hour", remainingPct: 0, resetsAt: "2026-12-23T18:00:00.000Z" }],
      },
    ],
  });
  assert.equal(reconcileAccountsWithUsage(base, shiftedSpent, now).claude.resetAt, "2026-12-23T18:00:00.000Z");

  // Other-product windows (code review, completions, _surface_) never block reconciliation.
  const otherProduct = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [
      {
        providerId: "claude",
        status: "available",
        windows: [
          { id: "five_hour", label: "5-hour", remainingPct: 80 },
          { id: "code_review", label: "Code review", remainingPct: 0, resetsAt: "2026-12-25T00:00:00.000Z" },
          { id: "inline_completions", label: "Completions", remainingPct: 0, resetsAt: "2026-12-25T00:00:00.000Z" },
          { id: "chat_surface_quota", label: "Surface", remainingPct: 0, resetsAt: "2026-12-25T00:00:00.000Z" },
        ],
      },
    ],
  });
  assert.deepEqual(reconcileAccountsWithUsage(base, otherProduct, now), {});
});

test("model-scoped reconciliation recognises Flash, Spark, and Fable windows", () => {
  const now = new Date("2026-12-23T14:00:00.000Z");
  const updatedAt = "2026-12-23T13:50:00.000Z";
  const base = {
    antigravity: {
      resetAt: "2026-12-23T17:20:00.000Z",
      scope: "model" as const,
      updatedAt,
      model: "gemini-4-flash",
    },
  };
  const refilled = parseUsage({
    fetchedAt: "2026-12-23T13:55:00.000Z",
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        windows: [{ id: "gemini-5h", label: "Gemini Flash · 5h", remainingPct: 80 }],
      },
    ],
  });
  assert.deepEqual(reconcileAccountsWithUsage(base, refilled, now), {});
});
