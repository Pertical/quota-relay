import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import {
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useAutosave } from "./autosave";
import { formatChain, parseChain, type FallbackTarget } from "../shared/handoff";
import type { CatalogModel, CatalogProvider } from "../shared/providers";
import { checkChainRpc, providerCatalogRpc } from "../shared/rpc";
import { MAX_HOPS_LIMIT, relaySettings, type Settings } from "../shared/settings";

const HOP_OPTIONS = Array.from({ length: MAX_HOPS_LIMIT + 1 }, (_, hops) => {
  return {
    value: String(hops),
    label: hops === 0 ? "No handoffs" : hops === 1 ? "1 handoff" : `${hops} handoffs`,
  };
});

/** The select's value for "no level chosen". Levels are ids such as `high`, so this cannot be one. */
const DEFAULT_THINKING = "(default)";

const MAX_CHAIN_CHARS = 400;
const MAX_NOTE_CHARS = 2000;
/** How long after the last keystroke a text field saves itself. */
const TYPING_PAUSE_MS = 800;

/** Text typed but not saved yet. */
interface Draft {
  chain?: string;
  note?: string;
}

/** The settings a draft would save, or an error for the field that is too long. */
function draftPatch(draft: Draft): { patch: Partial<Settings>; chainError: string | null; noteError: string | null } {
  const chain = draft.chain?.trim();
  const note = draft.note?.trim();
  const chainError = chain !== undefined && chain.length > MAX_CHAIN_CHARS ? `Not saved: ${MAX_CHAIN_CHARS} characters at most.` : null;
  const noteError = note !== undefined && note.length > MAX_NOTE_CHARS ? `Not saved: ${MAX_NOTE_CHARS} characters at most.` : null;
  return {
    patch: {
      ...(chain !== undefined && !chainError ? { fallbackChain: chain } : {}),
      ...(note !== undefined && !noteError ? { handoffNote: note || null } : {}),
    },
    chainError,
    noteError,
  };
}

/** Which account row the picker is editing, and which provider step it is on. */
type Chooser = { index: number | null };

/** One line naming chain entries a handoff could not use, or null when the chain looks fine. */
function chainWarning(check: { unknown: string[]; unavailable: string[]; checked: boolean } | undefined): string | null {
  if (!check?.checked) return null;
  const parts: string[] = [];
  if (check.unknown.length > 0) parts.push(`Not a provider on this host: ${check.unknown.join(", ")}`);
  if (check.unavailable.length > 0) parts.push(`Not available right now: ${check.unavailable.join(", ")}`);
  return parts.length > 0 ? parts.join(". ") : null;
}

function usageStatus(usage: { spent: boolean; remainingPct: number | null }): string {
  if (usage.spent) return "out of quota";
  if (usage.remainingPct === null) return "usage unknown";
  return `${Math.round(usage.remainingPct)}% left`;
}

function providerStatus(provider: CatalogProvider): string {
  return provider.available ? usageStatus(provider) : "unavailable";
}

function providerHint(provider: CatalogProvider): string {
  const models =
    provider.models.length === 0
      ? "default model only"
      : `${provider.models.length} model${provider.models.length === 1 ? "" : "s"}`;
  return `${providerStatus(provider)} · ${models}`;
}

