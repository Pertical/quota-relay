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
import { formatChain, parseChain, type FallbackTarget } from "../shared/handoff";
import type { CatalogModel, CatalogProvider } from "../shared/providers";
import { checkChainRpc, providerCatalogRpc } from "../shared/rpc";
import { MAX_HOPS_LIMIT, relaySettings, type Settings } from "../shared/settings";
import { useAutosave } from "./autosave";
import { isRtlLocale, useRelayI18n } from "./i18n";

/** The select's value for "no level chosen". Levels are ids such as `high`, so this cannot be one. */
const DEFAULT_THINKING = "(default)";
/** The select's value for "no mode chosen"; the provider's default mode applies. */
const DEFAULT_MODE = "(default)";

const MAX_CHAIN_CHARS = 400;
const MAX_NOTE_CHARS = 2000;
/** How long after the last keystroke a text field saves itself. */
const TYPING_PAUSE_MS = 800;

/** Text typed but not saved yet. */
interface Draft {
  chain?: string;
  note?: string;
}

/** Text from a closed screen whose close-time flush failed, kept per host for the next open. */
const leftoverDrafts = new Map<string, Draft>();

/** Which account row the picker is editing, and which provider step it is on. */
type Chooser = { index: number | null };

export function RelaySettingsScreen({ theme, host }: PluginSurfaceProps) {
  const { t, locale } = useRelayI18n();
  const hostId = host.id;
  const rtl = isRtlLocale(locale);
  const writingDirection = rtl ? ("rtl" as const) : ("ltr" as const);
  const settings = useSettings(relaySettings);
  const checkChain = useRpc(checkChainRpc);
  const providerCatalog = useRpc(providerCatalogRpc);
  const toast = useToast();
  const chain = useRef<SettingsInputHandle>(null);
  const note = useRef<SettingsInputHandle>(null);
  const [chooser, setChooser] = useState<Chooser | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const { pending, change, flush } = useAutosave<Settings>(settings, (ok, changed) => {
    if (!ok) toast.show(t("settings.saveFailed"), { variant: "error" });
    // A switch shows its own state; the list and the text fields need to say they were saved.
    else if ("fallbackChain" in changed || "handoffNote" in changed) toast.show(t("settings.saved"), { variant: "success" });
  });

  const draftPatch = (current: Draft): { patch: Partial<Settings>; chainError: string | null; noteError: string | null } => {
    const chainText = current.chain?.trim();
    const noteText = current.note?.trim();
    const chainError =
      chainText !== undefined && chainText.length > MAX_CHAIN_CHARS
        ? t("settings.chainTooLong", { max: MAX_CHAIN_CHARS })
        : null;
    const noteError =
      noteText !== undefined && noteText.length > MAX_NOTE_CHARS
        ? t("settings.noteTooLong", { max: MAX_NOTE_CHARS })
        : null;
    return {
      patch: {
        ...(chainText !== undefined && !chainError ? { fallbackChain: chainText } : {}),
        ...(noteText !== undefined && !noteError ? { handoffNote: noteText || null } : {}),
      },
      chainError,
      noteError,
    };
  };

  const chainWarning = (result: { unknown: string[]; unavailable: string[]; checked: boolean } | undefined): string | null => {
    if (!result?.checked) return null;
    const parts: string[] = [];
    if (result.unknown.length > 0) parts.push(t("settings.unknownProviders", { providers: result.unknown.join(", ") }));
    if (result.unavailable.length > 0) {
      parts.push(t("settings.unavailableProviders", { providers: result.unavailable.join(", ") }));
    }
    return parts.length > 0 ? parts.join(". ") : null;
  };

  const usageStatus = (usage: { spent: boolean; remainingPct: number | null }): string => {
    if (usage.spent) return t("settings.usageOut");
    if (usage.remainingPct === null) return t("settings.usageUnknown");
    return t("settings.usageLeft", { pct: Math.round(usage.remainingPct) });
  };

  const providerStatus = (provider: CatalogProvider): string => {
    return provider.available ? usageStatus(provider) : t("settings.providerUnavailable");
  };

  const providerHint = (provider: CatalogProvider): string => {
    const models =
      provider.models.length === 0
        ? t("settings.defaultModelOnly")
        : t("settings.modelCount", { count: provider.models.length });
    return `${providerStatus(provider)} · ${models}`;
  };

  const hopOptions = Array.from({ length: MAX_HOPS_LIMIT + 1 }, (_, hops) => ({
    value: String(hops),
    label: hops === 0 ? t("settings.hopNone") : t("settings.hopCount", { count: hops }),
  }));

  const savedChain = settings.status === "ready" ? settings.values.fallbackChain : "";
  const switching = settings.status === "ready" && (pending.autoSwitch ?? settings.values.autoSwitch);

  const check = useQuery({
    queryKey: ["quota-relay", "check-chain", savedChain],
    queryFn: () => checkChain({ chain: savedChain }),
    enabled: switching && savedChain.trim().length > 0,
    staleTime: (query) => (query.state.data?.checked ? 5 * 60_000 : 0),
  });
  const catalog = useQuery({
    queryKey: ["quota-relay", "providers"],
    queryFn: () => providerCatalog({}),
    enabled: switching,
    staleTime: (query) => (query.state.data?.checked && query.state.data.providers.length > 0 ? 5 * 60_000 : 0),
  });

  // Reset wipes every setting, so it takes a second tap.
  const [confirmReset, setConfirmReset] = useState(false);

  // Text fields save once typing pauses, or when the screen closes before that.
  const prevHostId = useRef(hostId);
  const activeHost = useRef({ hostId, settings, draft, flush, draftPatch });
  useEffect(() => {
    activeHost.current = { hostId, settings, draft, flush, draftPatch };
  });
  useEffect(() => {
    if (prevHostId.current !== hostId) {
      prevHostId.current = hostId;
      setDraft({});
    }
  }, [hostId]);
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
      const snapshot = activeHost.current;
      const currentDraft = snapshot.draft;
      const { patch } = snapshot.draftPatch(currentDraft);
      if (Object.keys(patch).length === 0) return;
      void snapshot.flush(patch, snapshot.settings).then((ok) => {
        if (ok) return;
        leftoverDrafts.set(hostId, {
          ...(currentDraft.chain !== undefined ? { chain: currentDraft.chain } : {}),
          ...(currentDraft.note !== undefined ? { note: currentDraft.note } : {}),
        });
      });
    },
    [hostId],
  );

  // Show a value saved elsewhere, but never replace text that is being typed.
  const shown = settings.status === "ready" ? { ...settings.values, ...pending } : null;
  const shownChain = shown?.fallbackChain ?? "";
  const shownNote = shown?.handoffNote ?? "";
  const readySettings = settings.status === "ready" ? settings : null;
  const savedChainValue = readySettings?.values.fallbackChain;
  const savedNoteValue = readySettings?.values.handoffNote;
  const savedRevision = readySettings?.revision;
  useEffect(() => {
    if (!readySettings) return;
    const leftover = leftoverDrafts.get(hostId);
    if (!leftover) return;
    leftoverDrafts.delete(hostId);
    const restored: Draft = {};
    if (leftover.chain !== undefined && leftover.chain.trim() !== readySettings.values.fallbackChain) {
      restored.chain = leftover.chain;
    }
    if (leftover.note !== undefined && leftover.note.trim() !== (readySettings.values.handoffNote ?? "")) {
      restored.note = leftover.note;
    }
    if (Object.keys(restored).length === 0) return;
    if (restored.chain !== undefined && chain.current && chain.current.getText() !== restored.chain) {
      chain.current.replaceText(restored.chain);
    }
    if (restored.note !== undefined && note.current && note.current.getText() !== restored.note) {
      note.current.replaceText(restored.note);
    }
    setDraft((current) => ({
      ...(restored.chain !== undefined && current.chain === undefined ? { chain: restored.chain } : {}),
      ...(restored.note !== undefined && current.note === undefined ? { note: restored.note } : {}),
      ...current,
    }));
  }, [savedRevision, hostId, savedChainValue, savedNoteValue]);
  useEffect(() => {
    if (draft.chain === undefined && chain.current && chain.current.getText().trim() !== shownChain) chain.current.replaceText(shownChain);
    if (draft.note === undefined && note.current && note.current.getText().trim() !== shownNote) note.current.replaceText(shownNote);
  }, [shownChain, shownNote, draft]);

  if (settings.status !== "ready") {
    return (
      <View style={{ direction: writingDirection }}>
        <SettingsSection title={t("title")}>
          <SettingsCard>
            <Text style={{ color: theme.colors.foreground, writingDirection }}>
              {settings.status === "loading" ? t("settings.loading") : t("settings.unavailable")}
            </Text>
            {settings.status !== "loading" ? (
              <SettingsAction
                label={t("settings.settingsLabel")}
                hint={settings.error}
                actionLabel={confirmReset ? t("settings.tapAgainReset") : t("settings.reset")}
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
      </View>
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
  const buttonText = { color: theme.colors.foreground, fontSize: 13, writingDirection };
  const removeText = { color: theme.colors.statusDanger, fontSize: 13, writingDirection };
  const saveRows = (next: FallbackTarget[]) => {
    const fallbackChain = formatChain(next);
    if (fallbackChain.length > MAX_CHAIN_CHARS) {
      toast.show(t("settings.listTooLong", { max: MAX_CHAIN_CHARS }), { variant: "error" });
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
      label: t("settings.notOnHost", { provider: providerId }),
      available: false,
      remainingPct: null,
      spent: false,
      models: [],
      modes: [],
    };

  const accountLabel = (row: FallbackTarget): string => {
    const provider = byProvider.get(row.provider);
    const model = row.model
      ? provider?.models.find((entry) => entry.id === row.model)?.label ?? t("settings.notListed", { model: row.model })
      : t("settings.defaultModel");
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
      {
        value: DEFAULT_THINKING,
        label: standard ? t("settings.defaultThinkingNamed", { label: standard.label }) : t("settings.defaultThinking"),
      },
      ...levels.map((level) => ({ value: level.id, label: level.label })),
      ...(unlisted && row.thinking ? [{ value: row.thinking, label: t("settings.notOffered", { level: row.thinking }) }] : []),
    ];
  };

  /** The permission modes the row's provider offers, plus its provider default. */
  const modeOptions = (row: FallbackTarget): Array<{ value: string; label: string }> => {
    const modes = byProvider.get(row.provider)?.modes ?? [];
    const unlisted = row.mode !== undefined && !modes.some((mode) => mode.id === row.mode);
    if (modes.length === 0 && !unlisted) return [];
    const standard = modes.find((mode) => mode.isDefault);
    return [
      {
        value: DEFAULT_MODE,
        label: standard ? t("settings.defaultModeNamed", { label: standard.label }) : t("settings.defaultMode"),
      },
      ...modes.map((mode) => ({ value: mode.id, label: mode.label })),
      ...(unlisted && row.mode ? [{ value: row.mode, label: t("settings.notOffered", { level: row.mode }) }] : []),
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

  const chooseMode = (index: number, value: string) => {
    saveRows(
      rows.map((entry, at) => {
        if (at !== index) return entry;
        const { mode: _previous, ...rest } = entry;
        return value === DEFAULT_MODE ? rest : { ...rest, mode: value };
      }),
    );
  };

  const accountHint = (row: FallbackTarget, index: number): string => {
    const provider = byProvider.get(row.provider);
    // A chosen or default model can be metered apart from the rest of its provider.
    const model = modelFor(row);
    const status = !provider
      ? t("settings.notOnThisHost")
      : provider.available && model
        ? usageStatus(model)
        : providerStatus(provider);
    return t("settings.accountHint", {
      index: index + 1,
      first: index === 0 ? t("settings.firstSuffix") : "",
      status,
    });
  };

  const anyEligible = providers.some((provider) => provider.available && !provider.spent);
  const canAdd = providers.some(
    (provider) => provider.available && !provider.spent && !usedProviders.has(provider.provider),
  );
  const addHint = canAdd
    ? t("settings.addHintCanAdd")
    : anyEligible
      ? t("settings.addHintAllInList")
      : t("settings.addHintNoneLeft");

  const orderOptions = rows.map((_, index) => ({
    value: String(index + 1),
    label: index === 0 ? t("settings.orderFirst") : String(index + 1),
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
        label: t("settings.notListed", { model: chooserCurrentModel }),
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
    const mode = chooserRow?.mode;
    if (mode && provider === chooserRow?.provider) row.mode = mode;
    saveRows(chooser.index === null ? [...rows, row] : rows.map((entry, index) => (index === chooser.index ? row : entry)));
    setChooser(null);
  };

  return (
    <View style={{ direction: writingDirection }}>
      <SettingsSection title={t("settings.resumeSection")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.automaticResumes")}
            hint={t("settings.automaticResumesHint")}
            value={values.enabled}
            onValueChange={(enabled) => change({ enabled })}
          />
          <SettingsSwitch
            label={t("settings.reconnectLabel")}
            hint={t("settings.reconnectHint")}
            value={values.resumeAfterDisconnect}
            disabled={!values.enabled}
            onValueChange={(resumeAfterDisconnect) => change({ resumeAfterDisconnect })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.switchSection")} info={t("settings.switchInfo")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.switchLabel")}
            hint={t("settings.switchHint")}
            value={values.autoSwitch}
            disabled={!values.enabled}
            onValueChange={(autoSwitch) => change({ autoSwitch })}
          />
          {values.autoSwitch ? (
            <>
              {catalogLoading ? (
                <SettingsInput
                  key="accounts-loading"
                  label={t("settings.accountsLabel")}
                  hint={t("settings.accountsLoading")}
                  initialValue=""
                  disabled
                  onChangeText={() => {}}
                />
              ) : pickerReady ? (
                <>
                  {rows.map((row, index) => (
                    <View key={`${index}-${row.provider}`} style={{ gap: 8 }}>
                      <SettingsRow label={accountLabel(row)} hint={accountHint(row, index)}>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t("settings.changeLabel", { account: accountLabel(row) })}
                            style={({ pressed }) => [buttonStyle, pressed ? { opacity: 0.7 } : null]}
                            onPress={() => setChooser({ index })}
                          >
                            <Text style={buttonText}>{t("settings.change")}</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t("settings.removeLabel", { index: index + 1 })}
                            style={({ pressed }) => [buttonStyle, pressed ? { opacity: 0.7 } : null]}
                            onPress={() => removeRow(index)}
                          >
                            <Text style={removeText}>{t("settings.remove")}</Text>
                          </Pressable>
                        </View>
                      </SettingsRow>
                      {thinkingOptions(row).length > 0 ? (
                        <SettingsSelect
                          label={t("settings.thinkingLabel")}
                          hint={t("settings.thinkingHint")}
                          value={row.thinking ?? DEFAULT_THINKING}
                          options={thinkingOptions(row)}
                          onValueChange={(value) => chooseThinking(index, value)}
                        />
                      ) : null}
                      {modeOptions(row).length > 0 ? (
                        <SettingsSelect
                          label={t("settings.modeLabel")}
                          hint={t("settings.modeHint")}
                          value={row.mode ?? DEFAULT_MODE}
                          options={modeOptions(row)}
                          onValueChange={(value) => chooseMode(index, value)}
                        />
                      ) : null}
                      {rows.length > 1 ? (
                        <SettingsSelect
                          label={t("settings.orderLabel")}
                          hint={t("settings.orderHint")}
                          value={String(index + 1)}
                          options={orderOptions}
                          onValueChange={(value) => moveRow(index, Number(value) - 1)}
                        />
                      ) : null}
                    </View>
                  ))}
                  <SettingsAction
                    label={rows.length === 0 ? t("settings.addFirst") : t("settings.addAnother")}
                    hint={addHint}
                    actionLabel={t("settings.add")}
                    disabled={!canAdd}
                    onPress={() => setChooser({ index: null })}
                  />
                </>
              ) : (
                <SettingsInput
                  key="accounts-manual"
                  ref={chain}
                  label={t("settings.accountsLabel")}
                  hint={catalogUnavailable ? t("settings.accountsUnavailable") : t("settings.accountsManual")}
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
                label={t("settings.noteLabel")}
                hint={t("settings.noteHint")}
                error={draftErrors.noteError}
                initialValue={draft.note ?? values.handoffNote ?? ""}
                placeholder={t("settings.notePlaceholder")}
                onChangeText={(text) => {
                  setDraft(({ note: _previous, ...rest }) => (text.trim() === (values.handoffNote ?? "") ? rest : { ...rest, note: text }));
                }}
              />
              <SettingsSelect
                label={t("settings.maxHopsLabel")}
                hint={t("settings.maxHopsHint")}
                value={String(values.maxHops)}
                options={hopOptions}
                onValueChange={(value) => change({ maxHops: Number(value) })}
              />
              <SettingsSwitch
                label={t("settings.reclaimLabel")}
                hint={t("settings.reclaimHint")}
                value={values.reclaimAfterReset}
                onValueChange={(reclaimAfterReset) => change({ reclaimAfterReset })}
              />
              <SettingsSwitch
                label={t("settings.rebalanceLabel")}
                hint={t("settings.rebalanceHint")}
                value={values.rebalance}
                onValueChange={(rebalance) => change({ rebalance })}
              />
              <SettingsSwitch
                label={t("settings.readConversationLabel")}
                hint={t("settings.readConversationHint")}
                value={values.handoffReadConversation}
                onValueChange={(handoffReadConversation) => change({ handoffReadConversation })}
              />
              <SettingsSwitch
                label={t("settings.includeLastMessageLabel")}
                hint={t("settings.includeLastMessageHint")}
                value={values.handoffIncludeLastMessage}
                onValueChange={(handoffIncludeLastMessage) => change({ handoffIncludeLastMessage })}
              />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {chooser ? (
        <Modal
          title={chooser.index === null ? t("settings.modalAdd") : t("settings.modalChange")}
          open
          onOpenChange={(open) => {
            if (!open) setChooser(null);
          }}
        >
          <Modal.Content>
            <View style={{ direction: writingDirection }}>
            {chooserProviders.map((provider) => {
              const current = provider.provider === chooserCurrentProvider;
              return (
                <SettingsSection
                  key={provider.provider}
                  title={`${provider.label}${current ? t("settings.currentSuffix") : ""}`}
                >
                  <SettingsCard>
                    <SettingsAction
                      label={current && chooserCurrentModel === null ? t("settings.defaultModelCurrent") : t("settings.defaultModel")}
                      hint={providerHint(provider)}
                      actionLabel={t("settings.use")}
                      onPress={() => chooseModel(provider.provider, null)}
                    />
                    {modelsFor(provider).map((model) => (
                      <SettingsAction
                        key={model.id}
                        label={
                          current && chooserCurrentModel === model.id
                            ? t("settings.modelCurrent", { label: model.label })
                            : model.label
                        }
                        hint={`${model.isDefault ? t("settings.defaultModel") : model.id} · ${usageStatus(model)}`}
                        actionLabel={t("settings.use")}
                        onPress={() => chooseModel(provider.provider, model.id)}
                      />
                    ))}
                  </SettingsCard>
                </SettingsSection>
              );
            })}
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
