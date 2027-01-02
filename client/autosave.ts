import { useEffect, useRef, useState } from "react";

/** The parts of Paseo's settings hook that saving needs. */
export interface SavableSettings<Values extends object> {
  status: string;
  values?: Values;
  revision?: string;
  saving: boolean;
  save(values: Values, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

/**
 * Saves each change as it is made, one write at a time. Changes made during a write are kept and
 * written next, on top of whatever is saved by then, so quick edits cannot undo each other.
 * `pending` holds what is not saved yet; showing it over the saved values keeps the screen current.
 */
export function useAutosave<Values extends object>(
  settings: SavableSettings<Values>,
  onResult: (ok: boolean, changed: Partial<Values>) => void,
) {
  const [pending, setPending] = useState<Partial<Values>>({});
  const [attempt, setAttempt] = useState(0);
  const writing = useRef(false);
  const retried = useRef(false);
  const inFlightRef = useRef<Promise<unknown>>(Promise.resolve());
  const flushQueueRef = useRef<Partial<Values>>({});
  const flushScheduledRef = useRef(false);
  const flushPromiseRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const latest = useRef({ settings, pending, onResult });
  latest.current = { settings, pending, onResult };

  const flush = (patch: Partial<Values>, pinned?: SavableSettings<Values>): Promise<boolean> => {
    const merged = { ...latest.current.pending, ...patch };
    if (Object.keys(merged).length === 0) return Promise.resolve(true);
    if (pinned && pinned !== latest.current.settings) {
      const task = inFlightRef.current
        .catch(() => undefined)
        .then(async () => {
          if (pinned.status !== "ready" || !pinned.values || pinned.revision === undefined) return false;
          return await pinned.save({ ...pinned.values, ...merged }, pinned.revision).catch(() => false);
        });
      inFlightRef.current = task;
      return task;
    }
    flushQueueRef.current = { ...flushQueueRef.current, ...merged };
    if (flushScheduledRef.current) return flushPromiseRef.current;
    flushScheduledRef.current = true;
    const task = inFlightRef.current
      .catch(() => undefined)
      .then(async () => {
        const toSave = flushQueueRef.current;
        flushQueueRef.current = {};
        flushScheduledRef.current = false;
        if (Object.keys(toSave).length === 0) return true;
        const now = latest.current.settings;
        if (now.status !== "ready" || !now.values || now.revision === undefined) return false;
        const ok = await now.save({ ...now.values, ...toSave }, now.revision).catch(() => false);
        if (ok) return true;
        // Another device may have written during unmount; reload once and merge our fields on top.
        await latest.current.settings.reload().catch(() => undefined);
        const refreshed = latest.current.settings;
        if (refreshed.status !== "ready" || !refreshed.values || refreshed.revision === undefined) return false;
        return await refreshed.save({ ...refreshed.values, ...toSave }, refreshed.revision).catch(() => false);
      });
    flushPromiseRef.current = task;
    inFlightRef.current = task;
    return task;
  };

  useEffect(() => {
    if (settings.status !== "ready" || !settings.values || settings.revision === undefined) return;
    if (settings.saving || writing.current || Object.keys(pending).length === 0) return;
    writing.current = true;
    const sent = pending;
    const task = inFlightRef.current
      .catch(() => undefined)
      .then(async () => {
        const now = latest.current.settings;
        if (now.status !== "ready" || !now.values || now.revision === undefined) {
          writing.current = false;
          return;
        }
        const ok = await now.save({ ...now.values, ...sent }, now.revision).catch(() => false);
        // Another device may have saved first. The change is only the edited fields, so it is safe to
        // put on top of the newer settings once.
        const retry = !ok && !retried.current;
        if (!ok) await latest.current.settings.reload().catch(() => undefined);
        writing.current = false;
        retried.current = retry;
        if (retry) {
          setAttempt((count) => count + 1);
          return;
        }
        setPending((current) => {
          const left = { ...current };
          for (const key of Object.keys(sent) as Array<keyof Values>) if (left[key] === sent[key]) delete left[key];
          return left;
        });
        latest.current.onResult(ok, sent);
      });
    inFlightRef.current = task;
  }, [pending, attempt, settings.status, settings.revision, settings.saving]);

  useEffect(
    () => () => {
      const waiting = latest.current.pending;
      if (Object.keys(waiting).length > 0) flush(waiting);
    },
    [],
  );

  return {
    pending,
    change: (patch: Partial<Values>) => setPending((current) => ({ ...current, ...patch })),
    /** Writes a last change while the screen closes, when no further render will come. */
    flush,
  };
}
