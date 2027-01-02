import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProviderCatalog } from "../shared/providers";

const now = new Date("2026-11-25T03:00:00.000Z");
const usage = new Map([
  ["claude", { remainingPct: 0, resetsAt: "2026-11-25T05:00:00.000Z" }],
  ["codex", { remainingPct: 50, resetsAt: null }],
  ["stale", { remainingPct: 0, resetsAt: "2026-11-25T02:00:00.000Z" }],
]);

test("the catalog exposes models and marks spent providers", () => {
  const catalog = buildProviderCatalog(
    [
      {
        provider: "claude",
        label: "Claude",
        status: "ready",
        enabled: true,
        modes: [
          { id: "default", label: "Always Ask" },
          { id: "bypassPermissions", label: "Bypass" },
        ],
        defaultModeId: "default",
        models: [
          { id: "opus", label: "Opus", isDefault: true },
          { id: "hidden", label: "Hidden", isSelectable: false },
        ],
      },
      { provider: "codex", label: "Codex", status: "ready", enabled: true, models: [] },
      { provider: "relay", label: "Relay", status: "ready", enabled: true, models: [{ id: "r1", label: "Relay One" }] },
      { provider: "stale", label: "Stale", status: "ready", enabled: true, models: [] },
      { provider: "off", label: "Off", status: "unavailable", enabled: false, models: [] },
      { provider: "trimmed", label: "  Trimmed Name  ", status: "ready", enabled: true, models: [] },
    ],
    usage,
    now,
  );
  const byProvider = new Map(catalog.map((provider) => [provider.provider, provider]));

  const claude = byProvider.get("claude");
  assert.ok(claude);
  assert.equal(claude.spent, true);
  assert.equal(claude.remainingPct, 0);
  assert.deepEqual(claude.models.map((model) => model.id), ["opus"], "unselectable models are dropped");
  assert.equal(claude.models[0]?.isDefault, true);
  assert.deepEqual(claude.modes, [
    { id: "default", label: "Always Ask", isDefault: true },
    { id: "bypassPermissions", label: "Bypass", isDefault: false },
  ]);

  const codex = byProvider.get("codex");
  assert.ok(codex);
  assert.equal(codex.spent, false, "a reported window with room is selectable");
  assert.deepEqual(codex.modes, [], "providers without modes stay usable with an empty mode list");

  const relay = byProvider.get("relay");
  assert.ok(relay);
  assert.equal(relay.spent, false, "unknown usage stays selectable");
  assert.equal(relay.remainingPct, null);

  const stale = byProvider.get("stale");
  assert.ok(stale);
  assert.equal(stale.spent, false, "a spent window whose reset passed is stale, not blocking");

  const off = byProvider.get("off");
  assert.ok(off);
  assert.equal(off.available, false);
  assert.equal(off.label, "Off");

  assert.equal(byProvider.get("trimmed")?.label, "Trimmed Name");
});
