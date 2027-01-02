import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createEngine,
  HANDED_OFF_KEY,
  type EngineApi,
  type Settings,
  type TurnEvent,
} from "../server/engine";
import { readAccounts, writeAccounts } from "../server/accounts-store";
import { readHistory } from "../server/history";
import { readJobs, writeJobs, type Job } from "../server/jobs";

const dir = mkdtempSync(join(tmpdir(), "quota-relay-reclaim-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const settings = (over: Partial<Settings> = {}): Settings => ({
  enabled: true,
  autoSwitch: true,
  fallbackChain: "claude, codex",
  rebalance: false,
  maxHops: 1,
  handoffNote: null,
  handoffIncludeLastMessage: false,
  handoffReadConversation: false,
  reclaimAfterReset: true,
  resumeAfterDisconnect: false,
  ...over,
});

const entry = (item: Record<string, unknown>, turnId = "turn-1") => ({
  provider: "claude",
  turnId,
  item,
  timestamp: "",
  seqStart: 0,
  seqEnd: 0,
});

interface AgentState {
  provider?: string;
  title?: string | null;
  status?: string;
  archivedAt?: string | null;
  lastUserMessageAt?: string | null;
  cwd?: string | null;
  metadata?: Record<string, unknown> | null;
  entries?: unknown[];
}

/** A fake daemon whose agents have per-id state, plus the actions the engine takes. */
function fakeApi(states: Record<string, AgentState>) {
  const sent: Array<{ agentId: string; text: string }> = [];
  const archived: string[] = [];
  const metadata: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
  const api: EngineApi = {
    agents: {
      ref: (agentId) => ({
        refresh: async () => {
          const state = states[agentId];
          if (!state) return null;
          return {
            agent: {
              provider: state.provider ?? "claude",
              title: state.title ?? null,
              status: state.status ?? "idle",
              archivedAt: state.archivedAt ?? null,
              lastUserMessageAt: state.lastUserMessageAt ?? null,
              cwd: state.cwd ?? null,
              metadata: state.metadata ?? null,
            },
          };
        },
        send: async (text) => {
          sent.push({ agentId, text });
        },
        setMetadata: async (patch) => {
          metadata.push({ agentId, patch });
        },
        archive: async () => {
          archived.push(agentId);
          const state = states[agentId];
          if (state) state.archivedAt = new Date().toISOString();
        },
        timeline: { refetch: async () => ({ entries: states[agentId]?.entries ?? [] }) },
      }),
    },
  };
  return { api, sent, archived, metadata };
}

const handoffJob = (over: Partial<Job> = {}): Job => ({
  agentId: "agent-a",
  provider: "claude",
  title: "Task",
  kind: "handoff",
  handoffAgentId: "agent-b",
  dueAt: new Date(Date.now() - 3_600_000).toISOString(),
  baseline: null,
  attempts: 1,
  status: "sent",
  sentAt: new Date(Date.now() - 3_600_000).toISOString(),
  returnedAt: null,
  ...over,
});

const resumeJob = (over: Partial<Job> = {}): Job =>
  handoffJob({
    kind: "resume",
    handoffAgentId: null,
    status: "pending",
    attempts: 0,
    sentAt: null,
    dueAt: new Date(Date.now() - 60_000).toISOString(),
    ...over,
  });

const engineAt = (path: string, value = settings()) =>
  createEngine(async () => value, {
    jobs: path,
    accounts: `${path}.accounts`,
    history: `${path}.history`,
  });

const reviewEvent = (outcome: TurnEvent["outcome"], metadata: Record<string, unknown> = { [HANDED_OFF_KEY]: "agent-b" }): TurnEvent => ({
  agent: { id: "agent-a", provider: "claude", title: "Task", workspaceId: "wks", metadata },
  turnId: "turn-review",
  outcome,
});

test("a handoff returns to the source after its reset and briefs it on the replacement's work", async () => {
  const path = join(dir, "return.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs([handoffJob({ sentAt })], path);
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      title: "Task",
      status: "idle",
      lastUserMessageAt: new Date(Date.now() - 7_200_000).toISOString(),
    },
    "agent-b": {
      provider: "copilot/auto",
      title: "Task → copilot",
      status: "idle",
      cwd: "/repo",
      entries: [
        entry({ type: "user_message", text: "Fix the tests." }),
        entry({ type: "tool_call", detail: { type: "edit", filePath: "/repo/src/parser.ts" } }),
        entry({ type: "assistant_message", text: "I fixed the parser." }),
      ],
    },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentId, "agent-a");
  assert.match(sent[0].text, /copilot\/auto/);
  assert.match(sent[0].text, /src\/parser\.ts/);
  assert.match(sent[0].text, /do not redo/i);
  assert.doesNotMatch(sent[0].text, /I fixed the parser/, "the last message is opt-in");
  const [stored] = await readJobs(path);
  assert.ok(stored.returnedAt);
  assert.ok((await readHistory(`${path}.history`)).some((row) => row.outcome === "returned"));
});

test("the return brief includes the replacement's last message when opted in", async () => {
  const path = join(dir, "return-last.json");
  await writeJobs([handoffJob()], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": {
      provider: "copilot/auto",
      status: "idle",
      entries: [entry({ type: "assistant_message", text: "I fixed the parser." })],
    },
  });
  const engine = engineAt(path, settings({ handoffIncludeLastMessage: true }));

  await engine.tick(api);

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /I fixed the parser/);
});

test("a handoff waits while the original account is still cooling", async () => {
  const path = join(dir, "cooling.json");
  await writeJobs([handoffJob()], path);
  await writeAccounts(
    { claude: { resetAt: new Date(Date.now() + 3_600_000).toISOString(), updatedAt: new Date().toISOString() } },
    `${path}.accounts`,
  );
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path))[0].returnedAt, null);
});

test("a handoff waits while the replacement is still working", async () => {
  const path = join(dir, "replacement-running.json");
  await writeJobs([handoffJob()], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "running" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path))[0].returnedAt, null);
});

