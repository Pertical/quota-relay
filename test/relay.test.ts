import assert from "node:assert/strict";
import { cancelRpc, checkChainRpc, clearAccountRpc, handoffNowRpc, listRpc, providerCatalogRpc, resumeNowRpc, returnNowRpc, updatesSubscription, waitingJobs, type JobView } from "../shared/rpc";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEngine, HANDED_OFF_KEY, REQUESTS_KEY, type EngineApi, type Settings, type TurnEvent } from "../server/engine";
import { pruneJobs, readJobs, SENT_RETENTION_MS, writeJobs, type Job } from "../server/jobs";
import { checkChain, parseChain } from "../shared/handoff";
import { isSubscriptionLimit } from "../shared/limit";
import { DEFAULT_PROMPT } from "../shared/settings";

const dir = mkdtempSync(join(tmpdir(), "quota-relay-relay-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const settings: Settings = {
  enabled: true,
  autoSwitch: true,
  fallbackChain: "claude, codex",
  rebalance: false,
  maxHops: 2,
  handoffNote: null,
  handoffIncludeLastMessage: false,
  handoffReadConversation: false,
  reclaimAfterReset: false,
  resumeAfterDisconnect: false,
};

/** A timeline entry exactly as Paseo sends it. */
const entry = (item: Record<string, unknown>, turnId = "turn-1") => ({ provider: "claude", turnId, item, timestamp: "", seqStart: 0, seqEnd: 0 });

const LIMIT = { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } } as const;

let counter = 0;
async function run(entries: unknown[], outcome: TurnEvent["outcome"], agent: Partial<TurnEvent["agent"]> = {}) {
  const path = join(dir, `job-${counter++}.json`);
  const created: Array<{ prompt: string; metadata?: Record<string, unknown>; idempotencyKey?: string }> = [];
  const metadata: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
  const api: EngineApi = {
    agents: {
      ref: (agentId) => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        setMetadata: async (patch) => {
          metadata.push({ agentId, patch });
        },
        timeline: { refetch: async () => ({ entries }) },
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
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", cwd: "/repo/packages/api", metadata: {}, ...agent },
    turnId: "turn-1",
    outcome,
  });
  return { created, jobs: await readJobs(path), metadata };
}

test("the brief carries the user's request from Paseo's real timeline shape", async () => {
  const { created } = await run([entry({ type: "user_message", text: "Refactor the auth module." })], LIMIT);
  assert.equal(created.length, 1);
  assert.match(created[0].prompt, /Refactor the auth module\./);
});

test("a limit reported only as an error item in the turn is detected", async () => {
  const { created } = await run([entry({ type: "error", message: "You've hit your usage limit. Try again in 3 hours." })], { kind: "completed" });
  assert.equal(created.length, 1);
});

test("a limit error code with an empty message still schedules the stop", async () => {
  const { created } = await run([], { kind: "failed", error: { message: "", code: "usage_limit_reached" } });
  assert.equal(created.length, 1);
});

test("a transient 429 waits briefly on the same agent instead of switching", async () => {
  const before = Date.now();
  const { created, jobs } = await run([], { kind: "failed", error: { message: "429 Too Many Requests", code: "rate_limit_error" } });
  assert.equal(created.length, 0, "no new agent for a rate-limit blip");
  assert.equal(jobs[0]?.kind, "resume");
  const wait = Date.parse(jobs[0].dueAt) - before;
  assert.ok(wait < 4 * 60_000, `waited ${wait}ms`);
});

test("the plugin's own continue prompt is never quoted as the user's request", async () => {
  const { created } = await run(
    [
      entry({ type: "user_message", text: "Refactor the auth module." }, "turn-0"),
      entry({ type: "user_message", text: DEFAULT_PROMPT }),
    ],
    LIMIT,
  );
  assert.match(created[0].prompt, /Refactor the auth module\./);
  assert.doesNotMatch(created[0].prompt, /Continue the unfinished work/);
});

