import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEngine, type EngineApi, type Settings, type TurnEvent } from "../server/engine";
import { readAccounts, writeAccounts } from "../server/accounts-store";
import { readHistory } from "../server/history";
import { readJobs, writeJobs, type Job } from "../server/jobs";
import { separateQuota, sharesQuota } from "../shared/early";
import { parseUsage, reconcileAccountsWithUsage, reconcileAccountWithUsage } from "../shared/usage";

const dir = mkdtempSync(join(tmpdir(), "quota-relay-early-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
const settings: Settings = {
  enabled: true, autoSwitch: false, fallbackChain: "", handoffNote: null, maxHops: 1, handoffIncludeLastMessage: false,
  handoffReadConversation: false, rebalance: false, reclaimAfterReset: false, resumeAfterDisconnect: false,
};

const waiting = (over: Partial<Job> = {}): Job => ({
  agentId: "waiting", provider: "codex", title: "Task", kind: "resume", handoffAgentId: null, dueAt: ahead(72 * HOUR),
  baseline: ago(3 * HOUR), attempts: 0, status: "pending", sentAt: null, returnedAt: null, stoppedAt: ago(2 * HOUR), model: "gpt-6", ...over,
});

const codex = (left: number) => ({
  // Older than the stop: another account's rarely refreshed report sets this for the whole list.
  fetchedAt: ago(20 * HOUR),
  providers: [{ providerId: "codex", status: "available", windows: [{ id: "weekly", label: "Weekly", remainingPct: left, resetsAt: ahead(72 * HOUR) }] }],
});

const antigravity = (gemini: number) => ({
  fetchedAt: ago(20 * HOUR),
  providers: [{
    providerId: "antigravity", status: "available",
    windows: [
      { id: "gemini-5h", label: "Gemini · 5h", remainingPct: gemini, resetsAt: ahead(2 * HOUR) },
      { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 40, resetsAt: ahead(40 * HOUR) },
      { id: "3p-5h", label: "Claude and GPT · 5h · Disabled", remainingPct: null, resetsAt: null },
      { id: "3p-weekly", label: "Claude and GPT · Weekly", remainingPct: 0, resetsAt: ahead(50 * HOUR) },
    ],
  }],
});

interface World { usage?: unknown; models?: Record<string, string>; entries?: unknown[]; sent: string[] }

const apiFor = (world: World): EngineApi => ({
  agents: {
    ref: (id: string) => ({
      refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null, model: world.models?.[id] ?? null } }),
      send: async () => void world.sent.push(id),
      timeline: { refetch: async () => ({ entries: world.entries ?? [] }) },
    }),
  },
  providers: { listUsage: async () => world.usage ?? { providers: [] } },
});

/** A new engine per step, so the usage cache never hides a change and every step survives a restart. */
const stores = (name: string) => {
  const jobs = join(dir, `${name}.json`);
  return { jobs, accounts: `${jobs}.accounts`, history: `${jobs}.history` };
};
const tick = (store: ReturnType<typeof stores>, world: World) => createEngine(async () => settings, store).tick(apiFor(world));
const makeDue = async (path: string) => writeJobs((await readJobs(path)).map((job) => ({ ...job, dueAt: ago(1_000) })), path);
const isSoon = (job: Job) => Date.parse(job.dueAt) <= Date.now() + 61_000;

const finished = (provider: string, startedAt: string, id = "other"): [TurnEvent, unknown[]] => [
  { agent: { id, provider, title: "Other", metadata: {} }, turnId: "t1", outcome: { kind: "completed" } },
  [{ provider, turnId: "t1", timestamp: startedAt, item: { type: "assistant_message", text: "Done." } }],
];

test("a surprise reset in the usage data continues a waiting agent days early", async () => {
  const store = stores("usage");
  await writeJobs([waiting()], store.jobs);
  const world: World = { usage: codex(0), sent: [] };

  await tick(store, world);
  assert.equal(isSoon((await readJobs(store.jobs))[0]), false, "still out of quota");

  world.usage = codex(100);
  await tick(store, world);
  const [moved] = await readJobs(store.jobs);
  assert.ok(isSoon(moved));
  assert.equal(moved.early, true);

  await makeDue(store.jobs);
  await tick(store, world);
  assert.deepEqual(world.sent, ["waiting"]);
  assert.equal((await readHistory(store.history))[0].detail, "the limit reset early");
});

