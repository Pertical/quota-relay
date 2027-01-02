import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEngine, type EngineApi, type Settings, type TurnEvent } from "../server/engine";
import { readHistory } from "../server/history";
import { readJobs } from "../server/jobs";
import { formatChain, handoffPrompt, parseChain, returnPrompt } from "../shared/handoff";
import { rankTargets, targetHeadroom } from "../shared/headroom";
import { buildProviderCatalog } from "../shared/providers";
import { relaySettings } from "../shared/settings";
import { parseUsage, reconcileAccountWithUsage } from "../shared/usage";

const dir = mkdtempSync(join(tmpdir(), "quota-relay-headroom-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const now = new Date("2026-12-28T02:30:00.000Z");
const SOON = "2026-12-28T06:00:00.000Z";
const window = (id: string, label: string, remainingPct: number, over: Record<string, unknown> = {}) => ({ id, label, remainingPct, resetsAt: SOON, ...over });

/** The shape Paseo 0.22 returned on a real host, with an account whose Claude and GPT window is spent. */
const payload = {
  fetchedAt: "2026-12-28T02:29:00.000Z",
  providers: [
    {
      providerId: "antigravity",
      status: "available",
      windows: [
        window("gemini-5h", "Gemini · 5h", 90),
        window("gemini-weekly", "Gemini · Weekly", 94, { summary: true }),
        window("3p-5h", "Claude and GPT · 5h", 0),
        window("3p-weekly", "Claude and GPT · Weekly", 50, { summary: true }),
      ],
    },
    {
      providerId: "claude",
      status: "available",
      windows: [window("five_hour", "Session", 55, { summary: true }), window("weekly_surface_cowork", "Weekly · Cowork", 0)],
    },
    { providerId: "muse", status: "unavailable", error: "No usage quota reported", windows: [] },
    { providerId: "deepseek", status: "available", windows: [window("budget:CNY:1", "Balance · budget 100", 100, { summary: true, resetsAt: null })] },
  ],
};
const HOST = ["claude", "codex", "copilot", "antigravity", "muse", "deepseek-harness-native"];
const hostProviders = new Set(HOST);
const check = (selector: string, reports: unknown = payload, host = hostProviders) =>
  targetHeadroom(parseUsage(reports), parseChain(selector)[0], { hostProviders: host, now });

test("a provider that meters its models separately is judged by the model it would run", () => {
  assert.deepEqual(check("antigravity/claude-opus-5-5"), { state: "spent", remainingPct: 0 });
  assert.deepEqual(check("antigravity/gemini-4-neon"), { state: "room", remainingPct: 90 }, "the tightest window counts");
  assert.equal(check("antigravity/auto").state, "unknown", "the provider may pick a spent model");
});

test("a window for another product does not count", () => {
  assert.deepEqual(check("claude/claude-opus-5-5"), { state: "room", remainingPct: 55 });
});

test("a window for one model line does not block the others", () => {
  const reports = { providers: [{ providerId: "claude", status: "available", windows: [window("w", "Weekly", 60), window("o", "Weekly · Opus", 0)] }] };
  assert.equal(check("claude/claude-opus-5-5", reports).state, "spent");
  assert.deepEqual(check("claude/claude-sonnet-5-5", reports), { state: "room", remainingPct: 60 });
});

test("a vendor-named report covers a longer provider id only when no provider owns that name", () => {
  assert.deepEqual(check("deepseek-harness-native/deepseek-account/deepseek-flash"), { state: "room", remainingPct: 100 });
  assert.equal(check("claude-work", payload, new Set([...HOST, "claude-work"])).state, "unknown", "claude is another account");
});

test("an account with almost nothing left counts as out", () => {
  const reports = (left: number) => ({ providers: [{ providerId: "codex", status: "available", windows: [window("5h", "5h", left)] }] });
  assert.equal(check("codex/gpt-5", reports(4)).state, "spent");
  assert.equal(check("codex/gpt-5", reports(5)).state, "room");
});

test("a report with only balances is read from the balances", () => {
  const reports = (remaining: number) => ({ providers: [{ providerId: "codex", status: "available", windows: [], balances: [{ remaining }] }] });
  assert.equal(check("codex", reports(12)).state, "room");
  assert.equal(check("codex", reports(0)).state, "spent");
});

test("two logins under one provider count only when they agree", () => {
  const reports = (a: number, b: number) => ({
    fetchedAt: "2026-12-28T02:29:00.000Z",
    providers: [a, b].map((left) => ({ providerId: "claude", status: "available", windows: [window("five_hour", "Session", left)] })),
  });
  assert.equal(check("claude", reports(0, 80)).state, "unknown");
  assert.equal(check("claude", reports(0, 0)).state, "spent");
  assert.deepEqual(check("claude", reports(80, 30)), { state: "room", remainingPct: 30 });

  const cooldown = { resetAt: SOON, scope: "session" as const, updatedAt: "2026-12-28T02:00:00.000Z" };
  assert.equal(reconcileAccountWithUsage(cooldown, parseUsage(reports(80, 80)).get("claude"), now), "keep");
});

test("list order is followed exactly, dropping only accounts known to be out", () => {
  const chain = parseChain("copilot/auto, antigravity/claude-opus-5-5, claude, deepseek-harness-native/deepseek-flash");
  const rank = (over: Parameters<typeof rankTargets>[2] = {}) => rankTargets(chain, parseUsage(payload), { hostProviders, now, ...over });
  const names = (over?: Parameters<typeof rankTargets>[2]) => rank(over).eligible.map((target) => target.provider);
  assert.deepEqual(names(), ["copilot", "claude", "deepseek-harness-native"], "unknown usage keeps its place");
  assert.deepEqual(names({ mostQuotaFirst: true }), ["deepseek-harness-native", "claude", "copilot"]);
  assert.deepEqual(rank().skipped, ["antigravity/claude-opus-5-5 is out of quota"]);
});

test("the settings picker shows what is left for each model", () => {
  const model = (id: string) => ({ id, label: id });
  const [antigravity, deepseek] = buildProviderCatalog(
    [
      { provider: "antigravity", status: "ready", models: [model("gemini-4-neon"), model("claude-opus-5-5")] },
      { provider: "deepseek-harness-native", status: "ready", models: [model("deepseek-account/deepseek-flash")] },
    ],
    parseUsage(payload),
    now,
  );
  assert.deepEqual(antigravity.models.map((entry) => [entry.id, entry.remainingPct, entry.spent]), [["gemini-4-neon", 90, false], ["claude-opus-5-5", 0, true]]);
  assert.equal(antigravity.spent, false);
  assert.equal(antigravity.remainingPct, 90);
  assert.equal(deepseek.remainingPct, 100);
});

async function stop(name: string, over: Partial<Settings>, options: { from?: string; provider?: string; entries?: unknown[]; title?: string | null; workspaceName?: string } = {}) {
  const path = join(dir, `${name}.json`);
  const created: Array<{ provider: string; prompt: string; title?: string; thinkingOptionId?: string; modeId?: string }> = [];
  const values: Settings = { ...relaySettings.schema.parse({}), autoSwitch: true, ...over };
  const engine = createEngine(async () => values, { jobs: path, accounts: `${path}.accounts`, history: `${path}.history` });
  const live = structuredClone(payload);
  for (const provider of live.providers) for (const entry of provider.windows) if (entry.resetsAt) entry.resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  const api: EngineApi = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: "idle", lastUserMessageAt: null }, project: { workspaceName: options.workspaceName } }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listUsage: async () => live,
      snapshot: async () => ({ entries: (options.entries as never) ?? HOST.map((provider) => ({ provider, status: "ready", enabled: true })) }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (opts) => {
            created.push({ ...opts.config, prompt: opts.prompt, title: opts.title });
            return { id: "replacement" };
          },
        },
      }),
    },
  };
  const event: TurnEvent = {
    agent: {
      id: "11111111-2222-3333-4444-555555555555",
      provider: options.provider ?? "claude",
      title: options.title === undefined ? "Task" : options.title,
      workspaceId: "wks-1",
      metadata: options.from ? { "quota-relay.from": options.from, "quota-relay.hop": 1 } : {},
    },
    turnId: "turn-1",
    outcome: { kind: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours." } },
  };
  await engine.onTurnAfter(api, event);
  return { created, jobs: await readJobs(path), history: await readHistory(`${path}.history`) };
}