test("the plugin's return brief is never quoted as the user's request", async () => {
  const { created } = await run(
    [
      entry({ type: "user_message", text: "Refactor the auth module." }, "turn-0"),
      entry({
        type: "user_message",
        text: "Your account has quota again. While it was out, another agent (codex) continued this task in the same working directory.",
      }),
    ],
    LIMIT,
  );
  assert.match(created[0].prompt, /Refactor the auth module\./);
  assert.doesNotMatch(created[0].prompt, /Your account has quota again/);
});

test("a second hop passes on the requests the first brief carried", async () => {
  const brief = "You are continuing work started by another agent (Task) on claude, which stopped...";
  const { created } = await run([entry({ type: "user_message", text: brief })], LIMIT, {
    provider: "codex",
    metadata: { "quota-relay.hop": 1, "quota-relay.from": "claude", [REQUESTS_KEY]: ["Refactor the auth module."] },
  });
  assert.equal(created.length, 0, "claude is where the task came from, and nothing says it has quota again");
  const second = await run([entry({ type: "user_message", text: brief })], LIMIT, {
    metadata: { "quota-relay.hop": 1, [REQUESTS_KEY]: ["Refactor the auth module."] },
  });
  assert.match(second.created[0].prompt, /Refactor the auth module\./);
  assert.doesNotMatch(second.created[0].prompt, /You are continuing work started by another agent \(Task\) on claude, which stopped\.\.\./);
});

test("the brief names the working directory and the files edited, relative to it", async () => {
  const { created } = await run(
    [
      entry({ type: "user_message", text: "Fix the parser." }),
      entry({ type: "tool_call", detail: { type: "edit", filePath: "/repo/packages/api/src/parser.ts" } }),
      entry({ type: "tool_call", detail: { type: "read", filePath: "/repo/packages/api/README.md" } }),
    ],
    LIMIT,
  );
  assert.match(created[0].prompt, /working in \/repo\/packages\/api/);
  assert.match(created[0].prompt, /- src\/parser\.ts/);
  assert.doesNotMatch(created[0].prompt, /README/, "files only read are not listed");
});

test("automatic task hand-backs are not copied into the brief as user requests", async () => {
  const { created } = await run(
    [
      entry({ type: "user_message", text: "Fix the failing parser tests." }),
      entry({ type: "user_message", text: "<task-notification>\nA subagent finished.\n</task-notification>" }),
      entry({ type: "user_message", text: "<agent-message>helper result</agent-message>" }),
      entry({ type: "user_message", text: "Another Claude session sent a message: hello" }),
    ],
    LIMIT,
  );
  assert.equal(created.length, 1);
  assert.match(created[0].prompt, /Fix the failing parser tests\./);
  assert.doesNotMatch(created[0].prompt, /task-notification|agent-message|Another Claude session/);
});

test("a handoff carries an idempotency key for the stop", async () => {
  const { created } = await run([], LIMIT);
  assert.equal(created[0].idempotencyKey, "quota-relay:agent-1:turn-1");
});

test("a background helper is left alone", async () => {
  const { created, jobs } = await run([], LIMIT, { background: true });
  assert.equal(created.length, 0);
  assert.deepEqual(jobs, []);
});

test("a sub-agent is resumed in place, never replaced", async () => {
  const { created, jobs } = await run([], LIMIT, { parentAgentId: "agent-parent" });
  assert.equal(created.length, 0);
  assert.equal(jobs[0]?.kind, "resume");
});

test("subscription limits are told apart from rate-limit blips", () => {
  assert.equal(isSubscriptionLimit("429 Too Many Requests", "rate_limit_error"), false);
  assert.equal(isSubscriptionLimit("Rate limit reached for requests"), false);
  assert.equal(isSubscriptionLimit("You've hit your usage limit."), true);
  assert.equal(isSubscriptionLimit("5-hour limit reached"), true);
  assert.equal(isSubscriptionLimit("anything", "usage_limit_reached"), true);
  assert.equal(isSubscriptionLimit("Too many requests", undefined, new Date()), true, "a stated reset is a window");
});

test("chain entries are checked against the daemon's providers", () => {
  const result = checkChain(parseChain("claude, codx, codex/gpt, deepseek"), [
    { provider: "claude", available: true },
    { provider: "codex", available: true },
    { provider: "deepseek", available: false },
  ]);
  assert.deepEqual(result, { unknown: ["codx"], unavailable: ["deepseek"] });
});


