import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEngine, type EngineApi, type Settings } from "../server/engine";
import { appendHistory, readHistory } from "../server/history";
import { readJobs, writeJobs, type Job } from "../server/jobs";
import { writeAccounts } from "../server/accounts-store";

/** A timeline entry in the shape Paseo sends: the item nested under `item`, the turn beside it. */
const entry = (item: Record<string, unknown>, turnId?: string) => ({ provider: "claude", turnId, item, timestamp: "", seqStart: 0, seqEnd: 0 });

const dir = mkdtempSync(join(tmpdir(), "quota-relay-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const settings = (over: Partial<Settings> = {}): Settings => ({
  enabled: true,
  autoSwitch: false,
  fallbackChain: "",
  handoffNote: null,
  maxHops: 1,
  handoffIncludeLastMessage: false,
  handoffReadConversation: false,
  rebalance: false,
  reclaimAfterReset: false,
  resumeAfterDisconnect: false,
  ...over,
});

const job = (over: Partial<Job> = {}): Job => ({
  agentId: "agent-1",
  provider: "claude",
  title: "Fix the tests",
  kind: "resume",
  handoffAgentId: null,
  dueAt: new Date(Date.now() - 60_000).toISOString(),
  baseline: "2026-11-25T01:00:00.000Z",
  attempts: 0,
  status: "pending",
  sentAt: null,
  returnedAt: null,
  ...over,
});

function api(snapshot: Record<string, unknown>, sent: string[], entries: unknown[] = []): EngineApi {
  return {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: snapshot }),
        send: async (text: string) => {
          sent.push(text);
        },
        timeline: { refetch: async () => ({ entries }) },
      }),
    },
  };
}

async function engineAt(path: string, value: Settings, snapshot: Record<string, unknown>, sent: string[], entries: unknown[] = []) {
  const engine = createEngine(async () => value, { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });
  return { engine, target: api(snapshot, sent, entries) };
}

test("a due resume is sent once to an idle agent", async () => {
  const path = join(dir, "due.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const { engine, target } = await engineAt(path, settings(), { status: "idle", lastUserMessageAt: "2026-11-25T01:00:00.000Z" }, sent);

  await engine.tick(target);

  assert.equal(sent.length, 1);
  const [stored] = await readJobs(path);
  assert.equal(stored.status, "sent");
  assert.equal(stored.attempts, 1);
});

test("a running agent is left alone", async () => {
  const path = join(dir, "running.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const { engine, target } = await engineAt(path, settings(), { status: "running", lastUserMessageAt: null }, sent);

  await engine.tick(target);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path))[0].status, "pending");
});

test("a message from the user cancels the resume", async () => {
  const path = join(dir, "user.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const { engine, target } = await engineAt(
    path,
    settings(),
    { status: "idle", lastUserMessageAt: "2026-11-25T02:00:00.000Z" },
    sent,
    [entry({ type: "user_message", text: "Work on something else." })],
  );

  await engine.tick(target);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 0);
});

test("the attempt cap stops a limit that keeps reopening", async () => {
  const path = join(dir, "cap.json");
  await writeJobs([job({ attempts: 3 })], path);
  const sent: string[] = [];
  const { engine, target } = await engineAt(path, settings(), { status: "idle", lastUserMessageAt: null }, sent);

  await engine.tick(target);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 0);
});