test("a handoff is not returned when the setting is off", async () => {
  const path = join(dir, "setting-off.json");
  await writeJobs([handoffJob()], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path))[0].returnedAt, null);
});

test("a completed review archives the replacement chain and clears the handoff", async () => {
  const path = join(dir, "reclaim.json");
  await writeJobs(
    [
      handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() }),
      handoffJob({ agentId: "agent-b", provider: "copilot/auto", handoffAgentId: "agent-c" }),
    ],
    path,
  );
  const { api, archived, metadata } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
    "agent-c": { provider: "codex", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(api, reviewEvent({ kind: "completed" }));

  assert.deepEqual(archived.sort(), ["agent-b", "agent-c"]);
  assert.deepEqual(await readJobs(path), []);
  assert.ok(metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === null));
  assert.ok((await readHistory(`${path}.history`)).some((row) => row.outcome === "reclaimed"));
});

test("a host without metadata support can still finish reclaim", async () => {
  const path = join(dir, "reclaim-no-metadata.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() })], path);
  const base = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const api: EngineApi = {
    agents: {
      ...base.api.agents,
      ref: (id) => ({
        ...base.api.agents.ref(id),
        setMetadata: async () => {
          throw new Error("Update the host to use metadata.");
        },
      }),
    },
  };
  const engine = engineAt(path);

  await engine.onTurnAfter(api, reviewEvent({ kind: "completed" }));

  assert.deepEqual(base.archived, ["agent-b"]);
  assert.deepEqual(await readJobs(path), []);
  assert.ok((await readHistory(`${path}.history`)).some((row) => row.outcome === "reclaimed"));
});

test("a running replacement defers the archive instead of being interrupted", async () => {
  const path = join(dir, "reclaim-running.json");
  await writeJobs(
    [
      handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() }),
      handoffJob({ agentId: "agent-b", provider: "copilot/auto", handoffAgentId: "agent-c" }),
    ],
    path,
  );
  const { api, archived } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
    "agent-c": { provider: "codex", status: "running" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(api, reviewEvent({ kind: "completed" }));

  assert.equal(archived.length, 0);
  const deferred = await readJobs(path);
  assert.equal(deferred.length, 2);
  assert.ok(deferred[0].reviewedAt, "the completed review is remembered for a retry");
  assert.ok(!(await readHistory(`${path}.history`)).some((row) => row.outcome === "reclaimed"));
});

test("a deferred archive is retried on a later tick once the replacement is idle", async () => {
  const path = join(dir, "reclaim-deferred.json");
  await writeJobs(
    [
      handoffJob({
        returnedAt: new Date(Date.now() - 600_000).toISOString(),
        reviewedAt: new Date(Date.now() - 120_000).toISOString(),
      }),
      handoffJob({ agentId: "agent-b", provider: "copilot/auto", handoffAgentId: "agent-c" }),
    ],
    path,
  );
  const { api, archived } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
    "agent-c": { provider: "codex", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.deepEqual(archived.sort(), ["agent-b", "agent-c"]);
  assert.deepEqual(await readJobs(path), []);
  assert.ok((await readHistory(`${path}.history`)).some((row) => row.outcome === "reclaimed"));
});

test("a limit on the review turn keeps the replacement and records the new reset", async () => {
  const path = join(dir, "review-limit.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() })], path);
  const { api, archived, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(
    api,
    reviewEvent({ kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } }),
  );

  assert.equal(archived.length, 0);
  assert.equal(sent.length, 0);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.ok(stored.returnedAt);
  assert.ok((await readAccounts(`${path}.accounts`)).claude);
});

test("a failed review turn can be returned again, manually or after a retry delay", async () => {
  const path = join(dir, "review-retry.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() })], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(api, reviewEvent({ kind: "failed", error: { message: "provider crashed" } }));

  const [failed] = await readJobs(path);
  assert.ok(failed.returnedAt, "the first return stays recorded");
  assert.ok(failed.returnRetryAt, "a retry is scheduled");
  assert.equal(sent.length, 0);

  // A manual Return ignores the retry delay.
  const result = await engine.returnNow(api, "agent-a");
  assert.equal(result.ok, true);
  assert.equal(sent.length, 1);
  const [retried] = await readJobs(path);
  assert.equal(retried.returnRetryAt, null);
});

test("an automatic return retries after a failed review once the retry delay passes", async () => {
  const path = join(dir, "review-retry-auto.json");
  await writeJobs(
    [
      handoffJob({
        returnedAt: new Date(Date.now() - 1_200_000).toISOString(),
        returnRetryAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ],
    path,
  );
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      lastUserMessageAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      entries: [
        entry({
          type: "user_message",
          text: "Your account has quota again. While it was out, another agent (copilot/auto) continued this task in the same working directory.",
        }),
      ],
    },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 1);
  assert.equal((await readJobs(path))[0].returnRetryAt, null);
});

test("a background hand-back after a real user reply does not override the new task", async () => {
  const path = join(dir, "return-user-then-handback.json");
  const sentAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await writeJobs([handoffJob({ sentAt })], path);
  const timed = (text: string, at: number) => ({
    provider: "claude",
    turnId: "turn-1",
    timestamp: new Date(at).toISOString(),
    item: { type: "user_message", text },
  });
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      lastUserMessageAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      entries: [
        timed("Work on the other paper instead.", Date.now() - 90 * 60_000),
        timed("<task-notification>\nA subagent finished.\n</task-notification>", Date.now() - 30 * 60_000),
      ],
    },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path))[0].returnedAt, null);
});