test("usage that never showed the limit does not wake the agent", async () => {
  const store = stores("unseen");
  await writeJobs([waiting()], store.jobs);
  const world: World = { usage: codex(60), sent: [] };
  await tick(store, world);
  await tick(store, world);
  assert.equal(isSoon((await readJobs(store.jobs))[0]), false);
});

test("a failed usage report is not proof of a reset", async () => {
  const store = stores("failed-report");
  await writeJobs([waiting({ seenSpent: true })], store.jobs);
  const usage = codex(100);
  usage.providers[0].status = "error";
  await tick(store, { usage, sent: [] });
  assert.equal(isSoon((await readJobs(store.jobs))[0]), false);
});

test("a wrong early continue falls back to the stated reset", async () => {
  const store = stores("wrong-early");
  await writeJobs([waiting({ status: "sent", sentAt: ago(60_000), attempts: 1, early: true })], store.jobs);
  const event: TurnEvent = {
    agent: { id: "waiting", provider: "codex", title: "Task", metadata: {} }, turnId: "t2",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 days." } },
  };
  await createEngine(async () => settings, store).onTurnAfter(apiFor({ sent: [] }), event);
  // Even a second apparent reset leaves it alone, so the remaining tries are kept for the real one.
  await tick(store, { usage: codex(0), sent: [] });
  await tick(store, { usage: codex(100), sent: [] });
  const [job] = await readJobs(store.jobs);
  assert.equal(job.attempts, 1);
  assert.ok(Date.parse(job.dueAt) > Date.now() + 70 * HOUR);
});

test("only a first try for a usage limit can come early", async () => {
  for (const [name, over] of Object.entries({
    retried: { attempts: 1 },
    connection: { cause: "connection" as const },
    older: { stoppedAt: undefined },
  })) {
    const store = stores(`not-${name}`);
    await writeJobs([waiting({ seenSpent: true, ...over })], store.jobs);
    await tick(store, { usage: codex(100), sent: [] });
    assert.equal(isSoon((await readJobs(store.jobs))[0]), false, name);
  }
});

test("replay: the 93-hour Antigravity limit of December 19 ends when a Gemini agent works the next day", async () => {
  const store = stores("replay");
  const world: World = { models: { waiting: "gemini-4-hydrogen", other: "gemini-pro-orchestrator-neon" }, sent: [] };
  const notice = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 93h32m58s.";
  world.entries = [{ provider: "antigravity", turnId: "t0", timestamp: ago(1_000), item: { type: "assistant_message", text: notice } }];
  await createEngine(async () => settings, store).onTurnAfter(apiFor(world), {
    agent: { id: "waiting", provider: "antigravity", title: "Pilot C", metadata: {} }, turnId: "t0", outcome: { kind: "completed" },
  });
  const [stopped] = await readJobs(store.jobs);
  assert.ok(Date.parse(stopped.dueAt) > Date.now() + 93 * HOUR);
  assert.equal(stopped.model, "gemini-4-hydrogen");

  // 35 hours later another Gemini agent completes a turn.
  await writeJobs([{ ...stopped, stoppedAt: ago(35 * HOUR), dueAt: ahead(58 * HOUR) }], store.jobs);
  await writeAccounts({ antigravity: { resetAt: ahead(58 * HOUR), scope: "unknown", updatedAt: ago(35 * HOUR), model: "gemini-4-hydrogen" } }, store.accounts);
  const [event, entries] = finished("antigravity", ago(HOUR));
  world.entries = entries;
  await createEngine(async () => settings, store).onTurnAfter(apiFor(world), event);

  const [moved] = await readJobs(store.jobs);
  assert.ok(isSoon(moved));
  assert.equal(moved.early, true);
  assert.deepEqual(await readAccounts(store.accounts), {});
});

test("a turn that proves nothing leaves the agent waiting", async () => {
  const cases: Array<[string, string, Record<string, string>, string]> = [
    ["started before the limit", "antigravity", { other: "gemini-helium" }, ago(3 * HOUR)],
    ["other Antigravity quota", "antigravity", { other: "claude-opus-5-5" }, ago(HOUR)],
    ["unknown model", "antigravity", {}, ago(HOUR)],
    ["another account", "claude", { other: "gemini-helium" }, ago(HOUR)],
    ["no start time", "antigravity", { other: "gemini-helium" }, ""],
  ];
  for (const [name, provider, models, startedAt] of cases) {
    const store = stores(`proof-${name.replaceAll(" ", "-")}`);
    await writeJobs([waiting({ provider: "antigravity", model: "gemini-4-neon" })], store.jobs);
    const [event, entries] = finished(provider, startedAt);
    await createEngine(async () => settings, store).onTurnAfter(apiFor({ models, entries, sent: [] }), event);
    assert.equal(isSoon((await readJobs(store.jobs))[0]), false, name);
  }
});