test("a disabled plugin sends nothing", async () => {
  const path = join(dir, "off.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const { engine, target } = await engineAt(path, settings({ enabled: false }), { status: "idle", lastUserMessageAt: null }, sent);

  await engine.tick(target);

  assert.equal(sent.length, 0);
});

test("auto-switch hands the task to the next provider instead of waiting", async () => {
  const path = join(dir, "handoff.json");
  const created: Array<{ config: { provider: string }; prompt: string; title?: string; metadata?: Record<string, unknown> }> = [];
  const sent: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async (text: string) => {
          sent.push(text);
        },
        timeline: {
          refetch: async () => ({
            entries: [
              entry({ type: "user_message", text: "Fix the failing tests in packages/api" }),
              entry({ type: "assistant_message", text: "I updated the parser; next I will run the suite." }),
            ],
          }),
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options) => {
            created.push(options);
            return { id: "agent-new" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({
      autoSwitch: true,
      fallbackChain: "codex/gpt-6-astra, deepseek-harness-native",
      handoffIncludeLastMessage: true,
    }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Fix the tests", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-1",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.equal(sent.length, 0);
  assert.equal(created.length, 1);
  assert.equal(created[0].config.provider, "codex/gpt-6-astra");
  assert.match(created[0].prompt, /Fix the failing tests in packages\/api/);
  assert.match(created[0].prompt, /run the suite/);
  assert.equal(created[0].metadata?.["quota-relay.origin"], "agent-1");
  assert.equal(created[0].metadata?.["quota-relay.hop"], 1);

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.equal(stored.handoffAgentId, "agent-new");
});

test("an agent at the hop limit is not handed off again", async () => {
  const path = join(dir, "handoff-once.json");
  const created: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options) => {
            created.push(options.config.provider);
            return { id: "agent-newer" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-6-astra" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: {
      id: "agent-2",
      provider: "claude",
      title: "already handed off",
      workspaceId: "wks-1",
      metadata: { "quota-relay.origin": "agent-1", "quota-relay.hop": 1 },
    },
    turnId: "turn-2",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.equal(created.length, 0);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  assert.equal(stored.status, "pending");
});

test("with maxHops 2 a second account can take over from the first fallback", async () => {
  const path = join(dir, "hop2.json");
  const created: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options) => {
            created.push(options.config.provider);
            return { id: "agent-hop2" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, maxHops: 2, fallbackChain: "claude, codex/gpt-6-astra, deepseek-harness-native" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: {
      id: "agent-work",
      provider: "claude-work",
      title: "Task",
      workspaceId: "wks-1",
      metadata: { "quota-relay.origin": "agent-root", "quota-relay.hop": 1 },
    },
    turnId: "turn-3",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  // claude is first in the chain, so the first free entry after claude-work is claude itself.
  assert.deepEqual(created, ["claude"]);
});

test("a cooling account is skipped by the chain", async () => {
  const path = join(dir, "cooling.json");
  const created: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options) => {
            created.push(options.config.provider);
            return { id: "agent-next" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "claude-work, claude-personal, codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  for (const provider of ["claude-work", "claude-personal"]) {
    await engine.onTurnAfter(api, {
      agent: { id: `agent-${provider}`, provider, title: provider, workspaceId: "wks-1", metadata: {} },
      turnId: `turn-${provider}`,
      outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
    });
  }

  // claude-work and claude-personal are both recorded as cooling, so codex takes the second task.
  assert.ok(created.includes("codex"), `created: ${created.join(", ")}`);
});

test("a failed send counts as an attempt and backs off instead of retrying every tick", async () => {
  const path = join(dir, "backoff.json");
  await writeJobs([job()], path);
  let attempts = 0;
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {
          attempts += 1;
          throw new Error("provider unavailable");
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.tick(api);
  const [afterFirst] = await readJobs(path);
  assert.equal(attempts, 1);
  assert.equal(afterFirst.attempts, 1);
  const wait = Date.parse(afterFirst.dueAt) - Date.now();
  assert.ok(wait > 4 * 60_000 && wait < 6 * 60_000, `waited ${wait}ms`);

  // The job is no longer due, so the next tick does not send again.
  await engine.tick(api);
  assert.equal(attempts, 1);
});

test("one account sends at most two resumes per tick", async () => {
  const path = join(dir, "cap.json");
  const sent: string[] = [];
  const jobs = [1, 2, 3].map((n) => job({ agentId: `agent-${n}` }));
  await writeJobs(jobs, path);
  const api: EngineApi = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {
          sent.push(id);
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.tick(api);
  assert.equal(sent.length, 2);
  const stored = await readJobs(path);
  assert.equal(stored.filter((entry) => entry.status === "pending").length, 1);
});

test("a reset is scheduled at the stated time plus jitter, and records the account", async () => {
  const path = join(dir, "jitter.json");
  const resetIso = new Date(Date.now() + 90 * 60_000).toISOString();
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.onTurnAfter(api, {
    agent: { id: "agent-jitter", provider: "claude-work", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-jitter",
    outcome: { kind: "failed", error: { message: `rate limit exceeded. Resets at ${resetIso}` } },
  });

  const [stored] = await readJobs(path);
  const due = Date.parse(stored.dueAt) - Date.parse(resetIso);
  assert.ok(due >= 0 && due <= 60_000, `jitter ${due}ms`);
  assert.equal(stored.status, "pending");

  const accounts = JSON.parse(await (await import("node:fs/promises")).readFile(`${path}.accounts`, "utf8"));
  assert.equal(accounts.accounts["claude-work"].resetAt, resetIso);
});

test("a resume follows the reset the newest notice states, not an older longer cooldown", async () => {
  const path = join(dir, "longer-cooldown.json");
  const cooldown = new Date(Date.now() + 5 * 3_600_000);
  const noticeReset = new Date(Date.now() + 3_600_000);
  await writeAccounts(
    { "claude-work": { resetAt: cooldown.toISOString(), scope: "weekly", updatedAt: new Date().toISOString() } },
    `${path}.accounts`,
  );
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.onTurnAfter(api, {
    agent: { id: "agent-cooldown", provider: "claude-work", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-cooldown",
    outcome: { kind: "failed", error: { message: `You've hit your limit. Resets at ${noticeReset.toISOString()}` } },
  });

  const [stored] = await readJobs(path);
  const due = Date.parse(stored.dueAt);
  assert.ok(due >= noticeReset.getTime(), "waits for the stated reset");
  assert.ok(due <= noticeReset.getTime() + 60_000, "an older, longer record does not hold it back");
});

test("by default the brief carries the user's request but not the agent's output", async () => {
  const path = join(dir, "private.json");
  const created: Array<{ prompt: string }> = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: {
          refetch: async () => ({
            entries: [
              entry({ type: "user_message", text: "Rotate the deploy key in infra/keys" }),
              entry({ type: "assistant_message", text: "The old key is sk-live-abc123; I will rotate it next." }),
            ],
          }),
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options) => {
            created.push(options);
            return { id: "agent-private" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-6-astra" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-p", provider: "claude", title: "Rotate keys", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-p",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.equal(created.length, 1);
  assert.match(created[0].prompt, /Rotate the deploy key/);
  assert.doesNotMatch(created[0].prompt, /sk-live-abc123/, "agent output must not be copied to the new provider");
});

const fakeApi = (options: {
  snapshot?: Record<string, unknown>;
  project?: Record<string, unknown> | null;
  entries?: unknown[];
  sent?: string[];
  created?: string[];
  createdTitles?: string[];
  usage?: unknown;
  providerSnapshot?: { entries?: Array<{ provider?: unknown; models?: unknown } | null> } | null;
  providerModels?: Record<string, { models?: unknown } | null>;
  names?: Array<{ id: string; title: string | null; workspaceName?: string | null; projectName?: string | null }>;
}): EngineApi => ({
  agents: {
    list: async () => ({
      entries: (options.names ?? []).map(({ id, title, workspaceName, projectName }) => ({
        agent: { id, title },
        project: projectName || workspaceName ? { projectName, workspaceName } : null,
      })),
    }),
    ref: () => ({
      refresh: async () => ({ agent: options.snapshot ?? { status: "idle", lastUserMessageAt: null }, project: options.project ?? null }),
      send: async (text: string) => {
        options.sent?.push(text);
      },
      timeline: { refetch: async () => ({ entries: options.entries ?? [] }) },
    }),
  },
  workspaces: {
    ref: () => ({
      agents: {
        create: async (opts) => {
          options.created?.push(opts.config.provider);
          options.createdTitles?.push(opts.title ?? "");
          return { id: "agent-created" };
        },
      },
    }),
  },
  providers: options.usage || options.providerSnapshot || options.providerModels
    ? {
        ...(options.usage ? { listUsage: async () => options.usage } : {}),
        ...(options.providerSnapshot ? { snapshot: async () => options.providerSnapshot ?? null } : {}),
        ...(options.providerModels
          ? { listModels: async (provider: string) => options.providerModels?.[provider] ?? { models: [] } }
          : {}),
      }
    : undefined,
});

test("a default-model fallback resolves the provider's default model for Paseo", async () => {
  const path = join(dir, "resolve-default-model.json");
  const created: string[] = [];
  const api = fakeApi({
    created,
    providerSnapshot: {
      entries: [
        {
          provider: "codex",
          models: [
            { id: "gpt-5", isSelectable: true },
            { id: "gpt-6", isDefault: true },
            { id: "hidden", isDefault: true, isSelectable: false },
          ],
        },
      ],
    },
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-default", provider: "claude", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-default",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(created, ["codex/gpt-6"]);
});

test("a fallback with no resolvable model is skipped for the next target", async () => {
  const path = join(dir, "resolve-next-model.json");
  const created: string[] = [];
  const api = fakeApi({
    created,
    providerSnapshot: { entries: [{ provider: "codex", models: [] }] },
    providerModels: { deepseek: { models: [{ id: "deepseek-chat" }] } },
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex, deepseek" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-skip", provider: "claude", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-skip",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(created, ["deepseek/deepseek-chat"]);
});

test("a long source title is clipped to Paseo's explicit title limit", async () => {
  const path = join(dir, "long-title.json");
  const createdTitles: string[] = [];
  const api = fakeApi({
    createdTitles,
    providerSnapshot: { entries: [{ provider: "codex", models: [{ id: "gpt-6" }] }] },
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-title", provider: "claude", title: "x".repeat(260), workspaceId: "wks-1", metadata: {} },
    turnId: "turn-title",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.equal(createdTitles.length, 1);
  assert.ok(createdTitles[0].length <= 200);
  assert.ok(createdTitles[0].endsWith(" → codex"));
  assert.ok(createdTitles[0].length > 0);
});

test("limit-like prose in an assistant message only queues a confirmation", async () => {
  const path = join(dir, "heuristic.json");
  const sent: string[] = [];
  const created: string[] = [];
  const api = fakeApi({
    entries: [entry({ type: "assistant_message", text: "I read the README, which said: You've hit your usage limit. Try again in 2 hours." })],
    sent,
    created,
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-h", provider: "claude", title: "Read docs", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-h",
    outcome: { kind: "completed" },
  });

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "confirm");
  assert.equal(stored.status, "pending");
  assert.equal(sent.length, 0, "prose must not send");
  assert.equal(created.length, 0, "prose must not create agents");
});

test("timeline entries from another turn are ignored", async () => {
  const path = join(dir, "stale.json");
  const api = fakeApi({
    entries: [entry({ type: "assistant_message", text: "You've hit your usage limit. Try again in 2 hours." }, "old-turn")],
  });
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.onTurnAfter(api, {
    agent: { id: "agent-s", provider: "claude", title: "Stale", workspaceId: "wks-1", metadata: {} },
    turnId: "current-turn",
    outcome: { kind: "completed" },
  });

  assert.deepEqual(await readJobs(path), []);
});

test("two concurrent ticks send once", async () => {
  const path = join(dir, "single.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const api = fakeApi({ sent });
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await Promise.all([engine.tick(api), engine.tick(api)]);
  assert.equal(sent.length, 1);
});

test("two concurrent Resume now calls send once", async () => {
  const path = join(dir, "resume-now-race.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const api = fakeApi({ sent });
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  const results = await Promise.all([engine.resumeNow(api, "agent-1"), engine.resumeNow(api, "agent-1")]);

  assert.equal(sent.length, 1);
  assert.equal(results.filter((result) => result.ok).length, 1);
});

test("resume now refuses a running agent", async () => {
  const path = join(dir, "running-now.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const api = fakeApi({ snapshot: { status: "running", lastUserMessageAt: null }, sent });
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  const result = await engine.resumeNow(api, "agent-1");
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /running/);
  assert.equal(sent.length, 0);
});

test("rebalance sends the task to the account with the most quota left", async () => {
  const path = join(dir, "rebalance.json");
  const created: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "error", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
    },
    providers: {
      listUsage: async () => ({
        providers: [
          { providerId: "claude-personal", status: "available", windows: [{ remainingPct: 35 }] },
          { providerId: "codex", status: "available", windows: [{ remainingPct: 90 }] },
        ],
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options) => {
            created.push(options.config.provider);
            return { id: "agent-balanced" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, rebalance: true, fallbackChain: "claude-work, claude-personal, codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-r", provider: "claude-work", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-r",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(created, ["codex"], "codex has the most headroom");
});

test("a handoff skips an account Paseo reports out of quota even without rebalancing", async () => {
  const path = join(dir, "skip-spent.json");
  const created: string[] = [];
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const api = fakeApi({
    created,
    usage: {
      providers: [
        { providerId: "claude-personal", status: "available", windows: [{ remainingPct: 0, resetsAt: future }] },
        { providerId: "codex", status: "available", windows: [{ remainingPct: 80, resetsAt: future }] },
      ],
    },
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "claude-personal, codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-spent", provider: "claude-work", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-spent",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(created, ["codex"]);
});

test("when every fallback account is reported out of quota the task waits instead of moving", async () => {
  const path = join(dir, "all-spent.json");
  const created: string[] = [];
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const api = fakeApi({
    created,
    usage: {
      providers: [
        { providerId: "claude-personal", status: "available", windows: [{ remainingPct: 0, resetsAt: future }] },
        { providerId: "codex", status: "available", windows: [{ remainingPct: 0, resetsAt: future }] },
      ],
    },
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "claude-personal, codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-all-spent", provider: "claude-work", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-all-spent",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(created, []);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
});

test("the waiting list shows the session name Paseo currently displays", async () => {
  const path = join(dir, "titles.json");
  await writeJobs(
    [
      job({ agentId: "agent-untitled", title: null }),
      job({ agentId: "agent-renamed", title: "Old name" }),
      job({ agentId: "agent-fallback", title: null }),
    ],
    path,
  );
  const api = fakeApi({
    names: [
      {
        id: "agent-untitled",
        title: "We should plan the spring release, starting with the",
        workspaceName: "Plan the spring release",
        projectName: "Release Planning",
      },
      {
        id: "agent-renamed",
        title: "Renamed session",
        workspaceName: "Workspace title",
        projectName: "quota-relay",
      },
      { id: "agent-fallback", title: "   ", workspaceName: "Workspace fallback", projectName: "Reference" },
    ],
  });
  await appendHistory(
    [
      {
        at: new Date().toISOString(),
        agentId: "agent-untitled",
        title: "Old generated title",
        provider: "claude",
        outcome: "resumed",
        detail: null,
      },
    ],
    `${path}.history`,
  );
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  const { jobs, history } = await engine.list(api);

  assert.deepEqual(
    jobs.map((entry) => entry.title),
    ["We should plan the spring release, starting with the", "Renamed session", "Workspace fallback"],
    "each session uses its own agent title; the workspace name is only a fallback",
  );
  assert.deepEqual(
    jobs.map((entry) => entry.projectName),
    ["Release Planning", "quota-relay", "Reference"],
  );
  assert.equal(
    history[0].title,
    "We should plan the spring release, starting with the",
    "history follows the live agent title",
  );
  assert.deepEqual(
    (await readJobs(path)).map((entry) => entry.title),
    [null, "Old name", null],
    "a read must not rewrite the stored rows",
  );
});

test("a name read that fails keeps the stored title", async () => {
  const path = join(dir, "titles-fail.json");
  await writeJobs([job({ title: "Stored name" })], path);
  const api = fakeApi({});
  const failing = { ...api, agents: { ...api.agents, list: async () => { throw new Error("offline"); } } };
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  const { jobs } = await engine.list(failing);

  assert.equal(jobs[0].title, "Stored name");
  assert.equal(jobs[0].projectName, null);
});

test("a resume records the session name Paseo shows", async () => {
  const path = join(dir, "titles-send.json");
  await writeJobs([job({ title: null })], path);
  const sent: string[] = [];
  const api = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: null, title: "Own session title" },
    project: { workspaceName: "Shared workspace name" },
    sent,
  });
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.tick(api);

  assert.equal(sent.length, 1);
  assert.equal((await readJobs(path))[0].title, "Own session title");
  assert.equal((await engine.list()).history[0].title, "Own session title");

  const fallbackPath = join(dir, "titles-send-fallback.json");
  await writeJobs([job({ agentId: "agent-blank", title: null })], fallbackPath);
  const fallbackSent: string[] = [];
  const fallbackApi = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: null, title: "   " },
    project: { workspaceName: "Plan the spring release" },
    sent: fallbackSent,
  });
  const fallbackEngine = createEngine(async () => settings(), {
    jobs: fallbackPath,
    accounts: `${fallbackPath}.accounts`,
    history: `${fallbackPath}.history`,
  });

  await fallbackEngine.tick(fallbackApi);

  assert.equal(fallbackSent.length, 1);
  assert.equal((await readJobs(fallbackPath))[0].title, "Plan the spring release");
  assert.equal((await fallbackEngine.list()).history[0].title, "Plan the spring release");
});

test("history entries leave the list once they are a day old, without a restart", async (t) => {
  const path = join(dir, "history-age.json");
  const start = Date.parse("2026-12-07T10:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  await appendHistory(
    [{ at: new Date(start - 60_000).toISOString(), agentId: "agent-h", title: "Task", provider: "claude", outcome: "resumed", detail: null }],
    `${path}.history`,
  );
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  assert.equal((await engine.list()).history.length, 1, "read while fresh");

  // The daemon keeps running; nothing new is recorded.
  t.mock.timers.setTime(start + 24 * 3_600_000);
  assert.equal((await engine.list()).history.length, 0);
});

test("a background-task turn right after a limit stop keeps the scheduled resume", async () => {
  // Paseo echoes a failed turn into the timeline as `[System Error] …` with no turnId. When a
  // queued background-task notification then runs a turn that ends at once, that echo is the
  // tail of its timeline too. It must not turn the scheduled resume into a confirmation.
  const path = join(dir, "trailing-turn.json");
  const notice = "You've hit your 5-hour limit · resets 11:20am (Asia/Shanghai)";
  const sent: string[] = [];
  const api = fakeApi({ entries: [entry({ type: "assistant_message", text: `[System Error] ${notice}` })], sent });
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });
  const agent = { id: "agent-t", provider: "claude", title: "Translate", workspaceId: "wks-1", metadata: {} };

  await engine.onTurnAfter(api, { agent, turnId: "turn-44", outcome: { kind: "failed", error: { message: notice } } });
  await engine.onTurnAfter(api, { agent, turnId: "turn-45", outcome: { kind: "completed" } });

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  assert.equal(stored.status, "pending");
});

test("an automatic task hand-back after a limit stop does not cancel the scheduled resume", async () => {
  const path = join(dir, "handback-resume.json");
  await writeJobs([job({ baseline: "2026-11-25T01:00:00.000Z" })], path);
  const sent: string[] = [];
  const api = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: "2026-11-25T01:30:00.000Z" },
    entries: [entry({ type: "user_message", text: "<task-notification>\nA subagent finished.\n</task-notification>" })],
    sent,
  });
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  await engine.tick(api);

  assert.equal(sent.length, 1);
  assert.equal((await readJobs(path))[0].status, "sent");
});

test("a real message followed by an automatic hand-back still cancels the resume", async () => {
  const path = join(dir, "user-then-handback.json");
  await writeJobs([job({ baseline: "2026-11-25T01:00:00.000Z" })], path);
  const sent: string[] = [];
  const timed = (text: string, timestamp: string) => ({
    provider: "claude",
    turnId: "turn-1",
    timestamp,
    item: { type: "user_message", text },
  });
  const api = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: "2026-11-25T01:40:00.000Z" },
    entries: [
      timed("Work on the other paper instead.", "2026-11-25T01:20:00.000Z"),
      timed("<task-notification>\nA subagent finished.\n</task-notification>", "2026-11-25T01:40:00.000Z"),
    ],
    sent,
  });
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.deepEqual(await readJobs(path), []);
});

test("limit prose never replaces a resume a reported stop scheduled", async () => {
  const path = join(dir, "prose-after-stop.json");
  const sent: string[] = [];
  const failedApi = fakeApi({ sent });
  const proseApi = fakeApi({
    entries: [entry({ type: "assistant_message", text: "You've hit your usage limit. Try again in 2 hours." })],
    sent,
  });
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });
  const agent = { id: "agent-q", provider: "claude", title: "Plan", workspaceId: "wks-1", metadata: {} };

  await engine.onTurnAfter(failedApi, {
    agent,
    turnId: "turn-1",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });
  await engine.onTurnAfter(proseApi, { agent, turnId: "turn-2", outcome: { kind: "completed" } });

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
});

test("confirming a limit whose reset is ahead schedules the continue for that reset", async () => {
  const path = join(dir, "confirm-later.json");
  const sent: string[] = [];
  const api = fakeApi({
    entries: [entry({ type: "assistant_message", text: "You've hit your usage limit. Try again in 2 hours." })],
    sent,
  });
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  await engine.onTurnAfter(api, {
    agent: { id: "agent-c", provider: "claude", title: "Read docs", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-c",
    outcome: { kind: "completed" },
  });
  const [queued] = await readJobs(path);
  assert.equal(queued.kind, "confirm");
  assert.ok(Date.parse(queued.dueAt) > Date.now() + 60 * 60_000, "the confirmation carries the stated reset");

  const result = await engine.resumeNow(api, "agent-c");

  assert.deepEqual(result, { ok: true, error: null });
  assert.equal(sent.length, 0, "nothing is sent before the reset");
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  assert.equal(stored.status, "pending");
  assert.ok(Date.parse(stored.dueAt) >= Date.parse(queued.dueAt));
});

test("confirming a limit with no reset ahead sends at once", async () => {
  const path = join(dir, "confirm-now.json");
  await writeJobs([job({ agentId: "agent-n", kind: "confirm", baseline: null, dueAt: new Date(Date.now() - 1_000).toISOString() })], path);
  const sent: string[] = [];
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  const result = await engine.resumeNow(fakeApi({ sent }), "agent-n");

  assert.equal(result.ok, true);
  assert.equal(sent.length, 1);
});

test("a continue the timer drops is kept in history with the reason", async () => {
  const path = join(dir, "drop-reason.json");
  await writeJobs([job({ agentId: "agent-d" })], path);
  const sent: string[] = [];
  const { engine, target } = await engineAt(
    path,
    settings(),
    { status: "idle", lastUserMessageAt: "2026-11-25T02:00:00.000Z" },
    sent,
    [entry({ type: "user_message", text: "Work on something else." })],
  );

  await engine.tick(target);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 0);
  const [dropped] = await readHistory(`${path}.history`);
  assert.equal(dropped.outcome, "cancelled");
  assert.equal(dropped.agentId, "agent-d");
  assert.match(dropped.detail ?? "", /user wrote/);
});

test("a transient timeline read failure keeps the scheduled resume instead of dropping it", async () => {
  const path = join(dir, "user-unknown.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const base = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: "2026-11-25T02:00:00.000Z" },
    sent,
  });
  const failing: EngineApi = {
    agents: {
      ...base.agents,
      ref: (id) => ({
        ...base.agents.ref(id),
        timeline: {
          refetch: async () => {
            throw new Error("offline");
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  await engine.tick(failing);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 1);
  assert.equal((await readJobs(path))[0].status, "pending");
});

test("Resume now keeps the scheduled row when it cannot verify the user reply", async () => {
  const path = join(dir, "resume-now-unknown.json");
  await writeJobs([job()], path);
  const sent: string[] = [];
  const base = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: "2026-11-25T02:00:00.000Z" },
    sent,
  });
  const failing: EngineApi = {
    agents: {
      ...base.agents,
      ref: (id) => ({
        ...base.agents.ref(id),
        timeline: {
          refetch: async () => {
            throw new Error("offline");
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  const result = await engine.resumeNow(failing, "agent-1");

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /verify/);
  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 1);
});

test("a limit stop that lands while a continue is being sent is still handed off", async () => {
  const path = join(dir, "stop-during-send.json");
  await writeJobs([job({ agentId: "agent-s" })], path);
  const created: string[] = [];
  let engine!: ReturnType<typeof createEngine>;
  let hook: Promise<void> | null = null;
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: "2026-11-25T01:00:00.000Z" } }),
        send: async () => {
          // The continued turn fails at once; its hook runs to the end before send resolves, so
          // the send is still in flight while the stop is handled.
          hook = engine.onTurnAfter(api, {
            agent: { id: "agent-s", provider: "claude", title: "T", workspaceId: "wks-1", metadata: {} },
            turnId: "turn-2",
            outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
          });
          await hook;
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      snapshot: async () => ({ entries: [{ provider: "codex", status: "ready", models: [{ id: "gpt-6", isDefault: true }] }] }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            created.push(opts.config.provider);
            return { id: "agent-new" };
          },
        },
      }),
    },
  } as EngineApi;
  engine = createEngine(async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-6" }), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.tick(api);
  await hook;

  assert.deepEqual(created, ["codex/gpt-6"]);
  assert.ok((await readJobs(path)).some((row) => row.kind === "handoff"));
});

test("a limit stop during an in-flight continue counts the attempt toward the cap", async () => {
  const path = join(dir, "stop-during-send-cap.json");
  await writeJobs([job({ agentId: "agent-cap", attempts: 2 })], path);
  let engine!: ReturnType<typeof createEngine>;
  let hook: Promise<void> | null = null;
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: "2026-11-25T01:00:00.000Z" } }),
        send: async () => {
          hook = engine.onTurnAfter(api, {
            agent: { id: "agent-cap", provider: "claude", title: "T", workspaceId: "wks-1", metadata: {} },
            turnId: "turn-cap",
            outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
          });
          await hook;
        },
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };
  engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  await engine.tick(api);
  await hook;

  assert.deepEqual(await readJobs(path), [], "the third failed send reaches the attempt cap");
  assert.equal((await readHistory(`${path}.history`))[0]?.outcome, "gave-up");
});

test("a due resume whose timeline stays unreadable is dropped after an hour, with the reason", async () => {
  const path = join(dir, "unreadable.json");
  await writeJobs([job({ agentId: "agent-u", dueAt: new Date(Date.now() - 2 * 3_600_000).toISOString() })], path);
  const sent: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: "2026-11-25T02:00:00.000Z" } }),
        send: async (text: string) => {
          sent.push(text);
        },
        timeline: {
          refetch: async () => {
            throw Object.assign(new Error("timeout"), { code: "TIMEOUT" });
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings(), { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 0);
  assert.match((await readHistory(`${path}.history`))[0].detail ?? "", /could not be read/);
});

test("a hung model lookup gives up after five seconds and the stop falls back to a resume", async () => {
  const path = join(dir, "model-lookup-hang.json");
  const created: string[] = [];
  const api = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: { snapshot: () => new Promise(() => {}) },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts: { config: { provider: string } }) => {
            created.push(opts.config.provider);
            return { id: "agent-new" };
          },
        },
      }),
    },
  } as unknown as EngineApi;
  const engine = createEngine(async () => settings({ autoSwitch: true, fallbackChain: "codex" }), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  const started = Date.now();
  await engine.onTurnAfter(api, {
    agent: { id: "agent-m", provider: "claude", title: "T", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-m",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.ok(Date.now() - started < 8_000);
  assert.deepEqual(created, []);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
});

const ANTIGRAVITY_NOTICE =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 49h49m16s.";
const ANTIGRAVITY_MS = (49 * 3_600 + 49 * 60 + 16) * 1_000;

test("antigravity synthetic quota reply auto-switches and records cooldown", async () => {
  const path = join(dir, "antigravity-handoff.json");
  const created: string[] = [];
  const metadata: Array<Record<string, unknown>> = [];
  const base = fakeApi({
    created,
    entries: [
      entry({ type: "user_message", text: "Fix the failing build" }, "turn-ag"),
      entry({ type: "assistant_message", text: ANTIGRAVITY_NOTICE }, "turn-ag"),
    ],
  });
  const api: EngineApi = {
    ...base,
    agents: {
      ...base.agents,
      ref: (id) => ({
        ...base.agents.ref(id),
        setMetadata: async (patch) => {
          metadata.push(patch);
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "antigravity, codex/gpt-5" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  const before = Date.now();
  await engine.onTurnAfter(api, {
    agent: { id: "agent-ag", provider: "antigravity", title: "Build fix", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-ag",
    outcome: { kind: "completed" },
  });

  assert.deepEqual(created, ["codex/gpt-5"]);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.equal(stored.handoffAgentId, "agent-created");
  const retryMs = Date.parse(stored.returnRetryAt ?? "") - before;
  assert.ok(retryMs >= ANTIGRAVITY_MS - 5_000 && retryMs <= ANTIGRAVITY_MS + 10_000, `retryMs=${retryMs}`);

  const accountsFile = JSON.parse(await (await import("node:fs/promises")).readFile(`${path}.accounts`, "utf8"));
  const resetMs = Date.parse(accountsFile.accounts.antigravity.resetAt) - before;
  assert.ok(resetMs >= ANTIGRAVITY_MS - 5_000 && resetMs <= ANTIGRAVITY_MS + 10_000, `resetMs=${resetMs}`);
  assert.deepEqual(metadata, [{ "quota-relay.handedOffTo": "agent-created" }]);
});

test("antigravity synthetic quota reply schedules resume and cooldown when autoSwitch is off", async () => {
  const path = join(dir, "antigravity-resume.json");
  const api = fakeApi({
    entries: [entry({ type: "assistant_message", text: ANTIGRAVITY_NOTICE }, "turn-ag-r")],
  });
  const engine = createEngine(async () => settings({ autoSwitch: false }), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  const before = Date.now();
  await engine.onTurnAfter(api, {
    agent: { id: "agent-ag-r", provider: "antigravity", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-ag-r",
    outcome: { kind: "completed" },
  });

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  const dueMs = Date.parse(stored.dueAt) - before;
  assert.ok(dueMs >= ANTIGRAVITY_MS - 5_000 && dueMs <= ANTIGRAVITY_MS + 70_000, `dueMs=${dueMs}`);
  const accountsFile = JSON.parse(await (await import("node:fs/promises")).readFile(`${path}.accounts`, "utf8"));
  const resetMs = Date.parse(accountsFile.accounts.antigravity.resetAt) - before;
  assert.ok(resetMs >= ANTIGRAVITY_MS - 5_000 && resetMs <= ANTIGRAVITY_MS + 10_000, `resetMs=${resetMs}`);
});

test("an antigravity notice waits for a confirmation when it is quoted, worked past, or from another provider", async () => {
  const cases: Array<{ name: string; provider: string; items: Array<Record<string, unknown>> }> = [
    {
      name: "worked_past",
      provider: "antigravity",
      items: [
        entry({ type: "assistant_message", text: ANTIGRAVITY_NOTICE }, "t1"),
        entry({ type: "tool_call", detail: { type: "read", filePath: "/repo/README.md" } }, "t1"),
      ],
    },
    {
      name: "extra_assistant",
      provider: "antigravity",
      items: [
        entry({ type: "assistant_message", text: "The log printed this error:" }, "t1"),
        entry({ type: "assistant_message", text: ANTIGRAVITY_NOTICE }, "t1"),
      ],
    },
    {
      name: "claude_provider",
      provider: "claude",
      items: [entry({ type: "assistant_message", text: ANTIGRAVITY_NOTICE }, "t1")],
    },
  ];

  for (const tc of cases) {
    const path = join(dir, `antigravity-guard-${tc.name}.json`);
    const created: string[] = [];
    const api = fakeApi({ created, entries: tc.items });
    const engine = createEngine(
      async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-5" }),
      { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
    );

    const before = Date.now();
    await engine.onTurnAfter(api, {
      agent: { id: `agent-${tc.name}`, provider: tc.provider, title: "Docs", workspaceId: "wks-1", metadata: {} },
      turnId: "t1",
      outcome: { kind: "completed" },
    });

    assert.deepEqual(created, [], tc.name);
    const [stored] = await readJobs(path);
    assert.equal(stored.kind, "confirm", tc.name);
    const dueMs = Date.parse(stored.dueAt) - before;
    assert.ok(dueMs >= ANTIGRAVITY_MS - 5_000, `${tc.name} dueMs=${dueMs}`);
    const exists = await (await import("node:fs/promises"))
      .access(`${path}.accounts`)
      .then(() => true)
      .catch(() => false);
    assert.equal(exists, false, `${tc.name} must not record cooldown`);
  }
});

test("confirming a heuristic limit hands off when autoSwitch is enabled and records cooldown", async () => {
  const path = join(dir, "confirm-handoff.json");
  const sent: string[] = [];
  const created: string[] = [];
  const metadata: Array<Record<string, unknown>> = [];
  const base = fakeApi({
    sent,
    created,
    snapshot: { status: "idle", lastUserMessageAt: null, workspaceId: "wks-1", metadata: {} },
    entries: [
      entry({ type: "tool_call", detail: { type: "read", filePath: "/repo/a.ts" } }, "turn-ch"),
      entry({ type: "user_message", text: "Ship the fix" }, "turn-ch"),
      entry({ type: "assistant_message", text: "The log printed this error:" }, "turn-ch"),
      entry({ type: "assistant_message", text: ANTIGRAVITY_NOTICE }, "turn-ch"),
    ],
  });
  const api: EngineApi = {
    ...base,
    agents: {
      ...base.agents,
      ref: (id) => ({
        ...base.agents.ref(id),
        setMetadata: async (patch) => {
          metadata.push(patch);
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-5" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-ch", provider: "antigravity", title: "Ship fix", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-ch",
    outcome: { kind: "completed" },
  });
  assert.equal((await readJobs(path))[0].kind, "confirm");

  const result = await engine.resumeNow(api, "agent-ch");

  assert.deepEqual(result, { ok: true, error: null });
  assert.equal(sent.length, 0, "must not send DEFAULT_PROMPT to exhausted agent");
  assert.deepEqual(created, ["codex/gpt-5"]);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.equal(stored.handoffAgentId, "agent-created");
  assert.deepEqual(metadata, [{ "quota-relay.handedOffTo": "agent-created" }]);
  const accountsFile = JSON.parse(await (await import("node:fs/promises")).readFile(`${path}.accounts`, "utf8"));
  assert.ok(accountsFile.accounts.antigravity?.resetAt);
});

test("confirming a heuristic limit with autoSwitch on falls back to scheduling resume when handoff fails", async () => {
  const path = join(dir, "confirm-handoff-fallback.json");
  const sent: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null, workspaceId: "wks-1" } }),
        send: async (text: string) => {
          sent.push(text);
        },
        timeline: {
          refetch: async () => ({
            entries: [entry({ type: "assistant_message", text: "You've hit your usage limit." }, "turn-cf")],
          }),
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            throw new Error("boom");
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-5" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-cf", provider: "claude", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-cf",
    outcome: { kind: "completed" },
  });
  const before = Date.now();
  const result = await engine.resumeNow(api, "agent-cf");

  assert.deepEqual(result, { ok: true, error: null });
  assert.equal(sent.length, 0, "must not immediately send DEFAULT_PROMPT when handoff fails");
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  assert.equal(stored.status, "pending");
  const waitMs = Date.parse(stored.dueAt) - before;
  assert.ok(waitMs >= 14 * 60_000 && waitMs <= 17 * 60_000, `waitMs=${waitMs}`);
});

test("confirming a sub-agent or transient heuristic limit does not hand off when autoSwitch is on", async () => {
  const cases = [
    {
      name: "subagent",
      agent: { id: "agent-sub", provider: "claude", title: "Sub", workspaceId: "wks-1", parentAgentId: "parent-1", metadata: {} },
      text: "You've hit your usage limit. Try again in 2 hours.",
      expectKind: "resume" as const,
      expectSent: 0,
    },
    {
      name: "transient",
      agent: { id: "agent-429", provider: "claude", title: "Blip", workspaceId: "wks-1", metadata: {} },
      text: "429 Too Many Requests",
      expectKind: "confirm" as const,
      expectSent: 1,
    },
  ];
  for (const tc of cases) {
    const path = join(dir, `confirm-no-switch-${tc.name}.json`);
    const sent: string[] = [];
    const created: string[] = [];
    const api = fakeApi({
      sent,
      created,
      snapshot: { status: "idle", lastUserMessageAt: null, workspaceId: "wks-1" },
      entries: [entry({ type: "assistant_message", text: tc.text }, "turn-ns")],
    });
    const engine = createEngine(
      async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-5" }),
      { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
    );

    await engine.onTurnAfter(api, { agent: tc.agent, turnId: "turn-ns", outcome: { kind: "completed" } });
    const result = await engine.resumeNow(api, tc.agent.id);

    assert.equal(result.ok, true, tc.name);
    assert.deepEqual(created, [], tc.name);
    assert.equal(sent.length, tc.expectSent, tc.name);
    assert.equal((await readJobs(path))[0].kind, tc.expectKind, tc.name);
  }
});

test("confirming a heuristic limit while agent is running returns error and leaves confirm row intact", async () => {
  const path = join(dir, "confirm-running.json");
  const created: string[] = [];
  const api = fakeApi({
    created,
    snapshot: { status: "running", lastUserMessageAt: null, workspaceId: "wks-1" },
    entries: [
      entry({ type: "tool_call", detail: { type: "read", filePath: "/repo/a.ts" } }, "turn-cr"),
      entry({ type: "assistant_message", text: "The log printed this error:" }, "turn-cr"),
      entry({ type: "assistant_message", text: ANTIGRAVITY_NOTICE }, "turn-cr"),
    ],
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-5" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-cr", provider: "antigravity", title: "Run", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-cr",
    outcome: { kind: "completed" },
  });
  const result = await engine.resumeNow(api, "agent-cr");

  assert.deepEqual(result, { ok: false, error: "The agent is running" });
  assert.deepEqual(created, []);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "confirm");
  assert.equal(stored.status, "pending");
  const exists = await (await import("node:fs/promises"))
    .access(`${path}.accounts`)
    .then(() => true)
    .catch(() => false);
  assert.equal(exists, false);
});

test("cancelling a confirm job while readTurn is in flight does not create a replacement", async () => {
  const path = join(dir, "confirm-cancel-race.json");
  const created: string[] = [];
  let enteredRead!: () => void;
  const atRead = new Promise<void>((resolve) => {
    enteredRead = resolve;
  });
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let blockReads = false;
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null, workspaceId: "wks-1" } }),
        send: async () => {},
        timeline: {
          refetch: async () => {
            if (blockReads) {
              enteredRead();
              await readGate;
            }
            return { entries: [entry({ type: "assistant_message", text: "You've hit your usage limit. Try again in 2 hours." }, "turn-cc")] };
          },
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            created.push(opts.config.provider);
            return { id: "agent-created" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex/gpt-5" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-cc", provider: "claude", title: "Cancel race", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-cc",
    outcome: { kind: "completed" },
  });
  blockReads = true;
  const confirming = engine.resumeNow(api, "agent-cc");
  await atRead;
  assert.equal(await engine.cancel("agent-cc", "confirm"), true);
  releaseRead();
  const result = await confirming;

  assert.equal(result.ok, false);
  assert.deepEqual(created, []);
  assert.deepEqual(await readJobs(path), []);
});

test("list reconciles and clears a cooling account when live usage reports a fresh refill", async () => {
  const path = join(dir, "list-reconcile.json");
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  await writeAccounts({ claude: { resetAt, scope: "session", updatedAt } }, `${path}.accounts`);

  const staleUsage = {
    fetchedAt: updatedAt,
    providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 100 }] }],
  };
  const staleEngine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });
  assert.ok((await staleEngine.list(fakeApi({ usage: staleUsage }))).accounts.claude, "stale usage keeps cooldown");

  const freshUsage = {
    fetchedAt: new Date(Date.now() + 1_000).toISOString(),
    providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 100 }] }],
  };
  const freshEngine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });
  assert.deepEqual((await freshEngine.list(fakeApi({ usage: freshUsage }))).accounts, {});
  const saved = JSON.parse(await (await import("node:fs/promises")).readFile(`${path}.accounts`, "utf8"));
  assert.deepEqual(saved.accounts, {});
});

