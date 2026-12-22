import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Accounts } from "../shared/accounts";
import { MAX_STATE_BYTES, quarantine, storePath } from "./jobs";

const FileSchema = z.object({
  version: z.literal(1),
  accounts: z.record(
    z.string(),
    z.object({ resetAt: z.string(), scope: z.string().optional(), updatedAt: z.string() }),
  ),
});

export function accountsPath(): string {
  return join(dirname(storePath()), "accounts.json");
}

/** Account cooldowns outlive a plugin restart: a 5-hour window is longer than a reload. */
export async function readAccounts(path = accountsPath()): Promise<Accounts> {
  let raw: string;
  try {
    if ((await stat(path)).size > MAX_STATE_BYTES) {
      await quarantine(path, "file is implausibly large");
      return {};
    }
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[quota-relay] could not read accounts", (error as { code?: string }).code ?? "error");
    }
    return {};
  }
  try {
    return FileSchema.parse(JSON.parse(raw)).accounts as Accounts;
  } catch (error) {
    await quarantine(path, error);
    return {};
  }
}

export async function writeAccounts(accounts: Accounts, path = accountsPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ version: 1, accounts }, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}
