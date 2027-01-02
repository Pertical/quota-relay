import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { countdownParts, formatCountdown, workspaceBadgeInfo } from "../client/format";
import { handoffToggleDetail, resumeToggleDetail } from "../client/toggle";
import type { JobView } from "../shared/rpc";

/** Bundles the client entry with the syntax limits Paseo uses for its phone apps. */
async function bundleClient(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../index.client.tsx", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "neutral",
    target: "es2020",
    supported: { "async-await": false },
    jsx: "automatic",
    external: ["react", "react/*", "react-native", "@tanstack/react-query", "zod", "@getpaseo/*"],
  });
  return result.outputFiles[0].text;
}

/** Runs the bundle as the app for `os` would, and returns what it registered. */
async function register(bundle: string, os: string): Promise<string[]> {
  const modules: Record<string, unknown> = {
    react: await import("react"),
    "react/jsx-runtime": await import("react/jsx-runtime"),
    "react-native": { Platform: { OS: os } },
    "@tanstack/react-query": {},
    zod: await import("zod"),
    "@getpaseo/plugin": await import("@getpaseo/plugin"),
    "@getpaseo/plugin/client": { defineTranslations, useTranslation },
    "@getpaseo/plugin/client/ui": {},
  };
  const module = { exports: {} as { default?: (client: unknown) => unknown } };
  new Function("require", "module", "exports", bundle)(
    (name: string) => {
      assert.ok(name in modules, `unexpected import ${name}`);
      return modules[name];
    },
    module,
    module.exports,
  );
  const calls: string[] = [];
  const client = new Proxy({}, { get: (_, method) => () => void calls.push(String(method)) });
  module.exports.default?.(client);
  return calls;
}

test("the sidebar row is a header item in the phone apps and a footer item elsewhere", async () => {
  const bundle = await bundleClient();
  const always = ["addScreen", "addSettingsScreen"];
  const extras = [
    "addWorkspaceRowBadgeItem",
    "addSlashCommand",
    "addCommandCenterItem",
    "addCommandCenterItem",
    "addCommandCenterItem",
  ];
  assert.deepEqual(await register(bundle, "ios"), [...always, "addSidebarHeaderItem", ...extras]);
  assert.deepEqual(await register(bundle, "android"), [...always, "addSidebarHeaderItem", ...extras]);
  assert.deepEqual(await register(bundle, "web"), [...always, "addSidebarFooterItem", ...extras]);
});