test("every RPC name is valid for Paseo (lowercase, digits, dot, dash, underscore)", () => {
  // Paseo's SDK rejects a contract whose name contains an uppercase letter at load time, which
  // takes the whole plugin down. This is cheaper than discovering it from a failed load.
  for (const contract of [listRpc, cancelRpc, resumeNowRpc, returnNowRpc, handoffNowRpc, clearAccountRpc, checkChainRpc, providerCatalogRpc, updatesSubscription]) {
    assert.match(contract.name, /^[a-z][a-z0-9._-]*$/, contract.name);
  }
});

const nowIso = () => new Date().toISOString();

const handoffRow = (over: Partial<Job> = {}): Job => ({
  agentId: "agent-1",
  provider: "claude",
  title: "Task",
  kind: "handoff",
  handoffAgentId: "agent-new",
  dueAt: nowIso(),
  baseline: null,
  attempts: 1,
  status: "sent",
  sentAt: nowIso(),
  returnedAt: null,
  ...over,
});

const resumeRow = (over: Partial<Job> = {}): Job => ({
  agentId: "agent-1",
  provider: "claude",
  title: "Task",
  kind: "resume",
  handoffAgentId: null,
  dueAt: new Date(Date.now() - 60_000).toISOString(),
  baseline: null,
  attempts: 0,
  status: "pending",
  sentAt: null,
  returnedAt: null,
  ...over,
});

const idleApi = (sent: string[] = [], created?: string[]): EngineApi => ({
  agents: {
    ref: () => ({
      refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
      send: async (text: string) => {
        sent.push(text);
      },
      timeline: { refetch: async () => ({ entries: [] }) },
    }),
  },
  workspaces: created
    ? {
        ref: () => ({
          agents: {
            create: async (options) => {
              created.push(options.config.provider);
              return { id: "agent-other" };
            },
          },
        }),
      }
    : undefined,
});

test("an agent that already handed off is never resumed or replaced again", async () => {
  const path = join(dir, "twice.json");
  await writeJobs([handoffRow()], path);
  const sent: string[] = [];
  const created: string[] = [];
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });

  await engine.onTurnAfter(idleApi(sent, created), {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-9",
    outcome: LIMIT,
  });

  assert.equal(created.length, 0, "no second replacement");
  assert.equal(sent.length, 0, "the source is not continued either");
  const stored = await readJobs(path);
  assert.equal(stored.length, 1, "the handoff record stays the only row");
  assert.equal(stored[0].kind, "handoff");
  assert.equal(stored[0].handoffAgentId, "agent-new");
  assert.equal(stored[0].status, "sent");
});

test("a later inferred limit after a handoff leaves the handoff record alone", async () => {
  const path = join(dir, "inferred-after-handoff.json");
  await writeJobs([handoffRow()], path);
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: {
          refetch: async () => ({
            entries: [entry({ type: "assistant_message", text: "You've hit your usage limit. Try again in 3 hours." })],
          }),
        },
      }),
    },
  };

  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-10",
    outcome: { kind: "completed" },
  });

  const stored = await readJobs(path);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, "handoff");
  assert.equal(stored[0].handoffAgentId, "agent-new");
});

test("a handoff writes a durable marker on the source", async () => {
  const { created, metadata } = await run([], LIMIT);
  assert.equal(created.length, 1);
  assert.deepEqual(metadata, [{ agentId: "agent-1", patch: { [HANDED_OFF_KEY]: "agent-new" } }]);
});

test("a source marked as handed off stays ignored after its record is dismissed", async () => {
  const { created, jobs, metadata } = await run([], LIMIT, { metadata: { [HANDED_OFF_KEY]: "agent-old" } });
  assert.equal(created.length, 0);
  assert.equal(jobs.length, 0);
  assert.equal(metadata.length, 0);
});