test("a turn on other Antigravity quota, or one begun before the limit, keeps the account out of quota", async () => {
  for (const [name, model, startedAt] of [["other", "claude-opus-5-5", ago(HOUR)], ["before", "gemini-helium", ago(3 * HOUR)]]) {
    const store = stores(`cooldown-${name}`);
    await writeAccounts({ antigravity: { resetAt: ahead(HOUR), scope: "unknown", updatedAt: ago(2 * HOUR), model: "gemini-4-neon" } }, store.accounts);
    const [event, entries] = finished("antigravity", startedAt);
    await createEngine(async () => settings, store).onTurnAfter(apiFor({ models: { other: model }, entries, sent: [] }), event);
    assert.ok((await readAccounts(store.accounts)).antigravity, name);
  }
});

test("Antigravity's Claude and GPT quota does not hold back or move a Gemini reset", () => {
  const now = new Date();
  const state = { resetAt: ahead(90 * 60_000), scope: "unknown" as const, updatedAt: ago(30 * HOUR) };
  const info = parseUsage(antigravity(100)).get("antigravity");
  assert.equal(reconcileAccountWithUsage({ ...state, model: "gemini-4-neon" }, info, now, "antigravity"), "clear");
  assert.equal(reconcileAccountWithUsage(state, info, now, "antigravity"), "keep", "unknown model");
});

test("an account clears on used up then refilled, even when the list looks old", () => {
  const now = new Date();
  const start = { codex: { resetAt: ahead(HOUR), scope: "weekly" as const, updatedAt: ago(HOUR), model: "gpt-6" } };
  const spent = reconcileAccountsWithUsage(start, parseUsage(codex(0)), now);
  assert.equal(spent.codex.seenSpent, true);
  assert.deepEqual(reconcileAccountsWithUsage(spent, parseUsage(codex(100)), now), {});
  assert.deepEqual(reconcileAccountsWithUsage(start, parseUsage(codex(100)), now), start, "no change was seen");
});

test("which models share quota", () => {
  assert.equal(sharesQuota("antigravity", "gemini-4-neon", "gemini-helium"), true);
  assert.equal(sharesQuota("antigravity", "gemini-4-neon", "claude-opus-5-5"), false);
  assert.equal(sharesQuota("antigravity", null, null), false);
  assert.equal(sharesQuota("codex", "gpt-6", "gpt-6"), true);
  assert.equal(sharesQuota("codex", "gpt-6", "gpt-6-spark"), false);
  assert.equal(separateQuota("antigravity", "gemini-4-neon", "claude-opus-5-5"), true);
  assert.equal(separateQuota("antigravity", "gemini-4-neon", null), false);
  assert.equal(sharesQuota("claude", null, null), false);
  assert.equal(sharesQuota("codex", undefined, undefined), false);
});

test("a stale usage report whose old resetsAt passes does not trigger an early reset", async () => {
  const store = stores("stale-elapsed");
  const expiredReport = {
    fetchedAt: ago(20 * HOUR),
    providers: [
      {
        providerId: "antigravity",
        status: "available",
        windows: [
          { id: "gemini-5h", label: "Gemini · 5h", remainingPct: 0, resetsAt: ago(60_000) },
          { id: "gemini-weekly", label: "Gemini · Weekly", remainingPct: 40, resetsAt: ahead(70 * HOUR) },
        ],
      },
    ],
  };
  await writeJobs([waiting({ provider: "antigravity", model: "gemini-4-neon", seenSpent: true })], store.jobs);
  await writeAccounts(
    {
      antigravity: {
        resetAt: ahead(70 * HOUR),
        scope: "weekly",
        updatedAt: ago(2 * HOUR),
        model: "gemini-4-neon",
        seenSpent: true,
      },
    },
    store.accounts,
  );

  await tick(store, { usage: expiredReport, sent: [] });
  assert.equal(isSoon((await readJobs(store.jobs))[0]), false);
  assert.ok((await readAccounts(store.accounts)).antigravity);

  // Once a report actually shows quota left, it wakes up and clears the cooldown.
  await tick(store, { usage: antigravity(100), sent: [] });
  assert.ok(isSoon((await readJobs(store.jobs))[0]));
  assert.deepEqual(await readAccounts(store.accounts), {});
});

