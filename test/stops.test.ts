import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEngine, HANDED_OFF_KEY, type EngineApi, type Settings, type TurnEvent } from "../server/engine";
import { readJobs, writeJobs, type Job } from "../server/jobs";
import { relaySettings } from "../shared/settings";

const dir = mkdtempSync(join(tmpdir(), "quota-relay-stops-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const TURN = "turn-now";
const entry = (item: Record<string, unknown>, turnId = "turn-old") => ({ item, turnId });
const user = (text: string) => entry({ type: "user_message", text });
const work = (turnId?: string) => entry({ type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "ls" } }, turnId);
const asked = (text: string, over: Record<string, unknown> = {}) =>
  entry({ type: "tool_call", name: "AskUserQuestion", status: "completed", detail: { type: "plain_text", text }, ...over });
const filler = (count: number) => Array.from({ length: count }, () => work());
const limitIn = (minutes: number) => `You've hit your usage limit. Try again in ${minutes} minutes.`;

async function stop(
  name: string,
  options: { entries?: unknown[]; minutes?: number; jobs?: Job[]; metadata?: Record<string, unknown>; replacement?: string } = {},
) {
  const path = join(dir, `${name}.json`);
  if (options.jobs) await writeJobs(options.jobs, path);
  const created: string[] = [];
  const archived: string[] = [];
  const sent: string[] = [];
  const values: Settings = { ...relaySettings.schema.parse({}), autoSwitch: true, fallbackChain: "copilot/auto" };
  const entries = options.entries ?? [];
  const api: EngineApi = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: { status: id === "agent-b" ? options.replacement ?? "idle" : "idle", lastUserMessageAt: null } }),
        send: async (text: string) => void sent.push(text),
        archive: async () => void archived.push(id),
        setMetadata: async () => {},
        timeline: {
          refetch: async ({ limit, wholeTurns }: { limit: number; wholeTurns?: boolean }) => ({
            entries: wholeTurns ? entries.filter((value) => (value as { turnId: string }).turnId === TURN) : entries.slice(-limit),
          }),
        },
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts: { prompt: string }) => {
            created.push(opts.prompt);
            return { id: "agent-new" };
          },
        },
      }),
    },
  } as unknown as EngineApi;
  const event: TurnEvent = {
    agent: { id: "agent-a", provider: "claude", title: "Task", workspaceId: "wks", metadata: options.metadata ?? {} },
    turnId: TURN,
    outcome: { kind: "failed", error: { message: limitIn(options.minutes ?? 180) } },
  };
  await createEngine(async () => values, { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` }).onTurnAfter(api, event);
  return { created, archived, sent, jobs: await readJobs(path) };
}

test("requests older than one long turn still reach the new agent", async () => {
  const { created } = await stop("deep", { entries: [user("Build the parser."), ...filler(400)] });
  assert.match(created[0], /The user's request, quoted verbatim:\nBuild the parser\./);
});

test("answers to the agent's questions count as requests, with only the question itself", async () => {
  const { created } = await stop("answers", {
    entries: [user("Build the parser."), asked("Checkpoint 1 passes 77 tests. It took 1.5 hours. Continue to checkpoint 2 now?\nYes, continue"), ...filler(250)],
  });
  assert.match(created[0], /1\. Build the parser\.\n2\. \(answering "Continue to checkpoint 2 now\?"\) Yes, continue/);
  assert.doesNotMatch(created[0], /77 tests/, "the agent's own summary stays out");
});

test("two answers in one question box are both kept, and an unanswered one is not", async () => {
  const { created } = await stop("two-answers", {
    entries: [asked("Stay closed?\nSearch again\n\nStart the pilot?\nStart now"), asked("Still there?"), asked("Skipped?\nno", { status: "failed" })],
  });
  assert.match(created[0], /1\. \(answering "Stay closed\?"\) Search again\n2\. \(answering "Start the pilot\?"\) Start now/);
  assert.doesNotMatch(created[0], /Still there|Skipped/);
});

test("a reset a few minutes away is waited for instead of switching accounts", async () => {
  const soon = await stop("soon", { minutes: 3 });
  assert.deepEqual(soon.created, []);
  assert.equal(soon.jobs[0].kind, "resume");
  assert.ok(Date.parse(soon.jobs[0].dueAt) - Date.now() < 5 * 60_000);

  const later = await stop("later", { minutes: 20 });
  assert.equal(later.created.length, 1);
});

const returned = (): Job => ({
  agentId: "agent-a",
  provider: "claude",
  title: "Task",
  kind: "handoff",
  handoffAgentId: "agent-b",
  dueAt: new Date(Date.now() - 7_200_000).toISOString(),
  baseline: null,
  attempts: 1,
  status: "sent",
  sentAt: new Date(Date.now() - 7_200_000).toISOString(),
  returnedAt: new Date(Date.now() - 3_600_000).toISOString(),
});
const metadata = { [HANDED_OFF_KEY]: "agent-b" };

test("a limit after the review started working is an ordinary stop, not another review", async () => {
  const moved = await stop("review-worked", { jobs: [returned()], metadata, entries: [user("Build the parser."), work(TURN)] });
  assert.deepEqual(moved.archived, ["agent-b"]);
  assert.equal(moved.created.length, 1);
  assert.equal(moved.jobs.length, 1);
  assert.equal(moved.jobs[0].handoffAgentId, "agent-new");
  assert.equal(moved.jobs[0].returnedAt, null);

  const waits = await stop("review-worked-soon", { jobs: [returned()], metadata, minutes: 3, entries: [work(TURN)] });
  assert.equal(waits.jobs[0].kind, "resume");
});

test("a limit before the review did anything still sends the review again", async () => {
  const { created, archived, jobs } = await stop("review-idle", { jobs: [returned()], metadata });
  assert.deepEqual([created, archived], [[], []]);
  assert.ok(jobs[0].returnRetryAt);
});

test("a replacement that is still working is never archived by a stopped review", async () => {
  const { created, archived, jobs } = await stop("review-busy", { jobs: [returned()], metadata, replacement: "running", entries: [work(TURN)] });
  assert.deepEqual([created, archived], [[], []]);
  assert.equal(jobs[0].handoffAgentId, "agent-b");
});