test("resume now refuses to message a source that already handed off", async () => {
  const path = join(dir, "manual-after-handoff.json");
  await writeJobs([handoffRow(), resumeRow()], path);
  const sent: string[] = [];
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });

  const result = await engine.resumeNow(idleApi(sent), "agent-1");

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /handed off/i);
  assert.equal(sent.length, 0);
  const stored = await readJobs(path);
  assert.equal(stored.length, 1, "the stale resume row is dropped");
  assert.equal(stored[0].kind, "handoff");
});

test("a tick never resumes a source whose task already moved", async () => {
  const path = join(dir, "tick-after-handoff.json");
  await writeJobs([handoffRow(), resumeRow()], path);
  const sent: string[] = [];
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });

  await engine.tick(idleApi(sent));

  assert.equal(sent.length, 0);
  const stored = await readJobs(path);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, "handoff");
});

test("overlapping turn events start only one replacement", async () => {
  const path = join(dir, "overlap.json");
  let creates = 0;
  let entered!: () => void;
  const atCreate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            creates += 1;
            entered();
            await gate;
            return { id: "agent-new" };
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  const event = (turnId: string): TurnEvent => ({
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId,
    outcome: LIMIT,
  });

  const first = engine.onTurnAfter(api, event("turn-1"));
  await atCreate;
  const second = engine.onTurnAfter(api, event("turn-2"));
  // Give the second event time to reach the in-flight guard.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(creates, 1, "the second event must not start another agent");
  release();
  await Promise.all([first, second]);

  const stored = await readJobs(path);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, "handoff");
});

test("a handoff record hides a stale resume row from the waiting list", () => {
  const base = {
    provider: "claude",
    title: "Task",
    projectName: null,
    handoffAgentId: null,
    dueAt: nowIso(),
    attempts: 0,
    returnedAt: null,
  };
  const jobs: JobView[] = [
    { ...base, agentId: "a", kind: "handoff", handoffAgentId: "agent-new", status: "sent" },
    { ...base, agentId: "a", kind: "resume", status: "pending" },
    { ...base, agentId: "b", kind: "resume", status: "pending" },
  ];
  assert.deepEqual(
    waitingJobs(jobs).map((job) => job.agentId),
    ["b"],
  );
});

test("without a stated reset, another account's cooldown does not time this resume", async () => {
  const path = join(dir, "other-reset.json");
  const { writeAccounts } = await import("../server/accounts-store");
  await writeAccounts({ codex: { resetAt: new Date(Date.now() + 4 * 3_600_000).toISOString(), updatedAt: new Date().toISOString() } }, `${path}.a`);
  const api: EngineApi = {
    agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }), send: async () => {}, timeline: { refetch: async () => ({ entries: [] }) } }) },
  };
  const engine = createEngine(async () => ({ ...settings, autoSwitch: false }), { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  const before = Date.now();
  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-1",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit." } },
  });
  const wait = Date.parse((await readJobs(path))[0].dueAt) - before;
  assert.ok(wait < 20 * 60_000, `waited ${Math.round(wait / 60_000)} minutes, expected the 15-minute fallback`);
});

test("the handoff record is written before the replacement is created", async () => {
  const path = join(dir, "intent.json");
  let entered!: () => void;
  const atCreate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        setMetadata: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            entered();
            await gate;
            return { id: "agent-new" };
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  const running = engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-intent",
    outcome: LIMIT,
  });

  await atCreate;
  const [pending] = await readJobs(path);
  assert.equal(pending.kind, "handoff");
  assert.equal(pending.status, "pending");
  assert.equal(pending.handoffAgentId, null);

  release();
  await running;
  const [stored] = await readJobs(path);
  assert.equal(stored.status, "sent");
  assert.equal(stored.handoffAgentId, "agent-new");
});

test("a failed replacement creation clears the intent and schedules a resume", async () => {
  const path = join(dir, "intent-failed.json");
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        setMetadata: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            throw new Error("no provider");
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });

  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-failed",
    outcome: LIMIT,
  });

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  assert.equal(stored.status, "pending");
});

test("a later limit during an in-flight handoff starts nothing else", async () => {
  const path = join(dir, "intent-guard.json");
  await writeJobs([handoffRow({ status: "pending", handoffAgentId: null, sentAt: null, attempts: 0 })], path);
  let created = 0;
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            created += 1;
            return { id: "agent-other" };
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });

  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-later",
    outcome: LIMIT,
  });

  assert.equal(created, 0);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.equal(stored.status, "pending");
});