test("onTurnAfter clears cooldown only on real completed turns", async () => {
  const path = join(dir, "turn-clears-cooldown.json");
  const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  await writeAccounts({ claude: { resetAt, scope: "session", updatedAt } }, `${path}.accounts`);
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });
  const agent = { id: "agent-clear", provider: "claude", title: "Task", workspaceId: "wks-1", metadata: {} };

  // Trailing [System Error]-only turn must not clear.
  await engine.onTurnAfter(
    fakeApi({ entries: [entry({ type: "assistant_message", text: "[System Error] failed earlier" }, "t1")] }),
    { agent, turnId: "t1", outcome: { kind: "completed" } },
  );
  assert.ok((await engine.list()).accounts.claude);

  // Failed turn must not clear.
  await engine.onTurnAfter(
    fakeApi({ entries: [entry({ type: "assistant_message", text: "Trying again" }, "t2")] }),
    { agent, turnId: "t2", outcome: { kind: "failed", error: { message: "network error" } } },
  );
  assert.ok((await engine.list()).accounts.claude);

  // Heuristic limit prose must not clear.
  await engine.onTurnAfter(
    fakeApi({ entries: [entry({ type: "assistant_message", text: "You've hit your usage limit. Try again in 2 hours." }, "t3")] }),
    { agent, turnId: "t3", outcome: { kind: "completed" } },
  );
  assert.ok((await engine.list()).accounts.claude);

  // Real completed turn with assistant text clears cooldown and persists.
  await engine.onTurnAfter(
    fakeApi({ entries: [entry({ type: "assistant_message", text: "Done! Fixed the tests." }, "t4")] }),
    { agent, turnId: "t4", outcome: { kind: "completed" } },
  );
  assert.deepEqual((await engine.list()).accounts, {});
  const saved = JSON.parse(await (await import("node:fs/promises")).readFile(`${path}.accounts`, "utf8"));
  assert.deepEqual(saved.accounts, {});
});

