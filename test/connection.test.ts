import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEngine, type EngineApi, type Settings, type TurnEvent } from "../server/engine";
import { readHistory } from "../server/history";
import { readJobs, writeJobs, type Job } from "../server/jobs";
import { isConnectionFailure } from "../shared/connection";
import { DEFAULT_PROMPT, RECONNECT_PROMPT, relaySettings } from "../shared/settings";

const dir = mkdtempSync(join(tmpdir(), "quota-relay-connection-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const DROPPED = "API Error: Connection dropped (ECONNRESET)";
const LIMIT = "You've hit your usage limit. Try again in 3 hours.";
const MINUTE = 60_000;

const settings = (over: Partial<Settings> = {}): Settings => ({
  enabled: true,
  autoSwitch: false,
  fallbackChain: "",
  rebalance: false,
  maxHops: 1,
  handoffNote: null,
  handoffIncludeLastMessage: false,
  handoffReadConversation: false,
  reclaimAfterReset: false,
  resumeAfterDisconnect: true,
  ...over,
});

const row = (over: Partial<Job> = {}): Job => ({
  agentId: "agent-1",
  provider: "claude",
  title: "Fix the tests",
  kind: "resume",
  handoffAgentId: null,
  dueAt: new Date(Date.now() - MINUTE).toISOString(),
  baseline: "2026-12-26T01:00:00.000Z",
  attempts: 0,
  status: "pending",
  sentAt: null,
  returnedAt: null,
  cause: "connection",
  ...over,
});

const failure = (message: string, agent: Partial<TurnEvent["agent"]> = {}): TurnEvent => ({
  agent: { id: "agent-1", provider: "claude", title: "Fix the tests", workspaceId: "wks-1", metadata: {}, ...agent },
  turnId: "turn-1",
  outcome: { kind: "failed", error: { message } },
});

async function setup(
  name: string,
  options: {
    settings?: Partial<Settings>;
    jobs?: Job[];
    snapshot?: Record<string, unknown>;
    entries?: unknown[];
    send?: (text: string) => Promise<void>;
  } = {},
) {
  const path = join(dir, `${name}.json`);
  if (options.jobs) await writeJobs(options.jobs, path);
  const sent: string[] = [];
  const created: string[] = [];
  const values = settings(options.settings);
  const engine = createEngine(async () => values, { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: options.snapshot ?? { status: "idle", lastUserMessageAt: null } }),
        send: async (text) => {
          sent.push(text);
          await options.send?.(text);
        },
        timeline: { refetch: async () => ({ entries: options.entries ?? [] }) },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            created.push(opts.config.provider);
            return { id: "replacement" };
          },
        },
      }),
    },
  };
  return { path, sent, created, engine, api, stored: () => readJobs(path), history: () => readHistory(`${path}.history`) };
}

/** The wait before the next continue, checked against the planned delay plus up to a minute of jitter. */
function assertWait(dueAt: string, since: number, minutes: number) {
  const wait = Date.parse(dueAt) - since;
  assert.ok(wait >= minutes * MINUTE && wait <= (minutes + 1) * MINUTE + 5_000, `waited ${wait}ms, expected about ${minutes}m`);
}

test("connection failures agents actually report are recognised", () => {
  for (const message of [
    DROPPED,
    "API Error: Connection dropped (ECONNRESET). A VPN, firewall, or security software can cause this. Check those or switch networks, then try again.",
    "API Error: The response stopped arriving. The response above may be incomplete.",
    "API Error: Connection lost mid-response. The response above may be incomplete.",
    "API Error: Connection closed mid-response. The response above may be incomplete.",
    "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
    "API Error: 403 ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
    "Failed to authenticate. API Error: 403 ECONNRESET: The socket connection was closed unexpectedly.",
    "Client network socket disconnected before secure TLS connection was established",
    "stream disconnected before completion: error sending request for url (https://example.com/responses)",
    "API Error: Request timed out.",
    "fetch failed",
  ]) {
    assert.equal(isConnectionFailure(message), true, message);
  }
  assert.equal(isConnectionFailure("request failed", "ECONNRESET"), true);
  const longError = `Request failed: ${"x".repeat(450)}`;
  assert.equal(isConnectionFailure(longError, "ECONNRESET"), true);
  assert.equal(isConnectionFailure(`${longError} billing payment required`, "ECONNRESET"), false);
  assert.equal(isConnectionFailure(`${longError} SSL certificate mismatch`, "ECONNRESET"), false);
});