test("dismissing an in-flight handoff does not leave a durable marker with no record", async () => {
  const path = join(dir, "dismiss-in-flight.json");
  let entered!: () => void;
  const atCreate = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const metadata: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
  const api: EngineApi = {
    agents: {
      ref: (agentId) => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        setMetadata: async (patch) => {
          metadata.push({ agentId, patch });
        },
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            entered();
            await gate;
            return { id: "agent-new" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => ({ ...settings, fallbackChain: "codex/gpt-6-astra" }),
    { jobs: path, accounts: `${path}.a`, history: `${path}.h` },
  );
  const running = engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-in-flight",
    outcome: LIMIT,
  });

  await atCreate;
  assert.equal(await engine.cancel("agent-1", "handoff"), true);
  release();
  await running;

  assert.deepEqual(await readJobs(path), []);
  assert.deepEqual(metadata, []);
});

test("an archived replacement unlocks the original session for future stops", async () => {
  const path = join(dir, "archived-replacement-unlocks.json");
  const created: string[] = [];
  const metadata: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
  let archivedAt: string | null = null;
  const api: EngineApi = {
    agents: {
      ref: (agentId) => ({
        refresh: async () =>
          agentId === "agent-old"
            ? { agent: { status: "idle", lastUserMessageAt: null, archivedAt } }
            : { agent: { status: "idle", lastUserMessageAt: null } },
        send: async () => {},
        setMetadata: async (patch) => {
          metadata.push({ agentId, patch });
        },
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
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
  };
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  const event: TurnEvent = {
    agent: {
      id: "agent-1",
      provider: "claude",
      title: "Task",
      workspaceId: "wks",
      metadata: { [HANDED_OFF_KEY]: "agent-old" },
    },
    turnId: "turn-after",
    outcome: LIMIT,
  };

  // Still active: source stays blocked.
  await engine.onTurnAfter(api, event);
  assert.equal(created.length, 0);
  assert.deepEqual(metadata, []);

  // Once the replacement is explicitly archived, the marker clears and the stop is relayed.
  archivedAt = new Date().toISOString();
  await engine.onTurnAfter(api, event);
  assert.deepEqual(created, ["codex"]);
  assert.deepEqual(metadata[0], { agentId: "agent-1", patch: { [HANDED_OFF_KEY]: null } });
  assert.deepEqual(metadata[1], { agentId: "agent-1", patch: { [HANDED_OFF_KEY]: "agent-new" } });
});

test("handoff falls through to the next eligible target when creating the first fails", async () => {
  const path = join(dir, "handoff-fallthrough.json");
  const attempts: Array<{ provider: string; idempotencyKey?: string }> = [];
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Keep going" })] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            attempts.push({ provider: opts.config.provider, idempotencyKey: opts.idempotencyKey });
            if (opts.config.provider === "codex/gpt-5") throw new Error("provider failed");
            return { id: "agent-backup" };
          },
        },
      }),
    },
  };
  const engine = createEngine(
    async () => ({ ...settings, fallbackChain: "codex/gpt-5, copilot/auto" }),
    { jobs: path, accounts: `${path}.a`, history: `${path}.h` },
  );

  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-ft",
    outcome: LIMIT,
  });

  assert.deepEqual(attempts, [
    { provider: "codex/gpt-5", idempotencyKey: "quota-relay:agent-1:turn-ft" },
    { provider: "copilot/auto", idempotencyKey: "quota-relay:agent-1:turn-ft:copilot/auto" },
  ]);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.equal(stored.handoffAgentId, "agent-backup");
  assert.equal(stored.handoffTarget, "copilot/auto");
});

