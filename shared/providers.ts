import { targetHeadroom } from "./headroom";
import type { UsageInfo } from "./usage";

/** A thinking level a model offers. Levels differ by model, and some models have none. */
export interface ThinkingLevel {
  id: string;
  label: string;
  isDefault: boolean;
}

/** An agent permission mode a provider offers (for example, Bypass or Auto mode). */
export interface CatalogMode {
  id: string;
  label: string;
  isDefault: boolean;
}

/** One model Paseo reports for a provider. */
export interface CatalogModel {
  id: string;
  label: string;
  isDefault: boolean;
  /** What is left for this model; one provider can meter its models separately. */
  remainingPct: number | null;
  spent: boolean;
  thinking: ThinkingLevel[];
}

/** One provider, with what its usage report says about selecting it. */
export interface CatalogProvider {
  provider: string;
  label: string;
  available: boolean;
  remainingPct: number | null;
  /** Known spent: no model has room, and nothing has reset yet. */
  spent: boolean;
  models: CatalogModel[];
  /** Agent modes this provider offers; empty when it reports none. */
  modes: CatalogMode[];
}

/** The parts of Paseo's provider snapshot this plugin reads. */
export interface SnapshotModel {
  id: string;
  label: string;
  isSelectable?: boolean | null;
  isDefault?: boolean | null;
  thinkingOptions?: ReadonlyArray<{ id: string; label?: string | null; isDefault?: boolean | null }> | null;
  defaultThinkingOptionId?: string | null;
}

export interface SnapshotProvider {
  provider: string;
  label?: string | null;
  status?: string | null;
  enabled?: boolean | null;
  models?: readonly SnapshotModel[] | null;
  modes?: ReadonlyArray<{ id: string; label?: string | null }> | null;
  defaultModeId?: string | null;
}

/**
 * Turns Paseo's provider snapshot and usage report into the options a settings picker can show.
 * Unselectable models are dropped. A provider with unknown usage stays usable; a spent window
 * whose reset passed counts as refilled, since the report is likely stale.
 */
export function buildProviderCatalog(
  entries: readonly SnapshotProvider[],
  usage: Map<string, UsageInfo>,
  now: Date = new Date(),
): CatalogProvider[] {
  const hostProviders = new Set(entries.map((entry) => entry.provider));
  return entries.map((entry) => {
    const headroom = (model: string | null) => {
      const { state, remainingPct } = targetHeadroom(usage, { provider: entry.provider, model }, { hostProviders, now });
      return { remainingPct, spent: state === "spent" };
    };
    const models = (entry.models ?? [])
      .filter((model) => model.isSelectable !== false)
      .map((model) => ({
        id: model.id,
        label: model.label.trim() || model.id,
        isDefault: model.isDefault === true,
        ...headroom(model.id),
        thinking: (model.thinkingOptions ?? []).map((option) => ({
          id: option.id,
          label: option.label?.trim() || option.id,
          isDefault: model.defaultThinkingOptionId ? option.id === model.defaultThinkingOptionId : option.isDefault === true,
        })),
      }));
    // The provider is as good as its best model: one spent model line does not rule out the rest.
    const known = models.map((model) => model.remainingPct).filter((left): left is number => left !== null);
    const overall =
      models.length > 0
        ? { remainingPct: known.length > 0 ? Math.max(...known) : null, spent: models.every((model) => model.spent) }
        : headroom(null);
    return {
      provider: entry.provider,
      label: entry.label?.trim() || entry.provider,
      available: entry.status === "ready" && entry.enabled !== false,
      ...overall,
      models,
      modes: (entry.modes ?? []).map((mode) => ({
        id: mode.id,
        label: mode.label?.trim() || mode.id,
        isDefault: entry.defaultModeId === mode.id,
      })),
    };
  });
}