test("return now sends the source back before the reset and refuses a second review", async () => {
  const path = join(dir, "return-now.json");
  await writeJobs([handoffJob()], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  const first = await engine.returnNow(api, "agent-a");
  assert.equal(first.ok, true);
  assert.equal(sent.length, 1);
  assert.ok((await readJobs(path))[0].returnedAt);

  const second = await engine.returnNow(api, "agent-a");
  assert.equal(second.ok, false);
  assert.match(second.error ?? "", /already reviewing/);
});

test("return now refuses while the original account is still out of quota", async () => {
  const path = join(dir, "return-cooling.json");
  await writeJobs([handoffJob()], path);
  await writeAccounts(
    { claude: { resetAt: new Date(Date.now() + 3_600_000).toISOString(), updatedAt: new Date().toISOString() } },
    `${path}.accounts`,
  );
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  const result = await engine.returnNow(api, "agent-a");

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /out of quota/);
  assert.equal(sent.length, 0);
});

test("a manual return may proceed after the user wrote to the source; the automatic one waits", async () => {
  const path = join(dir, "return-after-user.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs([handoffJob({ sentAt })], path);
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      lastUserMessageAt: new Date(Date.now() - 1_800_000).toISOString(),
    },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);
  assert.equal(sent.length, 0, "automatic return leaves a source the user already used alone");
  assert.equal((await readJobs(path))[0].returnedAt, null);

  const result = await engine.returnNow(api, "agent-a");
  assert.equal(result.ok, true);
  assert.equal(sent.length, 1);
  assert.ok((await readJobs(path))[0].returnedAt);
});

test("an automatic task hand-back after the handoff does not block the automatic return", async () => {
  const path = join(dir, "return-handback.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs([handoffJob({ sentAt })], path);
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      lastUserMessageAt: new Date(Date.now() - 1_800_000).toISOString(),
      entries: [
        entry({
          type: "user_message",
          text: "<task-notification>\n<task-id>a70c5ac6</task-id>\nA subagent finished.\n</task-notification>",
        }),
      ],
    },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 1);
  assert.ok((await readJobs(path))[0].returnedAt);
});

test("a message the user typed after the handoff blocks the automatic return", async () => {
  const path = join(dir, "return-user-message.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs([handoffJob({ sentAt })], path);
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      lastUserMessageAt: new Date(Date.now() - 1_800_000).toISOString(),
      entries: [entry({ type: "user_message", text: "Work on the other paper instead." })],
    },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path))[0].returnedAt, null);
});

test("a handoff marker alone stops a stale resume row from reviving the source", async () => {
  const path = join(dir, "marker-only-tick.json");
  await writeJobs([resumeJob()], path);
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      metadata: { [HANDED_OFF_KEY]: "agent-b" },
    },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.deepEqual(await readJobs(path), [], "the stale resume row is removed");
});

test("resume now refuses a marker-only source and removes the stale row", async () => {
  const path = join(dir, "marker-only-manual.json");
  await writeJobs([resumeJob()], path);
  const { api, sent } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      metadata: { [HANDED_OFF_KEY]: "agent-b" },
    },
  });
  const engine = engineAt(path);

  const result = await engine.resumeNow(api, "agent-a");

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /handed off/i);
  assert.equal(sent.length, 0);
  assert.deepEqual(await readJobs(path), []);
});

test("a tick that cleans up a stale resume row keeps the handoff record", async () => {
  const path = join(dir, "keep-handoff.json");
  await writeJobs([handoffJob(), resumeJob({ attempts: 3 })], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  assert.equal(sent.length, 0);
  const stored = await readJobs(path);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, "handoff");
});

test("an existing handoff record is backfilled with the durable marker", async () => {
  const path = join(dir, "backfill.json");
  await writeJobs([handoffJob()], path);
  const { api, metadata } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  assert.ok(metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === "agent-b"));
});

test("two return clicks send only one review prompt", async () => {
  const path = join(dir, "return-twice.json");
  await writeJobs([handoffJob()], path);
  const { api: base, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  let entered!: () => void;
  const atSend = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api: EngineApi = {
    agents: {
      ref: (id) => {
        const ref = base.agents.ref(id);
        return {
          ...ref,
          send: async (text: string) => {
            sent.push({ agentId: id, text });
            entered();
            await gate;
          },
        };
      },
    },
  };
  const engine = engineAt(path);

  const first = engine.returnNow(api, "agent-a");
  await atSend;
  const second = await engine.returnNow(api, "agent-a");
  assert.equal(second.ok, false);
  assert.match(second.error ?? "", /already reviewing/);
  release();
  assert.equal((await first).ok, true);
  assert.equal(sent.length, 1);
  assert.ok((await readJobs(path))[0].returnedAt);
});

test("two completed review events archive the chain once", async () => {
  const path = join(dir, "reclaim-twice.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() })], path);
  const { api, archived } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);
  const event = reviewEvent({ kind: "completed" });

  await Promise.all([engine.onTurnAfter(api, event), engine.onTurnAfter(api, event)]);

  assert.deepEqual(archived, ["agent-b"], "the replacement is archived once");
  assert.deepEqual(await readJobs(path), []);
  const reclaimed = (await readHistory(`${path}.history`)).filter((row) => row.outcome === "reclaimed");
  assert.equal(reclaimed.length, 1);
});

test("cancelling a resume keeps a handoff record written by another turn", async () => {
  const path = join(dir, "cancel-resume.json");
  await writeJobs([handoffJob(), resumeJob()], path);
  const engine = engineAt(path);

  assert.equal(await engine.cancel("agent-a", "resume"), true);

  const stored = await readJobs(path);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, "handoff");
});

test("dismissing a handoff removes its record", async () => {
  const path = join(dir, "dismiss-handoff.json");
  await writeJobs([handoffJob(), resumeJob()], path);
  const engine = engineAt(path);

  assert.equal(await engine.cancel("agent-a", "handoff"), true);

  assert.deepEqual(await readJobs(path), []);
});

test("an ambiguous handoff record is backfilled with a blocking marker", async () => {
  const path = join(dir, "backfill-ambiguous.json");
  await writeJobs([handoffJob({ handoffAgentId: null })], path);
  const { api, metadata } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  assert.ok(metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === true));
});