test("vendor-prefixed providers match their usage report for early resets and cooldown reconciliation", async () => {
  const store = stores("vendor-prefix");
  await writeJobs([waiting({ provider: "deepseek-harness-native", model: "deepseek-account/deepseek-flash" })], store.jobs);
  await writeAccounts(
    {
      "deepseek-harness-native": {
        resetAt: ahead(48 * HOUR),
        scope: "weekly",
        updatedAt: ago(2 * HOUR),
        model: "deepseek-account/deepseek-flash",
      },
    },
    store.accounts,
  );
  const deepseekReport = (left: number) => ({
    fetchedAt: ago(20 * HOUR),
    providers: [{ providerId: "deepseek", status: "available", windows: [{ id: "budget", label: "Balance", remainingPct: left }] }],
  });
  const makeApi = (left: number): EngineApi => ({
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listUsage: async () => deepseekReport(left),
      snapshot: async () => ({ entries: [{ provider: "deepseek-harness-native", status: "ready", enabled: true }] }),
    },
  });

  await createEngine(async () => settings, store).tick(makeApi(0));
  assert.equal((await readJobs(store.jobs))[0].seenSpent, true);
  assert.equal((await readAccounts(store.accounts))["deepseek-harness-native"].seenSpent, true);

  await createEngine(async () => settings, store).tick(makeApi(80));
  assert.ok(isSoon((await readJobs(store.jobs))[0]));
  assert.deepEqual(await readAccounts(store.accounts), {});
});

test("a Sonnet turn does not clear a Claude model-scoped Opus cooldown", async () => {
  const store = stores("claude-opus-scope");
  await writeAccounts(
    { claude: { resetAt: ahead(2 * HOUR), scope: "model", updatedAt: ago(2 * HOUR), model: "claude-opus-5-6" } },
    store.accounts,
  );
  const [event, entries] = finished("claude", ago(HOUR));
  await createEngine(async () => settings, store).onTurnAfter(
    apiFor({ models: { other: "claude-sonnet-5-5" }, entries, sent: [] }),
    event,
  );
  assert.ok((await readAccounts(store.accounts)).claude);
});

test("clearAccount and surprise resets advance waiting resumes and automatic handoff returns", async () => {
  const clearStore = stores("clear-advances");
  const later = ahead(24 * HOUR);
  await writeAccounts(
    { claude: { resetAt: later, scope: "weekly", updatedAt: ago(HOUR), model: "claude-opus-5-6" } },
    clearStore.accounts,
  );
  await writeJobs(
    [
      waiting({ agentId: "limit-wait", provider: "claude", dueAt: later }),
      waiting({ agentId: "conn-wait", provider: "claude", cause: "connection", dueAt: later }),
      waiting({
        agentId: "handoff-wait",
        provider: "claude",
        kind: "handoff",
        handoffAgentId: "rep-1",
        status: "sent",
        sentAt: ago(HOUR),
        dueAt: ago(HOUR),
        returnRetryAt: later,
      }),
    ],
    clearStore.jobs,
  );

  const engine = createEngine(async () => settings, clearStore);
  assert.equal(await engine.clearAccount("claude"), true);
  const afterClear = await readJobs(clearStore.jobs);
  assert.ok(isSoon(afterClear.find((job) => job.agentId === "limit-wait")!));
  assert.equal(afterClear.find((job) => job.agentId === "limit-wait")!.early, true);
  assert.equal(afterClear.find((job) => job.agentId === "conn-wait")!.dueAt, later, "connection retry stays put");
  assert.ok(Date.parse(afterClear.find((job) => job.agentId === "handoff-wait")!.returnRetryAt!) <= Date.now() + 5_000);

  const resetStore = stores("usage-unlocks-return");
  await writeAccounts(
    { codex: { resetAt: later, scope: "weekly", updatedAt: ago(HOUR), model: "gpt-6", seenSpent: true } },
    resetStore.accounts,
  );
  await writeJobs(
    [
      waiting({
        agentId: "handoff-codex",
        provider: "codex",
        kind: "handoff",
        handoffAgentId: "rep-2",
        status: "sent",
        sentAt: ago(HOUR),
        dueAt: ago(HOUR),
        returnRetryAt: later,
      }),
    ],
    resetStore.jobs,
  );
  await tick(resetStore, { usage: codex(100), sent: [] });
  assert.deepEqual(await readAccounts(resetStore.accounts), {});
  const [unlocked] = await readJobs(resetStore.jobs);
  assert.ok(Date.parse(unlocked.returnRetryAt!) <= Date.now() + 5_000);
});