test("handoffNow works manually with explicit target, auto-discovery, and guards", async () => {
  const path = join(dir, "handoff-now.json");
  const created: Array<{ provider: string; prompt: string }> = [];
  let status = "idle";
  let parentAgentId: string | null = null;
  const api: EngineApi = {
    agents: {
      list: async () => ({
        entries: [{ agent: { id: "agent-1", title: "Task", workspaceId: "wks-live" }, project: { projectName: "own" } }],
      }),
      ref: () => ({
        refresh: async () => ({
          agent: {
            provider: "claude",
            title: "Task",
            workspaceId: "wks-1",
            status,
            parentAgentId,
            metadata: {},
          },
        }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "user_message", text: "Migrate auth" })] }) },
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "claude", status: "ready", enabled: true, models: [{ id: "claude-opus-5-6", isDefault: true }] },
          { provider: "codex", status: "ready", enabled: true, models: [{ id: "gpt-6", isDefault: true }] },
        ],
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            created.push({ provider: opts.config.provider, prompt: opts.prompt });
            return { id: "agent-manual-new" };
          },
        },
      }),
    },
  };
  const offSettings: Settings = { ...settings, autoSwitch: false, fallbackChain: "" };
  const engine = createEngine(async () => offSettings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });

  // Guards: running and sub-agent.
  status = "running";
  assert.equal((await engine.handoffNow(api, "agent-1")).ok, false);
  status = "idle";
  parentAgentId = "parent-1";
  assert.equal((await engine.handoffNow(api, "agent-1")).ok, false);
  parentAgentId = null;

  // Auto-discovery with autoSwitch off and empty fallbackChain.
  const auto = await engine.handoffNow(api, "agent-1");
  assert.deepEqual(auto, { ok: true, handoffAgentId: "agent-manual-new", target: "codex/gpt-6", error: null });
  assert.equal(created[0].provider, "codex/gpt-6");
  assert.match(created[0].prompt, /which the user handed off to this account\./);
  assert.match(created[0].prompt, /Migrate auth/);

  // Explicit target works on a separate agent even when autoSwitch is off.
  const explicitPath = join(dir, "handoff-now-explicit.json");
  const explicitEngine = createEngine(async () => offSettings, {
    jobs: explicitPath,
    accounts: `${explicitPath}.a`,
    history: `${explicitPath}.h`,
  });
  const explicit = await explicitEngine.handoffNow(api, "agent-1", "antigravity/gemini-4-neon");
  assert.deepEqual(explicit, {
    ok: true,
    handoffAgentId: "agent-manual-new",
    target: "antigravity/gemini-4-neon",
    error: null,
  });
  const listed = await explicitEngine.list(api);
  assert.equal(listed.jobs[0].workspaceId, "wks-live");
});

test("automatic limit with autoSwitch on and empty fallbackChain does not auto-discover providers", async () => {
  const path = join(dir, "no-auto-discover.json");
  let created = 0;
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "claude", status: "ready", enabled: true, models: [{ id: "claude-opus-5-6", isDefault: true }] },
          { provider: "codex", status: "ready", enabled: true, models: [{ id: "gpt-6", isDefault: true }] },
        ],
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            created += 1;
            return { id: "should-not-exist" };
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => ({ ...settings, autoSwitch: true, fallbackChain: "" }), {
    jobs: path,
    accounts: `${path}.a`,
    history: `${path}.h`,
  });
  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-no-discover",
    outcome: LIMIT,
  });
  assert.equal(created, 0);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
});

test("failed handoff restores prior sent attempts and pending resume rows", async () => {
  const path = join(dir, "restore-prior.json");
  await writeJobs(
    [
      resumeRow({
        status: "sent",
        sentAt: new Date(Date.now() - 60_000).toISOString(),
        attempts: 3,
      }),
    ],
    path,
  );
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => {
            throw new Error("create failed");
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-restore",
    outcome: LIMIT,
  });
  // Because attempts === 3 was restored, scheduleResume gives up instead of looping forever.
  assert.deepEqual(await readJobs(path), []);

  // Failed manual handoff also preserves an existing pending resume row.
  const manualPath = join(dir, "restore-manual.json");
  const pending = resumeRow({ agentId: "agent-m", dueAt: new Date(Date.now() + 3_600_000).toISOString(), attempts: 1 });
  await writeJobs([pending], manualPath);
  const manualEngine = createEngine(async () => settings, {
    jobs: manualPath,
    accounts: `${manualPath}.a`,
    history: `${manualPath}.h`,
  });
  const res = await manualEngine.handoffNow(api, "agent-m", "codex/gpt-6");
  assert.equal(res.ok, false);
  const [kept] = await readJobs(manualPath);
  assert.equal(kept.kind, "resume");
  assert.equal(kept.attempts, 1);
});