export function RelaySettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(relaySettings);
  const checkChain = useRpc(checkChainRpc);
  const providerCatalog = useRpc(providerCatalogRpc);
  const toast = useToast();
  const chain = useRef<SettingsInputHandle>(null);
  const note = useRef<SettingsInputHandle>(null);
  const [chooser, setChooser] = useState<Chooser | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const { pending, change, flush } = useAutosave<Settings>(settings, (ok, changed) => {
    if (!ok) toast.show("Could not save. Showing the latest saved settings.", { variant: "error" });
    // A switch shows its own state; the list and the text fields need to say they were saved.
    else if ("fallbackChain" in changed || "handoffNote" in changed) toast.show("Saved", { variant: "success" });
  });

  const savedChain = settings.status === "ready" ? settings.values.fallbackChain : "";
  const switching = settings.status === "ready" && settings.values.autoSwitch;

  const check = useQuery({
    queryKey: ["quota-relay", "check-chain", savedChain],
    queryFn: () => checkChain({ chain: savedChain }),
    enabled: switching && savedChain.trim().length > 0,
    staleTime: 5 * 60_000,
  });
  const catalog = useQuery({
    queryKey: ["quota-relay", "providers"],
    queryFn: () => providerCatalog({}),
    enabled: switching,
    staleTime: 5 * 60_000,
  });

  // Reset wipes every setting, so it takes a second tap.
  const [confirmReset, setConfirmReset] = useState(false);

  // Text fields save once typing pauses, or when the screen closes before that.
  const unsaved = useRef({ draft, flush });
  unsaved.current = { draft, flush };
  useEffect(() => {
    if (draft.chain === undefined && draft.note === undefined) return;
    const { patch, chainError, noteError } = draftPatch(draft);
    if (Object.keys(patch).length === 0) return;
    const timer = setTimeout(() => {
      change(patch);
      // Text that is too long stays a draft, so it is not lost while it is shortened.
      setDraft((current) => ({
        ...(current.chain !== undefined && (chainError || current.chain !== draft.chain) ? { chain: current.chain } : {}),
        ...(current.note !== undefined && (noteError || current.note !== draft.note) ? { note: current.note } : {}),
      }));
    }, TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [draft]);
  useEffect(
    () => () => {
      const { patch } = draftPatch(unsaved.current.draft);
      if (Object.keys(patch).length > 0) unsaved.current.flush(patch);
    },
    [],
  );

  // Show a value saved elsewhere, but never replace text that is being typed.
  const shown = settings.status === "ready" ? { ...settings.values, ...pending } : null;
  const shownChain = shown?.fallbackChain ?? "";
  const shownNote = shown?.handoffNote ?? "";
  useEffect(() => {
    if (draft.chain === undefined && chain.current && chain.current.getText().trim() !== shownChain) chain.current.replaceText(shownChain);
    if (draft.note === undefined && note.current && note.current.getText().trim() !== shownNote) note.current.replaceText(shownNote);
  }, [shownChain, shownNote, draft]);

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Quota Relay">
        <SettingsCard>
          <Text style={{ color: theme.colors.foreground }}>
            {settings.status === "loading" ? "Loading…" : "Settings are unavailable."}
          </Text>
          {settings.status !== "loading" ? (
            <SettingsAction
              label="Quota Relay settings"
              hint={settings.error}
              actionLabel={confirmReset ? "Tap again to reset all settings" : "Reset"}
              onPress={() => {
                if (!confirmReset) {
                  setConfirmReset(true);
                  return;
                }
                setConfirmReset(false);
                void settings.reset();
              }}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values: Settings = { ...settings.values, ...pending };
  const rows = parseChain(values.fallbackChain);
  const draftErrors = draftPatch(draft);
  const buttonStyle = {
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: theme.colors.surface2,
  };
  const buttonText = { color: theme.colors.foreground, fontSize: 13 };
  const removeText = { color: theme.colors.statusDanger, fontSize: 13 };
  const saveRows = (next: FallbackTarget[]) => {
    const fallbackChain = formatChain(next);
    if (fallbackChain.length > MAX_CHAIN_CHARS) {
      toast.show(`The accounts list is too long (${MAX_CHAIN_CHARS} characters max).`, { variant: "error" });
      return;
    }
    change({ fallbackChain });
  };

  const providers = catalog.data?.providers ?? [];
  const byProvider = new Map(providers.map((provider) => [provider.provider, provider]));
  const usedProviders = new Set(rows.map((row) => row.provider));
  const pickerReady = catalog.data?.checked === true && providers.length > 0;
  const catalogLoading = switching && catalog.isPending;
  const catalogUnavailable =
    catalog.isError || catalog.data?.checked === false || (pickerReady === false && catalog.data !== undefined);

  const providerFor = (providerId: string): CatalogProvider =>
    byProvider.get(providerId) ?? {
      provider: providerId,
      label: `${providerId} (not on this host)`,
      available: false,
      remainingPct: null,
      spent: false,
      models: [],
    };

  const accountLabel = (row: FallbackTarget): string => {
    const provider = byProvider.get(row.provider);
    const model = row.model
      ? provider?.models.find((entry) => entry.id === row.model)?.label ?? `${row.model} (not listed)`
      : "Default model";
    return `${provider?.label ?? row.provider} · ${model}`;
  };

  /** The model a row would run: the one chosen, or the provider's default. */
  const modelFor = (row: FallbackTarget): CatalogModel | undefined => {
    const models = byProvider.get(row.provider)?.models ?? [];
    return row.model ? models.find((entry) => entry.id === row.model) : models.find((entry) => entry.isDefault) ?? models[0];
  };

  /** The levels to offer for a row, or none when its model has no choice of level. */
  const thinkingOptions = (row: FallbackTarget): Array<{ value: string; label: string }> => {
    const levels = modelFor(row)?.thinking ?? [];
    const unlisted = row.thinking !== undefined && !levels.some((level) => level.id === row.thinking);
    if (levels.length === 0 && !unlisted) return [];
    const standard = levels.find((level) => level.isDefault);
    return [
      { value: DEFAULT_THINKING, label: standard ? `Default (${standard.label})` : "Default" },
      ...levels.map((level) => ({ value: level.id, label: level.label })),
      ...(unlisted && row.thinking ? [{ value: row.thinking, label: `${row.thinking} (not offered)` }] : []),
    ];
  };

  const chooseThinking = (index: number, value: string) => {
    saveRows(
      rows.map((entry, at) => {
        if (at !== index) return entry;
        const { thinking: _previous, ...rest } = entry;
        return value === DEFAULT_THINKING ? rest : { ...rest, thinking: value };
      }),
    );
  };

  const accountHint = (row: FallbackTarget, index: number): string => {
    const provider = byProvider.get(row.provider);
    // A chosen or default model can be metered apart from the rest of its provider.
    const model = modelFor(row);
    const status = !provider ? "not on this host" : provider.available && model ? usageStatus(model) : providerStatus(provider);
    return `Account ${index + 1}${index === 0 ? " · tried first" : ""} · ${status}`;
  };

  const anyEligible = providers.some((provider) => provider.available && !provider.spent);
  const canAdd = providers.some(
    (provider) => provider.available && !provider.spent && !usedProviders.has(provider.provider),
  );
  const addHint = canAdd
    ? "Pick a provider and model. Only accounts with quota left, or relays with unknown usage, are offered."
    : anyEligible
      ? "Every account with quota left is already in the list."
      : "No accounts with quota left are available right now.";

  const orderOptions = rows.map((_, index) => ({
    value: String(index + 1),
    label: index === 0 ? "1 (first)" : String(index + 1),
  }));

  const chooserIndex = chooser?.index ?? null;
  const chooserRow = chooserIndex !== null ? rows[chooserIndex] ?? null : null;
  const chooserCurrentProvider = chooserRow?.provider ?? null;
  const chooserCurrentModel = chooserRow?.model ?? null;
  const usedByOthers = new Set(
    rows.filter((_, index) => index !== chooserIndex).map((row) => row.provider),
  );

  const chooserProviders: CatalogProvider[] = [];
  if (chooser) {
    for (const provider of providers) {
      if (provider.provider !== chooserCurrentProvider) {
        if (!provider.available || provider.spent || usedByOthers.has(provider.provider)) continue;
      }
      chooserProviders.push(provider);
    }
    if (chooserCurrentProvider && !providers.some((provider) => provider.provider === chooserCurrentProvider)) {
      chooserProviders.unshift(providerFor(chooserCurrentProvider));
    }
  }

  const modelsFor = (provider: CatalogProvider) => {
    const models = [...provider.models];
    if (
      provider.provider === chooserCurrentProvider &&
      chooserCurrentModel &&
      !models.some((model) => model.id === chooserCurrentModel)
    ) {
      models.push({
        id: chooserCurrentModel,
        label: `${chooserCurrentModel} (not listed)`,
        isDefault: false,
        remainingPct: null,
        spent: false,
        thinking: [],
      });
    }
    return models;
  };

  const removeRow = (index: number) => saveRows(rows.filter((_, at) => at !== index));

  const moveRow = (from: number, to: number) => {
    if (to < 0 || to >= rows.length || from === to) return;
    const next = [...rows];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    saveRows(next);
  };

  const chooseModel = (provider: string, model: string | null) => {
    if (!chooser) return;
    const row: FallbackTarget = { provider, model };
    // Keep the chosen level when the new model offers it too; levels differ from model to model.
    const level = chooserRow?.thinking;
    if (level && modelFor(row)?.thinking.some((entry) => entry.id === level)) row.thinking = level;
    saveRows(chooser.index === null ? [...rows, row] : rows.map((entry, index) => (index === chooser.index ? row : entry)));
    setChooser(null);
  };

  return (
    <>
      <SettingsSection title="Resume">
        <SettingsCard>
          <SettingsSwitch
            label="Automatic resumes"
            hint="When an agent stops at a usage limit, continue it once the limit resets."
            value={values.enabled}
            onValueChange={(enabled) => change({ enabled })}
          />
          <SettingsSwitch
            label="Also resume after a connection failure"
            hint="When a turn fails because the network dropped, continue the same agent after 1, 3, 10, then 30 minutes. Never switches accounts."
            value={values.resumeAfterDisconnect}
            disabled={!values.enabled}
            onValueChange={(resumeAfterDisconnect) => change({ resumeAfterDisconnect })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Switch accounts"
        info="Instead of waiting, start a new agent on another account that still has quota. It gets a short brief: your recent requests and the files the stopped agent edited."
      >
        <SettingsCard>
          <SettingsSwitch
            label="Switch account instead of waiting"
            hint="Spends the other account's tokens. Short rate-limit blips never switch."
            value={values.autoSwitch}
            disabled={!values.enabled}
            onValueChange={(autoSwitch) => change({ autoSwitch })}
          />
          {values.autoSwitch ? (
            <>
              {catalogLoading ? (
                <SettingsInput
                  label="Accounts"
                  hint="Loading Paseo's providers and models…"
                  initialValue=""
                  disabled
                  onChangeText={() => {}}
                />
              ) : pickerReady ? (
                <>
                  {rows.map((row, index) => (
                    <View key={`${index}-${row.provider}`} style={{ gap: 8 }}>
                      <SettingsRow label={accountLabel(row)} hint={accountHint(row, index)}>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Change ${accountLabel(row)}`}
                            style={({ pressed }) => [buttonStyle, pressed ? { opacity: 0.7 } : null]}
                            onPress={() => setChooser({ index })}
                          >
                            <Text style={buttonText}>Change</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Remove account ${index + 1}`}
                            style={({ pressed }) => [buttonStyle, pressed ? { opacity: 0.7 } : null]}
                            onPress={() => removeRow(index)}
                          >
                            <Text style={removeText}>Remove</Text>
                          </Pressable>
                        </View>
                      </SettingsRow>
                      {thinkingOptions(row).length > 0 ? (
                        <SettingsSelect
                          label="Thinking level"
                          hint="How much the new agent thinks. Higher levels use more quota."
                          value={row.thinking ?? DEFAULT_THINKING}
                          options={thinkingOptions(row)}
                          onValueChange={(value) => chooseThinking(index, value)}
                        />
                      ) : null}
                      {rows.length > 1 ? (
                        <SettingsSelect
                          label="Order"
                          hint="Lower numbers are tried first."
                          value={String(index + 1)}
                          options={orderOptions}
                          onValueChange={(value) => moveRow(index, Number(value) - 1)}
                        />
                      ) : null}
                    </View>
                  ))}
                  <SettingsAction
                    label={rows.length === 0 ? "Add an account" : "Add another account"}
                    hint={addHint}
                    actionLabel="Add"
                    disabled={!canAdd}
                    onPress={() => setChooser({ index: null })}
                  />
                </>
              ) : (
                <SettingsInput
                  ref={chain}
                  label="Accounts"
                  hint={
                    catalogUnavailable
                      ? "Paseo's provider list is unavailable; enter provider ids manually. Add /model to pick a model, and (high) after a space to pick a thinking level."
                      : "Provider ids in order, comma separated. Add /model to pick a model, and (high) after a space to pick a thinking level. Accounts still out of quota are skipped."
                  }
                  error={draftErrors.chainError ?? (draft.chain === undefined ? chainWarning(check.data) : null)}
                  initialValue={draft.chain ?? values.fallbackChain}
                  placeholder="claude-work, claude-personal, codex"
                  onChangeText={(text) => {
                    setDraft(({ chain: _previous, ...rest }) => (text.trim() === values.fallbackChain ? rest : { ...rest, chain: text }));
                  }}
                />
              )}
              <SettingsInput
                ref={note}
                label="Extra instructions"
                hint="Optional. Added to every handoff brief. Saves when you stop typing."
                error={draftErrors.noteError}
                initialValue={draft.note ?? values.handoffNote ?? ""}
                placeholder="Keep the existing API shape."
                onChangeText={(text) => {
                  setDraft(({ note: _previous, ...rest }) => (text.trim() === (values.handoffNote ?? "") ? rest : { ...rest, note: text }));
                }}
              />
              <SettingsSelect
                label="Maximum handoffs per task"
                hint="How many times one task may move to another account."
                value={String(values.maxHops)}
                options={HOP_OPTIONS}
                onValueChange={(value) => change({ maxHops: Number(value) })}
              />
              <SettingsSwitch
                label="Return to the original session after its reset"
                hint="Sends the original agent a review brief when its account has quota again, then archives the replacement. Off by default: it spends the original account's tokens."
                value={values.reclaimAfterReset}
                onValueChange={(reclaimAfterReset) => change({ reclaimAfterReset })}
              />
              <SettingsSwitch
                label="Prefer the account with the most quota left"
                hint="Uses Paseo's usage data to pick among eligible accounts. Accounts without data keep their order."
                value={values.rebalance}
                onValueChange={(rebalance) => change({ rebalance })}
              />
              <SettingsSwitch
                label="Let the new agent read the stopped agent's conversation"
                hint="Gives it the stopped agent's id so it can read the messages in Paseo. Off by default: the new agent may be another vendor, and nothing in the conversation is redacted."
                value={values.handoffReadConversation}
                onValueChange={(handoffReadConversation) => change({ handoffReadConversation })}
              />
              <SettingsSwitch
                label="Include the stopped agent's last message"
                hint="Off by default. The new agent may be another vendor, and that message can contain anything the agent read."
                value={values.handoffIncludeLastMessage}
                onValueChange={(handoffIncludeLastMessage) => change({ handoffIncludeLastMessage })}
              />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {chooser ? (
        <Modal
          title={chooser.index === null ? "Add an account" : "Change account"}
          open
          onOpenChange={(open) => {
            if (!open) setChooser(null);
          }}
        >
          <Modal.Content>
            {chooserProviders.map((provider) => {
              const current = provider.provider === chooserCurrentProvider;
              return (
                <SettingsSection
                  key={provider.provider}
                  title={`${provider.label}${current ? " · current" : ""}`}
                >
                  <SettingsCard>
                    <SettingsAction
                      label={`Default model${current && chooserCurrentModel === null ? " (current)" : ""}`}
                      hint={providerHint(provider)}
                      actionLabel="Use"
                      onPress={() => chooseModel(provider.provider, null)}
                    />
                    {modelsFor(provider).map((model) => (
                      <SettingsAction
                        key={model.id}
                        label={`${model.label}${current && chooserCurrentModel === model.id ? " (current)" : ""}`}
                        hint={`${model.isDefault ? "Default model" : model.id} · ${usageStatus(model)}`}
                        actionLabel="Use"
                        onPress={() => chooseModel(provider.provider, model.id)}
                      />
                    ))}
                  </SettingsCard>
                </SettingsSection>
              );
            })}
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
