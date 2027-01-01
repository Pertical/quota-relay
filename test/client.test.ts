import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";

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
    "@getpaseo/plugin/client": {},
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
  assert.deepEqual(await register(bundle, "ios"), [...always, "addSidebarHeaderItem"]);
  assert.deepEqual(await register(bundle, "android"), [...always, "addSidebarHeaderItem"]);
  assert.deepEqual(await register(bundle, "web"), [...always, "addSidebarFooterItem"]);
});

test("the client bundle has no class syntax, which stops a plugin loading in the phone apps", async () => {
  assert.doesNotMatch(await bundleClient(), /(^|[=(,;{}\s])class(\s+[A-Za-z_$][\w$]*)?(\s+extends\s+[^{]+)?\s*\{/m);
});