test("an in-flight handoff is not backfilled as an ambiguous marker", async () => {
  const path = join(dir, "backfill-pending.json");
  await writeJobs([handoffJob({ status: "pending", handoffAgentId: null, sentAt: null, attempts: 0 })], path);
  const { api, metadata } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  assert.equal(metadata.length, 0);
});

test("a cancelled review stops automatic returns; Return by hand still works", async () => {
  const path = join(dir, "review-cancelled.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() })], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(api, reviewEvent({ kind: "canceled", reason: "user stopped" }));

  const [stopped] = await readJobs(path);
  assert.equal(stopped.returnedAt, null);
  assert.equal(stopped.returnRetryAt, null);
  assert.ok(stopped.returnStoppedAt, "automatic returns stopped");

  await engine.tick(api);
  assert.equal(sent.length, 0, "the brief is not re-sent on its own");

  assert.equal((await engine.returnNow(api, "agent-a")).ok, true);
  assert.equal(sent.length, 1);
  const [manual] = await readJobs(path);
  assert.equal(manual.returnStoppedAt, null);
  assert.equal(manual.returnAttempts, 0);
});

test("automatic returns stop after three reviews that did not complete", async () => {
  const path = join(dir, "review-capped.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString(), returnAttempts: 2 })], path);
  const { api } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(api, reviewEvent({ kind: "failed", error: { message: "context too long" } }));

  const [stored] = await readJobs(path);
  assert.equal(stored.returnAttempts, 3);
  assert.equal(stored.returnRetryAt, null);
  assert.ok(stored.returnStoppedAt);
});

test("a review that never reports back is treated as failed after six hours", async () => {
  const path = join(dir, "review-stalled.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 7 * 3_600_000).toISOString() })], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  const [stored] = await readJobs(path);
  assert.equal(stored.returnAttempts, 1);
  assert.ok(stored.returnRetryAt, "the return can be tried again");
  assert.equal(sent.length, 0);
});

test("a handoff record whose original was archived is dropped instead of polled forever", async () => {
  const path = join(dir, "return-source-gone.json");
  await writeJobs([handoffJob()], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", archivedAt: new Date().toISOString() },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 0);
});

test("an original used since the handoff stops automatic returns once, not every tick", async () => {
  const path = join(dir, "return-source-used.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs([handoffJob({ sentAt })], path);
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle", lastUserMessageAt: new Date(Date.now() - 60_000).toISOString() },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 0);
  const [stored] = await readJobs(path);
  assert.ok(stored.returnStoppedAt);
  assert.equal(stored.kind, "handoff", "the card stays for a manual Return or Dismiss");
});

test("an unreadable reply check backs off instead of polling every tick, and still allows manual Return", async () => {
  const path = join(dir, "return-source-unreadable.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs([handoffJob({ sentAt })], path);
  let timelineCalls = 0;
  const base = fakeApi({
    "agent-a": { provider: "claude", status: "idle", lastUserMessageAt: new Date(Date.now() - 60_000).toISOString() },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const api: EngineApi = {
    agents: {
      ...base.api.agents,
      ref: (id) => ({
        ...base.api.agents.ref(id),
        timeline: {
          refetch: async () => {
            if (id === "agent-a") {
              timelineCalls += 1;
              throw new Error("offline");
            }
            return { entries: [] };
          },
        },
      }),
    },
  };
  const engine = engineAt(path);

  await engine.tick(api);
  const [deferred] = await readJobs(path);
  assert.equal(base.sent.length, 0);
  assert.equal(timelineCalls, 1);
  assert.ok(deferred.returnRetryAt, "the next automatic attempt is delayed");

  // The immediate next tick does not retry or re-read the broken timeline.
  await engine.tick(api);
  assert.equal(timelineCalls, 1);
  assert.equal(base.sent.length, 0);

  const result = await engine.returnNow(api, "agent-a");
  assert.equal(result.ok, true, "manual Return skips the reply check");
  assert.equal(base.sent.length, 1);
});

test("automatic returns stop after repeated unreadable reply checks", async () => {
  const path = join(dir, "return-source-unreadable-cap.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs(
    [
      handoffJob({
        sentAt,
        returnAttempts: 2,
        returnRetryAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ],
    path,
  );
  const base = fakeApi({
    "agent-a": { provider: "claude", status: "idle", lastUserMessageAt: new Date(Date.now() - 60_000).toISOString() },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const api: EngineApi = {
    agents: {
      ...base.api.agents,
      ref: (id) => ({
        ...base.api.agents.ref(id),
        timeline: {
          refetch: async () => {
            if (id === "agent-a") throw new Error("offline");
            return { entries: [] };
          },
        },
      }),
    },
  };
  const engine = engineAt(path);

  await engine.tick(api);

  const [stopped] = await readJobs(path);
  assert.equal(stopped.returnedAt, null);
  assert.equal(stopped.returnRetryAt, null);
  assert.ok(stopped.returnStoppedAt);
  assert.equal(base.sent.length, 0);
});

test("a handoff record whose replacements are all archived is dropped instead of polled forever", async () => {
  const path = join(dir, "return-replacements-gone.json");
  await writeJobs([handoffJob()], path);
  const { api, sent, metadata } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", archivedAt: new Date().toISOString() },
  });
  const engine = engineAt(path);

  await engine.tick(api);

  assert.equal(sent.length, 0);
  assert.equal((await readJobs(path)).length, 0);
  assert.ok(metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === null));
});

test("an antigravity synthetic quota reply during review keeps the replacement and records cooldown", async () => {
  const path = join(dir, "review-antigravity-limit.json");
  await writeJobs(
    [handoffJob({ provider: "antigravity", returnedAt: new Date(Date.now() - 600_000).toISOString() })],
    path,
  );
  const { api, archived, sent } = fakeApi({
    "agent-a": {
      provider: "antigravity",
      status: "idle",
      entries: [
        entry(
          {
            type: "assistant_message",
            text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 49h49m16s.",
          },
          "turn-review",
        ),
      ],
    },
    "agent-b": { provider: "codex", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(api, {
    agent: { id: "agent-a", provider: "antigravity", title: "Task", workspaceId: "wks", metadata: { [HANDED_OFF_KEY]: "agent-b" } },
    turnId: "turn-review",
    outcome: { kind: "completed" },
  });

  assert.equal(archived.length, 0);
  assert.equal(sent.length, 0);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.ok(stored.returnRetryAt, "review should be marked retryable");
  assert.ok((await readAccounts(`${path}.accounts`)).antigravity?.resetAt);
});

test("return now succeeds when fresh usage shows the original account refilled", async () => {
  const path = join(dir, "return-refilled.json");
  await writeJobs([handoffJob()], path);
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  await writeAccounts(
    { claude: { resetAt: new Date(Date.now() + 3 * 3_600_000).toISOString(), scope: "session", updatedAt } },
    `${path}.accounts`,
  );
  const { api: base, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const api: EngineApi = {
    ...base,
    providers: {
      listUsage: async () => ({
        fetchedAt: new Date(Date.now() + 1_000).toISOString(),
        providers: [
          { providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5-hour", remainingPct: 100 }] },
        ],
      }),
    },
  };
  const engine = engineAt(path);

  const result = await engine.returnNow(api, "agent-a");

  assert.deepEqual(result, { ok: true, error: null });
  assert.equal(sent.length, 1);
  assert.equal((await readAccounts(`${path}.accounts`)).claude, undefined);
});

test("unrelated turns while returnRetryAt or reviewedAt is set do not archive or wedge the record", async () => {
  const retryPath = join(dir, "return-retry-unrelated.json");
  const retryAt = new Date(Date.now() + 600_000).toISOString();
  await writeJobs(
    [handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString(), returnRetryAt: retryAt })],
    retryPath,
  );
  const { api, archived } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(retryPath);
  await engine.onTurnAfter(api, reviewEvent({ kind: "completed" }));
  assert.equal(archived.length, 0);
  assert.equal((await readJobs(retryPath))[0].returnRetryAt, retryAt);

  const reviewedPath = join(dir, "reviewed-canceled-unrelated.json");
  const reviewedAt = new Date(Date.now() - 120_000).toISOString();
  await writeJobs(
    [handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString(), reviewedAt })],
    reviewedPath,
  );
  const reviewedEngine = engineAt(reviewedPath);
  await reviewedEngine.onTurnAfter(api, reviewEvent({ kind: "canceled", reason: "user stopped" }));
  const [kept] = await readJobs(reviewedPath);
  assert.equal(kept.reviewedAt, reviewedAt);
  assert.equal(kept.returnStoppedAt, undefined);
});

test("tick and resumeNow unlock when the replacement behind a leftover marker is archived", async () => {
  const tickPath = join(dir, "marker-archived-tick.json");
  await writeJobs([resumeJob()], tickPath);
  const tickFake = fakeApi({
    "agent-a": { provider: "claude", status: "idle", metadata: { [HANDED_OFF_KEY]: "agent-b" } },
    "agent-b": { provider: "codex", archivedAt: new Date().toISOString() },
  });
  await engineAt(tickPath, settings({ reclaimAfterReset: false })).tick(tickFake.api);
  assert.equal(tickFake.sent.length, 1);
  assert.ok(tickFake.metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === null));

  const manualPath = join(dir, "marker-archived-manual.json");
  await writeJobs([resumeJob({ dueAt: new Date(Date.now() + 3_600_000).toISOString() })], manualPath);
  const manualFake = fakeApi({
    "agent-a": { provider: "claude", status: "idle", metadata: { [HANDED_OFF_KEY]: "agent-b" } },
    "agent-b": { provider: "codex", archivedAt: new Date().toISOString() },
  });
  const res = await engineAt(manualPath).resumeNow(manualFake.api, "agent-a");
  assert.deepEqual(res, { ok: true, error: null });
  assert.equal(manualFake.sent.length, 1);
  assert.ok(manualFake.metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === null));
});

test("a fast completed review that fires before send resolves still archives the replacement", async () => {
  const path = join(dir, "fast-review-race.json");
  await writeJobs([handoffJob()], path);
  const base = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  let engine!: ReturnType<typeof createEngine>;
  const api: EngineApi = {
    ...base.api,
    agents: {
      ...base.api.agents,
      ref: (id) => ({
        ...base.api.agents.ref(id),
        send: async (text) => {
          base.sent.push({ agentId: id, text });
          if (id === "agent-a") await engine.onTurnAfter(api, reviewEvent({ kind: "completed" }));
        },
      }),
    },
  };
  engine = engineAt(path);

  await engine.tick(api);

  assert.deepEqual(base.archived, ["agent-b"]);
  assert.deepEqual(await readJobs(path), []);
  assert.equal(base.sent.length, 1);
  assert.ok((await readHistory(`${path}.history`)).some((row) => row.outcome === "reclaimed"));
});

test("a model-scoped Antigravity limit during review waits for its stated reset", async () => {
  const path = join(dir, "review-model-limit.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() })], path);
  const { api, archived } = fakeApi({
    "agent-a": { provider: "antigravity", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);
  const event: TurnEvent = {
    agent: { id: "agent-a", provider: "antigravity", title: "Task", workspaceId: "wks", metadata: { [HANDED_OFF_KEY]: "agent-b" } },
    turnId: "turn-review",
    outcome: {
      kind: "failed",
      error: { message: "5-hour third-party usage limit reached. Resets in 4 hours." },
    },
  };

  await engine.onTurnAfter(api, event);

  assert.equal(archived.length, 0);
  const [stored] = await readJobs(path);
  assert.ok(stored.returnedAt);
  assert.equal(stored.returnAttempts, 1);
  assert.ok(Date.parse(stored.returnRetryAt ?? "") > Date.now() + 3 * 3_600_000);
});

test("heuristic limit prose during a completed review does not archive the replacement", async () => {
  const path = join(dir, "review-heuristic-limit.json");
  await writeJobs([handoffJob({ returnedAt: new Date(Date.now() - 600_000).toISOString() })], path);
  const { api, archived } = fakeApi({
    "agent-a": {
      provider: "claude",
      status: "idle",
      entries: [entry({ type: "assistant_message", text: "You've hit your usage limit. Try again in 2 hours." }, "turn-review")],
    },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.onTurnAfter(api, reviewEvent({ kind: "completed" }));

  assert.equal(archived.length, 0);
  const [stored] = await readJobs(path);
  assert.ok(stored.returnedAt);
  assert.ok(stored.returnRetryAt);
});

test("when all quotas return, only the root handoff returns and the chain is archived together", async () => {
  const path = join(dir, "multi-hop-root-return.json");
  const sentAt = new Date(Date.now() - 3_600_000).toISOString();
  await writeJobs(
    [
      handoffJob({ agentId: "agent-a", provider: "claude", handoffAgentId: "agent-b", sentAt }),
      handoffJob({ agentId: "agent-b", provider: "codex", handoffAgentId: "agent-c", sentAt }),
    ],
    path,
  );
  const { api, sent, archived } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "codex", status: "idle" },
    "agent-c": { provider: "deepseek-harness-native", status: "idle" },
  });
  const engine = engineAt(path, settings({ maxHops: 2 }));

  await engine.tick(api);

  assert.deepEqual(sent.map((row) => row.agentId), ["agent-a"], "the intermediate replacement is not sent a review");
  assert.match(sent[0].text, /deepseek-harness-native/);
  const afterReturn = await readJobs(path);
  assert.ok(afterReturn.find((row) => row.agentId === "agent-a")?.returnedAt);
  assert.equal(afterReturn.find((row) => row.agentId === "agent-b")?.returnedAt, null);

  await engine.onTurnAfter(api, reviewEvent({ kind: "completed" }));

  assert.deepEqual(archived.sort(), ["agent-b", "agent-c"]);
  assert.deepEqual(await readJobs(path), []);
});

test("an archived replacement removes its handoff row and unlocks the source even with auto-return off", async () => {
  const path = join(dir, "handoff-row-archived.json");
  await writeJobs([handoffJob()], path);
  const { api, metadata } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", archivedAt: new Date().toISOString() },
  });
  const engine = engineAt(path, settings({ reclaimAfterReset: false }));

  await engine.tick(api);

  assert.deepEqual(await readJobs(path), []);
  assert.ok(metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === null));
});

test("a new limit on the original is handled after its review completed, even while archiving is deferred", async () => {
  const path = join(dir, "reviewed-then-new-limit.json");
  await writeJobs(
    [
      handoffJob({
        returnedAt: new Date(Date.now() - 600_000).toISOString(),
        reviewedAt: new Date(Date.now() - 120_000).toISOString(),
      }),
    ],
    path,
  );
  const { api, archived } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "running" },
  });
  const engine = engineAt(path, settings({ autoSwitch: false, fallbackChain: "" }));

  await engine.onTurnAfter(api, {
    agent: { id: "agent-a", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-new-limit",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  assert.equal(archived.length, 0);
  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  assert.equal(stored.agentId, "agent-a");
});

test("a stale pending handoff claim from a crash is reaped by the tick", async () => {
  const path = join(dir, "stale-claim.json");
  await writeJobs(
    [
      handoffJob({
        handoffAgentId: null,
        status: "pending",
        dueAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        sentAt: null,
      }),
    ],
    path,
  );
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
  });

  await engineAt(path, settings({ reclaimAfterReset: false })).tick(api);

  assert.deepEqual(await readJobs(path), []);
  assert.equal(sent.length, 0);
});

test("resumeNow preserves a pending resume row sitting beside a dead handoff row", async () => {
  const path = join(dir, "dead-handoff-keeps-resume.json");
  await writeJobs(
    [
      handoffJob(),
      resumeJob({ dueAt: new Date(Date.now() + 3_600_000).toISOString() }),
    ],
    path,
  );
  const { api, sent, metadata } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", archivedAt: new Date().toISOString() },
  });

  const res = await engineAt(path, settings({ reclaimAfterReset: false })).resumeNow(api, "agent-a");

  assert.deepEqual(res, { ok: true, error: null });
  assert.equal(sent.length, 1);
  assert.ok(metadata.some((row) => row.agentId === "agent-a" && row.patch[HANDED_OFF_KEY] === null));
  const stored = await readJobs(path);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, "resume");
  assert.equal(stored[0].status, "sent");
});

test("a new limit after a reviewed handoff starts at 0 attempts instead of reusing the handoff attempt", async () => {
  const path = join(dir, "reviewed-handoff-attempts.json");
  const now = new Date().toISOString();
  await writeJobs(
    [
      handoffJob({
        status: "sent",
        sentAt: now,
        attempts: 1,
        returnedAt: now,
        reviewedAt: now,
      }),
    ],
    path,
  );
  const { api } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "running" },
  });

  await engineAt(path, settings({ autoSwitch: false, fallbackChain: "" })).onTurnAfter(api, {
    agent: { id: "agent-a", provider: "claude", title: "Task", workspaceId: "wks", metadata: {} },
    turnId: "turn-after-review",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  });

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "resume");
  assert.equal(stored.attempts, 0);
});

