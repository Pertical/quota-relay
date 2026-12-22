import assert from "node:assert/strict";
import { test } from "node:test";
import { pruneJobs, type Job } from "../server/jobs";

const now = new Date("2026-12-07T10:00:00.000Z");
const old = new Date(now.getTime() - 3 * 24 * 3_600_000).toISOString();

const make = (over: Partial<Job>): Job => ({
  agentId: "agent-1",
  provider: "claude",
  title: "Task",
  kind: "resume",
  handoffAgentId: null,
  dueAt: old,
  baseline: null,
  attempts: 0,
  status: "sent",
  sentAt: old,
  returnedAt: null,
  ...over,
});

test("active handoff records survive sent-row retention", () => {
  const handoff = make({
    agentId: "agent-source",
    kind: "handoff",
    handoffAgentId: "agent-replacement",
    returnedAt: new Date(now.getTime() - 60_000).toISOString(),
    returnRetryAt: new Date(now.getTime() + 3_600_000).toISOString(),
  });
  const kept = pruneJobs([handoff, make({ agentId: "agent-resume" })], now);
  assert.deepEqual(
    kept.map((job) => job.agentId),
    ["agent-source"],
  );
});

test("the sent-row cap does not evict handoff records", () => {
  const handoff = make({ agentId: "agent-source", kind: "handoff", handoffAgentId: "agent-replacement" });
  const sent = Array.from({ length: 120 }, (_, index) =>
    make({
      agentId: `agent-${index}`,
      dueAt: new Date(now.getTime() - index * 1_000).toISOString(),
      sentAt: new Date(now.getTime() - index * 1_000).toISOString(),
    }),
  );
  const kept = pruneJobs([handoff, ...sent], now);
  assert.ok(kept.some((job) => job.kind === "handoff"));
  assert.equal(kept.filter((job) => job.kind === "resume").length, 100);
});

test("an idle handoff record expires after two weeks; an active one is kept", () => {
  const now = new Date("2026-12-22T00:00:00.000Z");
  const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 3_600_000).toISOString();
  const handoff = (agentId: string, at: string, over: Partial<Job> = {}): Job => ({
    agentId,
    provider: "claude",
    title: null,
    kind: "handoff",
    handoffAgentId: "agent-r",
    dueAt: at,
    baseline: null,
    attempts: 1,
    status: "sent",
    sentAt: at,
    returnedAt: null,
    ...over,
  });
  const kept = pruneJobs(
    [
      handoff("old", daysAgo(15)),
      handoff("weekly", daysAgo(8)),
      handoff("old-but-reviewed", daysAgo(20), { returnedAt: daysAgo(1) }),
    ],
    now,
  ).map((job) => job.agentId);
  assert.deepEqual(kept.sort(), ["old-but-reviewed", "weekly"]);
});

test("a jobs file that is briefly unreadable is read on a retry, not replaced by an empty schedule", async () => {
  const { mkdtempSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readJobs, writeJobs } = await import("../server/jobs");
  const path = join(mkdtempSync(join(tmpdir(), "quota-relay-read-")), "jobs.json");
  await writeJobs([make({ agentId: "kept", status: "pending", sentAt: null, dueAt: new Date(Date.now() + 60_000).toISOString() })], path);
  chmodSync(path, 0o000);
  setTimeout(() => chmodSync(path, 0o600), 100);

  const jobs = await readJobs(path);

  assert.deepEqual(jobs.map((job) => job.agentId), ["kept"]);
});

test("a jobs file that stays unreadable yields an empty schedule without throwing", async () => {
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readJobs } = await import("../server/jobs");
  const path = join(mkdtempSync(join(tmpdir(), "quota-relay-read-")), "jobs.json");
  mkdirSync(path); // reading a directory fails with EISDIR on every attempt

  assert.deepEqual(await readJobs(path), []);
});
