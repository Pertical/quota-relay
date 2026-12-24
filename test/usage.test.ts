import assert from "node:assert/strict";
import { test } from "node:test";
import { hasHeadroom, parseUsage, rankByHeadroom, reconcileAccountsWithUsage } from "../shared/usage";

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
  const ranked = rankByHeadroom(
    [
      { provider: "claude", model: null },
      { provider: "codex", model: null },
      { provider: "unknown", model: null },
    ],
    usage,
  );
  assert.deepEqual(ranked.map((target) => target.provider), ["codex", "claude", "unknown"]);
});

test("with no usage data the chain order is preserved", () => {
  const chain = [
    { provider: "claude-work", model: null },
    { provider: "claude-personal", model: null },
  ];
  assert.deepEqual(rankByHeadroom(chain, new Map()), chain);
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
  assert.equal(hasHeadroom(usage, "relay", 1, new Date()), true);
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

  assert.equal(hasHeadroom(usage, "spent", 1, now), false);
  assert.equal(hasHeadroom(usage, "refilled", 1, now), true, "a passed reset is stale, not spent");
  assert.equal(hasHeadroom(usage, "empty", 1, now), false, "a zero balance without a reset stays spent");
  assert.equal(hasHeadroom(usage, "unknown", 1, now), true);
  assert.equal(hasHeadroom(usage, "healthy", 1, now), true);
  assert.equal(hasHeadroom(new Map(), "missing", 1, now), true);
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
  assert.equal(reconcileAccountsWithUsage(base, tiny, now), base);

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
});