test("a timed-out replacement refresh in replacementChainDead keeps the handoff row safely", async () => {
  const path = join(dir, "dead-check-timeout.json");
  await writeJobs([handoffJob()], path);
  const base = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const api: EngineApi = {
    agents: {
      ref: (id) => ({
        ...base.api.agents.ref(id),
        refresh: () =>
          id === "agent-b"
            ? new Promise<never>(() => {}) // never resolves; bounded by TITLE_LOOKUP_MS
            : base.api.agents.ref(id).refresh(),
      }),
    },
  };

  await engineAt(path, settings({ reclaimAfterReset: false })).tick(api);

  const [stored] = await readJobs(path);
  assert.equal(stored.kind, "handoff");
  assert.equal(stored.handoffAgentId, "agent-b");
});

const replacementLimitEvent = (agentId = "agent-b", provider = "antigravity"): TurnEvent => ({
  agent: {
    id: agentId,
    provider,
    title: "Task → antigravity",
    workspaceId: "wks",
    metadata: { "quota-relay.hop": 1 },
  },
  turnId: "turn-rep-limit",
  outcome: {
    kind: "failed",
    error: { message: "Individual quota reached. Resets in 2 hours." },
  },
});

function directReturnApi(
  states: Record<string, AgentState>,
  options: { usage?: unknown; onCreate?: () => void } = {},
) {
  const base = fakeApi(states);
  const created: unknown[] = [];
  const api: EngineApi = {
    agents: base.api.agents,
    workspaces: {
      ref: () => ({
        agents: {
          create: async (input) => {
            options.onCreate?.();
            created.push(input);
            return { id: "agent-c" };
          },
        },
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "antigravity", status: "ready", enabled: true, models: [{ id: "gemini-4-neon", isDefault: true }] },
          { provider: "claude", status: "ready", enabled: true, models: [{ id: "claude-opus-5-6", isDefault: true }] },
          { provider: "deepseek", status: "ready", enabled: true, models: [{ id: "deepseek-flash", isDefault: true }] },
        ],
      }),
      ...(options.usage !== undefined ? { listUsage: async () => options.usage } : {}),
    },
  };
  return { ...base, api, created };
}