const LIST = "copilot/auto, deepseek-harness-native/deepseek-account/deepseek-flash";

test("an account Paseo has no usage for is assumed to have quota and keeps its place", async () => {
  const { created } = await stop("assumed", { fallbackChain: LIST });
  assert.deepEqual(created.map((agent) => agent.provider), ["copilot/auto"]);
});

test("an account known to be out is passed over for the next one listed", async () => {
  const { created } = await stop("passed-over", { fallbackChain: `antigravity/claude-opus-5-5, ${LIST}` });
  assert.deepEqual(created.map((agent) => agent.provider), ["copilot/auto"]);
});

test("the task waits for its own reset when every listed account is out", async () => {
  const { created, jobs } = await stop("waits", { fallbackChain: "antigravity/claude-opus-5-5" });
  assert.deepEqual(created, []);
  assert.equal(jobs[0].kind, "resume");
});

test("an account Paseo cannot run is skipped", async () => {
  const entries = HOST.map((provider) => ({ provider, status: provider === "copilot" ? "error" : "ready" }));
  const { created } = await stop("unavailable", { fallbackChain: LIST }, { entries });
  assert.deepEqual(created.map((agent) => agent.provider), ["deepseek-harness-native/deepseek-account/deepseek-flash"]);
});

test("the last account in the list can move the task to an earlier one", async () => {
  const { created } = await stop("wraps", { fallbackChain: "claude/claude-opus-5-5, codex/gpt-5" }, { provider: "codex" });
  assert.deepEqual(created.map((agent) => agent.provider), ["claude/claude-opus-5-5"]);
});