test("manual handoff without cooling sets handoffReason manual and disables auto-return; rejects label sub-agents", async () => {
  const path = join(dir, "manual-no-return.json");
  let labels: Record<string, string> = { "paseo.parent-agent-id": "parent-9" };
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: { provider: "claude", title: "Task", workspaceId: "wks-1", status: "idle", labels, metadata: {} },
        }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async () => ({ id: "rep-manual" }),
        },
      }),
    },
  };
  const engine = createEngine(async () => ({ ...settings, reclaimAfterReset: true }), {
    jobs: path,
    accounts: `${path}.a`,
    history: `${path}.h`,
  });
  const sub = await engine.handoffNow(api, "agent-sub", "codex/gpt-6");
  assert.equal(sub.ok, false);
  assert.match(sub.error ?? "", /Sub-agents/);

  labels = {};
  const ok = await engine.handoffNow(api, "agent-1", "codex/gpt-6");
  assert.equal(ok.ok, true);
  const [stored] = await readJobs(path);
  assert.equal(stored.handoffReason, "manual");
  assert.equal(stored.returnRetryAt, null);
  assert.ok(stored.returnStoppedAt);
});

test("handoff and return briefs never leak [System Error] echoes as lastAssistant", async () => {
  const path = join(dir, "no-system-error-leak.json");
  const prompts: string[] = [];
  const api: EngineApi = {
    agents: {
      ref: (id) => ({
        refresh: async () => ({
          agent: { provider: id === "agent-1" ? "claude" : "codex", title: "Task", workspaceId: "wks", status: "idle", metadata: {} },
        }),
        send: async (text) => void prompts.push(text),
        timeline: {
          refetch: async () => ({
            entries: [
              entry({ type: "assistant_message", text: "Completed step 1 cleanly." }),
              entry({ type: "assistant_message", text: "[System Error] secret trace detail" }),
            ],
          }),
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            prompts.push(opts.prompt);
            return { id: "agent-new" };
          },
        },
      }),
    },
  };
  const engine = createEngine(async () => ({ ...settings, handoffIncludeLastMessage: true }), {
    jobs: path,
    accounts: `${path}.a`,
    history: `${path}.h`,
  });
  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-1",
    outcome: LIMIT,
  });
  assert.match(prompts[0], /Completed step 1 cleanly\./);
  assert.doesNotMatch(prompts[0], /\[System Error\]/);

  await engine.clearAccount("claude");
  const returned = await engine.returnNow(api, "agent-1");
  assert.equal(returned.ok, true);
  assert.match(prompts[1], /Completed step 1 cleanly\./);
  assert.doesNotMatch(prompts[1], /\[System Error\]/);
});

test("pending confirm rows clear on a clean completed turn and expire after 24h in pruneJobs", async () => {
  const path = join(dir, "confirm-clear.json");
  await writeJobs(
    [
      resumeRow({
        kind: "confirm",
        dueAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    ],
    path,
  );
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [entry({ type: "assistant_message", text: "All tests pass." })] }) },
      }),
    },
  };
  const engine = createEngine(async () => settings, { jobs: path, accounts: `${path}.a`, history: `${path}.h` });
  await engine.onTurnAfter(api, {
    agent: { id: "agent-1", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-1",
    outcome: { kind: "completed" },
  });
  assert.deepEqual(await readJobs(path), []);

  const now = new Date("2027-01-03T00:00:00.000Z");
  const oldConfirm = resumeRow({ kind: "confirm", dueAt: new Date(now.getTime() - SENT_RETENTION_MS - 1_000).toISOString() });
  const freshConfirm = resumeRow({ agentId: "agent-2", kind: "confirm", dueAt: new Date(now.getTime() - 60_000).toISOString() });
  assert.deepEqual(
    pruneJobs([oldConfirm, freshConfirm], now).map((job) => job.agentId),
    ["agent-2"],
  );
});