test("a replacement limit returns straight to the original instead of creating a redundant hop-2", async () => {
  const path = join(dir, "direct-return-hop2.json");
  await writeJobs(
    [
      handoffJob({
        sentAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        returnRetryAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ],
    path,
  );
  const { api, sent, created } = directReturnApi({
    "agent-a": { provider: "claude", title: "Main task", status: "idle" },
    "agent-b": { provider: "antigravity", title: "Main task → antigravity", status: "idle" },
  });
  const engine = engineAt(
    path,
    settings({
      autoSwitch: true,
      maxHops: 2,
      fallbackChain: "antigravity, claude, deepseek",
      reclaimAfterReset: true,
    }),
  );

  await engine.onTurnAfter(api, replacementLimitEvent());

  assert.equal(created.length, 0, "no redundant hop-2 agent created");
  assert.deepEqual(sent.map((row) => row.agentId), ["agent-a"]);
  assert.match(sent[0].text, /antigravity/);
  const stored = await readJobs(path);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].agentId, "agent-a");
  assert.equal(stored[0].kind, "handoff");
  assert.ok(stored[0].returnedAt);
  assert.equal(stored[0].returnRetryAt, null);
});

test("a replacement limit returns straight to the original even when maxHops is 1", async () => {
  const path = join(dir, "direct-return-max-hops-1.json");
  await writeJobs([handoffJob()], path);
  const { api, sent, created } = directReturnApi({
    "agent-a": { provider: "claude", title: "Main task", status: "idle" },
    "agent-b": { provider: "antigravity", title: "Main task → antigravity", status: "idle" },
  });
  const engine = engineAt(
    path,
    settings({
      autoSwitch: true,
      maxHops: 1,
      fallbackChain: "antigravity, claude, deepseek",
      reclaimAfterReset: true,
    }),
  );

  await engine.onTurnAfter(api, replacementLimitEvent());

  assert.equal(created.length, 0);
  assert.deepEqual(sent.map((row) => row.agentId), ["agent-a"]);
  const stored = await readJobs(path);
  assert.equal(stored.some((row) => row.agentId === "agent-b" && row.kind === "resume"), false);
  assert.ok(stored.find((row) => row.agentId === "agent-a")?.returnedAt);
});