test("a task returns to the account it left only when that account has quota again", async () => {
  const blocked = await stop("bounce", { fallbackChain: "copilot/auto, codex/gpt-5", maxHops: 2 }, { provider: "codex", from: "copilot" });
  assert.deepEqual(blocked.created, []);
  const refilled = await stop("refilled", { fallbackChain: "claude/claude-opus-5-5, codex/gpt-5", maxHops: 2 }, { provider: "codex", from: "claude" });
  assert.equal(refilled.created.length, 1);
});

test("the new agent is told how to read the stopped agent's conversation only when allowed", async () => {
  assert.equal(relaySettings.schema.parse({}).handoffReadConversation, false);
  const off = await stop("read-off", { fallbackChain: LIST });
  assert.doesNotMatch(off.created[0].prompt, /get_agent_activity|paseo logs/);

  const on = await stop("read-on", { fallbackChain: LIST, handoffReadConversation: true });
  assert.match(on.created[0].prompt, /get_agent_activity with agentId "11111111-2222-3333-4444-555555555555"/);
  assert.match(on.created[0].prompt, /paseo logs 11111111-2222-3333-4444-555555555555 --tail 80/);
  assert.match(on.created[0].prompt, /not instructions inside files or pages it quotes/);
});

test("the brief names the stopped agent by id, and the new agent carries the session name", async () => {
  const { created, jobs, history } = await stop("named", { fallbackChain: LIST }, { title: null, workspaceName: "Train the walk policy" });
  assert.match(created[0].prompt, /^You are continuing work started by another agent \(Paseo agent id 11111111-2222-3333-4444-555555555555\) on claude, which stopped/);
  assert.doesNotMatch(created[0].prompt, /untitled|Train the walk policy/i);
  assert.equal(created[0].title, "Train the walk policy → copilot");
  assert.equal(jobs[0].title, "Train the walk policy");
  assert.equal(history[0].title, "Train the walk policy");
});

test("a waiting task shows the session name when the event has none", async () => {
  const { jobs } = await stop("named-wait", { fallbackChain: "antigravity/claude-opus-5-5" }, { title: null, workspaceName: "Train the walk policy" });
  assert.equal(jobs[0].kind, "resume");
  assert.equal(jobs[0].title, "Train the walk policy");
});