test("an Antigravity cooldown with a known model stays when refresh fails to report the model", async () => {
  const store = stores("antigravity-unknown-model");
  await writeAccounts(
    { antigravity: { resetAt: ahead(2 * HOUR), scope: "unknown", updatedAt: ago(2 * HOUR), model: "gemini-4-neon" } },
    store.accounts,
  );
  const [event, entries] = finished("antigravity", ago(HOUR));
  await createEngine(async () => settings, store).onTurnAfter(apiFor({ models: {}, entries, sent: [] }), event);
  assert.ok((await readAccounts(store.accounts)).antigravity);
});

test("a stale provider-stamped room report does not clear a spent cooldown or wake a waiting agent", async () => {
  const now = new Date("2027-01-02T00:00:00.000Z");
  const account = {
    codex: {
      resetAt: "2027-01-02T03:00:00.000Z",
      scope: "weekly" as const,
      updatedAt: "2027-01-01T23:00:00.000Z",
      model: "gpt-6",
      seenSpent: true,
    },
  };
  const stale = parseUsage({
    providers: [
      {
        providerId: "codex",
        status: "available",
        fetchedAt: "2027-01-01T22:00:00.000Z",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 80, resetsAt: "2027-01-02T03:00:00.000Z" }],
      },
    ],
  });
  assert.equal(reconcileAccountsWithUsage(account, stale, now), account);

  const store = stores("stale-provider-room");
  await writeJobs([waiting({ seenSpent: true, dueAt: ahead(24 * HOUR) })], store.jobs);
  const makeUsage = (fetchedAt: string) => ({
    providers: [
      {
        providerId: "codex",
        status: "available",
        fetchedAt,
        windows: [{ id: "weekly", label: "Weekly", remainingPct: 80, resetsAt: ahead(24 * HOUR) }],
      },
    ],
  });
  await tick(store, { usage: makeUsage(ago(3 * HOUR)), sent: [] });
  assert.equal(isSoon((await readJobs(store.jobs))[0]), false, "an older provider report is not proof");
  await tick(store, { usage: makeUsage(ago(10_000)), sent: [] });
  assert.equal(isSoon((await readJobs(store.jobs))[0]), true, "a fresh report wakes the agent");
});

test("clearing an account advances a failed review's retry too", async () => {
  const store = stores("clear-advances-failed-review");
  const later = ahead(24 * HOUR);
  await writeAccounts(
    { claude: { resetAt: later, scope: "weekly", updatedAt: ago(HOUR), model: "claude-opus-5-6" } },
    store.accounts,
  );
  await writeJobs(
    [
      waiting({
        agentId: "review-wait",
        provider: "claude",
        kind: "handoff",
        handoffAgentId: "rep-review",
        status: "sent",
        sentAt: ago(HOUR),
        dueAt: ago(HOUR),
        returnedAt: ago(30 * 60_000),
        returnRetryAt: later,
      }),
    ],
    store.jobs,
  );
  const engine = createEngine(async () => settings, store);
  assert.equal(await engine.clearAccount("claude"), true);
  const [unlocked] = await readJobs(store.jobs);
  assert.ok(Date.parse(unlocked.returnRetryAt!) <= Date.now() + 5_000);
});

test("a Sonnet turn does not clear an Opus cooldown even when its scope is weekly", async () => {
  const store = stores("claude-opus-weekly-scope");
  await writeAccounts(
    { claude: { resetAt: ahead(2 * HOUR), scope: "weekly", updatedAt: ago(2 * HOUR), model: "claude-opus-5-6" } },
    store.accounts,
  );
  const [event, entries] = finished("claude", ago(HOUR));
  await createEngine(async () => settings, store).onTurnAfter(
    apiFor({ models: { other: "claude-sonnet-5-5" }, entries, sent: [] }),
    event,
  );
  assert.ok((await readAccounts(store.accounts)).claude);
});

test("expired cooldown pruned on load is persisted to disk on the first tick", async () => {
  const store = stores("prune-on-load");
  await writeAccounts(
    { antigravity: { resetAt: ago(60_000), scope: "session", updatedAt: ago(2 * HOUR) } },
    store.accounts,
  );
  await tick(store, { sent: [] });
  assert.deepEqual(await readAccounts(store.accounts), {});
});
