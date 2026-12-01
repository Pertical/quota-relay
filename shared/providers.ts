import { hasHeadroom, type UsageInfo } from "./usage";

/** One model Paseo reports for a provider. */
export interface CatalogModel {
  id: string;
  label: string;
  isDefault: boolean;
}

/** One provider, with what its usage report says about selecting it. */
export interface CatalogProvider {
  provider: string;
  label: string;
  available: boolean;
  remainingPct: number | null;
  /** Known spent: the reported window has no room and has not reset yet. */
  spent: boolean;
  models: CatalogModel[];
}

/** The parts of Paseo's provider snapshot this plugin reads. */
export interface SnapshotModel {
  id: string;
  label: string;
  isSelectable?: boolean | null;
  isDefault?: boolean | null;
}

export interface SnapshotProvider {
  provider: string;
  label?: string | null;
  status?: string | null;
  enabled?: boolean | null;
  models?: readonly SnapshotModel[] | null;
}

/**
 * Turns Paseo's provider snapshot and usage report into the options a settings picker can show.
 * Unselectable models are dropped. A provider with unknown usage stays usable; a spent window
 * whose reset passed counts as unknown, since the report is likely stale.
 */
export function buildProviderCatalog(
  entries: readonly SnapshotProvider[],
  usage: Map<string, UsageInfo>,
  now: Date = new Date(),
): CatalogProvider[] {
  return entries.map((entry) => {
    const remainingPct = usage.get(entry.provider)?.remainingPct ?? null;
    return {
      provider: entry.provider,
      label: entry.label?.trim() ? entry.label : entry.provider,
      available: entry.status === "ready" && entry.enabled !== false,
      remainingPct,
      spent: !hasHeadroom(usage, entry.provider, 1, now),
      models: (entry.models ?? [])
        .filter((model) => model.isSelectable !== false)
        .map((model) => ({
          id: model.id,
          label: model.label.trim() || model.id,
          isDefault: model.isDefault === true,
        })),
    };
  });
}