test("a replacement limit falls through to hop-2 when direct return is ineligible or blocked", async () => {
  const cases: Array<{
    name: string;
    jobOver?: Partial<Job>;
    accounts?: Record<string, { resetAt: string; updatedAt: string }>;
    settingOver?: Partial<Settings>;
    sourceOver?: Partial<AgentState>;
    usage?: unknown;
    expectStopped?: boolean;
  }> = [
    {
      name: "returnRetryAt in future",
      jobOver: { returnedAt: new Date(Date.now() - 60_000).toISOString(), returnRetryAt: new Date(Date.now() + 3_600_000).toISOString() },
    },
    {
      name: "original account still cooling",
      accounts: { claude: { resetAt: new Date(Date.now() + 3_600_000).toISOString(), updatedAt: new Date().toISOString() } },
    },
    {
      name: "usage reports original spent",
      usage: {
        fetchedAt: new Date().toISOString(),
        providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", remainingPct: 0, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] }],
      },
    },
    {
      name: "reclaimAfterReset is false",
      settingOver: { reclaimAfterReset: false },
    },
    {
      name: "original was used by the user since handoff",
      jobOver: { sentAt: new Date(Date.now() - 3_600_000).toISOString() },
      sourceOver: {
        lastUserMessageAt: new Date(Date.now() - 1_800_000).toISOString(),
        entries: [entry({ type: "user_message", text: "I took this back over." })],
      },
      expectStopped: true,
    },
  ];

  for (const item of cases) {
    const path = join(dir, `direct-fallthrough-${item.name.replaceAll(" ", "-")}.json`);
    await writeJobs([handoffJob(item.jobOver)], path);
    if (item.accounts) await writeAccounts(item.accounts, `${path}.accounts`);
    const { api, sent, created } = directReturnApi(
      {
        "agent-a": { provider: "claude", title: "Main task", status: "idle", ...item.sourceOver },
        "agent-b": { provider: "antigravity", title: "Main task → antigravity", status: "idle" },
      },
      { usage: item.usage },
    );
    const engine = engineAt(
      path,
      settings({
        autoSwitch: true,
        maxHops: 2,
        fallbackChain: "antigravity, claude, deepseek",
        reclaimAfterReset: true,
        ...item.settingOver,
      }),
    );

    await engine.onTurnAfter(api, replacementLimitEvent());

    assert.equal(sent.length, 0, `${item.name}: should not return to original`);
    assert.equal(created.length, 1, `${item.name}: should fall through to hop-2`);
    if (item.expectStopped) {
      const root = (await readJobs(path)).find((row) => row.agentId === "agent-a");
      assert.ok(root?.returnStoppedAt, `${item.name}: should stop auto-return on RETURN_SOURCE_USED`);
    }
  }
});

