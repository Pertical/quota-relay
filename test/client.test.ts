import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "../node_modules/@getpaseo/plugin/dist/client/translations.js";
import { countdownParts, formatCountdown, workspaceBadgeInfo } from "../client/format";
import {
  isRtlLocale,
  localizeError,
  localizeHistoryDetail,
  localizeScope,
  relayMessages,
  SUPPORTED_LOCALES,
  type RelayTranslate,
} from "../client/i18n";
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
    "@getpaseo/plugin/client": { defineTranslations, useTranslation, useSubscription: () => undefined },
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
    "On — add accounts in Settings → Plugins → Quota Relay",
  );
  assert.equal(
    handoffToggleDetail("ready", { enabled: true, autoSwitch: true, maxHops: 0 }, ["codex"]),
    "On — maximum handoffs is 0 in Settings → Plugins → Quota Relay",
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
  assert.deepEqual(
    workspaceBadgeInfo(
      [
        base({ agentId: "agent-a", kind: "handoff", status: "sent", handoffAgentId: "agent-b", handoffTarget: "antigravity/gemini-4" }),
        base({ agentId: "agent-b", kind: "handoff", status: "sent", handoffAgentId: "agent-c", handoffTarget: "deepseek/flash" }),
      ],
      "wks-1",
    ),
    { kind: "handoff", count: 1, provider: "deepseek", tone: "success" },
  );
});

test("all nine Paseo locales validate, resolve plurals, and localize scopes, errors, and history details", () => {
  assert.equal(SUPPORTED_LOCALES.length, 9);
  assert.equal(isRtlLocale("ar"), true);
  assert.equal(isRtlLocale("ar-SA"), true);
  assert.equal(isRtlLocale("en"), false);

  for (const locale of SUPPORTED_LOCALES) {
    const runtime = new PluginTranslationRuntime({
      getLocale: () => locale,
      subscribe: () => () => {},
    });
    const t: RelayTranslate = (key, ...args) => runtime.t(relayMessages, key, ...args);
    assert.ok(t("sidebar.waiting", { count: 1 }).includes("1"), locale);
    assert.ok(t("sidebar.waiting", { count: 2 }).includes("2"), locale);
    assert.ok(t("settings.hopCount", { count: 5 }).includes("5"), locale);
    assert.ok(localizeScope("session", t), locale);
    assert.ok(localizeError("Could not send (TIMEOUT)", t)?.includes("TIMEOUT"), locale);
    assert.equal(localizeError("Sub-agents cannot be handed off", t) !== null, true, locale);
    assert.ok(localizeHistoryDetail("the limit reset early", t), locale);
    assert.ok(t("settings.modeLabel"), locale);
    assert.ok(t("settings.modeHint"), locale);
    assert.ok(t("badge.resumesDue"), locale);
    assert.ok(localizeHistoryDetail("2 replacements archived", t)?.includes("2"), locale);
    assert.equal(localizeHistoryDetail("codex/gpt-5", t), "codex/gpt-5");
    runtime.dispose();
  }

  const zhRuntime = new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => () => {} });
  const tZh: RelayTranslate = (key, ...args) => zhRuntime.t(relayMessages, key, ...args);
  assert.equal(localizeError("Could not send (TIMEOUT)", tZh), "发送失败（TIMEOUT）");
  assert.equal(localizeScope("weekly", tZh), "每周");
  zhRuntime.dispose();

  const arRuntime = new PluginTranslationRuntime({ getLocale: () => "ar", subscribe: () => () => {} });
  const tAr: RelayTranslate = (key, ...args) => arRuntime.t(relayMessages, key, ...args);
  assert.match(tAr("badge.handoff", { provider: "codex" }), /←/);
  arRuntime.dispose();

  const frRuntime = new PluginTranslationRuntime({ getLocale: () => "fr", subscribe: () => () => {} });
  const tFr: RelayTranslate = (key, ...args) => frRuntime.t(relayMessages, key, ...args);
  assert.equal(tFr("screen.on"), "Activé");
  assert.equal(tFr("screen.off"), "Désactivé");
  frRuntime.dispose();

  const ptRuntime = new PluginTranslationRuntime({ getLocale: () => "pt-BR", subscribe: () => () => {} });
  const tPt: RelayTranslate = (key, ...args) => ptRuntime.t(relayMessages, key, ...args);
  assert.equal(tPt("screen.on"), "Ativado");
  assert.equal(tPt("screen.off"), "Desativado");
  ptRuntime.dispose();
});

test("manifest translations and OVERVIEW files cover all nine locales cleanly", () => {
  const manifestUrl = new URL("../paseo-plugin.json", import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8")) as {
    media: string[];
    translations: Record<string, { description: string; media: string[] }>;
  };
  for (const rel of manifest.media) {
    assert.ok(existsSync(new URL(`../${rel}`, import.meta.url)), `missing default media ${rel}`);
  }
  for (const locale of SUPPORTED_LOCALES) {
    if (locale === "en") continue;
    const entry = manifest.translations[locale];
    assert.ok(entry?.description, `missing description for ${locale}`);
    assert.equal(entry.media.length, 3, `expected 3 media items for ${locale}`);
    for (const rel of entry.media) {
      assert.ok(existsSync(new URL(`../${rel}`, import.meta.url)), `missing media ${rel}`);
    }
    const overviewPath = new URL(`../OVERVIEW.${locale}.md`, import.meta.url);
    assert.ok(existsSync(overviewPath), `missing OVERVIEW.${locale}.md`);
    const body = readFileSync(overviewPath, "utf8");
    assert.doesNotMatch(body, /paseo plugin add|npm install|\bnpm i\b/);
  }
  assert.doesNotMatch(readFileSync(new URL("../OVERVIEW.md", import.meta.url), "utf8"), /paseo plugin add|npm install|\bnpm i\b/);
});