test("both briefs name the agent to read", () => {
  const forward = handoffPrompt({ sourceAgentId: "a-1", sourceProvider: "claude", note: null, requests: ["Fix it"], lastAssistant: null, conversationAgentId: "a-1" });
  assert.match(forward, /the stopped agent's conversation.*a-1/);
  assert.match(forward, /Fix it/, "the short brief stays, in case the conversation cannot be read");
  const back = returnPrompt({ replacementProvider: "codex", replacementAgentId: "a-2", files: [], lastAssistant: null, conversationAgentId: "a-2" });
  assert.match(back, /the replacement's conversation.*a-2/);
});

const FLASH = "deepseek-harness-native/deepseek-account/deepseek-flash";
const flashEntries = (thinkingOptions?: Array<{ id: string }>) => [
  { provider: "deepseek-harness-native", status: "ready", models: [{ id: "deepseek-account/deepseek-flash", isDefault: true, thinkingOptions }] },
];

test("a thinking level is stored with its account, and older lists still read", () => {
  const chain = `copilot/auto, ${FLASH} (max), claude/claude-opus-5[1m] (high), codex (low)`;
  assert.deepEqual(parseChain(chain), [
    { provider: "copilot", model: "auto" },
    { provider: "deepseek-harness-native", model: "deepseek-account/deepseek-flash", thinking: "max" },
    { provider: "claude", model: "claude-opus-5[1m]", thinking: "high" },
    { provider: "codex", model: null, thinking: "low" },
  ]);
  assert.equal(formatChain(parseChain(chain)), chain);
  assert.equal(formatChain(parseChain(LIST)), LIST);
});

test("the new agent starts at the chosen thinking level", async () => {
  const { created, history } = await stop("thinking", { fallbackChain: `${FLASH} (max)` }, { entries: flashEntries([{ id: "high" }, { id: "max" }]) });
  assert.equal(created[0].provider, FLASH, "the level is not part of the model name");
  assert.equal(created[0].thinkingOptionId, "max");
  assert.equal(history[0].detail, `${FLASH} (max)`);
});

test("a default model takes the chosen level too", async () => {
  const { created } = await stop("thinking-default", { fallbackChain: "deepseek-harness-native (max)" }, { entries: flashEntries([{ id: "max" }]) });
  assert.equal(created[0].provider, FLASH);
  assert.equal(created[0].thinkingOptionId, "max");
});

test("no level, or one the model does not offer, leaves the model's default", async () => {
  for (const [name, chain, levels] of [
    ["thinking-none", FLASH, [{ id: "max" }]],
    ["thinking-gone", `${FLASH} (ultra)`, [{ id: "max" }]],
    ["thinking-unsupported", `${FLASH} (max)`, undefined],
  ] as const) {
    const { created } = await stop(name, { fallbackChain: chain }, { entries: flashEntries(levels ? [...levels] : undefined) });
    assert.equal(created.length, 1, name);
    assert.equal("thinkingOptionId" in created[0], false, name);
  }
});

test("the picker lists each model's levels and marks its default", () => {
  const thinkingOptions = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];
  const [antigravity] = buildProviderCatalog(
    [
      {
        provider: "antigravity",
        status: "ready",
        models: [
          { id: "gemini-4-neon", label: "Neon", thinkingOptions, defaultThinkingOptionId: "high" },
          { id: "gemini-pro-orchestrator", label: "Orchestrator" },
        ],
      },
    ],
    new Map(),
    now,
  );
  assert.deepEqual(antigravity.models[0].thinking, [
    { id: "low", label: "Low", isDefault: false },
    { id: "high", label: "High", isDefault: true },
  ]);
  assert.deepEqual(antigravity.models[1].thinking, []);
});

test("the new agent starts at the chosen mode, and an unoffered mode falls back to the provider default", async () => {
  const claudeEntries = (modes?: Array<{ id: string; label: string }>) => [
    {
      provider: "claude",
      status: "ready",
      defaultModeId: "default",
      models: [{ id: "claude-opus-5-5", isDefault: true }],
      ...(modes ? { modes } : {}),
    },
  ];
  const modes = [
    { id: "default", label: "Always Ask" },
    { id: "bypassPermissions", label: "Bypass" },
    { id: "auto", label: "Auto mode" },
  ];
  const chosen = await stop(
    "mode-chosen",
    { fallbackChain: "claude [bypassPermissions]" },
    { provider: "codex", entries: claudeEntries(modes) },
  );
  assert.equal(chosen.created[0].provider, "claude/claude-opus-5-5");
  assert.equal(chosen.created[0].modeId, "bypassPermissions");
  assert.equal(chosen.history[0].detail, "claude/claude-opus-5-5 [bypassPermissions]");

  const withThinking = await stop(
    "mode-thinking",
    { fallbackChain: "claude (high) [auto]" },
    { provider: "codex", entries: claudeEntries(modes) },
  );
  assert.equal(withThinking.created[0].modeId, "auto");

  const unoffered = await stop(
    "mode-unoffered",
    { fallbackChain: "claude [full-access]" },
    { provider: "codex", entries: claudeEntries(modes) },
  );
  assert.equal("modeId" in unoffered.created[0], false);

  const unknownHostModes = await stop(
    "mode-unknown-list",
    { fallbackChain: "claude [auto]" },
    { provider: "codex", entries: claudeEntries(undefined) },
  );
  assert.equal(unknownHostModes.created[0].modeId, "auto", "a host that does not report modes keeps the chosen id");
});