test("failures that waiting cannot fix are not connection failures", () => {
  for (const message of [
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Failed to authenticate. API Error: 403 Request not allowed",
    "API Error: Unable to connect to API: SSL certificate hostname mismatch",
    "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed: usually an unsupported region, or a VPN, proxy or hosting network · check your VPN or network and retry",
    "stream disconnected before completion: Your input exceeds the context window of this model.",
    "Permission request timed out",
    "ACP connection closed",
    "write EPIPE",
    "unexpected status 503 Service Unavailable",
    "",
  ]) {
    assert.equal(isConnectionFailure(message), false, message);
  }
});

test("resuming after a connection failure is off by default", async () => {
  assert.equal(relaySettings.schema.parse({}).resumeAfterDisconnect, false);
  const { engine, api, stored } = await setup("off", { settings: { resumeAfterDisconnect: false } });
  await engine.onTurnAfter(api, failure(DROPPED));
  assert.deepEqual(await stored(), []);
});

test("a dropped connection continues the same agent, and never switches accounts", async () => {
  const { engine, api, stored, created } = await setup("drop", { settings: { autoSwitch: true, fallbackChain: "codex/gpt-5" } });
  const before = Date.now();
  await engine.onTurnAfter(api, failure(DROPPED));

  const [job] = await stored();
  assert.equal(job.kind, "resume");
  assert.equal(job.cause, "connection");
  assertWait(job.dueAt, before, 1);
  assert.deepEqual(created, []);
  assert.deepEqual((await engine.list()).accounts, {}, "a dropped connection is not a cooldown");
});

test("the agent's own words about a dropped connection schedule nothing", async () => {
  const entries = [
    { provider: "claude", turnId: "turn-1", item: { type: "assistant_message", text: DROPPED } },
    { provider: "claude", turnId: "turn-1", item: { type: "error", message: DROPPED } },
  ];
  const { engine, api, stored } = await setup("prose", { entries });
  await engine.onTurnAfter(api, { ...failure(""), outcome: { kind: "completed" } });
  assert.deepEqual(await stored(), []);
});

test("limit-looking prose does not turn a reported connection failure into a confirmation", async () => {
  const entries = [{ provider: "claude", turnId: "turn-1", item: { type: "assistant_message", text: LIMIT } }];
  const { engine, api, stored } = await setup("prose-limit", { entries });
  await engine.onTurnAfter(api, failure(DROPPED));
  const [job] = await stored();
  assert.equal(job.kind, "resume");
  assert.equal(job.cause, "connection");
});

test("the due continue asks the agent to check what already finished", async () => {
  const { engine, api, sent, stored, history } = await setup("prompt", { jobs: [row()] });
  await engine.tick(api);
  assert.deepEqual(sent, [RECONNECT_PROMPT]);
  assert.equal((await stored())[0].status, "sent");
  assert.equal((await history())[0].detail, "after a connection failure");
});

test("Resume now sends the same check-first prompt", async () => {
  const { engine, api, sent } = await setup("now", { jobs: [row({ dueAt: new Date(Date.now() + 10 * MINUTE).toISOString() })] });
  assert.deepEqual(await engine.resumeNow(api, "agent-1"), { ok: true, error: null });
  assert.deepEqual(sent, [RECONNECT_PROMPT]);
});