test("clearAccount removes a cooldown and persists it", async () => {
  const path = join(dir, "clear-account.json");
  await writeAccounts(
    {
      claude: { resetAt: new Date(Date.now() + 3_600_000).toISOString(), scope: "session", updatedAt: new Date().toISOString() },
    },
    `${path}.accounts`,
  );
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  assert.equal(await engine.clearAccount("codex"), false);
  assert.equal(await engine.clearAccount("claude"), true);
  assert.deepEqual((await engine.list()).accounts, {});
  const saved = JSON.parse(await (await import("node:fs/promises")).readFile(`${path}.accounts`, "utf8"));
  assert.deepEqual(saved.accounts, {});
});

test("handoff reconciles stale cooldown so a refilled account can be chosen", async () => {
  const path = join(dir, "handoff-reconcile.json");
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  await writeAccounts(
    { claude: { resetAt: new Date(Date.now() + 3 * 3_600_000).toISOString(), scope: "session", updatedAt } },
    `${path}.accounts`,
  );
  const created: string[] = [];
  const api = fakeApi({
    created,
    usage: {
      fetchedAt: new Date(Date.now() + 1_000).toISOString(),
      providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 100 }] }],
    },
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "claude, codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-hr", provider: "antigravity", title: "Task", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-hr",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(created, ["claude"]);
});