test("a replacement's due resume pauses while the original is actively reviewing and resumes after a failed review", async () => {
  const path = join(dir, "replacement-resume-during-review.json");
  await writeJobs(
    [
      handoffJob({ returnedAt: new Date(Date.now() - 60_000).toISOString() }),
      resumeJob({ agentId: "agent-b", provider: "copilot/auto", dueAt: new Date(Date.now() - 30_000).toISOString() }),
    ],
    path,
  );
  const { api, sent } = fakeApi({
    "agent-a": { provider: "claude", status: "idle" },
    "agent-b": { provider: "copilot/auto", status: "idle" },
  });
  const engine = engineAt(path);

  await engine.tick(api);
  assert.equal(sent.length, 0, "tick must not wake the replacement mid-review");

  const refused = await engine.resumeNow(api, "agent-b");
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /already reviewing/);
  assert.equal(sent.length, 0);

  // Once the review fails and sets returnRetryAt, the replacement's resume can proceed.
  await writeJobs(
    [
      handoffJob({
        returnedAt: new Date(Date.now() - 120_000).toISOString(),
        returnRetryAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      resumeJob({ agentId: "agent-b", provider: "copilot/auto", dueAt: new Date(Date.now() - 30_000).toISOString() }),
    ],
    path,
  );
  await engineAt(path).tick(api);
  assert.deepEqual(sent.map((row) => row.agentId), ["agent-b"]);
});

test("a successful direct return drops stale confirm or resume rows on the replacement", async () => {
  const path = join(dir, "direct-return-drops-stale-replacement-row.json");
  await writeJobs(
    [
      handoffJob({ sentAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }),
      resumeJob({
        agentId: "agent-b",
        provider: "antigravity",
        kind: "confirm",
        dueAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ],
    path,
  );
  const { api, sent } = directReturnApi({
    "agent-a": { provider: "claude", title: "Main task", status: "idle" },
    "agent-b": { provider: "antigravity", title: "Main task → antigravity", status: "idle" },
  });
  const engine = engineAt(
    path,
    settings({
      autoSwitch: true,
      maxHops: 2,
      fallbackChain: "antigravity, claude, deepseek",
      reclaimAfterReset: true,
    }),
  );

  await engine.onTurnAfter(api, replacementLimitEvent());

  assert.deepEqual(sent.map((row) => row.agentId), ["agent-a"]);
  const stored = await readJobs(path);
  assert.equal(stored.some((row) => row.agentId === "agent-b"), false);
  assert.ok(stored.find((row) => row.agentId === "agent-a")?.returnedAt);
});

test("attemptHandoff persists the stopped model so direct return detects spent multi-meter usage and falls through", async () => {
  const path = join(dir, "handoff-persists-model-headroom.json");
  const base = directReturnApi(
    {
      "agent-a": { provider: "antigravity", title: "Gemini task", status: "idle" },
      "agent-b": { provider: "claude", title: "Gemini task → claude", status: "idle" },
    },
    {
      usage: {
        fetchedAt: new Date().toISOString(),
        providers: [
          {
            providerId: "antigravity",
            status: "available",
            windows: [
              { id: "gemini-5h", label: "Gemini 5h", remainingPct: 0, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
              { id: "3p-5h", label: "Claude and GPT 5h", remainingPct: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
            ],
          },
        ],
      },
    },
  );
  const api: EngineApi = {
    ...base.api,
    agents: {
      ref: (agentId) => ({
        ...base.api.agents.ref(agentId),
        refresh: async () => ({
          agent: {
            provider: agentId === "agent-a" ? "antigravity" : "claude",
            title: agentId === "agent-a" ? "Gemini task" : "Gemini task → claude",
            status: "idle",
            model: agentId === "agent-a" ? "gemini-4-neon" : "claude-opus-5-6",
          },
        }),
      }),
    },
  };
  const engine = engineAt(
    path,
    settings({
      autoSwitch: true,
      maxHops: 2,
      fallbackChain: "antigravity, claude, deepseek",
      reclaimAfterReset: true,
    }),
  );

  // First stop hands off agent-a (gemini-4-neon) -> agent-c (claude).
  await engine.onTurnAfter(api, {
    agent: {
      id: "agent-a",
      provider: "antigravity",
      title: "Gemini task",
      workspaceId: "wks",
      metadata: {},
    },
    turnId: "turn-origin",
    outcome: { kind: "failed", error: { message: "Individual quota reached. Resets in 2 hours." } },
  });
  const [afterFirst] = await readJobs(path);
  assert.equal(afterFirst.kind, "handoff");
  assert.equal(afterFirst.model, "gemini-4-neon");
  assert.equal(afterFirst.handoffAgentId, "agent-c");

  // Simulate elapsed/missing local cooldown while Antigravity's gemini-5h usage window is still 0%.
  await writeAccounts({}, `${path}.accounts`);
  await engine.onTurnAfter(api, replacementLimitEvent("agent-c", "claude"));

  assert.equal(base.sent.length, 0, "must not bounce back into spent Gemini quota");
  assert.equal(base.created.length, 2, "falls through to hop-2 on deepseek");
});
