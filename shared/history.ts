import { z } from "zod";

export const HistoryOutcomeSchema = z.enum([
  "resumed",
  "handed-off",
  "returned",
  "reclaimed",
  "gave-up",
  "cancelled",
]);

export const HistoryEntrySchema = z.object({
  at: z.string(),
  agentId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  outcome: HistoryOutcomeSchema,
  /** The provider a handoff went to, or why the plugin stopped. */
  detail: z.string().nullable().default(null),
});

export type HistoryEntry = z.output<typeof HistoryEntrySchema>;

/** Entries older than this are dropped on every read and write. */
export const HISTORY_WINDOW_MS = 24 * 3_600_000;
export const HISTORY_MAX_ENTRIES = 50;

/** The entries still inside the window, newest first. */
export function recentHistory(entries: HistoryEntry[], now: number = Date.now()): HistoryEntry[] {
  return entries
    .filter((entry) => now - Date.parse(entry.at) < HISTORY_WINDOW_MS)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, HISTORY_MAX_ENTRIES);
}
