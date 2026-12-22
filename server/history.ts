import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { HistoryEntrySchema, recentHistory, type HistoryEntry } from "../shared/history";
import { quarantine, readStateText, storePath } from "./jobs";

const FileSchema = z.object({ version: z.literal(1), entries: z.array(z.unknown()) });

export function historyPath(): string {
  return join(dirname(storePath()), "history.json");
}

export async function readHistory(path = historyPath()): Promise<HistoryEntry[]> {
  const raw = await readStateText(path, "history");
  if (raw === null) return [];
  try {
    const file = FileSchema.parse(JSON.parse(raw));
    return recentHistory(
      file.entries.flatMap((entry) => {
        const parsed = HistoryEntrySchema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      }),
    );
  } catch (error) {
    await quarantine(path, error);
    return [];
  }
}

export async function appendHistory(entries: HistoryEntry[], path = historyPath()): Promise<HistoryEntry[]> {
  const kept = recentHistory(entries);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ version: 1, entries: kept }, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return kept;
}