test("each repeat waits longer, then the plugin gives up", async () => {
  for (const [attempts, minutes] of [[1, 3], [2, 10], [3, 30]]) {
    const { engine, api, stored } = await setup(`repeat-${attempts}`, {
      jobs: [row({ attempts, status: "sent", sentAt: new Date(Date.now() - MINUTE).toISOString() })],
    });
    const before = Date.now();
    await engine.onTurnAfter(api, failure(DROPPED));
    const [job] = await stored();
    assert.equal(job.attempts, attempts);
    assertWait(job.dueAt, before, minutes);
  }

  const { engine, api, stored, history } = await setup("give-up", {
    jobs: [row({ attempts: 4, status: "sent", sentAt: new Date(Date.now() - MINUTE).toISOString() })],
  });
  await engine.onTurnAfter(api, failure(DROPPED));
  assert.deepEqual(await stored(), []);
  const [entry] = await history();
  assert.equal(entry.outcome, "gave-up");
  assert.equal(entry.detail, "the connection failed again after 4 continues");
});

test("the fourth continue is still sent", async () => {
  const { engine, api, sent } = await setup("fourth", { jobs: [row({ attempts: 3 })] });
  await engine.tick(api);
  assert.equal(sent.length, 1);
});

test("a continue that fails before it is recorded as sent still counts as a try", async () => {
  const context = await setup("fast-fail", {
    jobs: [row({ attempts: 1 })],
    send: async () => context.engine.onTurnAfter(context.api, failure(DROPPED)),
  });
  await context.engine.tick(context.api);
  const [job] = await context.stored();
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 2);
});

test("a waiting limit reset is not replaced by a dropped connection", async () => {
  const { engine, api, stored } = await setup("limit-first");
  await engine.onTurnAfter(api, failure(LIMIT));
  const [limit] = await stored();
  await engine.onTurnAfter(api, failure(DROPPED));
  assert.deepEqual(await stored(), [limit]);
  assert.equal(limit.cause, undefined);
});

test("connection tries do not use up a limit's tries", async () => {
  const { engine, api, stored } = await setup("separate", {
    jobs: [row({ attempts: 4, status: "sent", sentAt: new Date(Date.now() - MINUTE).toISOString() })],
  });
  await engine.onTurnAfter(api, failure(LIMIT));
  const [job] = await stored();
  assert.equal(job.cause, undefined);
  assert.equal(job.attempts, 0);
  assert.ok(Date.parse(job.dueAt) > Date.now() + 2 * 60 * MINUTE);
});

test("a message from the user cancels it, but the plugin's own prompts do not", async () => {
  const snapshot = { status: "idle", lastUserMessageAt: "2026-12-26T02:00:00.000Z" };
  const said = (text: string) => [{ provider: "claude", item: { type: "user_message", text } }];

  const user = await setup("user", { jobs: [row()], snapshot, entries: said("Try the other branch instead.") });
  await user.engine.tick(user.api);
  assert.deepEqual(user.sent, []);
  assert.deepEqual(await user.stored(), []);

  for (const [name, text] of [["own-reconnect", RECONNECT_PROMPT], ["own-default", DEFAULT_PROMPT]]) {
    const own = await setup(name, { jobs: [row()], snapshot, entries: said(text) });
    await own.engine.tick(own.api);
    assert.equal(own.sent.length, 1, name);
  }
});

test("turning the setting off drops a waiting reconnect but keeps a waiting limit", async () => {
  const { engine, api, sent, stored } = await setup("turned-off", {
    settings: { resumeAfterDisconnect: false },
    jobs: [row(), row({ agentId: "agent-2", cause: undefined })],
  });
  await engine.tick(api);
  assert.deepEqual(sent, [DEFAULT_PROMPT]);
  assert.deepEqual((await stored()).map((job) => job.agentId), ["agent-2"]);
});

test("an agent whose task was handed off, or a hidden helper, is left alone", async () => {
  const { engine, api, stored } = await setup("left-alone");
  await engine.onTurnAfter(api, failure(DROPPED, { metadata: { "quota-relay.handedOffTo": "agent-9" } }));
  await engine.onTurnAfter(api, failure(DROPPED, { background: true }));
  assert.deepEqual(await stored(), []);
});