test("handoffs in a shared workspace keep each original session's title", async () => {
  const path = join(dir, "shared-workspace-handoff-titles.json");
  const createdTitles: string[] = [];
  const sharedWorkspace = "Reproduce chase tag video with Unitree G1";
  const agentTitles: Record<string, string> = {
    "agent-exp": "Are there any experiments I should run right now",
    "agent-ignore": "Ignore the other tasks that the other agents are doing",
  };
  let createdCount = 0;
  const api: EngineApi = {
    agents: {
      list: async () => ({
        entries: Object.entries(agentTitles).map(([id, title]) => ({
          agent: { id, title },
          project: { projectName: "own", workspaceName: sharedWorkspace },
        })),
      }),
      ref: (id) => ({
        refresh: async () => ({
          agent: { status: "idle", lastUserMessageAt: null, title: agentTitles[id] ?? null },
          project: { workspaceName: sharedWorkspace },
        }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            createdTitles.push(opts.title ?? "");
            createdCount += 1;
            return { id: `agent-new-${createdCount}` };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "antigravity" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  for (const [id, title] of Object.entries(agentTitles)) {
    await engine.onTurnAfter(api, {
      agent: { id, provider: "claude", title, workspaceId: "wks-shared", metadata: {} },
      turnId: `turn-${id}`,
      outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
    });
  }

  const expectedTitles = [
    "Are there any experiments I should run right now",
    "Ignore the other tasks that the other agents are doing",
  ];
  assert.deepEqual(
    createdTitles,
    expectedTitles.map((title) => `${title} → antigravity`),
  );
  assert.deepEqual(
    (await readJobs(path)).map((entry) => entry.title),
    expectedTitles,
  );
  const history = await readHistory(`${path}.history`);
  assert.deepEqual(
    history.map((entry) => entry.title),
    [...expectedTitles].reverse(),
  );
  const listed = await engine.list(api);
  assert.deepEqual(
    listed.jobs.map((entry) => entry.title),
    expectedTitles,
  );
  assert.deepEqual(
    listed.history.map((entry) => entry.title),
    [...expectedTitles].reverse(),
  );
});

test("handoff prefers live agent title over stale event title and falls back to workspace name when untitled", async () => {
  const path = join(dir, "handoff-title-priority.json");
  const createdTitles: string[] = [];
  const api = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: null, title: "Live renamed title" },
    project: { workspaceName: "Workspace name" },
    createdTitles,
  });
  const engine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex" }),
    { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-live", provider: "claude", title: "Stale title", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-live",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(createdTitles, ["Live renamed title → codex"]);
  assert.equal((await readJobs(path))[0].title, "Live renamed title");

  const fallbackPath = join(dir, "handoff-title-fallback.json");
  const fallbackCreatedTitles: string[] = [];
  const fallbackApi = fakeApi({
    snapshot: { status: "idle", lastUserMessageAt: null, title: null },
    project: { workspaceName: "Workspace fallback" },
    createdTitles: fallbackCreatedTitles,
  });
  const fallbackEngine = createEngine(
    async () => settings({ autoSwitch: true, fallbackChain: "codex" }),
    { jobs: fallbackPath, accounts: `${fallbackPath}.accounts`, history: `${fallbackPath}.history` },
  );

  await fallbackEngine.onTurnAfter(fallbackApi, {
    agent: { id: "agent-untitled", provider: "claude", title: null, workspaceId: "wks-1", metadata: {} },
    turnId: "turn-untitled",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.deepEqual(fallbackCreatedTitles, ["Workspace fallback → codex"]);
  assert.equal((await readJobs(fallbackPath))[0].title, "Workspace fallback");
});

test("returning and reclaiming a handoff refresh a stored workspace title to the live agent title", async () => {
  const path = join(dir, "return-reclaim-title-refresh.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs(
    [
      job({
        agentId: "agent-a",
        provider: "claude",
        title: "Shared workspace name",
        kind: "handoff",
        handoffAgentId: "agent-b",
        status: "sent",
        sentAt,
        dueAt: sentAt,
        returnRetryAt: new Date(Date.now() - 60_000).toISOString(),
        returnedAt: null,
      }),
    ],
    path,
  );
  const archived: string[] = [];
  const agentsById: Record<string, { agent: Record<string, unknown>; project: Record<string, unknown> | null }> = {
    "agent-a": {
      agent: {
        provider: "claude",
        title: "Original session title",
        status: "idle",
        lastUserMessageAt: new Date(Date.now() - 7_200_000).toISOString(),
      },
      project: { workspaceName: "Shared workspace name" },
    },
    "agent-b": {
      agent: {
        provider: "codex",
        title: "Original session title → codex",
        status: "idle",
      },
      project: { workspaceName: "Shared workspace name" },
    },
  };
  const api: EngineApi = {
    agents: {
      ref: (id) => ({
        refresh: async () => agentsById[id] ?? null,
        send: async () => {},
        archive: async () => {
          archived.push(id);
        },
        setMetadata: async () => {},
        timeline: {
          refetch: async () => ({
            entries: [entry({ type: "assistant_message", text: "Reviewed the changes." }, "turn-review")],
          }),
        },
      }),
    },
  };
  const engine = createEngine(async () => settings(), {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

  const returned = await engine.returnNow(api, "agent-a");
  assert.deepEqual(returned, { ok: true, error: null });
  assert.equal((await readJobs(path))[0].title, "Original session title");
  assert.equal((await readHistory(`${path}.history`))[0].title, "Original session title");

  await engine.onTurnAfter(api, {
    agent: { id: "agent-a", provider: "claude", title: "Original session title", workspaceId: "wks-1", metadata: {} },
    turnId: "turn-review",
    outcome: { kind: "completed" },
  });

  assert.deepEqual(archived, ["agent-b"]);
  const history = await readHistory(`${path}.history`);
  assert.equal(history[0].outcome, "reclaimed");
  assert.equal(history[0].title, "Original session title");
});