test("the client bundle has no class syntax, which stops a plugin loading in the phone apps", async () => {
  assert.doesNotMatch(await bundleClient(), /(^|[=(,;{}\s])class(\s+[A-Za-z_$][\w$]*)?(\s+extends\s+[^{]+)?\s*\{/m);
});

test("resume toggle detail covers loading, unavailable, on, and off", () => {
  assert.equal(resumeToggleDetail("loading", null), "Loading settings…");
  assert.equal(resumeToggleDetail("error", null), "Settings are unavailable");
  assert.equal(resumeToggleDetail("ready", { enabled: true }), "On");
  assert.equal(resumeToggleDetail("ready", { enabled: false }), "Off — nothing is scheduled or sent");
});

test("handoff toggle detail reflects master switch, handoff state, chain, and maxHops", () => {
  assert.equal(handoffToggleDetail("loading", null, []), "Loading settings…");
  assert.equal(handoffToggleDetail("error", null, []), "Settings are unavailable");
  assert.equal(
    handoffToggleDetail("ready", { enabled: false, autoSwitch: false, maxHops: 1 }, ["codex"]),
    "Off — turn on automatic resumes first",
  );
  assert.equal(
    handoffToggleDetail("ready", { enabled: false, autoSwitch: true, maxHops: 1 }, ["codex"]),
    "Paused while automatic resumes are off",
  );
  assert.equal(
    handoffToggleDetail("ready", { enabled: true, autoSwitch: false, maxHops: 1 }, ["codex"]),
    "Off — stopped agents wait for their reset",
  );
  assert.equal(
    handoffToggleDetail("ready", { enabled: true, autoSwitch: true, maxHops: 1 }, []),
    "On — add accounts in Settings → Quota Relay",
  );
  assert.equal(
    handoffToggleDetail("ready", { enabled: true, autoSwitch: true, maxHops: 0 }, ["codex"]),
    "On — maximum handoffs is 0 in Settings → Quota Relay",
  );
  assert.equal(
    handoffToggleDetail("ready", { enabled: true, autoSwitch: true, maxHops: 1 }, ["claude", "codex"]),
    "On · claude, codex",
  );
});

test("countdown formatting handles past, soon, minutes, hours, and days", () => {
  const now = Date.parse("2027-01-02T00:00:00.000Z");
  assert.equal(countdownParts("bad", now), null);
  assert.equal(countdownParts("2027-01-01T23:59:00.000Z", now), null);
  assert.equal(formatCountdown("2027-01-02T00:00:30.000Z", undefined, now), "in <1m");
  assert.equal(formatCountdown("2027-01-02T00:14:00.000Z", undefined, now), "in 14m");
  assert.equal(formatCountdown("2027-01-02T02:00:00.000Z", undefined, now), "in 2h");
  assert.equal(formatCountdown("2027-01-02T02:10:00.000Z", undefined, now), "in 2h 10m");
  assert.equal(formatCountdown("2027-01-05T00:00:00.000Z", undefined, now), "in 3d");
  assert.equal(formatCountdown("2027-01-05T04:00:00.000Z", undefined, now), "in 3d 4h");
});

test("workspaceBadgeInfo prioritizes confirm over resume over handoff", () => {
  const base = (over: Partial<JobView>): JobView => ({
    agentId: "a",
    provider: "claude",
    title: "Task",
    projectName: "own",
    workspaceId: "wks-1",
    kind: "resume",
    handoffAgentId: null,
    handoffTarget: null,
    dueAt: "2027-01-02T01:00:00.000Z",
    attempts: 0,
    status: "pending",
    returnedAt: null,
    ...over,
  });

  assert.equal(workspaceBadgeInfo([], "wks-1"), null);
  assert.equal(workspaceBadgeInfo([base({ workspaceId: "wks-2" })], "wks-1"), null);
  assert.deepEqual(
    workspaceBadgeInfo(
      [
        base({ agentId: "h", kind: "handoff", status: "sent", handoffAgentId: "rep", handoffTarget: "codex/gpt-6" }),
        base({ agentId: "r", kind: "resume", dueAt: "2027-01-02T02:00:00.000Z" }),
        base({ agentId: "c", kind: "confirm" }),
      ],
      "wks-1",
    ),
    { kind: "confirm", count: 1, tone: "warning" },
  );
  assert.deepEqual(
    workspaceBadgeInfo(
      [
        base({ agentId: "r1", kind: "resume", dueAt: "2027-01-02T02:00:00.000Z" }),
        base({ agentId: "r2", kind: "resume", dueAt: "2027-01-02T01:00:00.000Z" }),
      ],
      "wks-1",
    ),
    { kind: "resume", count: 2, dueAt: "2027-01-02T01:00:00.000Z", tone: "info" },
  );
  assert.deepEqual(
    workspaceBadgeInfo(
      [base({ agentId: "h", kind: "handoff", status: "sent", handoffAgentId: "rep", handoffTarget: "antigravity/gemini-4" })],
      "wks-1",
    ),
    { kind: "handoff", count: 1, provider: "antigravity", tone: "success" },
  );
  assert.deepEqual(
    workspaceBadgeInfo(
      [base({ agentId: "h", kind: "handoff", status: "sent", handoffAgentId: "rep", returnedAt: "2027-01-02T00:10:00.000Z" })],
      "wks-1",
    ),
    { kind: "reviewing", count: 1, tone: "success" },
  );
});
